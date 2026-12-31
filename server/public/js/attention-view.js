/**
 * Attention Hub — dashboard side (ADR attention-hub §7).
 *
 * The server decides every state (core/attention.ts); this file only renders
 * `state`, `line` and `unseen`. It owns:
 *   - attnGlyph(): one glyph + colour + aria-label per state (never colour alone)
 *   - the Inbox panel (top of the Tasks list): needs-you first, then failed,
 *     done-with-concerns and new results; capped groups; j/k/Enter/u/e/?.
 *     A task row opens in the Tasks detail pane in place (no page switch), the
 *     session ones too; only goal rows go to the Goals page.
 *   - the nav badge (on Tasks, where the Inbox is) + "(n) Cowork" tab title
 *   - "seen" marking ONLY when the result is on screen, the tab visible and the
 *     window focused (Orca's useReadOnScreenAttention) — in an open Projects
 *     session or in the Tasks detail pane
 * Loaded after app.js; extends App.prototype.
 */
(() => {
  const enc = encodeURIComponent;

  // Mirrors ATTENTION_META; replaced by GET /api/attention/meta at startup so the
  // server stays the source of truth (this copy only covers the first paint).
  const FALLBACK = {
    states: ['needs-you', 'failed', 'concerns', 'working', 'waiting', 'queued', 'scheduled', 'paused', 'done'],
    rank: { 'needs-you': 0, failed: 1, concerns: 2, working: 3, waiting: 4, queued: 5, scheduled: 6, paused: 7, done: 8 },
    meta: {
      'needs-you': { label: 'Needs you', icon: 'circle-question-mark', tone: 'attn' },
      failed: { label: 'Failed', icon: 'circle-x', tone: 'error' },
      concerns: { label: 'Done with concerns', icon: 'triangle-alert', tone: 'warn' },
      working: { label: 'Working', icon: 'loader', tone: 'busy' },
      waiting: { label: 'Waiting', icon: 'hourglass', tone: 'quiet' },
      queued: { label: 'Queued', icon: 'circle-dashed', tone: 'quiet' },
      scheduled: { label: 'Scheduled', icon: 'calendar-clock', tone: 'sched' },
      paused: { label: 'Paused', icon: 'circle-pause', tone: 'quiet' },
      done: { label: 'Done', icon: 'circle-check', tone: 'ok' },
    },
  };
  let META = FALLBACK;
  const warned = new Set();

  /** Groups of the panel, in order. `fold: false` = never collapsed (questions always show). */
  const GROUPS = [
    { key: 'needs-you', title: 'Needs you', fold: false },
    { key: 'failed', title: 'Failed', fold: true },
    { key: 'concerns', title: 'Done with concerns', fold: true },
    { key: 'done', title: 'New results', fold: true },
  ];
  const FOLD_AT = 5;
  const PANEL_PREFS_KEY = 'cowork-attn-panel';

  function metaFor(state) {
    const m = META.meta[state];
    if (!m && !warned.has(state)) {
      warned.add(state);
      // Server/UI skew after a partial deploy shows up here instead of as a blank dot.
      console.warn(`attention: unknown state "${state}" — dashboard and server are out of sync`);
    }
    return m || { label: String(state || 'Unknown'), icon: 'circle', tone: 'quiet' };
  }

  /** The one state glyph. `seen` done results render quiet; working pulses. */
  function attnGlyph(state, opts = {}) {
    const m = metaFor(state);
    const quiet = state === 'done' && opts.unseen === false;
    const label = opts.label || (quiet ? 'Done' : m.label);
    return `<span class="attn-glyph" data-attn="${esc(state)}" data-tone="${esc(quiet ? 'quiet' : m.tone)}" role="img" aria-label="${esc(label)}" title="${esc(opts.title || label)}"><i data-lucide="${esc(quiet ? 'check' : m.icon)}"></i></span>`;
  }
  /**
   * Is enough of a result on screen to count as seen? Half of it, or half of the
   * visible pane when the result is taller than the pane, so a long report scrolled
   * into view counts (a plain intersectionRatio >= 0.5 never fires for those).
   * Rects are {top, bottom}; `pane` is the scroll container clipped to the viewport.
   */
  function attnVisibleEnough(el, pane) {
    const elH = el.bottom - el.top;
    const paneH = pane.bottom - pane.top;
    if (elH <= 0 || paneH <= 0) return false;
    const shown = Math.min(el.bottom, pane.bottom) - Math.max(el.top, pane.top);
    return shown > 0 && shown >= 0.5 * Math.min(elH, paneH);
  }
  window.attnVisibleEnough = attnVisibleEnough;
  window.attnGlyph = attnGlyph;
  window.attnLabel = (state) => metaFor(state).label;
  window.attnRank = (state) => (META.rank[state] ?? 99);

  Object.assign(App.prototype, {
    async _attnInit() {
      try {
        const m = await this.api.get('/attention/meta');
        if (m && m.meta && m.rank) META = m;
      } catch { /* keep the fallback */ }
      this._attnBaseTitle = document.title;
      await this._attnRefresh();
      // Re-check what is on screen when the person comes back to the tab.
      const recheck = () => this._attnCheckOnScreen();
      document.addEventListener('visibilitychange', recheck);
      window.addEventListener('focus', recheck);
    },

    /** Debounced: a burst of attentionChanged events costs one fetch. */
    _attnScheduleRefresh() {
      clearTimeout(this._attnTimer);
      this._attnTimer = setTimeout(() => this._attnRefresh().catch(() => {}), 400);
    },

    async _attnRefresh() {
      let snap;
      try { snap = await this.api.get('/attention?limit=200'); } catch { return; }
      if (!snap || !Array.isArray(snap.items)) return;
      this._attnSnap = snap;
      this._attnUpdateBadge(snap);
      this._attnRenderPanel();
      // A result that lands while its task is open in Tasks is watched from now on.
      if (this.currentPage?.type === 'tasks' && this.selectedTaskId) this._attnWatchTask(this.selectedTaskId);
    },

    _attnUpdateBadge(snap) {
      const needs = snap.counts?.needsYou || 0;
      const unseen = snap.counts?.unseen || 0;
      const n = needs || unseen;
      const base = this._attnBaseTitle || this.layout?.brand?.title || document.title.replace(/^\(\d+\)\s*/, '');
      document.title = n ? `(${n}) ${base}` : base;
      const item = document.querySelector('.nav-item[data-view="tasks"]');
      if (!item) return;
      let b = item.querySelector('.nav-attn-badge');
      if (!n) { b?.remove(); return; }
      if (!b) { b = document.createElement('span'); b.className = 'nav-attn-badge'; b.setAttribute('role', 'img'); item.appendChild(b); }
      b.textContent = n > 99 ? '99+' : String(n);
      b.dataset.tone = needs ? 'attn' : 'unread';
      b.setAttribute('aria-label', needs ? `${needs} need${needs === 1 ? 's' : ''} you` : `${unseen} new result${unseen === 1 ? '' : 's'}`);
      b.title = b.getAttribute('aria-label');
    },

    // ── Needs-you panel ────────────────────────────────────────────────────

    _attnPanelHTML(snap) {
      // Rows read from the panel stay (shown read) until the panel is rebuilt, so
      // `u` can undo an `e` / "Mark all read" — the snapshot itself drops them.
      const live = snap?.items || [];
      const recent = this._attnRecent || new Map();
      for (const subject of live.filter(i => i.unseen).map(i => i.subject)) recent.delete(subject);
      const listed = new Set(live.map(i => i.subject));
      const items = [...live, ...[...recent.values()].filter(i => !listed.has(i.subject))];
      if (!items.length) {
        return `<div class="attn-empty" role="status"><i data-lucide="check-check"></i><span>You're all caught up</span></div>`;
      }
      const expanded = this._attnExpanded || (this._attnExpanded = {});
      const focus = this._attnFocus;
      let idx = 0;
      const groups = GROUPS.map(g => {
        const rows = items.filter(it => it.state === g.key);
        if (!rows.length) return '';
        const focusAt = rows.findIndex(r => r.subject === focus);
        const visible = !g.fold || expanded[g.key] ? rows.length : Math.max(FOLD_AT, focusAt + 1);
        const unseenInGroup = rows.filter(r => r.unseen).length;
        const liveInGroup = rows.filter(r => listed.has(r.subject)).length; // recently-read rows don't count
        const html = rows.slice(0, visible).map(it => this._attnRowHTML(it, idx++)).join('');
        const more = rows.length - visible;
        return `
          <div class="attn-group" data-attn-group="${esc(g.key)}">
            <div class="attn-group-head">
              <span class="attn-group-title">${esc(g.title)}</span>
              ${liveInGroup ? `<span class="ws-count-pill">${liveInGroup}</span>` : ''}
              ${g.key !== 'needs-you' && unseenInGroup ? `<button type="button" class="attn-link" data-attn-seen-group="${esc(g.key)}" title="Mark every ${esc(g.title.toLowerCase())} item as read">Mark all read</button>` : ''}
            </div>
            <div class="attn-rows">${html}</div>
            ${more > 0 ? `<button type="button" class="attn-link attn-more" data-attn-expand="${esc(g.key)}">Show ${more} more</button>` : ''}
          </div>`;
      }).join('');
      return groups;
    },

    /**
     * The panel lives on the Tasks page, so a task row (session turns included)
     * links to that task there; a goal row keeps its Goals link. The server's
     * `href` stays the session deep link for MCP / chat, where it reads better.
     */
    _attnRowTask(it) {
      return it.kind === 'task' && it.taskId ? it.taskId : '';
    },

    _attnRowHTML(it, idx) {
      const where = [it.workspaceName, it.kind === 'goal' ? 'Goal' : ''].filter(Boolean).join(' · ');
      const task = this._attnRowTask(it);
      const href = task ? `#tasks/${enc(task)}` : it.href;
      return `<a class="attn-row${it.unseen ? ' is-unseen' : ''}${this._attnFocus === it.subject ? ' is-focused' : ''}" href="${esc(href)}"
          data-attn-subject="${esc(it.subject)}" data-attn-revision="${esc(it.revision)}" data-attn-idx="${idx}" data-attn-unseen="${it.unseen ? 1 : 0}"${task ? ` data-attn-task="${esc(task)}"` : ''}>
        ${attnGlyph(it.state, { unseen: it.unseen })}
        <span class="attn-row-body">
          <span class="attn-row-title">${it.unseen ? '<span class="attn-unread-pip" role="img" aria-label="Unread"></span>' : ''}${esc(it.title)}</span>
          ${it.line ? `<span class="attn-row-line">${esc(it.line)}</span>` : ''}
          <span class="attn-row-meta">${where ? `${esc(where)} · ` : ''}${esc(timeAgo(it.updatedAt))}</span>
        </span>
      </a>`;
    },

    _attnRenderPanel() {
      const host = this.contentEl?.querySelector('#attn-panel-body');
      if (!host) return;
      const snap = this._attnSnap || { items: [], counts: {} };
      const panel = host.closest('#attn-panel');
      const hadFocus = !!panel && panel.contains(document.activeElement);
      host.innerHTML = this._attnPanelHTML(snap);
      if (hadFocus) {
        const row = this._attnFocus && [...host.querySelectorAll('.attn-row')].find(r => r.dataset.attnSubject === this._attnFocus);
        (row || panel).focus();
      }
      const count = this.contentEl.querySelector('#attn-panel-count');
      if (count) {
        const n = snap.total || 0;
        count.textContent = n ? String(n) : '';
        count.hidden = !n;
      }
      createIcons(host);
    },

    /** The panel shell. The body is filled by _attnRenderPanel (also on every attentionChanged). */
    _attnPanelShellHTML() {
      const collapsed = this._attnPanelCollapsed();
      return `
        <section class="attn-panel${collapsed ? ' is-collapsed' : ''}" id="attn-panel" aria-labelledby="attn-panel-title" tabindex="0">
          <div class="attn-panel-head">
            <button type="button" class="attn-panel-toggle" data-attn-collapse aria-expanded="${!collapsed}" aria-controls="attn-panel-body" title="${collapsed ? 'Expand' : 'Collapse'} Inbox">
              <span class="attn-panel-chevron" aria-hidden="true"><i data-lucide="chevron-down"></i></span>
              <span class="attn-panel-title"><i data-lucide="inbox"></i><span id="attn-panel-title">Inbox</span></span>
            </button>
            <span class="ws-count-pill" id="attn-panel-count" hidden></span>
            <button type="button" class="ws-mini-btn attn-help-btn" data-attn-help title="Keyboard: j/k move · Enter open · u unread · e read + next" aria-label="Keyboard shortcuts"><i data-lucide="keyboard"></i></button>
          </div>
          <div class="attn-panel-body" id="attn-panel-body"${collapsed ? ' hidden' : ''}></div>
        </section>`;
    },

    /** Inbox fold state; kept in localStorage so it survives navigation and reloads. */
    _attnPanelCollapsed() {
      return !!this._dshLoadPrefs(PANEL_PREFS_KEY, { collapsed: false }).collapsed;
    },

    _attnSetPanelCollapsed(panel, collapsed) {
      this._dshSavePrefs(PANEL_PREFS_KEY, { collapsed });
      panel.classList.toggle('is-collapsed', collapsed);
      const body = panel.querySelector('#attn-panel-body');
      if (body) body.hidden = collapsed;
      const btn = panel.querySelector('[data-attn-collapse]');
      if (btn) {
        btn.setAttribute('aria-expanded', String(!collapsed));
        btn.title = `${collapsed ? 'Expand' : 'Collapse'} Inbox`;
      }
    },

    _attnBindPanel(panel) {
      if (!panel || panel.dataset.bound) return;
      panel.dataset.bound = '1';
      this._attnRecent = new Map(); // a fresh panel starts from the live snapshot
      panel.addEventListener('click', async (e) => {
        if (e.target.closest('[data-attn-collapse]')) {
          e.preventDefault();
          this._attnSetPanelCollapsed(panel, !panel.classList.contains('is-collapsed'));
          return;
        }
        const exp = e.target.closest('[data-attn-expand]');
        if (exp) { e.preventDefault(); (this._attnExpanded ||= {})[exp.dataset.attnExpand] = true; this._attnRenderPanel(); return; }
        const grp = e.target.closest('[data-attn-seen-group]');
        if (grp) {
          e.preventDefault();
          grp.disabled = true;
          const key = grp.dataset.attnSeenGroup;
          const marks = (this._attnSnap?.items || []).filter(i => i.state === key && i.unseen).map(i => ({ subject: i.subject, revision: i.revision }));
          await this._attnMarkSeen(marks);
          return;
        }
        if (e.target.closest('[data-attn-help]')) {
          e.preventDefault();
          this.toast('Inbox keys', 'j / k: move · Enter: open · u: mark unread / read · e: mark read and move on');
          return;
        }
        const row = e.target.closest('.attn-row');
        if (!row) return;
        this._attnFocus = row.dataset.attnSubject;
        // A plain click opens the task beside the list; ctrl/⌘/middle-click keeps
        // the link's native "open in a new tab".
        if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (this._attnOpenRow(row)) e.preventDefault();
      });
      // The current row is the one that has focus (Tab, click or j/k all count).
      panel.addEventListener('focusin', (e) => {
        const row = e.target.closest?.('.attn-row');
        if (!row) return;
        this._attnFocus = row.dataset.attnSubject;
        panel.querySelectorAll('.attn-row').forEach(x => x.classList.toggle('is-focused', x === row));
      });
      panel.addEventListener('keydown', (e) => this._attnPanelKey(panel, e));
    },

    _attnPanelKey(panel, e) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== '?' && panel.querySelector('#attn-panel-body')?.hidden) return; // a folded Inbox has no navigable rows
      const rows = [...panel.querySelectorAll('.attn-row')];
      if (!rows.length) return;
      const active = document.activeElement;
      const onRow = active?.closest?.('.attn-row');
      let i = onRow ? rows.indexOf(onRow) : rows.findIndex(r => r.dataset.attnSubject === this._attnFocus);
      const go = (n) => {
        const r = rows[Math.max(0, Math.min(rows.length - 1, n))];
        this._attnFocus = r.dataset.attnSubject;
        rows.forEach(x => x.classList.toggle('is-focused', x === r));
        r.focus();
      };
      const cur = rows[i];
      switch (e.key) {
        case 'j': case 'ArrowDown': e.preventDefault(); go(i < 0 ? 0 : i + 1); break;
        case 'k': case 'ArrowUp': e.preventDefault(); go(i < 0 ? 0 : i - 1); break;
        // A focused row / button activates natively; only the panel itself opens its current row.
        case 'Enter': if (cur && active === panel) { e.preventDefault(); if (!this._attnOpenRow(cur)) location.hash = cur.getAttribute('href'); } break;
        case 'u': if (cur) { e.preventDefault(); this._attnToggleUnread(cur); } break;
        case 'e': if (cur) {
          e.preventDefault();
          const next = rows[i + 1] || rows[i - 1];
          this._attnFocus = next ? next.dataset.attnSubject : null;
          this._attnMarkSeen([{ subject: cur.dataset.attnSubject, revision: cur.dataset.attnRevision }]);
        } break;
        case '?': e.preventDefault(); panel.querySelector('[data-attn-help]')?.click(); break;
        default: return;
      }
    },

    /**
     * Open a task row in the Tasks detail pane without leaving the page. Returns
     * false when the row is not a task or the Tasks page is not mounted (the
     * caller then follows the link).
     */
    _attnOpenRow(row) {
      const id = row?.dataset?.attnTask;
      if (!id || this.currentPage?.type !== 'tasks' || !this.contentEl?.querySelector('#tasks-page') || !this.selectInboxTask) return false;
      // Opened on purpose, so it stays open even when it is outside the loaded list.
      this._attnOpenedTask = id;
      this.selectInboxTask(id, { reveal: true });
      return true;
    },

    async _attnToggleUnread(row) {
      const subject = row.dataset.attnSubject;
      if (row.dataset.attnUnseen === '1') await this._attnMarkSeen([{ subject, revision: row.dataset.attnRevision }]);
      else await this._attnMarkUnseen(subject);
    },

    async _attnMarkSeen(marks) {
      if (!marks.length) return;
      const recent = (this._attnRecent ||= new Map());
      for (const m of marks) {
        const it = (this._attnSnap?.items || []).find(x => x.subject === m.subject);
        if (it && it.state !== 'needs-you') recent.set(it.subject, { ...it, unseen: false });
      }
      try { await this.api.post('/attention/seen', { marks }); }
      catch (err) { this.toast('error', err.message); }
      await this._attnRefresh();
    },

    async _attnMarkUnseen(subject) {
      // Marking the OPEN session unread must not be undone by the on-screen check a
      // moment later: it stays unread until the person opens another session and comes back.
      if (this._attnOpenSubject === subject) this._attnKeepUnread = subject;
      try { await this.api.post('/attention/unseen', { subject }); }
      catch (err) { this.toast('error', err.message); }
      await this._attnRefresh();
    },

    // ── Seen only when actually on screen ────────────────────────────────────

    /**
     * Watch the open session's last turn. It is marked seen when its result is on
     * screen (attnVisibleEnough: half of it, or half the pane for a long report)
     * AND the tab is visible AND the window has focus — opening a session in a
     * background tab marks nothing. Stops by itself once the turn leaves the DOM.
     */
    _attnWatchSession(session) {
      this._attnWatch(session?.attention, () => this.contentEl?.querySelector('#ws-turns-inner .ws-turn:last-of-type .ws-turn-agent'), '.ws-turns-scroll');
    },

    /**
     * Same gate for the task open in the Tasks detail pane: its result (or the
     * question, or just the title when there is no result) must be on screen.
     * Its state comes from the Inbox snapshot, so a task that is not in the Inbox
     * marks nothing. Called after every detail render and every snapshot refresh;
     * an unchanged watch is left alone.
     */
    _attnWatchTask(id) {
      const it = id ? (this._attnSnap?.items || []).find(x => x.kind === 'task' && x.taskId === id) : null;
      const w = this._attnWatched;
      if (it && w && w.subject === it.subject && w.revision === it.revision && w.el.isConnected) return;
      const pane = this.contentEl?.querySelector('#task-detail-pane');
      this._attnWatch(it || (id ? { subject: `task:${id}` } : null), () => {
        if (!pane || pane.querySelector('[data-detail-task]')?.dataset.detailTask !== id) return null;
        return pane.querySelector('.dsh-result-preview')?.closest('.dsh-section')
          || pane.querySelector('.task-interaction')
          || pane.querySelector('.dsh-detail-title');
      }, '.dsh-detail-scroll');
    },

    /** `a` = { subject, revision, unseen } of what is open; `find` returns the element to watch. */
    _attnWatch(a, find, paneSel) {
      this._attnUnwatch();
      this._attnOpenSubject = a?.subject || null;
      if (this._attnKeepUnread && this._attnKeepUnread !== a?.subject) this._attnKeepUnread = null;
      if (!a || !a.unseen || !a.subject || this._attnKeepUnread === a.subject) return;
      const target = find();
      if (!target) return;
      const w = this._attnWatched = { subject: a.subject, revision: a.revision, el: target, pane: target.closest(paneSel) };
      // Observer + scroll are only triggers; _attnCheckOnScreen measures for itself.
      let raf = 0;
      const poke = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; this._attnCheckOnScreen(); }); };
      if (typeof IntersectionObserver !== 'undefined') {
        this._attnObserver = new IntersectionObserver(poke, { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] });
        this._attnObserver.observe(target);
      }
      w.pane?.addEventListener('scroll', poke, { passive: true });
      w.stop = () => { w.pane?.removeEventListener('scroll', poke); if (raf) cancelAnimationFrame(raf); };
      poke();
    },

    _attnUnwatch() {
      this._attnObserver?.disconnect();
      this._attnObserver = null;
      this._attnWatched?.stop?.();
      this._attnWatched = null;
    },

    _attnCheckOnScreen() {
      const w = this._attnWatched;
      if (!w || w.sent) return;
      if (!w.el.isConnected) { this._attnUnwatch(); return; } // left the page / re-rendered
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const r = w.el.getBoundingClientRect();
      const p = w.pane ? w.pane.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const pane = { top: Math.max(p.top, 0), bottom: Math.min(p.bottom, window.innerHeight) };
      if (!attnVisibleEnough(r, pane)) return;
      w.sent = true;
      this._attnMarkSeen([{ subject: w.subject, revision: w.revision }]).then(() => {
        // The Projects tree's bold title + pip clear on the next refresh.
        if (this.currentPage?.type === 'workspaces' && this._wsScheduleRefresh) this._wsScheduleRefresh();
      });
    },
  });
})();
