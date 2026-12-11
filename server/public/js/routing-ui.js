/*
 * Cowork v2.0 routing UI (V2-UI-UX-RECOMMENDATIONS R1–R3, R9, R10).
 * Plain browser globals, no build step: loaded before app.js and used by every view.
 *
 *   CoworkRouting.status()                    → cached GET /api/orchestration/status
 *   CoworkRouting.sectionHTML(task, attempts)  → the task-card "Routing" section (R1)
 *   CoworkRouting.controlHTML(prefix, opts)    → the shared Auto-first routing control (R2)
 *   CoworkRouting.bindControl(root, prefix)    → wire its "Change ▸" / exact-agent toggles
 *   CoworkRouting.readControl(root, prefix)    → { agent, requirements?, continuedFromAgent? }
 *   CoworkRouting.applyToContext(ctx, sel)     → merge a readControl() result into a task context
 *
 * Copy rules: say "agent", "Auto", "trial", "quality bar"; never "chain", "affinity", "rung".
 */
(function () {
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  /** Registry role id → plain label (server/config/capabilities.json roles). */
  const ROLE_LABELS = {
    feature: 'Feature work', 'bug-fix': 'Bug fix', 'perf-issue': 'Performance issue', research: 'Research',
    prose: 'Writing', hardest: 'Hardest tasks', mechanical: 'Mechanical work', orchestrator: 'Orchestration',
    'goal-achiever': 'Goal step', 'goal-judger': 'Goal review', 'goal-attention': 'Goal check-in',
    'spec-judge': 'Spec review', router: 'Routing', sharpener: 'Brief sharpening', generalist: 'General work',
    video: 'Video', 'eval-harness': 'Evaluation',
  };
  const roleLabel = (r) => ROLE_LABELS[r] || (r ? String(r).replace(/[-_]/g, ' ').replace(/^./, c => c.toUpperCase()) : '');
  const SOURCE_LABELS = { router: 'router', keyword: 'keyword match', internal: 'Cowork', 'migrated-pin': 'your earlier agent pick', template: 'template' };
  const FAMILIES = [['', 'No preference'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['openai', 'GPT'], ['qwen', 'qwen']];

  /** Short agent label: "local-agy-gemini-4-hydrogen" → "gemini-4-hydrogen (agy)". */
  function agentShort(id) {
    const m = /^(local|remote)-(cc|agy|codex|dsh|hermes|script|ollama)-(.+)$/.exec(String(id || ''));
    if (!m) return String(id || '');
    const exec = { cc: 'claude' }[m[2]] || m[2];
    return `${m[3]} (${exec})`;
  }

  // ── status (R3.1) ──────────────────────────────────────────────────────────
  let statusCache = null, statusAt = 0, statusP = null;
  async function status(force = false) {
    if (!force && statusCache && Date.now() - statusAt < 60_000) return statusCache;
    if (statusP) return statusP;
    statusP = (async () => {
      try { statusCache = await window.api.get('/orchestration/status'); statusAt = Date.now(); }
      catch { statusCache = statusCache || null; }
      finally { statusP = null; }
      return statusCache;
    })();
    return statusP;
  }
  const cachedStatus = () => statusCache;

  // ── R1: task-card Routing section ────────────────────────────────────────
  /**
   * @param task      the task (context.route / requirements / legacyPin / agent)
   * @param attempts  [{agent, reason, ok, final}] — agents actually tried (failedAgents + the one that ran)
   */
  function sectionHTML(task, attempts = []) {
    const c = (task && task.context) || {};
    const route = c.route && Array.isArray(c.route.chain) ? c.route : null;
    const req = c.requirements && typeof c.requirements === 'object' ? c.requirements : null;
    const honoredPin = typeof c.agent === 'string' && c.agent.trim() && c.agentAuto !== true ? c.agent : '';
    const legacyPin = typeof c.legacyPin === 'string' ? c.legacyPin : (req && req.source === 'migrated-pin' ? (req.affinity?.continueFromAgent || '') : '');
    const failover = attempts.length > 1 || (attempts.length === 1 && !attempts[0].ok);
    if (!route && !req && !honoredPin && !legacyPin && !failover) return '';

    const tried = new Map(attempts.map(a => [a.agent, a]));
    const planned = route ? route.chain : [];
    // One list: planned order (greyed when never tried) + anything tried outside the plan.
    const rows = planned.map(id => ({ agent: id, ...(tried.get(id) || { untried: true }) }));
    for (const a of attempts) if (!planned.includes(a.agent)) rows.push(a);

    const badges = [];
    badges.push(route ? '<span class="dsh-tag is-business" title="Cowork picked the agent">🤖 Auto · v2</span>'
      : honoredPin ? '<span class="dsh-tag is-warn" title="An exact agent was chosen, so automatic routing was skipped">📌 Pinned</span>'
        : '<span class="dsh-tag">Legacy routing</span>');
    if (route?.explored) badges.push('<span class="dsh-tag is-business" title="About 1 in 20 tasks lets a less-proven agent go first, so Cowork keeps learning. Never used for reviews or the hardest tasks.">🧪 Trial</span>');
    if (route?.belowBar) badges.push('<span class="dsh-tag is-warn" title="No agent met the quality bar for this kind of work">⚠ Below bar</span>');
    if (legacyPin) badges.push('<span class="dsh-tag" title="Your exact-agent pick was kept as a preference">📌→ preference</span>');

    const meta = [];
    if (req?.role) meta.push(`Role: <b>${escH(roleLabel(req.role))}</b>`);
    if (req?.budget) meta.push(`Budget: ${escH(req.budget)}`);
    if (req?.source) meta.push(`Picked by: ${escH(SOURCE_LABELS[req.source] || req.source)}`);
    const local = (req?.constraints || []).some(k => k.kind === 'location' && k.value === 'local');
    if (local) meta.push('Must run on this machine');
    if (req?.affinity?.preferFamily) meta.push(`Prefers ${escH(req.affinity.preferFamily)}`);
    if (route?.registryVersion) meta.push(`<span style="color:var(--dsw-label-caption)">registry ${escH(route.registryVersion)}</span>`);

    const notes = [];
    if (honoredPin) notes.push(`Pinned to <b>${escH(agentShort(honoredPin))}</b> (Auto skipped).`);
    if (legacyPin) notes.push(`You asked for <b>${escH(agentShort(legacyPin))}</b>; Cowork kept it as a preference.`);
    if (route?.explored) notes.push('This task was one of the ~5% trial runs that give a less-proven agent a chance, so the first agent is not the top scorer.');
    if (route?.belowBar) notes.push('No agent met the quality bar for this kind of work. The closest ones were used.');

    const settled = ['done', 'failed', 'cancelled'].includes(task?.status);
    const rowHTML = rows.map((r, i) => {
      const cls = r.untried ? '' : r.ok ? ' is-success' : r.final ? ' is-business' : ' is-error';
      const mark = r.untried ? '○' : r.ok ? '✓' : r.final ? '●' : '✗';
      const trial = route?.explored && i === 0 && planned[0] === r.agent ? ' 🧪' : '';
      return `<div class="routing-rung${r.untried ? ' is-untried' : ''}" style="display:flex;align-items:center;gap:8px;font-size:12.5px${r.untried ? ';opacity:.55' : ''}">
          <span style="width:14px;text-align:right;color:var(--dsw-label-caption);font-variant-numeric:tabular-nums">${i + 1}</span>
          <span class="dsh-tag${cls}" title="${escH(r.agent)}">${mark} ${escH(agentShort(r.agent))}${trial}</span>
          ${r.untried ? `<span style="color:var(--dsw-label-caption)">${settled ? 'not needed' : 'next if needed'}</span>` : r.reason ? `<span style="color:var(--dsw-label-tertiary)">${escH(r.reason)}</span>` : ''}
        </div>`;
    }).join('');

    const reasons = Array.isArray(route?.reasons) ? route.reasons : [];
    const quiet = !route?.explored && !route?.belowBar && !failover && !legacyPin;
    const head = route ? `Auto → ${escH(agentShort(rows.find(r => !r.untried)?.agent || planned[0] || ''))}${req?.role ? ` · ${escH(roleLabel(req.role))}` : ''}` : '';
    return `<div class="dsh-section routing-section" data-routing-section>
      <div class="dsh-section-label">Routing <span style="margin-left:auto;display:inline-flex;gap:4px">${badges.join('')}</span></div>
      <details class="routing-details"${quiet ? '' : ' open'}>
        <summary style="cursor:pointer;font-size:12.5px;color:var(--dsw-label-secondary)">${head || (honoredPin ? `Pinned → ${escH(agentShort(honoredPin))}` : 'Agents tried')}</summary>
        ${meta.length ? `<div class="routing-meta" style="font-size:12px;color:var(--dsw-label-tertiary);margin:6px 0">${meta.join(' · ')}</div>` : ''}
        ${notes.map(n => `<div class="routing-note" style="font-size:12.5px;margin:4px 0">${n}</div>`).join('')}
        ${rows.length ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:6px">${rowHTML}</div>` : ''}
        ${reasons.length ? `<details class="routing-reasons" style="margin-top:6px"><summary style="cursor:pointer;font-size:12px;color:var(--dsw-label-tertiary)">Show scores</summary>
          <ul style="margin:4px 0 0;padding-left:18px;font-size:12px;font-family:var(--dsw-font-mono,monospace)">${reasons.map(r => `<li>${escH(r)}</li>`).join('')}</ul></details>` : ''}
      </details>
    </div>`;
  }

  // ── R3: phase-out cue for exact-agent picks ───────────────────────────────
  function deprecationBannerHTML(st) {
    if (!st || st.mode !== 'on') return '';
    if (st.pinPolicy === 'convert') {
      const when = st.sunset ? new Date(st.sunset).toLocaleDateString() : 'soon';
      return `<div class="dsh-callout is-warn routing-pin-banner" style="font-size:12.5px">Picking an exact agent stops working on <b>${escH(when)}</b>. Cowork keeps your choice as a preference until then.</div>`;
    }
    return '';
  }

  window.addEventListener('cowork:pin-deprecated', (e) => {
    const sunset = e.detail?.sunset ? new Date(e.detail.sunset).toLocaleDateString() : '';
    try { window.app?.toast?.('exact agent is being phased out', `Cowork kept your agent pick as a preference${sunset ? `; exact picks stop working on ${sunset}` : ''}.`); } catch { /* ignore */ }
  });

  // ── R2: shared Auto-first routing control (all seven agent pickers) ─────────
  const CONTINUE = '@continue';
  /**
   * @param id    select id (kept identical to each picker's old id)
   * @param opts  { agents: string[], selected?: string, continueFrom?: string, labelFor?: (id)=>string,
   *               attrs?: string, compact?: boolean }
   * Values: '' = Auto · '@continue' = Auto preferring continueFrom · '<agent id>' = exact (legacy).
   */
  function controlHTML(id, opts = {}) {
    const st = cachedStatus();
    const rejecting = st?.pinPolicy === 'reject';
    const agents = (opts.agents || []).filter(Boolean);
    const cont = opts.continueFrom || '';
    let sel = opts.selected || '';
    if (sel && cont && sel === cont) sel = CONTINUE;           // re-run/continue: prefer, don't pin
    if (rejecting && sel && sel !== CONTINUE) sel = '';
    const lab = opts.labelFor || ((a) => a);
    const o = (v, t, extra = '') => `<option value="${escH(v)}"${v === sel ? ' selected' : ''}${extra}>${escH(t)}</option>`;
    const exact = agents.map(a => o(a, lab(a), rejecting ? ' disabled' : '')).join('');
    const html = `<select id="${escH(id)}" data-routing-control ${opts.attrs || ''}>
        ${o('', '🤖 Auto — Cowork picks the best available agent')}
        ${cont ? o(CONTINUE, `🤖 Auto · prefer the last agent (${agentShort(cont)})`) : ''}
        ${agents.length ? `<optgroup label="${rejecting ? 'Exact agent — no longer supported' : 'Exact agent (being phased out)'}">${exact}</optgroup>` : ''}
      </select>`;
    if (opts.compact) return html;
    return `${html}
      <details class="routing-adv" data-routing-adv="${escH(id)}" style="margin:6px 0 10px;font-size:12.5px">
        <summary style="cursor:pointer;color:var(--text-muted,#888)">Advanced: preferences</summary>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px">
          <label style="display:inline-flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0"><input type="checkbox" id="${escH(id)}-local"> Must run on this machine</label>
          <label style="display:inline-flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0">Prefer
            <select id="${escH(id)}-family">${FAMILIES.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></label>
          <label style="display:inline-flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0">Avoid
            <select id="${escH(id)}-avoid"><option value="">nobody</option>${agents.map(a => `<option value="${escH(a)}">${escH(lab(a))}</option>`).join('')}</select></label>
        </div>
      </details>
      <div data-routing-banner="${escH(id)}">${deprecationBannerHTML(st)}</div>`;
  }

  /** → { agent?: string, continuedFromAgent?: string, prefer?: {local?, family?, avoid?[]} } */
  function readControl(root, id) {
    const q = (sfx) => root.querySelector(`#${CSS.escape(id + sfx)}`);
    const v = q('')?.value || '';
    const out = {};
    if (v === CONTINUE) {
      const opt = q('')?.selectedOptions?.[0];
      const m = /\(([^)]+)\)\s*$/.exec(opt?.textContent || '');
      out.continuedFromAgent = q('')?.dataset.continueFrom || (m ? m[1] : '');
    } else if (v) out.agent = v;
    const prefer = {};
    if (q('-local')?.checked) prefer.local = true;
    if (q('-family')?.value) prefer.family = q('-family').value;
    if (q('-avoid')?.value) prefer.avoid = [q('-avoid').value];
    if (Object.keys(prefer).length) out.prefer = prefer;
    return out;
  }

  /** After controlHTML is in the DOM: remember the real continue-from id + refresh the banner. */
  function bindControl(root, id, continueFrom) {
    const sel = root.querySelector(`#${CSS.escape(id)}`);
    if (sel && continueFrom) sel.dataset.continueFrom = continueFrom;
    status().then(st => {
      const b = root.querySelector(`[data-routing-banner="${CSS.escape(id)}"]`);
      if (b) b.innerHTML = deprecationBannerHTML(st);
      if (st?.pinPolicy === 'reject' && sel) sel.querySelectorAll('optgroup option').forEach(o => { o.disabled = true; });
    }).catch(() => {});
  }

  /**
   * Upgrade an EXISTING agent <select> (each picker keeps its id, style and agent labels) into
   * the shared Auto-first control: Auto first, optional "prefer the last agent", exact agents in a
   * "being phased out" group, then the Advanced preferences + phase-out banner.
   */
  function upgradeSelect(root, id, opts = {}) {
    const sel = root && root.querySelector(`#${CSS.escape(id)}`);
    if (!sel || sel.dataset.routingControl) return sel;
    const list = [...sel.options].filter(o => o.value && o.value !== CONTINUE).map(o => ({ v: o.value, t: o.textContent }));
    const html = controlHTML(id, {
      agents: list.map(a => a.v), labelFor: (a) => (list.find(x => x.v === a) || {}).t || a,
      selected: opts.selected !== undefined ? opts.selected : sel.value, continueFrom: opts.continueFrom || '', compact: !!opts.compact,
    });
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const nsel = tmp.querySelector('select');
    sel.innerHTML = nsel.innerHTML;
    const pick = nsel.querySelector('option[selected]');
    sel.value = pick ? pick.value : '';
    sel.dataset.routingControl = '1';
    nsel.remove();
    let anchor = sel;
    for (const n of [...tmp.children]) { anchor.insertAdjacentElement('afterend', n); anchor = n; }
    bindControl(root, id, opts.continueFrom);
    return sel;
  }

  /** Merge a readControl() result into a task context (or a rerun/continue body). */
  function applyToContext(ctx, r) {
    delete ctx.agent;
    if (r.agent) ctx.agent = r.agent;
    if (r.continuedFromAgent) ctx.continuedFromAgent = r.continuedFromAgent;
    if (r.prefer) ctx.prefer = r.prefer;
    return ctx;
  }

  /** Plain-language toast tail for a routing choice. */
  function routeNote(r) {
    if (r.agent) return `pinned to ${agentShort(r.agent)}`;
    const bits = [];
    if (r.prefer?.local) bits.push('must run locally');
    if (r.continuedFromAgent) bits.push(`prefers ${agentShort(r.continuedFromAgent)}`);
    if (r.prefer?.family) bits.push(`prefers ${r.prefer.family}`);
    if (r.prefer?.avoid?.length) bits.push(`avoids ${r.prefer.avoid.map(agentShort).join(', ')}`);
    return `Cowork will pick the agent${bits.length ? ` (${bits.join(', ')})` : ''}`;
  }

  /** Goals (R6): ids in comma-separated agent lists that are not enabled agents. Also fills
   *  the shared <datalist id="gv-agent-ids"> so the inputs offer real ids. */
  async function unknownAgents(texts) {
    const ids = texts.flatMap(t => String(t || '').split(/[,\s]+/)).map(x => x.trim()).filter(Boolean);
    let agents = {};
    try { agents = (await window.api.get('/agents')) || {}; } catch { return []; }
    const ok = new Set(Object.keys(agents).filter(id => !agents[id]?.disabled));
    return [...new Set(ids.filter(id => !ok.has(id)))];
  }

  /** Mirror of server validateAutoRoute (src/api/orchestration.ts) for instant feedback. */
  function validateAutoRoute(ar) {
    if (ar === undefined || ar === null) return [];
    if (typeof ar !== 'object' || Array.isArray(ar)) return ['Routing settings must be an object'];
    const e = [];
    if (ar.mode !== undefined && !['off', 'shadow', 'on'].includes(ar.mode)) e.push(`Automatic routing must be off, shadow or on (got ${JSON.stringify(ar.mode)})`);
    if (ar.legacyPins !== undefined && !['honor', 'convert', 'reject'].includes(ar.legacyPins)) e.push(`Exact-agent picks must be honor, convert or reject (got ${JSON.stringify(ar.legacyPins)})`);
    if (ar.p2ShippedAt !== undefined && ar.p2ShippedAt !== null && ar.p2ShippedAt !== '' && !(typeof ar.p2ShippedAt === 'string' && Number.isFinite(Date.parse(ar.p2ShippedAt)))) e.push('Phase-out start must be a date');
    if (ar.deprecationDays !== undefined && !(Number.isInteger(ar.deprecationDays) && ar.deprecationDays >= 0 && ar.deprecationDays <= 365)) e.push('Days until block must be a whole number 0-365');
    if (ar.explorePct !== undefined && !(typeof ar.explorePct === 'number' && ar.explorePct >= 0 && ar.explorePct <= 5)) e.push('Trial share must be 0-5%');
    if (ar.personaScope !== undefined && !['all', 'roster-models'].includes(ar.personaScope)) e.push('Personas must be all or roster-models');
    return e;
  }

  try { setTimeout(() => status().catch(() => {}), 0); } catch { /* prefetch only */ }

  // Views that re-render whole panes (workspaces) mark their agent <select> with
  // data-routing-auto; upgrade those whenever they appear.
  let dlFilled = false;
  function fillAgentDatalist() {
    if (dlFilled || !document.querySelector('[data-agent-list]')) return;
    dlFilled = true;
    window.api.get('/agents').then((agents) => {
      let dl = document.getElementById('gv-agent-ids');
      if (!dl) { dl = document.createElement('datalist'); dl.id = 'gv-agent-ids'; document.body.appendChild(dl); }
      dl.innerHTML = Object.keys(agents || {}).filter(id => !agents[id]?.disabled).map(id => `<option value="${escH(id)}">`).join('');
    }).catch(() => { dlFilled = false; });
  }
  function autoUpgrade(node) {
    fillAgentDatalist();
    const list = node.matches?.('select[data-routing-auto]') ? [node] : [...(node.querySelectorAll?.('select[data-routing-auto]:not([data-routing-control])') || [])];
    for (const sel of list) {
      if (!sel.id || sel.dataset.routingControl) continue;
      upgradeSelect(sel.parentElement, sel.id, { continueFrom: sel.dataset.continueFrom || '', compact: sel.dataset.routingAuto === 'compact' });
    }
  }
  try {
    new MutationObserver((muts) => { for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) autoUpgrade(n); })
      .observe(document.documentElement, { childList: true, subtree: true });
  } catch { /* non-browser */ }

  /** R9: "Likely: A → B (role · estimate)" under an Auto control. Read-only POST /api/route/preview,
   *  debounced on title/description edits and on control changes. Hidden when an exact agent is picked. */
  function attachPreview(root, id, sel = {}) {
    const ctl = root.querySelector(`#${CSS.escape(id)}`);
    if (!ctl || ctl.dataset.routingPreview) return;
    ctl.dataset.routingPreview = '1';
    const line = document.createElement('div');
    line.setAttribute('data-routing-preview', id);
    line.style.cssText = 'font-size:12.5px;color:var(--text-muted,#888);margin:2px 0 8px';
    const anchor = root.querySelector(`[data-routing-banner="${CSS.escape(id)}"]`) || root.querySelector(`[data-routing-adv="${CSS.escape(id)}"]`) || ctl;
    anchor.insertAdjacentElement('afterend', line);
    let timer = 0, seq = 0;
    const run = async () => {
      const mine = ++seq;
      const r = readControl(root, id);
      if (r.agent) { line.textContent = `📌 Exact agent — Cowork's planner is skipped for this task.`; return; }
      const title = sel.title ? root.querySelector(sel.title)?.value || '' : '';
      const description = sel.description ? root.querySelector(sel.description)?.value || '' : '';
      if (!title.trim() && !description.trim()) { line.textContent = ''; return; }
      const context = {};
      if (r.prefer) context.prefer = r.prefer;
      if (r.continuedFromAgent) context.continuedFromAgent = r.continuedFromAgent;
      try {
        const p = await window.api.post('/route/preview', { title, description, context });
        if (mine !== seq) return;
        if (!p?.chain?.length) { line.textContent = '⚠ No agent currently qualifies — Cowork will fall back to the default agents.'; return; }
        const names = p.chain.slice(0, 2).map(agentShort).join(' → ');
        const bits = [roleLabel(p.role) + (p.roleSource === 'keyword' ? ' (guessed from the text)' : ''), p.budget ? `${p.budget} budget` : ''].filter(Boolean).join(', ');
        line.textContent = `Likely: ${names} · ${bits} · estimate${p.belowBar ? ' · ⚠ below the quality bar' : ''}`;
        line.title = (p.reasons || []).join('\n');
      } catch { if (mine === seq) line.textContent = ''; }
    };
    const kick = () => { clearTimeout(timer); timer = setTimeout(run, 450); };
    for (const q of [sel.title, sel.description]) if (q) root.querySelector(q)?.addEventListener('input', kick);
    root.addEventListener('change', (e) => { if (e.target?.id?.startsWith(id)) kick(); });
    kick();
  }

  window.CoworkRouting = { attachPreview, status, cachedStatus, sectionHTML, deprecationBannerHTML, validateAutoRoute,
    controlHTML, readControl, bindControl, applyToContext, routeNote, upgradeSelect, unknownAgents, CONTINUE, roleLabel, agentShort, ROLE_LABELS, FAMILIES, escH };
})();
