/**
 * Recipes page (#recipes) — reusable tasks saved from runs that went well.
 *
 * Data: /api/recipes (server core/recipes.ts). A recipe is a brief with {{fields}}
 * plus what made the run work (agent, agent, tier, acceptance, timebox, inputs).
 * Running one fills the fields and creates an ordinary task.
 *
 *   Library   grid of cards — score ("9/10 good"), last 10 runs as dots, Run
 *   Run sheet only the recipe's fields, agent (Auto / last good agent), schedule
 *   Editor    write from scratch ("＋ New recipe"), capture from a task card
 *             ("★ Save as recipe") or edit: select a phrase in the brief → "Make
 *             field" turns every occurrence into {{key}}; "Add field" inserts a
 *             blank at the cursor. "How it runs" = agent + thinking (+ timebox);
 *             the persona is always the orchestrator's pick.
 *   Detail    Runs / Brief / Origin / History tabs (#recipes/<id>)
 *
 * Task cards: "★ Save as recipe" on good finished tasks; recipe-made tasks get a
 * "from recipe" chip and 👍/👎 (a 👎 note becomes a "Known pitfall" next run).
 *
 * Loaded after app.js; extends App.prototype.
 */
(function () {
  const ICONS = ['chef-hat', 'file-text', 'search', 'bar-chart-3', 'megaphone', 'code', 'image', 'video', 'music',
    'mail', 'shopping-cart', 'calendar-check', 'globe', 'sparkles', 'wrench', 'book-open'];
  const TYPES = [['text', 'Short text'], ['longtext', 'Long text'], ['number', 'Number'], ['date', 'Date'], ['choice', 'Choice']];
  const SORTS = [['used', 'Most used'], ['rated', 'Best rated'], ['new', 'Newest']];

  const scoreOf = (s) => (s.good + s.bad ? s.good / (s.good + s.bad) : null);
  const fmtDur = (ms) => {
    if (!ms) return '—';
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  };
  const keyFrom = (s, taken) => {
    let k = String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 24) || 'field';
    if (!/^[a-z]/.test(k)) k = 'f_' + k;
    let out = k;
    for (let n = 2; taken.includes(out); n++) out = `${k}_${n}`;
    return out;
  };
  const labelFrom = (k) => k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  const scoreBadge = (s) => {
    const n = s.good + s.bad;
    if (!n) return `<span class="rcp-score rcp-score-none" title="No rated runs yet">new</span>`;
    const p = scoreOf(s);
    const cls = p >= 0.8 ? 'good' : p >= 0.5 ? 'mixed' : 'bad';
    return `<span class="rcp-score rcp-score-${cls}" title="${s.good} good · ${s.bad} bad of ${n} rated runs">${s.good}/${n} good</span>`;
  };
  const dots = (recent) => `<span class="rcp-dots" aria-label="Last runs, newest first">${
    (recent || []).map((v) => `<i class="rcp-dot rcp-dot-${v === 1 ? 'good' : v === 0 ? 'bad' : 'none'}"></i>`).join('')}</span>`;

  /**
   * Input-file list used by the editor and the run sheet: saved files (×
   * removes, or a checkbox when `toggle` — skip for this run only) plus files
   * picked from disk, staged client-side and uploaded by the caller on submit.
   * Returns { kept() → saved names still on, files → staged File[] }.
   */
  const fileList = (root, sel, saved, { toggle = false } = {}) => {
    const box = root.querySelector(sel);
    const on = new Set(saved), files = [];
    const draw = () => {
      const rows = [
        ...saved.filter((n) => toggle || on.has(n)).map((n) => toggle
          ? `<label class="rcp-file"><input type="checkbox" data-on="${esc(n)}"${on.has(n) ? ' checked' : ''}><i data-lucide="file"></i><span class="rcp-file-n">${esc(n)}</span><span class="rcp-muted">saved</span></label>`
          : `<span class="rcp-file"><i data-lucide="file"></i><span class="rcp-file-n">${esc(n)}</span><span class="rcp-muted">saved</span><button type="button" class="btn-icon rcp-rm" data-drop="${esc(n)}" title="Remove from the recipe"><i data-lucide="x"></i></button></span>`),
        ...files.map((f, i) => `<span class="rcp-file rcp-file-new"><i data-lucide="file-plus"></i><span class="rcp-file-n">${esc(f.name)}</span><span class="rcp-muted">${fmtBytes(f.size)} · new</span><button type="button" class="btn-icon rcp-rm" data-unstage="${i}" title="Don't add"><i data-lucide="x"></i></button></span>`),
      ];
      box.querySelector('.rcp-files').innerHTML = rows.length ? rows.join('') : '<span class="rcp-muted">No input files.</span>';
      createIcons();
    };
    box.innerHTML = `<div class="rcp-files"></div><input type="file" multiple hidden>
      <button type="button" class="btn rcp-attach"><i data-lucide="paperclip"></i>Attach files</button>`;
    const pick = box.querySelector('input[type=file]');
    box.querySelector('.rcp-attach').onclick = () => pick.click();
    pick.onchange = () => { files.push(...Array.from(pick.files || [])); pick.value = ''; draw(); };
    box.addEventListener('click', (e) => {
      const d = e.target.closest('[data-drop]'), u = e.target.closest('[data-unstage]');
      if (d) { on.delete(d.dataset.drop); draw(); }
      if (u) { files.splice(Number(u.dataset.unstage), 1); draw(); }
    });
    box.addEventListener('change', (e) => {
      const c = e.target.closest('[data-on]');
      if (c) c.checked ? on.add(c.dataset.on) : on.delete(c.dataset.on);
    });
    draw();
    return { kept: () => saved.filter((n) => on.has(n)), files };
  };

  /**
   * Agent + Thinking pickers — the same "who runs it, how hard it thinks" setup
   * the New-task dialog has. The persona is never picked: the orchestrator's
   * router chooses one per run. `extra` adds the agent that made the good run
   * when it is no longer in the registry, so a saved pin is never silently lost.
   */
  const runSetupHTML = (prefix, ids, { agent = '', thinking = '', goodAgent = '', preferAgent = '', autoLabel = '🤖 Auto' } = {}) => {
    const list = [['', autoLabel], ...(agent && !ids.includes(agent) ? [[agent, agent]] : []), ...ids.map((b) => [b, b])];
    const agentOpts = list.map(([v, l]) => `<option value="${esc(v)}"${v === agent ? ' selected' : ''}>${esc(l)}${v && v === goodAgent ? ' · made the good run' : ''}</option>`).join('');
    return `<div class="rcp-row rcp-row-wrap">
      <label class="rcp-field rcp-grow"><span>Agent</span><select id="${prefix}-agent" class="rcp-in" data-routing-auto data-continue-from="${esc(preferAgent || goodAgent || '')}">${agentOpts}</select></label>
      <label class="rcp-field rcp-grow"><span>Thinking</span><select id="${prefix}-thinking" class="rcp-in">${thinkingOptions(thinking)}</select></label>
    </div>`;
  };

  /** A blank recipe for "＋ New recipe" (written by hand, no origin task). */
  const blankRecipe = () => ({ name: '', icon: 'chef-hat', purpose: '', title: '', brief: '', fields: [], carry: { agentMode: 'suggest', inputs: [] } });

  Object.assign(App.prototype, {
    _rcpModal(html, wide) {
      const container = document.getElementById('modal-container'), content = document.getElementById('modal-content');
      content.innerHTML = `<div class="rcp-modal${wide ? ' rcp-modal-wide' : ''}">${html}</div>`;
      container.classList.remove('hidden');
      const close = () => container.classList.add('hidden');
      container.querySelector('.modal-backdrop').onclick = close;
      content.querySelectorAll('[data-close]').forEach((b) => (b.onclick = close));
      createIcons();
      return { content, close };
    },

    // ── Library ─────────────────────────────────────────────────────────
    async renderRecipes() {
      const list = await this.api.get('/recipes');
      const st = (this._rcp ||= { q: '', sort: 'used', fav: false });
      const focus = decodeURIComponent(location.hash.split('/')[1] || '');
      this.contentEl.innerHTML = `
        <div class="rcp-page">
          <div class="rcp-top">
            <div>
              <h2 class="rcp-h">Recipes</h2>
              <p class="rcp-sub">Tasks that went well, saved to run again with one click. Write one with <b>New recipe</b>, or save any finished task with <b>★ Save as recipe</b>.</p>
            </div>
            <div class="rcp-tools">
              <label class="rcp-search"><i data-lucide="search"></i><input id="rcp-q" type="search" placeholder="Search recipes" value="${esc(st.q)}"></label>
              <select id="rcp-sort" class="rcp-select" aria-label="Sort">${SORTS.map(([v, l]) => `<option value="${v}"${v === st.sort ? ' selected' : ''}>${l}</option>`).join('')}</select>
              <button class="btn rcp-fav-filter${st.fav ? ' on' : ''}" id="rcp-fav" title="Favourites only" aria-label="Favourites only" aria-pressed="${st.fav}"><i data-lucide="star"></i></button>
              <button class="btn btn-primary rcp-new" id="rcp-new" title="Write a new recipe from scratch"><i data-lucide="plus"></i>New recipe</button>
            </div>
          </div>
          <div id="rcp-grid" class="rcp-grid"></div>
        </div>`;
      const draw = () => {
        const q = st.q.toLowerCase();
        let rows = list.filter((r) => (!st.fav || r.favourite)
          && (!q || [r.name, r.purpose, r.brief].some((s) => String(s || '').toLowerCase().includes(q))));
        rows.sort(st.sort === 'new' ? (a, b) => b.createdAt.localeCompare(a.createdAt)
          : st.sort === 'rated' ? (a, b) => (scoreOf(b.stats) ?? -1) - (scoreOf(a.stats) ?? -1) || b.stats.runs - a.stats.runs
          : (a, b) => b.stats.runs - a.stats.runs || String(b.stats.lastRunAt || '').localeCompare(String(a.stats.lastRunAt || '')));
        const grid = this.contentEl.querySelector('#rcp-grid');
        if (!list.length) {
          grid.innerHTML = `<div class="rcp-empty"><i data-lucide="chef-hat"></i><h3>No recipes yet</h3>
            <p>Write a reusable brief with blanks to fill in each run, or open a finished task and press <b>★ Save as recipe</b> to keep the agent, thinking level and checks that worked.</p>
            <div class="rcp-empty-actions"><button class="btn btn-primary" data-rcp-new><i data-lucide="plus"></i>New recipe</button><a class="btn" href="#tasks">Go to Tasks</a></div></div>`;
        } else if (!rows.length) {
          grid.innerHTML = `<div class="rcp-empty"><p>No recipe matches.</p></div>`;
        } else {
          grid.innerHTML = rows.map((r) => `
            <article class="rcp-card" data-rcp="${esc(r.id)}" tabindex="0">
              <div class="rcp-card-head">
                <span class="rcp-icon"><i data-lucide="${esc(r.icon)}"></i></span>
                <div class="rcp-card-title"><h3>${esc(r.name)}</h3><span class="rcp-ver">v${r.version}</span></div>
                <button class="rcp-star${r.favourite ? ' on' : ''}" data-rcp-fav="${esc(r.id)}" title="${r.favourite ? 'Unfavourite' : 'Favourite'}" aria-pressed="${!!r.favourite}"><i data-lucide="star"></i></button>
              </div>
              <p class="rcp-purpose">${esc(r.purpose || r.brief.slice(0, 140))}</p>
              <div class="rcp-meta">${scoreBadge(r.stats)} ${dots(r.stats.recent)}</div>
              <div class="rcp-facts">
                <span title="Runs"><i data-lucide="repeat"></i>${r.stats.runs} run${r.stats.runs === 1 ? '' : 's'}</span>
                <span title="Median duration"><i data-lucide="timer"></i>${fmtDur(r.stats.medianMs)}</span>
                <span title="Last run"><i data-lucide="clock"></i>${r.stats.lastRunAt ? timeAgo(r.stats.lastRunAt) : 'never'}</span>
              </div>
              <div class="rcp-card-actions">
                <button class="btn btn-primary" data-rcp-run="${esc(r.id)}"><i data-lucide="play"></i>Run</button>
                <span class="rcp-fieldcount">${r.fields.length ? `${r.fields.length} field${r.fields.length === 1 ? '' : 's'} to fill` : 'no fields: runs as is'}</span>
              </div>
            </article>`).join('');
        }
        createIcons();
      };
      draw();
      const byId = (id) => list.find((r) => r.id === id);
      const page = this.contentEl.querySelector('.rcp-page');
      page.querySelector('#rcp-q').oninput = (e) => { st.q = e.target.value; draw(); };
      page.querySelector('#rcp-sort').onchange = (e) => { st.sort = e.target.value; draw(); };
      page.querySelector('#rcp-fav').onclick = () => { st.fav = !st.fav; this.renderRecipes(); };
      page.querySelector('#rcp-new').onclick = () => this.recipeEditor(blankRecipe(), { edit: false });
      page.onclick = async (e) => {
        const fav = e.target.closest('[data-rcp-fav]'), run = e.target.closest('[data-rcp-run]'), card = e.target.closest('[data-rcp]');
        if (fav) {
          e.stopPropagation();
          const r = byId(fav.dataset.rcpFav);
          await this.api.put(`/recipes/${encodeURIComponent(r.id)}`, { favourite: !r.favourite });
          return this.renderRecipes();
        }
        if (run) { e.stopPropagation(); return this.recipeRunSheet(byId(run.dataset.rcpRun)); }
        if (e.target.closest('[data-rcp-new]')) return this.recipeEditor(blankRecipe(), { edit: false });
        if (card) location.hash = `#recipes/${card.dataset.rcp}`;
      };
      page.onkeydown = (e) => { if (e.key === 'Enter' && e.target.matches('[data-rcp]')) location.hash = `#recipes/${e.target.dataset.rcp}`; };
      if (focus && byId(focus)) this.recipeDetail(focus);
    },

    // ── Run sheet ───────────────────────────────────────────────────────
    async recipeRunSheet(r) {
      let agents = {};
      try { agents = await this.api.get('/agents'); } catch { /* Auto only */ }
      const ids = selectableAgentIds(agents);
      const last = (this._rcpLast ||= JSON.parse(localStorage.getItem('rcp-last') || '{}'))[r.id] || {};
      const fs = 'padding:7px 9px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:8px;color:inherit;font:inherit;font-size:0.85rem;width:100%;box-sizing:border-box';
      const ls = 'font-size:0.74rem;color:var(--text-muted);font-weight:600;display:block;margin-bottom:3px';
      const fieldInput = (f) => {
        const v = esc(last[f.key] ?? f.default ?? '');
        const id = `rcp-v-${f.key}`;
        if (f.type === 'longtext') return `<textarea id="${id}" class="rcp-in" rows="4">${v}</textarea>`;
        if (f.type === 'choice') return `<select id="${id}" class="rcp-in">${f.options.map((o) => `<option${o === (last[f.key] ?? f.default) ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
        return `<input id="${id}" class="rcp-in" type="${f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}" value="${v}">`;
      };
      const agentDefault = r.carry.agentMode === 'lock' ? (r.carry.agent || '') : '';
      const setup = runSetupHTML('rcp-run', r.carry.agent && !ids.includes(r.carry.agent) ? [r.carry.agent, ...ids] : ids,
        { agent: agentDefault, thinking: r.carry.thinking || '', goodAgent: r.origin ? r.carry.agent : '', preferAgent: r.carry.agent || '' });
      const { content, close } = this._rcpModal(`
        <div class="rcp-modal-head"><span class="rcp-icon"><i data-lucide="${esc(r.icon)}"></i></span>
          <div><h3>${esc(r.name)}</h3><p class="rcp-modal-sub">${esc(r.purpose || 'Fill in the fields and run.')}</p></div></div>
        <form id="rcp-run-form" class="rcp-form">
          ${r.fields.length ? r.fields.map((f) => `<label class="rcp-field"><span>${esc(f.label)}${f.required ? '' : ' <em>(optional)</em>'}</span>${fieldInput(f)}</label>`).join('')
            : '<p class="rcp-note">This recipe has no fields: it runs exactly as saved.</p>'}
          ${setup}
          <div class="rcp-field"><span>Input files <em>(untick to leave a saved file out of this run; attached files are for this run only)</em></span><div id="rcp-run-files"></div></div>
          <details class="rcp-adv"><summary>More options</summary>
            <label class="rcp-field"><span>Extra instructions <em>(optional, this run only)</em></span><textarea id="rcp-extra" class="rcp-in" rows="3"></textarea></label>
            <label class="rcp-field"><span>Start at <em>(blank = now)</em></span><input id="rcp-at" class="rcp-in" type="datetime-local"></label>
            <div class="rcp-field"><span>Repeat</span>${recurrenceEditorHTML('rcp-rec', fs, ls, null)}</div>
          </details>
          <div class="rcp-err" id="rcp-err"></div>
          <div class="rcp-modal-actions"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn btn-primary" id="rcp-go"><i data-lucide="play"></i>Run</button></div>
        </form>`);
      recurrenceEditorBind(content, 'rcp-rec');
      const runFiles = fileList(content, '#rcp-run-files', r.carry.inputs || [], { toggle: true });
      content.querySelector('#rcp-run-form').onsubmit = async (e) => {
        e.preventDefault();
        const values = {};
        for (const f of r.fields) values[f.key] = content.querySelector(`#rcp-v-${f.key}`).value;
        // Thinking is always sent: the picker starts on the recipe's level, so
        // "Default" here explicitly means the agent's own default for this run.
        const routing = window.CoworkRouting ? window.CoworkRouting.readControl(content, 'rcp-run-agent') : { agent: content.querySelector('#rcp-run-agent').value };
        const body = { values, agent: routing.agent || '', thinking: content.querySelector('#rcp-run-thinking').value };
        if (routing.continuedFromAgent) body.continuedFromAgent = routing.continuedFromAgent;
        if (routing.prefer) body.prefer = routing.prefer;
        const extra = content.querySelector('#rcp-extra').value.trim();
        if (extra) body.extra = extra;
        const at = content.querySelector('#rcp-at').value;
        if (at) body.scheduledAt = new Date(at).toISOString();
        const rec = readRecurrence(content, 'rcp-rec');
        if (rec) body.recurrence = rec;
        const skip = (r.carry.inputs || []).filter((n) => !runFiles.kept().includes(n));
        if (skip.length) body.skipInputs = skip;
        const go = content.querySelector('#rcp-go');
        go.disabled = true;
        go.setAttribute('aria-busy', 'true');
        try {
          if (runFiles.files.length) body.inputs = await this.uploadInputFiles(runFiles.files);
          const t = await this.api.post(`/recipes/${encodeURIComponent(r.id)}/run`, body);
          this._rcpLast[r.id] = values;
          localStorage.setItem('rcp-last', JSON.stringify(this._rcpLast));
          close();
          this.toast('recipe started', `${t.title} — ${t.status === 'scheduled' ? 'scheduled' : 'queued'}.`);
          location.hash = `#tasks/${t.id}`;
        } catch (err) { content.querySelector('#rcp-err').textContent = err.message; go.disabled = false; go.removeAttribute('aria-busy'); }
      };
    },

    // ── Detail ──────────────────────────────────────────────────────────
    async recipeDetail(id) {
      const r = await this.api.get(`/recipes/${encodeURIComponent(id)}`);
      const s = r.stats;
      const runs = r.runs.length ? `<table class="rcp-table"><thead><tr><th>Run</th><th>Ver</th><th>Agent</th><th>Rating</th><th>When</th></tr></thead><tbody>${
        r.runs.map((t) => `<tr><td><a href="#tasks/${esc(t.id)}">${esc(t.title)}</a></td><td>v${esc(String(t.version ?? '?'))}</td><td>${esc(t.agent || 'auto')}</td>
          <td>${t.rating ? (t.rating.good ? '👍' : '👎') + (t.rating.note ? ` <span class="rcp-muted">${esc(t.rating.note)}</span>` : '') : t.failed ? '<span class="rcp-bad">failed</span>' : t.status === 'done' ? '<span class="rcp-muted">unrated</span>' : esc(t.status)}</td>
          <td title="${esc(t.createdAt)}">${timeAgo(t.createdAt)}</td></tr>`).join('')}</tbody></table>`
        : '<p class="rcp-note">No runs yet. Press Run to make the first one.</p>';
      const carry = r.carry;
      const facts = [
        ['Agent', carry.agent ? `${carry.agent} (${carry.agentMode === 'lock' ? 'always — being phased out' : 'preferred'})` : 'Auto'],
        ['Thinking', carry.thinking || 'agent default'],
        ['Tier', carry.tier], ['Timebox', carry.timeboxMin ? `${carry.timeboxMin} min` : null],
        ['Input files', carry.inputs.length ? carry.inputs.join(', ') : null],
      ].filter(([, v]) => v);
      const { content, close } = this._rcpModal(`
        <div class="rcp-modal-head"><span class="rcp-icon"><i data-lucide="${esc(r.icon)}"></i></span>
          <div><h3>${esc(r.name)} <span class="rcp-ver">v${r.version}</span></h3><p class="rcp-modal-sub">${esc(r.purpose)}</p>
          <div class="rcp-meta">${scoreBadge(s)} ${dots(s.recent)} <span class="rcp-muted">${s.runs} run${s.runs === 1 ? "" : "s"} · median ${fmtDur(s.medianMs)}${s.versionGood + s.versionBad ? ` · this version ${s.versionGood}/${s.versionGood + s.versionBad} good` : ''}</span></div></div></div>
        <div class="rcp-tabs" role="tablist">${['Runs', 'Brief', 'Origin', 'History'].map((t, i) => `<button role="tab" class="rcp-tab${i ? '' : ' on'}" data-tab="${t}">${t}</button>`).join('')}</div>
        <section class="rcp-pane" data-pane="Runs">${runs}</section>
        <section class="rcp-pane" data-pane="Brief" hidden>
          <div class="rcp-k">Title</div><pre class="rcp-pre">${esc(r.title)}</pre>
          <div class="rcp-k">Brief</div><pre class="rcp-pre">${esc(r.brief).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, '<mark>{{$1}}</mark>')}</pre>
          ${carry.acceptance?.length ? `<div class="rcp-k">Acceptance checks (done when)</div><ul class="rcp-ul">${carry.acceptance.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}
          <dl class="rcp-dl">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
        </section>
        <section class="rcp-pane" data-pane="Origin" hidden>${r.origin ? `
          <p class="rcp-note">This is what good looked like: the run this recipe was saved from (${r.originTaskExists !== false ? `<a href="#tasks/${esc(r.origin.taskId)}">open task</a>` : '<span class="rcp-muted">task deleted</span>'}).</p>
          <pre class="rcp-pre">${esc(r.origin.resultExcerpt || '(no result text)')}</pre>` : '<p class="rcp-note">Written by hand.</p>'}</section>
        <section class="rcp-pane" data-pane="History" hidden>${r.versions.length ? r.versions.map((v) => `
          <details class="rcp-adv"><summary>v${v.version} · ${timeAgo(v.updatedAt)}</summary><pre class="rcp-pre">${esc(v.brief)}</pre></details>`).join('')
          : '<p class="rcp-note">No earlier versions. Editing the brief, fields or settings saves a new version and starts a fresh score.</p>'}</section>
        <div class="rcp-modal-actions">
          <button class="btn rcp-danger" id="rcp-archive"><i data-lucide="archive"></i>Archive</button>
          <span style="flex:1"></span>
          <button class="btn" id="rcp-edit"><i data-lucide="pencil"></i>Edit</button>
          <button class="btn btn-primary" id="rcp-run"><i data-lucide="play"></i>Run</button>
        </div>`, true);
      const unfocus = () => { if (location.hash.startsWith('#recipes/')) history.replaceState(null, '', '#recipes'); };
      document.querySelector('#modal-container .modal-backdrop').addEventListener('click', unfocus, { once: true });
      content.querySelectorAll('.rcp-tab').forEach((b) => (b.onclick = () => {
        content.querySelectorAll('.rcp-tab').forEach((x) => x.classList.toggle('on', x === b));
        content.querySelectorAll('.rcp-pane').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
      }));
      content.querySelector('#rcp-run').onclick = () => { unfocus(); this.recipeRunSheet(r); };
      content.querySelector('#rcp-edit').onclick = () => { unfocus(); this.recipeEditor(r, { edit: true }); };
      content.querySelector('#rcp-archive').onclick = async () => {
        if (!confirm(`Archive "${r.name}"? Its past runs stay; it leaves the library.`)) return;
        await this.api.del(`/recipes/${encodeURIComponent(r.id)}`);
        close(); unfocus(); this.toast('archived', r.name);
        if (this.currentView === 'recipes') this.renderRecipes();
      };
      content.querySelectorAll('a[href^="#tasks/"]').forEach((a) => a.addEventListener('click', close));
    },

    // ── Editor (capture from a task, or edit) ───────────────────────────
    async saveTaskAsRecipe(taskId) {
      try { this.recipeEditor(await this.api.post(`/recipes/draft-from-task/${encodeURIComponent(taskId)}`, {}), { edit: false }); }
      catch (err) { this.toast('error', err.message); }
    },

    async recipeEditor(draft, { edit }) {
      const d = JSON.parse(JSON.stringify(draft));
      d.carry ||= { agentMode: 'suggest', inputs: [] };
      d.fields ||= [];
      const scratch = !edit && !d.origin;   // "＋ New recipe": written by hand
      let agents = {};
      try { agents = await this.api.get('/agents'); } catch { /* Auto only */ }
      const ids = selectableAgentIds(agents);
      // Tier is the only carried setting without its own picker below.
      const carryRows = [['tier', 'Tier', d.carry.tier]].filter(([, , v]) => v);
      const fileNotes = [
        d.carryOmitted?.length ? `${d.carryOmitted.length} more artifact${d.carryOmitted.length === 1 ? '' : 's'} not carried: over the size/count limit.` : '',
        d.carrySkipped?.length ? `${d.carrySkipped.length} result, data or media file${d.carrySkipped.length === 1 ? '' : 's'} left out: only code and config are carried. Attach them again if every run needs them.` : '',
      ].filter(Boolean).join(' ');
      const { content, close } = this._rcpModal(`
        <h3>${edit ? `Edit recipe <span class="rcp-ver">v${d.version}</span>` : scratch ? 'New recipe' : '★ Save as recipe'}</h3>
        <p class="rcp-modal-sub">${edit ? 'Changing the brief, fields or settings saves a new version with a fresh score.'
          : scratch ? 'Write a brief once, leave blanks for what changes, and run it again with one click.'
          : 'Keep what worked, and choose the words that change from run to run.'}</p>
        <div class="rcp-form">
          <div class="rcp-step"><span class="rcp-num">1</span><b>Name it</b></div>
          <div class="rcp-row">
            <label class="rcp-field rcp-grow"><span>Name <b class="rcp-req-mark" aria-hidden="true">*</b></span><input id="rcp-name" class="rcp-in" maxlength="80" required aria-describedby="rcp-name-err" placeholder="e.g. Weekly competitor digest" value="${esc(d.name)}"><small class="rcp-ferr" id="rcp-name-err" role="alert"></small></label>
          </div>
          <div class="rcp-icons" role="radiogroup" aria-label="Icon">${ICONS.map((i) => `<button type="button" role="radio" aria-checked="${i === d.icon}" class="rcp-icon-pick${i === d.icon ? ' on' : ''}" data-icon="${i}" title="${i}"><i data-lucide="${i}"></i></button>`).join('')}</div>
          <label class="rcp-field"><span>What it's for <em>(one line)</em></span><input id="rcp-purpose" class="rcp-in" maxlength="160" placeholder="e.g. Monthly audit of the Gumroad catalog" value="${esc(d.purpose)}"></label>

          <div class="rcp-step"><span class="rcp-num">2</span><b>${scratch ? 'Write the brief, mark what changes' : 'Pick what changes each run'}</b></div>
          <p class="rcp-note">${scratch ? 'Tell the agent what to do and what done looks like. ' : ''}Select a word or phrase and press <b>Make field</b> (every copy becomes a blank you fill in at run time), or press <b>Add field</b> to drop a new blank at the cursor.</p>
          <label class="rcp-field"><span>Task title <em>(optional, defaults to the name)</em></span><input id="rcp-title" class="rcp-in" placeholder="e.g. Competitor digest: {{topic}}" value="${esc(d.title)}"></label>
          <label class="rcp-field"><span>Brief <b class="rcp-req-mark" aria-hidden="true">*</b></span><textarea id="rcp-brief" class="rcp-in rcp-brief" rows="9" spellcheck="false" required aria-describedby="rcp-brief-err" placeholder="What should the agent do? Include acceptance criteria and where the output goes.">${esc(d.brief)}</textarea><small class="rcp-ferr" id="rcp-brief-err" role="alert"></small></label>
          <div class="rcp-makefield"><button type="button" class="btn" id="rcp-mk" disabled><i data-lucide="text-cursor-input"></i>Make field</button><button type="button" class="btn" id="rcp-add-field"><i data-lucide="plus"></i>Add field</button><span class="rcp-muted" id="rcp-sel">Select text in the title or brief to make it a field.</span></div>
          <div id="rcp-fields" class="rcp-fields"></div>

          <div class="rcp-step"><span class="rcp-num">3</span><b>How it runs</b></div>
          <p class="rcp-note">Who runs it and how hard it thinks. The orchestrator picks the best persona for every run, so there is nothing to choose there.</p>
          ${runSetupHTML('rcp-e', ids, { agent: d.carry.agent || '', thinking: d.carry.thinking || '', goodAgent: scratch ? '' : d.carry.agent, autoLabel: 'Auto (router picks each run)' })}
          <div class="rcp-row rcp-row-wrap">
            <label class="rcp-field rcp-timebox"><span>Timebox <em>(minutes, optional)</em></span><input id="rcp-e-timebox" class="rcp-in" type="number" min="1" step="1" inputmode="numeric" placeholder="none" value="${d.carry.timeboxMin || ''}"></label>
          </div>
          <label class="rcp-switch" id="rcp-lock-row"><input type="checkbox" id="rcp-lock"${d.carry.agentMode === 'lock' ? ' checked' : ''}><span>Always use the selected agent (being phased out)<br><em>Off (recommended): Cowork picks the agent each run and prefers the selected one; an exact agent is one tap away on the Run sheet.</em></span></label>
          ${carryRows.length ? `<div class="rcp-carry">${carryRows.map(([k, l, v]) => `
            <label class="rcp-check"><input type="checkbox" data-keep="${k}" checked><span><b>${l}</b> <span class="rcp-muted">${esc(v)}</span></span></label>`).join('')}</div>` : ''}

          <div class="rcp-step"><span class="rcp-num">4</span><b>Acceptance checks</b></div>
          <p class="rcp-note">What a good result must have. The verifier checks every run against these. One check per line; leave empty for none.</p>
          <label class="rcp-field"><span>Done when</span><textarea id="rcp-acc" class="rcp-in rcp-acc" rows="${Math.min(8, Math.max(3, (d.carry.acceptance || []).length + 1))}" placeholder="e.g. A table of every product with price and status">${esc((d.carry.acceptance || []).join('\n'))}</textarea></label>

          <div class="rcp-step"><span class="rcp-num">5</span><b>Input files</b></div>
          <p class="rcp-note">Files every run gets in its inputs folder. Attach new ones, or × to remove one; a file with the same name replaces the saved one.${fileNotes ? ` <span class="rcp-muted">${esc(fileNotes)}</span>` : ''}</p>
          <div id="rcp-files"></div>
          <div class="rcp-err" id="rcp-err"></div>
          <div class="rcp-modal-actions"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn btn-primary" id="rcp-save">${edit ? 'Save changes' : scratch ? 'Create recipe' : '★ Save recipe'}</button></div>
        </div>`, true);
      const $ = (s) => content.querySelector(s);
      const files = fileList(content, '#rcp-files', d.carry.inputs || []);
      // "Always use" only means something with a specific agent selected.
      const syncLock = () => {
        const has = !!$('#rcp-e-agent').value;
        $('#rcp-lock').disabled = !has;
        if (!has) $('#rcp-lock').checked = false;
        $('#rcp-lock-row').classList.toggle('is-disabled', !has);
      };
      $('#rcp-e-agent').onchange = syncLock;
      syncLock();
      // Inline, per-field validation (cleared as soon as the user types).
      const fieldErr = (id, msg) => {
        const el = $(`#${id}`), out = $(`#${id}-err`);
        if (out) out.textContent = msg || '';
        el.setAttribute('aria-invalid', msg ? 'true' : 'false');
        if (msg) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.focus({ preventScroll: true }); }
      };
      for (const id of ['rcp-name', 'rcp-brief']) $(`#${id}`).addEventListener('input', () => fieldErr(id, ''));
      if (scratch) setTimeout(() => $('#rcp-name').focus(), 0);
      let lastFocus = $('#rcp-brief');
      const drawFields = () => {
        $('#rcp-fields').innerHTML = d.fields.length ? d.fields.map((f, i) => `
          <div class="rcp-fieldrow" data-i="${i}">
            <code class="rcp-key">{{${esc(f.key)}}}</code>
            <input class="rcp-in" data-f="label" value="${esc(f.label)}" aria-label="Label">
            <select class="rcp-in" data-f="type" aria-label="Type">${TYPES.map(([v, l]) => `<option value="${v}"${v === f.type ? ' selected' : ''}>${l}</option>`).join('')}</select>
            <input class="rcp-in" data-f="default" value="${esc(f.default || '')}" placeholder="Default" aria-label="Default">
            ${f.type === 'choice' ? `<input class="rcp-in rcp-opts" data-f="options" value="${esc((f.options || []).join(', '))}" placeholder="Options, comma separated" aria-label="Options">` : ''}
            <label class="rcp-req"><input type="checkbox" data-f="required"${f.required !== false ? ' checked' : ''}>Required</label>
            <button type="button" class="btn-icon rcp-rm" data-rm="${i}" title="Remove field (puts the default text back)"><i data-lucide="x"></i></button>
          </div>`).join('') : '';
        createIcons();
      };
      drawFields();
      content.querySelectorAll('.rcp-icon-pick').forEach((b) => (b.onclick = () => {
        d.icon = b.dataset.icon;
        content.querySelectorAll('.rcp-icon-pick').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', String(x === b)); });
      }));
      const selText = () => {
        const el = lastFocus;
        return el ? el.value.slice(el.selectionStart, el.selectionEnd).trim() : '';
      };
      const onSel = () => {
        const s = selText();
        $('#rcp-mk').disabled = !s || /[{}]/.test(s);
        $('#rcp-sel').textContent = s ? `“${s.length > 40 ? s.slice(0, 40) + '…' : s}”` : 'Select text in the title or brief to make it a field.';
      };
      for (const el of [$('#rcp-brief'), $('#rcp-title')]) {
        el.addEventListener('focus', () => (lastFocus = el));
        ['select', 'keyup', 'mouseup'].forEach((ev) => el.addEventListener(ev, onSel));
      }
      $('#rcp-mk').onmousedown = (e) => e.preventDefault();  // keep the textarea selection
      $('#rcp-mk').onclick = () => {
        const s = selText();
        if (!s) return;
        const key = keyFrom(s.split(/\s+/).slice(0, 3).join(' '), d.fields.map((f) => f.key));
        const ph = `{{${key}}}`;
        $('#rcp-brief').value = $('#rcp-brief').value.split(s).join(ph);
        $('#rcp-title').value = $('#rcp-title').value.split(s).join(ph);
        d.fields.push({ key, label: labelFrom(key), type: s.length > 80 ? 'longtext' : /^\d+(\.\d+)?$/.test(s) ? 'number' : 'text', default: s, required: true });
        drawFields(); onSel();
      };
      // Add field: a fresh blank at the cursor (or the end of the brief), for
      // recipes written from scratch where there is no example text to select.
      $('#rcp-add-field').onmousedown = (e) => e.preventDefault();
      $('#rcp-add-field').onclick = () => {
        const taken = d.fields.map((f) => f.key);
        let n = 1;
        while (taken.includes(`field_${n}`)) n++;
        const key = `field_${n}`, ph = `{{${key}}}`;
        const el = lastFocus || $('#rcp-brief');
        const a = el.selectionStart ?? el.value.length, b = el.selectionEnd ?? a;
        el.value = el.value.slice(0, a) + ph + el.value.slice(b);
        el.focus();
        el.setSelectionRange(a + ph.length, a + ph.length);
        d.fields.push({ key, label: `Field ${n}`, type: 'text', required: true });
        drawFields();
        const row = $(`#rcp-fields [data-i="${d.fields.length - 1}"] [data-f="label"]`);
        if (row) { row.focus(); row.select(); }
        fieldErr('rcp-brief', '');
      };
      $('#rcp-fields').addEventListener('input', (e) => {
        const row = e.target.closest('[data-i]'), f = d.fields[row?.dataset.i], k = e.target.dataset.f;
        if (!f || !k) return;
        if (k === 'required') f.required = e.target.checked;
        else if (k === 'options') f.options = e.target.value.split(',').map((x) => x.trim()).filter(Boolean);
        else f[k] = e.target.value;
        if (k === 'type') { if (f.type === 'choice' && !f.options?.length) f.options = f.default ? [f.default] : []; drawFields(); }
      });
      $('#rcp-fields').addEventListener('click', (e) => {
        const rm = e.target.closest('[data-rm]');
        if (!rm) return;
        const [f] = d.fields.splice(Number(rm.dataset.rm), 1);
        const re = new RegExp(`\\{\\{\\s*${f.key}\\s*\\}\\}`, 'g');
        $('#rcp-brief').value = $('#rcp-brief').value.replace(re, f.default || f.label);
        $('#rcp-title').value = $('#rcp-title').value.replace(re, f.default || f.label);
        drawFields();
      });
      $('#rcp-save').onclick = async () => {
        const kept = (k) => content.querySelector(`[data-keep="${k}"]`)?.checked;
        const c = d.carry;
        const name = $('#rcp-name').value.trim(), brief = $('#rcp-brief').value;
        if (!name) return fieldErr('rcp-name', 'Give the recipe a name.');
        if (!brief.trim()) return fieldErr('rcp-brief', 'Write the brief: what should the agent do?');
        const agent = $('#rcp-e-agent').value;
        const timebox = Number($('#rcp-e-timebox').value);
        const body = {
          ...d, name, purpose: $('#rcp-purpose').value.trim(),
          title: $('#rcp-title').value.trim() || name, brief,
          carry: {
            // No persona/division: the orchestrator picks the persona per run.
            agent: agent || undefined, agentMode: agent && $('#rcp-lock').checked ? 'lock' : 'suggest',
            thinking: $('#rcp-e-thinking').value || undefined,
            tier: kept('tier') ? c.tier : undefined,
            acceptance: $('#rcp-acc').value.split('\n').map((x) => x.trim().replace(/^[-*•]\s+/, '')).filter(Boolean),
            timeboxMin: Number.isFinite(timebox) && timebox > 0 ? Math.round(timebox) : undefined, priority: c.priority, tags: c.tags,
            inputs: files.kept(),
          },
        };
        const btn = $('#rcp-save');
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        btn.textContent = edit ? 'Saving…' : 'Creating…';
        try {
          if (files.files.length) {
            btn.textContent = 'Uploading files…';
            body.addInputs = await this.uploadInputFiles(files.files);
          }
          const saved = edit ? await this.api.put(`/recipes/${encodeURIComponent(d.id)}`, body) : await this.api.post('/recipes', body);
          close();
          this.toast(edit ? 'recipe saved' : 'recipe created', edit ? `${saved.name} is ${saved.version === d.version ? 'saved' : `now v${saved.version}`}.` : `${saved.name} is in Recipes, ready to run.`);
          if (this.currentView === 'recipes') this.renderRecipes();
          else if (this.currentView === 'tasks') this.renderInbox();
        } catch (err) {
          $('#rcp-err').textContent = err.message; btn.disabled = false; btn.removeAttribute('aria-busy');
          btn.textContent = edit ? 'Save changes' : scratch ? 'Create recipe' : '★ Save recipe';
        }
      };
    },

    // ── Task-card hooks (rendered by app.js renderInbox) ─────────────────
    recipeTaskCardHTML(t, failed) {
      const rc = t.context?.recipe;
      const finished = t.status === 'done' || t.status === 'rejected';
      const parts = [];
      if (rc?.id) {
        parts.push(`<a class="rcp-chip" href="#recipes/${esc(rc.id)}" title="Made from a recipe"><i data-lucide="chef-hat"></i>${esc(rc.name || 'recipe')} v${esc(String(rc.version || 1))}</a>`);
        if (finished) {
          const g = t.context?.rating?.good;
          parts.push(`<span class="rcp-rate" role="group" aria-label="Rate this run">
            <button class="rcp-thumb${g === true ? ' on' : ''}" data-rate-task="${esc(t.id)}" data-good="1" title="Good result" aria-pressed="${g === true}">👍</button>
            <button class="rcp-thumb${g === false ? ' on bad' : ''}" data-rate-task="${esc(t.id)}" data-good="0" title="Bad result — say what went wrong; it is passed on as a pitfall next run" aria-pressed="${g === false}">👎</button></span>`);
        }
      }
      if (t.status === 'done' && !failed) {
        parts.push(`<button class="btn rcp-save-btn" data-save-recipe="${esc(t.id)}" title="Save this run as a reusable recipe">★ Save as recipe</button>`);
      }
      return parts.length ? `<div class="rcp-cardbar">${parts.join('')}</div>` : '';
    },

    bindRecipeTaskCards(root) {
      root.querySelectorAll('[data-save-recipe]').forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation(); this.saveTaskAsRecipe(b.dataset.saveRecipe);
      }));
      root.querySelectorAll('[data-rate-task]').forEach((b) => b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const good = b.dataset.good === '1';
        const body = b.getAttribute('aria-pressed') === 'true' ? { good: null } : { good };
        if (body.good === false) {
          const note = prompt('What went wrong? (optional — it is shown to the next run as a known pitfall)');
          if (note === null) return;
          if (note.trim()) body.note = note.trim();
        }
        try { await this.api.post(`/inbox/${encodeURIComponent(b.dataset.rateTask)}/rating`, body); this.renderInbox(); }
        catch (err) { this.toast('error', err.message); }
      }));
    },
  });
})();
