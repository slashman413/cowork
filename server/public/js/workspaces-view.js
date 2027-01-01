/**
 * Projects & Continuous Working Sessions (#projects) — DSH Web UX.
 *
 * Mirrors dsh-web's workspace tree + continuous working session stream, layered
 * directly on top of Cowork tasks with automatic vendored pstack skill injection.
 *
 * Routes:
 *   #projects                                — workspace navigator + active session
 *   #projects/new                            — inline New Workspace form
 *   #projects/<wsId>                         — active workspace (last/first session or tasks)
 *   #projects/<wsId>/tasks                   — workspace-scoped task management
 *   #projects/<wsId>/settings                — workspace settings & pstack skill config
 *   #projects/<wsId>/sessions/<sessionId>    — continuous working session view
 *
 * Loaded after app.js; extends App.prototype.
 */
(() => {
  const enc = encodeURIComponent;
  const PREFS_KEY = 'cowork-ws-prefs';

  // Session/turn state comes from the server's attention model (core/attention.ts):
  // every row renders attention.state + attention.line + attention.unseen, so the
  // tree, the turn view, the Tasks Inbox panel and chat cannot disagree.
  const ATTN_SHOW_LINE = new Set(['needs-you', 'failed', 'concerns', 'waiting']);
  // Session auto-delete hint (inbox.sessionExpiryDays): shown once the session is
  // within 3 days of expiring, so a session worth keeping can be pinned in time.
  function expiryHint(expiresAt) {
    if (!expiresAt) return '';
    const ms = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(ms) || ms > 3 * 86400000) return '';
    const left = ms <= 0 ? 'next sweep' : ms < 86400000 ? `${Math.max(1, Math.round(ms / 3600000))}h` : `${Math.round(ms / 86400000)}d`;
    const when = new Date(expiresAt).toLocaleString();
    return `<span>·</span><span class="ws-expiry-hint" title="No activity: this session and its finished tasks auto-delete around ${esc(when)}. Send a message or pin it to keep it.">⏳ ${esc(left)}</span>`;
  }

  // URL of one file a session turn produced. The server serves task files ONLY
  // at /api/outputs/:taskId/<path> (deliverables in artifacts/<id>/outputs/) and
  // /api/artifacts/:taskId/<path> (working files); there is no
  // /api/inbox/:id/artifacts/... route, so links built that way got Express's
  // "Cannot GET" page. Each path segment is encoded on its own so a nested
  // output (screenshots/x.png) keeps its real slash — same scheme as the Tasks
  // view's artifactChip / openMarkdownModal.
  function turnFileUrl(taskId, file, kind) {
    const route = kind === 'outputs' ? 'outputs' : 'artifacts';
    const encodedPath = String(file).split('/').map(enc).join('/');
    return `/api/${route}/${enc(taskId)}/${encodedPath}`;
  }

  // One deliverable/artifact chip under a session turn. Markdown/text, HTML and
  // image/video/audio files open in the dashboard's in-app viewers (the
  // document-level .md-artifact / .text-artifact / .html-artifact /
  // .media-artifact handlers in app.js), exactly like the Tasks view; the href
  // is a working ?inline=1 URL so middle-click / "open in new tab" and any
  // other file type still load the file itself.
  function turnFileChip(taskId, file, kind) {
    const cls = kind === 'outputs' ? 'dsh-tag is-success' : 'dsh-tag';
    const icon = kind === 'outputs' ? '📦' : '📄';
    const href = `${turnFileUrl(taskId, file, kind)}?inline=1`;
    const t = esc(taskId), f = esc(file), k = esc(kind);
    let viewerCls = '', attrs = '';
    if (/\.(md|markdown)$/i.test(file)) {
      viewerCls = 'md-artifact';
      attrs = `data-md-task="${t}" data-md-file="${f}" data-md-kind="${k}"`;
    } else if (typeof TEXT_RE !== 'undefined' && TEXT_RE.test(file)) {
      viewerCls = 'text-artifact';
      attrs = `data-md-task="${t}" data-md-file="${f}" data-md-kind="${k}"`;
    } else if (typeof HTML_RE !== 'undefined' && HTML_RE.test(file)) {
      viewerCls = 'html-artifact';
      attrs = `data-html-task="${t}" data-html-file="${f}" data-html-kind="${k}"`;
    } else {
      const media = typeof mediaKindFor === 'function' ? mediaKindFor(file) : null;
      if (media) {
        viewerCls = 'media-artifact';
        attrs = `data-media-task="${t}" data-media-file="${f}" data-media-type="${esc(media.type)}" data-media-kind="${k}"`;
      }
    }
    return `<a class="${cls}${viewerCls ? ' ' + viewerCls : ''}" ${attrs} href="${esc(href)}" target="_blank" rel="noopener">${icon} ${f}</a>`;
  }

  const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

  // One file the person attached to a turn: images render as a thumbnail, any
  // other file as a chip. Both link to the inline input URL.
  function turnInputChip(taskId, file) {
    const url = `/api/inputs/${enc(taskId)}/${String(file).split('/').map(enc).join('/')}?inline=1`;
    if (IMG_EXT_RE.test(file)) {
      return `<a class="ws-attach-thumb" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(file)}"><img src="${esc(url)}" alt="${esc(file)}" loading="lazy"></a>`;
    }
    return `<a class="dsh-tag" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(file)}">📎 ${esc(file)}</a>`;
  }

  // Give clipboard images a unique, descriptive name (browsers call every
  // pasted screenshot "image.png").
  function namePastedFile(f, i) {
    const generic = !f.name || /^image\.(png|jpe?g|gif|webp)$/i.test(f.name);
    if (!generic) return f;
    const ext = (f.type && f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '');
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    return new File([f], `pasted-${ts}${i ? `-${i}` : ''}.${ext}`, { type: f.type || 'image/png' });
  }

  function fmtBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function renderMarkdownSafe(text) {
    const raw = String(text || '');
    if (window.marked && window.DOMPurify) {
      try {
        return window.DOMPurify.sanitize(window.marked.parse(raw));
      } catch { /* fall through */ }
    }
    return `<pre style="white-space:pre-wrap">${esc(raw)}</pre>`;
  }

  Object.assign(App.prototype, {
    _wsPrefs() {
      return this._dshLoadPrefs(PREFS_KEY, {
        lastWorkspaceId: null,
        lastSessionId: null,
        collapsed: {},
        sort: 'manual',
      });
    },

    _saveWsPrefs(patch) {
      this._dshSavePrefs(PREFS_KEY, patch);
    },

    _parseWorkspacesHash() {
      const raw = (window.location.hash || '').replace(/^#/, '');
      const parts = raw.split('/').map(p => decodeURIComponent(p));
      if (parts[0] !== 'projects') return { mode: 'root' };
      if (parts[1] === 'new') return { mode: 'new-workspace' };
      if (!parts[1]) return { mode: 'root' };
      const workspaceId = parts[1];
      if (parts[2] === 'tasks') return { mode: 'tasks', workspaceId };
      if (parts[2] === 'settings') return { mode: 'settings', workspaceId };
      if (parts[2] === 'sessions' && parts[3]) return { mode: 'session', workspaceId, sessionId: parts[3] };
      return { mode: 'workspace', workspaceId };
    },

    _wsScheduleRefresh() {
      clearTimeout(this._wsRefreshTimer);
      this._wsRefreshTimer = setTimeout(() => {
        if (this.currentPage?.type !== 'projects') return;
        const el = document.activeElement;
        const typing = !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable);
        if (typing) {
          // Only patch live progress / sidebar tree status without clobbering composer
          this._wsRefreshLiveOnly().catch(() => {});
        } else {
          this.renderWorkspaces({ soft: true }).catch(() => {});
        }
      }, 700);
    },

    async _wsRefreshLiveOnly() {
      const workspaces = await this.api.get('/workspaces').catch(() => null);
      if (!Array.isArray(workspaces)) return;
      this._wsCache = workspaces;
      const treeEl = this.contentEl?.querySelector('#ws-tree-root');
      // Skip the tree while a session name is being edited inline there, so a
      // live refresh does not wipe the rename input mid-typing.
      if (treeEl && !treeEl.querySelector('.ws-rename-input')) {
        treeEl.innerHTML = this._wsTreeHTML(workspaces);
        this._wsBindTree(treeEl);
        createIcons(treeEl);
      }
      if (this._wsActiveSessionId) {
        const sess = await this.api.get(`/sessions/${enc(this._wsActiveSessionId)}`).catch(() => null);
        if (sess) {
          this._wsCurrentSession = sess;
          const turnsEl = this.contentEl?.querySelector('#ws-turns-inner');
          if (turnsEl) {
            turnsEl.innerHTML = this._wsTurnsHTML(sess, this._wsFind(sess.workspaceId));
            this._wsBindTurnActions(turnsEl);
            createIcons(turnsEl);
            this._wsPollActiveProgress();
            this._attnWatchSession?.(sess);
          }
        }
      }
    },

    _wsFind(id) {
      return (this._wsCache || []).find(w => w.id === id) || null;
    },

    async renderWorkspaces({ soft = false } = {}) {
      const route = this._parseWorkspacesHash();
      const prefs = this._wsPrefs();

      const [workspaces, agents, pstack] = await Promise.all([
        this.api.get('/workspaces').catch(() => []),
        this._wsAgents ? Promise.resolve(this._wsAgents) : this.api.get('/agents').catch(() => ({})),
        this._wsPstack ? Promise.resolve(this._wsPstack) : this.api.get('/pstack').catch(() => ({ skills: [], playbooks: [] })),
      ]);
      this._wsCache = Array.isArray(workspaces) ? workspaces : [];
      this._wsAgents = agents || {};
      this._wsPstack = pstack || { skills: [], playbooks: [] };

      let activeWsId = route.workspaceId || this._wsActiveId || prefs.lastWorkspaceId || this._wsCache[0]?.id || null;
      if (activeWsId && !this._wsCache.some(w => w.id === activeWsId)) {
        activeWsId = this._wsCache[0]?.id || null;
      }

      let activeMode = route.mode;
      let activeSessionId = route.sessionId || null;

      if (activeMode === 'root' || activeMode === 'workspace') {
        const ws = this._wsFind(activeWsId);
        if (!ws) {
          activeMode = 'empty';
        } else if (ws.sessions?.length) {
          const preferred = (prefs.lastSessionId && ws.sessions.some(s => s.id === prefs.lastSessionId))
            ? prefs.lastSessionId
            : ws.sessions[0].id;
          activeSessionId = preferred;
          activeMode = 'session';
        } else {
          activeMode = 'tasks';
        }
      }

      this._wsActiveId = activeWsId;
      this._wsActiveSessionId = activeSessionId;
      this._wsMode = activeMode;
      if (activeWsId) this._saveWsPrefs({ lastWorkspaceId: activeWsId, ...(activeSessionId ? { lastSessionId: activeSessionId } : {}) });

      // Mobile master-detail mode: show navigator list on bare #projects when narrow,
      // and show detail pane when a specific workspace/session/new-workspace route is opened.
      const isNarrow = window.innerWidth <= 960;
      const mobilePane = (route.mode === 'root' && isNarrow && this._wsCache.length > 0 && !this._wsForceDetail)
        ? 'list'
        : ((route.mode !== 'root' || !isNarrow || this._wsCache.length === 0 || this._wsForceDetail) ? 'detail' : 'list');
      this._wsForceDetail = false;

      let sessionDetail = null;
      let workspaceTasks = [];
      if (activeMode === 'session' && activeSessionId) {
        sessionDetail = await this.api.get(`/sessions/${enc(activeSessionId)}`).catch(() => null);
        this._wsCurrentSession = sessionDetail;
      } else {
        this._wsCurrentSession = null;
      }
      if (activeMode === 'tasks' && activeWsId) {
        const q = this._wsTaskFilter ? `?status=${enc(this._wsTaskFilter)}` : '';
        const res = await this.api.get(`/workspaces/${enc(activeWsId)}/tasks${q}`).catch(() => ({ tasks: [] }));
        workspaceTasks = Array.isArray(res?.tasks) ? res.tasks : [];
      }

      const activeWs = this._wsFind(activeWsId);
      const pageEl = this.contentEl.querySelector('#projects-page');
      // A full rebuild replaces the rail; carry its scroll position over so an
      // action in the tree (new session, delete, …) does not jump back to the top.
      // (A soft render keeps the rail, so its scroll position stays as it is.)
      const railTop = pageEl?.querySelector('.ws-nav-scroll')?.scrollTop || 0;
      if (!pageEl || !soft) {
        this.contentEl.innerHTML = `
          <div class="dsh-page ws-page" id="projects-page" data-mode="${mobilePane}">
            <aside class="ws-nav-pane" aria-label="Projects and sessions">
              <div class="ws-nav-head">
                <div class="dsh-page-heading">
                  <h1 class="dsh-page-title">Projects</h1>
                  <div class="dsh-heading-actions">
                    <details class="dsh-menu" id="ws-search-menu">
                      <summary aria-label="Search project" title="Search project (/)"><i data-lucide="search"></i><span class="dsh-menu-dot" id="ws-search-dot" ${(this._wsSearch || '').trim() ? '' : 'hidden'}></span></summary>
                      <div class="dsh-menu-body dsh-search-pop">
                        <label class="dsh-search-wrap" aria-label="Search projects and sessions">
                          <i data-lucide="search"></i>
                          <input id="ws-search-input" class="dsh-search-input" type="search" placeholder="Search project or session" autocomplete="off" value="${esc(this._wsSearch || '')}">
                          <button type="button" class="dsh-search-clear" id="ws-search-clear" aria-label="Clear search" ${this._wsSearch ? '' : 'hidden'}><i data-lucide="x"></i></button>
                        </label>
                      </div>
                    </details>
                    <details class="dsh-menu" id="ws-view-opts">
                      <summary aria-label="Options" title="Options"><i data-lucide="sliders-horizontal"></i></summary>
                      <div class="dsh-menu-body">
                        <div class="dsh-menu-label">Sort by</div>
                        <select id="ws-sort" class="dsh-sort-select dsh-menu-select" aria-label="Sort projects">
                          <option value="manual"${prefs.sort === 'manual' || !prefs.sort ? ' selected' : ''}>Default order</option>
                          <option value="updated"${prefs.sort === 'updated' ? ' selected' : ''}>Recently updated</option>
                          <option value="name"${prefs.sort === 'name' ? ' selected' : ''}>Name A–Z</option>
                        </select>
                        <div class="dsh-menu-sep"></div>
                        <div class="dsh-menu-label">Sessions</div>
                        <button type="button" data-ws-fold="expand">Expand all</button>
                        <button type="button" data-ws-fold="collapse">Collapse all</button>
                      </div>
                    </details>
                    <button type="button" class="dsh-icon-round" id="ws-new-btn" title="New project" aria-label="New project"><i data-lucide="plus"></i></button>
                  </div>
                </div>
              </div>
              <div class="ws-nav-scroll">
                <div class="ws-tree" id="ws-tree-root"></div>
              </div>
            </aside>
            <div class="dsh-split-handle" role="separator" aria-orientation="vertical" aria-label="Resize projects sidebar"></div>
            <section class="ws-main-pane" id="ws-main-pane" aria-label="Active project"></section>
          </div>`;

        this._dshAttachSplitHandle(this.contentEl.querySelector('#projects-page'), 'cowork-ws-nav-w');

        this.contentEl.querySelector('#ws-new-btn')?.addEventListener('click', () => {
          this._wsForceDetail = true;
          location.hash = '#projects/new';
        });

        const root = this.contentEl.querySelector('#projects-page');
        const searchEl = root.querySelector('#ws-search-input');
        const clearBtn = root.querySelector('#ws-search-clear');
        const searchMenu = root.querySelector('#ws-search-menu');
        const redrawTree = () => {
          const tEl = root.querySelector('#ws-tree-root');
          if (tEl) {
            tEl.innerHTML = this._wsTreeHTML(this._wsCache || []);
            this._wsBindTree(tEl);
            createIcons(tEl);
          }
          const dot = root.querySelector('#ws-search-dot');
          if (dot) dot.hidden = !(this._wsSearch || '').trim();
        };
        searchEl?.addEventListener('input', () => {
          this._wsSearch = searchEl.value;
          if (clearBtn) clearBtn.hidden = !searchEl.value;
          redrawTree();
        });
        searchEl?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); searchMenu?.removeAttribute('open'); }
        });
        clearBtn?.addEventListener('click', () => {
          this._wsSearch = '';
          if (searchEl) { searchEl.value = ''; searchEl.focus(); }
          clearBtn.hidden = true;
          redrawTree();
        });
        // Search · Options popovers act as one menu group (same as Tasks / Goals).
        const menus = [...root.querySelectorAll('#ws-search-menu, #ws-view-opts')];
        menus.forEach(m => m.addEventListener('toggle', () => {
          if (!m.open) return;
          menus.forEach(o => { if (o !== m) o.removeAttribute('open'); });
          if (m === searchMenu) setTimeout(() => searchEl?.focus(), 0);
        }));
        root.querySelector('#ws-sort')?.addEventListener('change', (e) => {
          this._saveWsPrefs({ sort: e.target.value });
          redrawTree();
        });
        root.querySelectorAll('[data-ws-fold]').forEach(btn => btn.addEventListener('click', () => {
          const fold = btn.dataset.wsFold === 'collapse';
          const collapsed = {};
          if (fold) for (const w of (this._wsCache || [])) collapsed[w.id] = true;
          this._saveWsPrefs({ collapsed });
          btn.closest('details.dsh-menu')?.removeAttribute('open');
          redrawTree();
        }));
      } else {
        pageEl.dataset.mode = mobilePane;
      }

      const treeEl = this.contentEl.querySelector('#ws-tree-root');
      if (treeEl) {
        treeEl.innerHTML = this._wsTreeHTML(this._wsCache);
        this._wsBindTree(treeEl);
      }
      const rail = this.contentEl.querySelector('.ws-nav-scroll');
      if (rail && railTop && rail.scrollTop !== railTop) rail.scrollTop = railTop;

      const mainEl = this.contentEl.querySelector('#ws-main-pane');
      if (mainEl) {
        if (activeMode === 'new-workspace') {
          this._wsRenderNewWorkspace(mainEl);
        } else if (!activeWs) {
          this._wsRenderEmpty(mainEl);
        } else if (activeMode === 'settings') {
          this._wsRenderSettings(mainEl, activeWs);
        } else if (activeMode === 'tasks') {
          this._wsRenderTasksPane(mainEl, activeWs, workspaceTasks);
        } else if (activeMode === 'session' && sessionDetail) {
          this._wsRenderSessionPane(mainEl, activeWs, sessionDetail);
        } else {
          this._wsRenderTasksPane(mainEl, activeWs, workspaceTasks);
        }
      }

      createIcons(this.contentEl);
      // Mark the open session's latest result read only once it is actually on screen.
      this._attnWatchSession?.(activeMode === 'session' ? sessionDetail : null);

      // Live progress polling for active session turn
      this.clearViewTimers();
      if (activeMode === 'session' && sessionDetail?.activeTaskId) {
        this._wsPollActiveProgress();
        this.addViewTimer(() => this._wsPollActiveProgress(), 2500);
      }
    },

    _wsTreeHTML(workspaces) {
      const q = (this._wsSearch || '').trim().toLowerCase();
      const collapsed = this._wsPrefs().collapsed || {};
      if (!workspaces.length) {
        return `<div class="dsh-empty-detail" style="padding:28px 14px">
          <i data-lucide="folder-kanban"></i>
          <p>No projects yet. Create one to organize continuous agent sessions and scoped tasks.</p>
          <button type="button" class="dsh-btn-primary" data-ws-open-new><i data-lucide="plus"></i><span>New project</span></button>
        </div>`;
      }

      const blocks = [];
      const sortBy = this._wsPrefs().sort || 'manual';
      const ordered = sortBy === 'name'
        ? [...workspaces].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
        : sortBy === 'updated'
          ? [...workspaces].sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0))
          : workspaces;
      for (const ws of ordered) {
        const wsMatch = !q || ws.name.toLowerCase().includes(q) || (ws.path || '').toLowerCase().includes(q);
        const sessions = (ws.sessions || []).filter(s => wsMatch || s.title.toLowerCase().includes(q));
        if (!wsMatch && !sessions.length) continue;

        const isCollapsed = !!collapsed[ws.id] && !q;
        const isWsActive = this._wsActiveId === ws.id;
        blocks.push(`
          <div class="ws-tree-group" data-ws-id="${esc(ws.id)}">
            <div class="ws-tree-head${isWsActive ? ' is-active' : ''}" data-ws-select="${esc(ws.id)}">
              <button type="button" class="ws-tree-toggle" data-ws-collapse="${esc(ws.id)}" aria-label="${isCollapsed ? 'Expand' : 'Collapse'} project" aria-expanded="${!isCollapsed}">
                <i data-lucide="${isCollapsed ? 'chevron-right' : 'chevron-down'}"></i>
              </button>
              <div class="ws-tree-info">
                <div class="ws-tree-name-row">
                  <i data-lucide="folder"></i>
                  <span class="ws-tree-name" title="${esc(ws.name)}">${esc(ws.name)}</span>
                  ${['needs-you', 'failed', 'concerns'].includes(ws.attention) ? attnGlyph(ws.attention, { title: `A session here: ${attnLabel(ws.attention)}` }) : ''}
                  ${ws.unseenCount ? `<span class="attn-unseen-count" title="${ws.unseenCount} session${ws.unseenCount === 1 ? '' : 's'} with an unread result" role="img" aria-label="${ws.unseenCount} unread">${ws.unseenCount}</span>` : ''}
                </div>
                ${ws.path ? `<div class="ws-tree-path" title="${esc(ws.path)}">${esc(ws.path)}</div>` : ''}
              </div>
              <div class="ws-tree-actions">
                <button type="button" class="ws-mini-btn" data-ws-new-session="${esc(ws.id)}" title="New session in ${esc(ws.name)}" aria-label="New session">
                  <i data-lucide="plus"></i>
                </button>
                <button type="button" class="ws-mini-btn" data-ws-settings="${esc(ws.id)}" title="Project settings" aria-label="Project settings">
                  <i data-lucide="settings"></i>
                </button>
              </div>
            </div>
            ${isCollapsed ? '' : `
              <div class="ws-tree-children">
                ${sessions.map(s => {
                  const sel = this._wsMode === 'session' && this._wsActiveSessionId === s.id;
                  const a = s.attention || { state: s.archived ? 'done' : 'queued', line: '', unseen: false };
                  const showLine = ATTN_SHOW_LINE.has(a.state) && a.line;
                  return `<div class="ws-tree-item${sel ? ' is-selected' : ''}${a.unseen ? ' is-unseen' : ''}" data-ws-open-session="${esc(ws.id)}:${esc(s.id)}">
                    ${attnGlyph(a.state, { unseen: a.unseen })}
                    <div class="ws-tree-item-body">
                      <div class="ws-tree-item-title" data-ws-rename-title="${esc(s.id)}" title="${esc(s.title)} — double-click to rename">${a.unseen ? '<span class="attn-unread-pip" role="img" aria-label="Unread"></span>' : ''}${s.pinned ? '📌 ' : ''}${esc(s.title)}</div>
                      ${showLine ? `<div class="ws-tree-item-line" data-attn-tone="${esc(a.state)}" title="${esc(a.line)}">${esc(a.line)}</div>` : ''}
                      <div class="ws-tree-item-meta">
                        <span>${s.turnCount || 0} turn${s.turnCount === 1 ? '' : 's'}</span>
                        <span>·</span>
                        <span>${esc(timeAgo(s.updatedAt))}</span>
                        ${expiryHint(s.expiresAt)}
                      </div>
                    </div>
                    <div class="ws-tree-item-actions">
                      ${a.notable && a.subject ? `<button type="button" class="ws-mini-btn" data-ws-toggle-read="${esc(a.subject)}" data-ws-read-rev="${esc(a.revision)}" data-ws-read-unseen="${a.unseen ? 1 : 0}" title="${a.unseen ? 'Mark as read' : 'Mark as unread'}" aria-label="${a.unseen ? 'Mark as read' : 'Mark as unread'}"><i data-lucide="${a.unseen ? 'mail-open' : 'mail'}"></i></button>` : ''}
                      <button type="button" class="ws-mini-btn${s.pinned ? ' is-pinned' : ''}" data-ws-pin-session="${esc(s.id)}:${s.pinned ? '0' : '1'}" title="${s.pinned ? 'Unpin (the session auto-deletes after a period without activity)' : 'Pin session (pinned sessions never auto-delete)'}" aria-label="Pin session"><i data-lucide="pin"></i></button>
                      <button type="button" class="ws-mini-btn" data-ws-rename-session="${esc(s.id)}" title="Rename session" aria-label="Rename session"><i data-lucide="pencil"></i></button>
                      <button type="button" class="ws-mini-btn" data-ws-fork-session="${esc(s.id)}" title="Fork session" aria-label="Fork session"><i data-lucide="git-branch"></i></button>
                      <button type="button" class="ws-mini-btn is-danger" data-ws-del-session="${esc(s.id)}" title="Delete session" aria-label="Delete session"><i data-lucide="trash-2"></i></button>
                    </div>
                  </div>`;
                }).join('')}
                ${!sessions.length ? `<button type="button" class="ws-tree-tasks-link" data-ws-new-session="${esc(ws.id)}" style="border:0;background:transparent;width:100%;text-align:left">
                  <span class="ws-tree-tasks-link-left"><i data-lucide="message-square"></i><span>Start first session…</span></span>
                </button>` : ''}
                <a class="ws-tree-tasks-link${isWsActive && this._wsMode === 'tasks' ? ' is-selected' : ''}" href="#projects/${enc(ws.id)}/tasks" data-ws-open-tasks="${esc(ws.id)}">
                  <span class="ws-tree-tasks-link-left"><i data-lucide="inbox"></i><span>Tasks</span></span>
                  <span class="ws-count-pill">${ws.taskCount || 0}</span>
                </a>
              </div>
            `}
          </div>`);
      }
      return blocks.join('') || `<div class="dsh-empty-detail" style="padding:20px 12px"><p>No projects match "${esc(this._wsSearch)}".</p></div>`;
    },

    _wsBindTree(treeEl) {
      treeEl.querySelectorAll('[data-ws-open-new]').forEach(btn =>
        btn.addEventListener('click', () => { this._wsForceDetail = true; location.hash = '#projects/new'; }));

      treeEl.querySelectorAll('[data-ws-collapse]').forEach(btn =>
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const id = btn.dataset.wsCollapse;
          const prefs = this._wsPrefs();
          const collapsed = { ...(prefs.collapsed || {}), [id]: !prefs.collapsed?.[id] };
          this._saveWsPrefs({ collapsed });
          treeEl.innerHTML = this._wsTreeHTML(this._wsCache || []);
          this._wsBindTree(treeEl);
          createIcons(treeEl);
        }));

      treeEl.querySelectorAll('[data-ws-select]').forEach(el =>
        el.addEventListener('click', (ev) => {
          if (ev.target.closest('button')) return;
          const id = el.dataset.wsSelect;
          const ws = this._wsFind(id);
          this._wsForceDetail = true;
          if (ws?.sessions?.length) {
            location.hash = `#projects/${enc(id)}/sessions/${enc(ws.sessions[0].id)}`;
          } else {
            location.hash = `#projects/${enc(id)}/tasks`;
          }
        }));

      treeEl.querySelectorAll('[data-ws-new-session]').forEach(btn =>
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const wsId = btn.dataset.wsNewSession;
          btn.disabled = true;
          try {
            const out = await this.api.post(`/workspaces/${enc(wsId)}/sessions`, { title: 'New session' });
            this._wsForceDetail = true;
            location.hash = `#projects/${enc(wsId)}/sessions/${enc(out.session.id)}`;
            await this.renderWorkspaces();
          } catch (err) {
            btn.disabled = false;
            this.toast('error', err.message);
          }
        }));

      treeEl.querySelectorAll('[data-ws-settings]').forEach(btn =>
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this._wsForceDetail = true;
          location.hash = `#projects/${enc(btn.dataset.wsSettings)}/settings`;
        }));

      treeEl.querySelectorAll('[data-ws-open-session]').forEach(el =>
        el.addEventListener('click', (ev) => {
          if (ev.target.closest('button')) return;
          const [wsId, sessId] = el.dataset.wsOpenSession.split(':');
          this._wsForceDetail = true;
          location.hash = `#projects/${enc(wsId)}/sessions/${enc(sessId)}`;
        }));

      treeEl.querySelectorAll('[data-ws-open-tasks]').forEach(el =>
        el.addEventListener('click', () => { this._wsForceDetail = true; }));

      treeEl.querySelectorAll('[data-ws-toggle-read]').forEach(btn =>
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          btn.disabled = true;
          const subject = btn.dataset.wsToggleRead;
          if (btn.dataset.wsReadUnseen === '1') await this._attnMarkSeen([{ subject, revision: btn.dataset.wsReadRev }]);
          else await this._attnMarkUnseen(subject);
          await this.renderWorkspaces({ soft: true });
        }));

      treeEl.querySelectorAll('[data-ws-pin-session]').forEach(btn =>
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const [sessId, pinVal] = btn.dataset.wsPinSession.split(':');
          try {
            await this.api.patch(`/sessions/${enc(sessId)}`, { pinned: pinVal === '1' });
            await this.renderWorkspaces({ soft: true });
          } catch (err) { this.toast('error', err.message); }
        }));

      const findSession = (sessId) => {
        for (const w of (this._wsCache || [])) {
          const hit = (w.sessions || []).find(x => x.id === sessId);
          if (hit) return hit;
        }
        return null;
      };
      const startTreeRename = (sessId) => {
        const titleEl = treeEl.querySelector(`[data-ws-rename-title="${CSS.escape(sessId)}"]`);
        if (titleEl) this._wsInlineRename(titleEl, sessId, findSession(sessId)?.title || '');
      };
      treeEl.querySelectorAll('[data-ws-rename-session]').forEach(btn =>
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          startTreeRename(btn.dataset.wsRenameSession);
        }));
      treeEl.querySelectorAll('[data-ws-rename-title]').forEach(el =>
        el.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          startTreeRename(el.dataset.wsRenameTitle);
        }));

      treeEl.querySelectorAll('[data-ws-fork-session]').forEach(btn =>
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const sessId = btn.dataset.wsForkSession;
          try {
            const forked = await this.api.post(`/sessions/${enc(sessId)}/fork`, {});
            this.toast('session forked', forked.title);
            this._wsForceDetail = true;
            location.hash = `#projects/${enc(forked.workspaceId)}/sessions/${enc(forked.id)}`;
            await this.renderWorkspaces();
          } catch (err) { this.toast('error', err.message); }
        }));

      treeEl.querySelectorAll('[data-ws-del-session]').forEach(btn =>
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const sessId = btn.dataset.wsDelSession;
          const choice = await this._wsConfirmDeleteSession(sessId);
          if (!choice) return;
          const { deleteTasks } = choice;
          try {
            const out = await this.api.del(`/sessions/${enc(sessId)}?deleteTasks=${deleteTasks ? 'true' : 'false'}`);
            this.toast('session deleted', deleteTasks
              ? `${out?.deletedTasks ?? 0} child task(s) deleted`
              : `${out?.detachedTasks ?? 0} child task(s) kept in the project`);
            if (this._wsActiveSessionId === sessId) {
              location.hash = `#projects/${enc(this._wsActiveId || '')}/tasks`;
            } else {
              await this.renderWorkspaces({ soft: true });
            }
          } catch (err) { this.toast('error', err.message); }
        }));
    },

    /**
     * Inline session rename: swaps `el`'s content for a text input. Enter or
     * blur saves (PATCH /sessions/:id { title }), Escape cancels. A blank or
     * unchanged name restores the old title without a request.
     */
    _wsInlineRename(el, sessId, current) {
      if (!el || el.querySelector('.ws-rename-input')) return;
      const original = el.innerHTML;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'ws-rename-input';
      input.value = current;
      input.maxLength = 120;
      input.setAttribute('aria-label', 'Session name');
      input.spellcheck = false;
      el.innerHTML = '';
      el.appendChild(input);
      el.classList.add('is-renaming');
      input.focus();
      input.select();

      let done = false;
      const restore = () => {
        el.innerHTML = original;
        el.classList.remove('is-renaming');
        createIcons(el);
        // Live refreshes skip the tree while editing; catch up on any we missed.
        this._wsScheduleRefresh();
      };
      const finish = async (save) => {
        if (done) return;
        done = true;
        const next = input.value.replace(/\s+/g, ' ').trim();
        if (!save || next === current) return restore();
        if (!next) {
          restore();
          this.toast('rename cancelled', 'Session name cannot be empty');
          return;
        }
        input.disabled = true;
        try {
          const updated = await this.api.patch(`/sessions/${enc(sessId)}`, { title: next });
          for (const w of (this._wsCache || [])) {
            const hit = (w.sessions || []).find(x => x.id === sessId);
            if (hit) hit.title = updated.title;
          }
          if (this._wsCurrentSession?.id === sessId) this._wsCurrentSession.title = updated.title;
          this.toast('session renamed', updated.title);
          await this.renderWorkspaces({ soft: true });
        } catch (err) {
          restore();
          this.toast('error', err.message);
        }
      };
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('click', (ev) => ev.stopPropagation());
      input.addEventListener('dblclick', (ev) => ev.stopPropagation());
    },

    /**
     * Delete-session confirmation (dialog#ws-del-session-dialog in index.html).
     * Resolves { deleteTasks } on confirm, null on cancel. "Also delete related
     * child tasks" is checked by default; falls back to confirm() without <dialog>.
     */
    _wsConfirmDeleteSession(sessId) {
      const dlg = document.getElementById('ws-del-session-dialog');
      const ws = (this._wsCache || []).find(w => (w.sessions || []).some(s => s.id === sessId));
      const sess = ws?.sessions?.find(s => s.id === sessId);
      const descFor = (on) => on
        ? 'The session and all of its child tasks (including their outputs) are deleted. Running tasks are stopped. This cannot be undone.'
        : 'The session is deleted. Its child tasks are kept in this project, unlinked from the session.';
      if (!dlg || typeof dlg.showModal !== 'function') {
        return Promise.resolve(confirm(`Delete this session and its child tasks? ${descFor(true)}`) ? { deleteTasks: true } : null);
      }
      const box = dlg.querySelector('#ws-del-session-tasks');
      const desc = dlg.querySelector('#ws-del-session-desc');
      box.checked = true;
      dlg.querySelector('#ws-del-session-name').textContent = sess?.title ? `"${sess.title}"` : '';
      const countEl = dlg.querySelector('#ws-del-session-count');
      countEl.textContent = '';
      // Child-task count = turn tasks ∪ tasks stamped with this session (what the server deletes).
      Promise.all([
        this.api.get(`/sessions/${enc(sessId)}`).catch(() => null),
        ws ? this.api.get(`/workspaces/${enc(ws.id)}/tasks?sessionId=${enc(sessId)}`).catch(() => null) : null,
      ]).then(([full, scoped]) => {
        const ids = new Set((full?.turns || []).map(t => t.taskId).filter(Boolean));
        for (const t of (Array.isArray(scoped) ? scoped : scoped?.tasks || [])) ids.add(t.id);
        if (dlg.open) countEl.textContent = `(${ids.size} task${ids.size === 1 ? '' : 's'}, including their outputs)`;
      });
      desc.textContent = descFor(true);
      box.onchange = () => { desc.textContent = descFor(box.checked); };
      return new Promise((resolve) => {
        dlg.addEventListener('close', () => {
          resolve(dlg.returnValue === 'confirm' ? { deleteTasks: box.checked } : null);
        }, { once: true });
        dlg.returnValue = '';
        dlg.showModal();
        dlg.querySelector('#ws-del-session-cancel')?.focus();
      });
    },

    _wsHeaderHTML(ws, mode, extraRight = '', subtitle = '') {
      const wsOpts = (this._wsCache || []).map(w =>
        `<option value="${esc(w.id)}"${w.id === ws.id ? ' selected' : ''}>${esc(w.name)}</option>`).join('');
      const hasSession = ws.sessions?.length > 0;
      return `
        <header class="ws-header-bar">
          <div class="ws-header-left">
            <button type="button" class="dsh-back-btn ws-back-btn" id="ws-mobile-back" aria-label="Back to projects">
              <i data-lucide="arrow-left"></i><span>Projects</span>
            </button>
            <select id="ws-header-switch" class="ws-ws-select" aria-label="Switch project">${wsOpts}</select>
            ${subtitle ? (mode === 'session'
              ? `<span class="ws-session-heading-wrap"><span class="ws-session-heading is-renameable" id="ws-sess-title" title="${esc(subtitle)} — double-click to rename">${esc(subtitle)}</span><button type="button" class="ws-mini-btn ws-sess-rename-btn" id="ws-sess-rename" title="Rename session" aria-label="Rename session"><i data-lucide="pencil"></i></button></span>`
              : `<span class="ws-session-heading" title="${esc(subtitle)}">${esc(subtitle)}</span>`) : ''}
          </div>
          <div class="ws-header-right">
            <div class="ws-mode-tabs" role="tablist" aria-label="Project view">
              <button type="button" class="ws-mode-tab${mode === 'session' ? ' is-active' : ''}" data-ws-mode="session" role="tab" aria-selected="${mode === 'session'}">
                <i data-lucide="message-square"></i><span>Session${hasSession ? '' : ' +'}</span>
              </button>
              <button type="button" class="ws-mode-tab${mode === 'tasks' ? ' is-active' : ''}" data-ws-mode="tasks" role="tab" aria-selected="${mode === 'tasks'}">
                <i data-lucide="inbox"></i><span>Tasks (${ws.taskCount || 0})</span>
              </button>
              <button type="button" class="ws-mode-tab${mode === 'settings' ? ' is-active' : ''}" data-ws-mode="settings" role="tab" aria-selected="${mode === 'settings'}">
                <i data-lucide="settings"></i><span>Settings</span>
              </button>
            </div>
            ${extraRight}
          </div>
        </header>`;
    },

    _wsBindHeader(container, ws) {
      container.querySelector('#ws-mobile-back')?.addEventListener('click', () => {
        const page = this.contentEl.querySelector('#projects-page');
        if (page) page.dataset.mode = 'list';
        history.replaceState(null, '', '#projects');
      });

      container.querySelector('#ws-header-switch')?.addEventListener('change', (ev) => {
        const nextWsId = ev.target.value;
        const nextWs = this._wsFind(nextWsId);
        this._wsForceDetail = true;
        if (nextWs?.sessions?.length) {
          location.hash = `#projects/${enc(nextWsId)}/sessions/${enc(nextWs.sessions[0].id)}`;
        } else {
          location.hash = `#projects/${enc(nextWsId)}/tasks`;
        }
      });

      container.querySelectorAll('[data-ws-mode]').forEach(btn =>
        btn.addEventListener('click', async () => {
          const m = btn.dataset.wsMode;
          this._wsForceDetail = true;
          if (m === 'tasks') {
            location.hash = `#projects/${enc(ws.id)}/tasks`;
          } else if (m === 'settings') {
            location.hash = `#projects/${enc(ws.id)}/settings`;
          } else if (m === 'session') {
            if (ws.sessions?.length) {
              const sid = this._wsActiveSessionId && ws.sessions.some(s => s.id === this._wsActiveSessionId)
                ? this._wsActiveSessionId : ws.sessions[0].id;
              location.hash = `#projects/${enc(ws.id)}/sessions/${enc(sid)}`;
            } else {
              try {
                const out = await this.api.post(`/workspaces/${enc(ws.id)}/sessions`, { title: 'New session' });
                location.hash = `#projects/${enc(ws.id)}/sessions/${enc(out.session.id)}`;
                await this.renderWorkspaces();
              } catch (err) { this.toast('error', err.message); }
            }
          }
        }));
    },

    _wsRenderEmpty(mainEl) {
      mainEl.innerHTML = `
        <div class="dsh-empty-detail" style="margin:auto;max-width:460px">
          <i data-lucide="folder-kanban"></i>
          <h3 style="color:var(--dsw-label-primary);font-size:16px">Projects</h3>
          <p>Organize continuous, resumable agentic sessions and scoped tasks in projects — with automatic vendored pstack skills guiding every turn.</p>
          <button type="button" class="dsh-btn-primary" id="ws-empty-create"><i data-lucide="plus"></i><span>Create your first project</span></button>
        </div>`;
      mainEl.querySelector('#ws-empty-create')?.addEventListener('click', () => {
        this._wsForceDetail = true;
        location.hash = '#projects/new';
      });
    },

    _wsRenderNewWorkspace(mainEl) {
      const agentOpts = [`<option value="">🤖 Auto — Cowork picks the best available agent</option>`]
        .concat(selectableAgentIds(this._wsAgents || {}).map(id => `<option value="${esc(id)}">${esc(id)}</option>`)).join('');

      mainEl.innerHTML = `
        <header class="ws-header-bar">
          <div class="ws-header-left">
            <button type="button" class="dsh-back-btn ws-back-btn" id="ws-new-back"><i data-lucide="arrow-left"></i><span>Projects</span></button>
            <span class="ws-session-heading">New Project</span>
          </div>
          <div class="ws-header-right">
            <button type="button" class="dsh-btn-ghost" id="ws-new-cancel">Cancel</button>
            <button type="button" class="dsh-btn-primary" id="ws-new-submit"><i data-lucide="plus"></i><span>Create project</span></button>
          </div>
        </header>
        <div class="ws-panel-scroll">
          <div class="ws-panel-inner">
            <form class="ws-card" id="ws-new-form" novalidate>
              <div class="dsh-inline-field">
                <label for="ws-f-name">Project name *</label>
                <input id="ws-f-name" placeholder="e.g. cowork-core, mobile-redesign, research" autocomplete="off" required>
              </div>
              <div class="dsh-inline-field">
                <label for="ws-f-path">Project directory path (optional)</label>
                <input id="ws-f-path" placeholder="/path/to/your/project" autocomplete="off">
              </div>
              <div class="dsh-inline-field">
                <label for="ws-f-desc">Project brief / conventions (optional)</label>
                <textarea id="ws-f-desc" rows="3" placeholder="Shared context injected into every session and task in this project…"></textarea>
              </div>
              <div class="dsh-inline-drawer-grid">
                <div class="dsh-inline-field">
                  <label for="ws-f-agent">Preferred agent (optional)</label>
                  <select id="ws-f-agent" data-routing-auto="compact">${agentOpts}</select>
                </div>
                <div class="dsh-inline-field">
                  <label for="ws-f-thinking">Default thinking</label>
                  <select id="ws-f-thinking">${thinkingOptions()}</select>
                </div>
              </div>
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-label-primary);cursor:pointer">
                <input type="checkbox" id="ws-f-pstack" checked>
                <span><strong>Auto-inject vendored pstack skills</strong> into project session turns</span>
              </label>
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-label-secondary);cursor:pointer">
                <input type="checkbox" id="ws-f-start-session" checked>
                <span>Open an initial continuous session immediately</span>
              </label>
              <div class="dsh-inline-err" id="ws-new-err" role="alert"></div>
            </form>
          </div>
        </div>`;

      const goBack = () => {
        if (this._wsActiveId) location.hash = `#projects/${enc(this._wsActiveId)}`;
        else location.hash = '#projects';
      };
      mainEl.querySelector('#ws-new-back')?.addEventListener('click', goBack);
      mainEl.querySelector('#ws-new-cancel')?.addEventListener('click', goBack);

      const submit = async () => {
        const nameEl = mainEl.querySelector('#ws-f-name');
        const errEl = mainEl.querySelector('#ws-new-err');
        const btn = mainEl.querySelector('#ws-new-submit');
        const name = nameEl.value.trim();
        const dirPath = mainEl.querySelector('#ws-f-path').value.trim();
        if (!name && !dirPath) {
          errEl.textContent = 'Project name (or directory path) is required.';
          nameEl.focus();
          return;
        }
        btn.disabled = true;
        errEl.textContent = '';
        try {
          const ws = await this.api.post('/workspaces', {
            name: name || undefined,
            path: dirPath || undefined,
            description: mainEl.querySelector('#ws-f-desc').value.trim() || undefined,
            defaultAgent: mainEl.querySelector('#ws-f-agent').value || undefined,
            defaultThinking: mainEl.querySelector('#ws-f-thinking').value || undefined,
            pstackAutoSkills: mainEl.querySelector('#ws-f-pstack').checked,
          });
          this._wsForceDetail = true;
          if (mainEl.querySelector('#ws-f-start-session').checked) {
            const out = await this.api.post(`/workspaces/${enc(ws.id)}/sessions`, { title: 'New session' });
            this.toast('project created', ws.name);
            location.hash = `#projects/${enc(ws.id)}/sessions/${enc(out.session.id)}`;
          } else {
            this.toast('project created', ws.name);
            location.hash = `#projects/${enc(ws.id)}/tasks`;
          }
          await this.renderWorkspaces();
        } catch (err) {
          btn.disabled = false;
          errEl.textContent = err.message;
        }
      };

      mainEl.querySelector('#ws-new-submit')?.addEventListener('click', submit);
      mainEl.querySelector('#ws-new-form')?.addEventListener('submit', (ev) => { ev.preventDefault(); submit(); });
      mainEl.querySelector('#ws-f-name')?.focus();
    },

    _wsTurnsHTML(session, ws) {
      const turns = session.turns || [];
      if (!turns.length) {
        const starters = [
          'Architect the next feature and outline types & verification steps',
          'Audit recent changes for blast radius and potential regressions',
          'Debug a failing test from root causes and verify the fix end-to-end',
        ];
        return `
          <div class="ws-welcome">
            <h3><i data-lucide="sparkles"></i><span>${esc(session.title)}</span></h3>
            <p>Continuous working session in <strong>${esc(ws?.name || 'Project')}</strong>${ws?.path ? ` · <code>${esc(ws.path)}</code>` : ''}.</p>
            <p>Every message runs as a tracked Cowork turn with carried-over transcript context and <strong>${session.autoPstackSkills !== false ? 'automatic vendored pstack skill injection' : 'manual pstack skills'}</strong> — no manual <code>context.skill</code> flag required.</p>
            <div class="ws-starter-chips">
              ${starters.map(s => `<button type="button" class="ws-starter-chip" data-ws-starter="${esc(s)}">${esc(s)}</button>`).join('')}
            </div>
          </div>`;
      }

      return turns.map((turn, i) => {
        const isLast = i === turns.length - 1;
        const isActive = turn.status === 'pending' || turn.status === 'running';
        const skills = Array.isArray(turn.pstackSkills) ? turn.pstackSkills : [];
        const reasons = turn.pstackReasons || {};
        const a = turn.attention || { state: 'queued', line: '', unseen: false, reason: { kind: 'none' } };
        // The turn's task left the store (purged/deleted): keep the recorded response,
        // but say so instead of linking to a task and files that no longer exist.
        const removed = turn.taskId && turn.taskRemoved ? turn.taskRemoved : null;
        const removedDate = removed?.at ? new Date(removed.at).toLocaleString() : '';
        const removedLabel = !removed ? ''
          : removed.reason === 'purged' ? `purged${removed.at ? ' ' + timeAgo(removed.at) : ''}`
          : removed.reason === 'deleted' ? `deleted${removed.at ? ' ' + timeAgo(removed.at) : ''}`
          : removed.reason === 'session-expired' ? `deleted with an expired session${removed.at ? ' ' + timeAgo(removed.at) : ''}`
          : 'purged or deleted';
        const removedTitle = !removed ? ''
          : `This turn's task was ${removed.reason === 'unknown' ? 'purged or deleted' : removed.reason === 'session-expired' ? 'deleted when its session expired' : removed.reason}${removedDate ? ' on ' + removedDate : ''}. `
            + 'Its response is kept here; the task record and its files were removed.';
        const statusLabel = a.state === 'working' ? 'Working…'
          : a.state === 'done' ? 'Completed'
          : attnLabel(a.state);
        return `
          <article class="ws-turn" data-turn-id="${esc(turn.id)}">
            <div class="ws-turn-user">
              <div class="ws-turn-user-meta">
                <span>Turn #${turn.index}</span>
                <span>${esc(timeAgo(turn.createdAt))}</span>
              </div>
              <div class="ws-turn-user-text">${esc(turn.prompt)}</div>
              ${(turn.inputs?.length && turn.taskId && !removed) ? `
                <div class="ws-turn-attachments" aria-label="Attached files">
                  ${turn.inputs.map(f => turnInputChip(turn.taskId, f)).join('')}
                </div>` : ''}
            </div>
            <div class="ws-turn-agent">
              <div class="ws-turn-agent-head">
                <div class="ws-turn-agent-head-left">
                  ${attnGlyph(a.state, { unseen: a.unseen && isLast })}
                  <strong style="color:var(--dsw-label-primary)">${esc(statusLabel)}</strong>
                  ${a.unseen && isLast ? '<span class="attn-new-tag">New</span>' : ''}
                  ${turn.agent ? `<span class="dsh-tag">${esc(shortAgent(turn.agent))}</span>` : ''}
                  ${turn.completedAt ? `<span>· ${esc(timeAgo(turn.completedAt))}</span>` : ''}
                </div>
                ${turn.taskId ? (removed
                  ? `<span class="dsh-tag is-warn" data-task-removed="${esc(removed.reason)}" title="${esc(removedTitle)}">Task ${esc(turn.taskId.slice(0, 8))} · ${esc(removedLabel)}</span>`
                  : `<a class="dsh-btn-ghost" href="#tasks/${enc(turn.taskId)}" style="height:24px;padding:0 8px;font-size:11.5px">Task ${esc(turn.taskId.slice(0, 8))}</a>`) : ''}
              </div>
              ${skills.length ? `
                <div class="ws-pstack-strip" aria-label="Auto-injected pstack skills">
                  ${skills.map(sk => `<span class="ws-pstack-pill" title="${esc(reasons[sk] || 'Auto-resolved vendored pstack skill')}"><i data-lucide="sparkles"></i><span>${esc(sk)}</span></span>`).join('')}
                </div>` : ''}
              ${isActive && isLast && turn.taskId ? `
                <div class="dsh-terminal" data-ws-progress="${esc(turn.taskId)}">
                  <div class="dsh-terminal-head">
                    <span class="dsh-dot" data-state="in-progress"></span>
                    <span>Live session execution</span>
                  </div>
                  <pre class="dsh-terminal-body" id="ws-live-log">Waiting for agent output…</pre>
                </div>` : ''}
              ${this._wsTurnCalloutHTML(turn, a, isLast)}
              ${turn.response ? `<div class="ws-turn-markdown">${renderMarkdownSafe(turn.response)}</div>` : ''}
              ${removed ? `
                <div class="dsh-callout" role="note" data-ws-task-removed="${esc(turn.taskId)}">
                  <div><strong>Task ${esc(turn.taskId.slice(0, 8))} was ${esc(removed.reason === 'unknown' ? 'purged or deleted' : removed.reason)}${removedDate ? ' on ' + esc(removedDate) : ''}.</strong>
                  The response below is kept${(turn.outputs?.length || turn.artifacts?.length || turn.inputs?.length) ? `; its ${(turn.outputs?.length || 0) + (turn.artifacts?.length || 0) + (turn.inputs?.length || 0)} file(s) were removed with it` : ''}.</div>
                </div>` : ''}
              ${(!removed && (turn.outputs?.length || turn.artifacts?.length)) ? `
                <div class="dsh-chips">
                  ${(turn.outputs || []).map(f => turnFileChip(turn.taskId, f, 'outputs')).join('')}
                  ${(turn.artifacts || []).slice(0, 6).map(f => turnFileChip(turn.taskId, f, 'artifacts')).join('')}
                </div>` : ''}
            </div>
          </article>`;
      }).join('');
    },

    /** The inline callout a turn's attention calls for (inline because the person must act or know why). */
    _wsTurnCalloutHTML(turn, a, isLast) {
      const r = a.reason || { kind: 'none' };
      if (a.state === 'needs-you') {
        const why = r.autoAnswer === 'escalated' ? ` Auto-answer handed this to you${r.escalateReason ? `: ${esc(r.escalateReason)}` : ''}.`
          : r.autoAnswer === 'exhausted' ? ' Auto-answer used all its attempts.' : '';
        return `<div class="dsh-callout is-attn" role="note">
          ${attnGlyph('needs-you')}<div><strong>The agent asked for input.</strong> Reply in the session composer below to answer and resume automatically.${why}</div>
        </div>`;
      }
      if (a.state === 'concerns') {
        const gaps = Array.isArray(r.deliveryGaps) && r.deliveryGaps.length ? r.deliveryGaps : null;
        return `<div class="dsh-callout is-warn" role="note">
          ${attnGlyph('concerns')}
          <div class="ws-callout-body">
            <strong>Done with concerns.</strong>
            ${gaps ? `<div>Not proven: ${gaps.map(g => `<span class="dsh-tag is-warn">${esc(g)}</span>`).join(' ')}</div>` : ''}
            ${r.concerns ? `<div class="ws-callout-text">${esc(r.concerns)}</div>` : ''}
            ${isLast ? `<div class="ws-callout-actions">
              <button type="button" class="dsh-btn-ghost" data-ws-prove="${esc(turn.id)}">Ask the agent to prove it</button>
              ${a.unseen && a.subject ? `<button type="button" class="dsh-btn-ghost" data-ws-accept="${esc(a.subject)}" data-ws-accept-rev="${esc(a.revision)}">Accept</button>` : ''}
            </div>` : ''}
          </div>
        </div>`;
      }
      if (a.state === 'failed' && a.line) {
        return `<div class="dsh-callout is-error" role="note">${attnGlyph('failed')}<div>${esc(a.line)}</div></div>`;
      }
      if (a.state === 'waiting') {
        const next = r.nextCheckAt ? ` · next check ${esc(new Date(r.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}` : '';
        return `<div class="dsh-callout is-info" role="note">${attnGlyph('waiting')}<div>${esc(a.line)}${next}</div></div>`;
      }
      return '';
    },

    _wsBindTurnActions(turnsEl) {
      turnsEl.querySelectorAll('[data-ws-prove]').forEach(btn =>
        btn.addEventListener('click', () => {
          const turn = (this._wsCurrentSession?.turns || []).find(t => t.id === btn.dataset.wsProve);
          const r = turn?.attention?.reason || {};
          const input = this.contentEl.querySelector('#ws-composer-input');
          if (!input) return;
          input.value = Array.isArray(r.deliveryGaps) && r.deliveryGaps.length
            ? `Prove the unproven delivery stage(s): ${r.deliveryGaps.join(', ')}. For each, run the check and show the command and its observed output; fix anything that fails.`
            : `Address these concerns and show evidence for each fix (command + observed output): ${r.concerns || ''}`;
          input.focus();
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }));
      turnsEl.querySelectorAll('[data-ws-accept]').forEach(btn =>
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          await this._attnMarkSeen([{ subject: btn.dataset.wsAccept, revision: btn.dataset.wsAcceptRev }]);
          await this.renderWorkspaces({ soft: true });
        }));
      turnsEl.querySelectorAll('[data-ws-starter]').forEach(btn =>
        btn.addEventListener('click', () => {
          const input = this.contentEl.querySelector('#ws-composer-input');
          if (input) {
            input.value = btn.dataset.wsStarter;
            input.focus();
          }
        }));
    },

    _wsRenderSessionPane(mainEl, ws, session) {
      const canPause = session.status === 'working';
      const canResume = session.status === 'paused' || session.status === 'error';
      const extraRight = `
        ${canPause ? `<button type="button" class="dsh-btn-ghost" id="ws-sess-pause" title="Pause active turn"><i data-lucide="pause"></i><span>Pause</span></button>` : ''}
        ${canResume ? `<button type="button" class="dsh-btn-primary" id="ws-sess-resume" title="Resume session"><i data-lucide="play"></i><span>Resume</span></button>` : ''}
        <button type="button" class="dsh-icon-btn" id="ws-sess-fork" title="Fork session" aria-label="Fork session"><i data-lucide="git-branch"></i></button>
        <button type="button" class="dsh-icon-btn" id="ws-sess-new" title="New session" aria-label="New session"><i data-lucide="plus"></i></button>`;

      const agentOpts = [`<option value="">🤖 Auto</option>`]
        .concat(selectableAgentIds(this._wsAgents || {}).map(id =>
          `<option value="${esc(id)}">${esc(shortAgent(id))}</option>`)).join('');

      const autoOn = session.autoPstackSkills !== false && ws.pstackAutoSkills !== false;

      mainEl.innerHTML = `
        ${this._wsHeaderHTML(ws, 'session', extraRight, session.title)}
        <div class="ws-session-body">
          <div class="ws-turns-scroll" id="ws-turns-scroll">
            <div class="ws-turns-inner" id="ws-turns-inner">
              ${this._wsTurnsHTML(session, ws)}
            </div>
          </div>
          <div class="ws-composer-wrap">
            <form class="ws-composer" id="ws-composer-form">
              <div class="ws-composer-attachments" id="ws-comp-attachments" hidden></div>
              <textarea id="ws-composer-input" class="ws-composer-input" rows="2" placeholder="${session.status === 'wait-input' ? 'Reply to answer the agent and resume… (paste or drop files to attach)' : 'Message this continuous session… paste images or drop files to attach'}"></textarea>
              <input type="file" id="ws-comp-file" multiple hidden>
              <div class="ws-composer-bar">
                <div class="ws-composer-controls">
                  <button type="button" class="dsh-icon-btn ws-attach-btn" id="ws-comp-attach" title="Attach files (or paste / drag-and-drop)" aria-label="Attach files"><i data-lucide="paperclip"></i></button>
                  <select id="ws-comp-agent" class="ws-composer-select" aria-label="Session agent" data-routing-auto data-continue-from="${esc(session.agent || ws.defaultAgent || '')}">${agentOpts}</select>
                  <select id="ws-comp-thinking" class="ws-composer-select" aria-label="Thinking level">${thinkingOptions(session.thinking || ws.defaultThinking || '')}</select>
                  <button type="button" class="ws-pstack-toggle${autoOn ? ' is-on' : ''}" id="ws-comp-pstack" aria-pressed="${autoOn}" title="Automatically resolve & inject vendored pstack skills for each turn">
                    <i data-lucide="sparkles"></i><span>pstack: ${autoOn ? 'auto' : 'manual'}</span>
                  </button>
                </div>
                <button type="submit" class="dsh-btn-primary" id="ws-comp-send">
                  <i data-lucide="send"></i><span>Send</span>
                </button>
              </div>
            </form>
          </div>
        </div>`;

      this._wsBindHeader(mainEl, ws);
      const turnsEl = mainEl.querySelector('#ws-turns-inner');
      if (turnsEl) this._wsBindTurnActions(turnsEl);

      // Scroll to latest turn
      const scrollEl = mainEl.querySelector('#ws-turns-scroll');
      if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;

      const headTitleEl = mainEl.querySelector('#ws-sess-title');
      const startHeadRename = () => this._wsInlineRename(headTitleEl, session.id, session.title);
      headTitleEl?.addEventListener('dblclick', startHeadRename);
      mainEl.querySelector('#ws-sess-rename')?.addEventListener('click', startHeadRename);

      mainEl.querySelector('#ws-sess-pause')?.addEventListener('click', async () => {
        try {
          await this.api.post(`/sessions/${enc(session.id)}/pause`, {});
          this.toast('session paused', session.title);
          await this.renderWorkspaces({ soft: true });
        } catch (err) { this.toast('error', err.message); }
      });

      mainEl.querySelector('#ws-sess-resume')?.addEventListener('click', async () => {
        try {
          await this.api.post(`/sessions/${enc(session.id)}/resume`, {});
          this.toast('session resumed', session.title);
          await this.renderWorkspaces({ soft: true });
        } catch (err) { this.toast('error', err.message); }
      });

      mainEl.querySelector('#ws-sess-fork')?.addEventListener('click', async () => {
        try {
          const forked = await this.api.post(`/sessions/${enc(session.id)}/fork`, {});
          this.toast('session forked', forked.title);
          this._wsForceDetail = true;
          location.hash = `#projects/${enc(ws.id)}/sessions/${enc(forked.id)}`;
          await this.renderWorkspaces();
        } catch (err) { this.toast('error', err.message); }
      });

      mainEl.querySelector('#ws-sess-new')?.addEventListener('click', async () => {
        try {
          const out = await this.api.post(`/workspaces/${enc(ws.id)}/sessions`, { title: 'New session' });
          this._wsForceDetail = true;
          location.hash = `#projects/${enc(ws.id)}/sessions/${enc(out.session.id)}`;
          await this.renderWorkspaces();
        } catch (err) { this.toast('error', err.message); }
      });

      mainEl.querySelector('#ws-comp-pstack')?.addEventListener('click', async () => {
        try {
          const next = !(session.autoPstackSkills !== false);
          await this.api.patch(`/sessions/${enc(session.id)}`, { autoPstackSkills: next });
          this.toast('pstack auto-skills', next ? 'Enabled automatic pstack skills' : 'Switched to manual pstack skills');
          await this.renderWorkspaces({ soft: true });
        } catch (err) { this.toast('error', err.message); }
      });

      const inputEl = mainEl.querySelector('#ws-composer-input');
      const sendBtn = mainEl.querySelector('#ws-comp-send');
      const formEl = mainEl.querySelector('#ws-composer-form');
      const fileEl = mainEl.querySelector('#ws-comp-file');
      const attachEl = mainEl.querySelector('#ws-comp-attachments');

      // Pending attachments + draft text live on the app (keyed by session) so a
      // soft re-render (SSE refresh, clicking the attach button blurs the
      // textarea) does not drop them.
      this._wsPendingFiles = this._wsPendingFiles || {};
      this._wsDrafts = this._wsDrafts || {};
      const pending = () => (this._wsPendingFiles[session.id] = this._wsPendingFiles[session.id] || []);
      if (inputEl && this._wsDrafts[session.id]) inputEl.value = this._wsDrafts[session.id];
      inputEl?.addEventListener('input', () => { this._wsDrafts[session.id] = inputEl.value; });

      const renderPending = () => {
        if (!attachEl) return;
        for (const u of attachEl.querySelectorAll('img[data-blob]')) URL.revokeObjectURL(u.src);
        const files = pending();
        attachEl.hidden = !files.length;
        attachEl.innerHTML = files.map((f, i) => {
          const isImg = /^image\//.test(f.type);
          const preview = isImg
            ? `<img data-blob="1" src="${URL.createObjectURL(f)}" alt="">`
            : `<span class="ws-pending-icon">📎</span>`;
          return `<div class="ws-pending-file${isImg ? ' is-image' : ''}" title="${esc(f.name)} · ${fmtBytes(f.size)}">
              ${preview}
              <span class="ws-pending-name">${esc(f.name)}</span>
              <button type="button" class="ws-pending-rm" data-rm-idx="${i}" aria-label="Remove ${esc(f.name)}">×</button>
            </div>`;
        }).join('');
        attachEl.querySelectorAll('[data-rm-idx]').forEach(btn => btn.addEventListener('click', () => {
          pending().splice(Number(btn.dataset.rmIdx), 1);
          renderPending();
        }));
      };
      const addFiles = (list, { pasted = false } = {}) => {
        const files = Array.from(list || []).filter(f => f && f.size > 0);
        if (!files.length) return 0;
        pending().push(...(pasted ? files.map(namePastedFile) : files));
        renderPending();
        return files.length;
      };
      renderPending();

      mainEl.querySelector('#ws-comp-attach')?.addEventListener('click', () => fileEl?.click());
      fileEl?.addEventListener('change', () => {
        addFiles(fileEl.files);
        fileEl.value = '';
        inputEl?.focus();
      });
      // Clipboard: screenshots / copied images (and copied files) become
      // attachments; plain-text pastes fall through to the textarea untouched.
      inputEl?.addEventListener('paste', (ev) => {
        const items = Array.from(ev.clipboardData?.items || []);
        const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
        if (!files.length) return;
        ev.preventDefault();
        const n = addFiles(files, { pasted: true });
        if (n) this.toast('attached', `${n} file${n > 1 ? 's' : ''} from clipboard`);
      });
      formEl?.addEventListener('dragover', (ev) => {
        if (Array.from(ev.dataTransfer?.types || []).includes('Files')) {
          ev.preventDefault();
          formEl.classList.add('is-dragover');
        }
      });
      formEl?.addEventListener('dragleave', (ev) => {
        if (!formEl.contains(ev.relatedTarget)) formEl.classList.remove('is-dragover');
      });
      formEl?.addEventListener('drop', (ev) => {
        if (!ev.dataTransfer?.files?.length) return;
        ev.preventDefault();
        formEl.classList.remove('is-dragover');
        addFiles(ev.dataTransfer.files);
      });

      const sendPrompt = async () => {
        const prompt = (inputEl?.value || '').trim();
        const files = pending().slice();
        if (!prompt && !files.length) return;
        if (sendBtn.disabled) return;
        sendBtn.disabled = true;
        try {
          const routing = window.CoworkRouting ? window.CoworkRouting.readControl(mainEl, 'ws-comp-agent') : { agent: mainEl.querySelector('#ws-comp-agent')?.value };
          const agent = routing.agent || undefined;
          const thinking = mainEl.querySelector('#ws-comp-thinking')?.value || undefined;
          const body = { prompt, agent, thinking };
          if (!agent) { body.auto = true; if (routing.continuedFromAgent) body.continuedFromAgent = routing.continuedFromAgent; if (routing.prefer) body.prefer = routing.prefer; }
          if (files.length) body.inputs = await this.uploadInputFiles(files);
          const out = await this.api.post(`/sessions/${enc(session.id)}/messages`, body);
          inputEl.value = '';
          delete this._wsDrafts[session.id];
          this._wsPendingFiles[session.id] = [];
          renderPending();
          const skills = out?.turn?.pstackSkills || [];
          const attached = files.length ? ` · ${files.length} file${files.length > 1 ? 's' : ''} attached` : '';
          this.toast('turn queued', (skills.length ? `Auto pstack skills: ${skills.join(', ')}` : 'Sent to agent') + attached);
          await this.renderWorkspaces({ soft: true });
        } catch (err) {
          sendBtn.disabled = false;
          this.toast('error', err.message);
        }
      };

      mainEl.querySelector('#ws-composer-form')?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        sendPrompt();
      });
      inputEl?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          sendPrompt();
        }
      });
    },

    async _wsPollActiveProgress() {
      const box = this.contentEl?.querySelector('[data-ws-progress]');
      if (!box) return;
      const taskId = box.dataset.wsProgress;
      if (!taskId) return;
      try {
        const data = await this.api.get(`/inbox/${enc(taskId)}/progress`);
        const pre = box.querySelector('#ws-live-log');
        if (pre) {
          pre.textContent = data?.log || (data?.running ? 'Agent is working…' : `Status: ${data?.status || 'pending'}`);
          pre.scrollTop = pre.scrollHeight;
        }
        if (data && !data.running && data.status && data.status !== 'pending') {
          // Refresh once per (task, status) transition. Re-scheduling on every poll
          // turned a deleted task (status "unknown") into a render -> poll -> refresh
          // loop roughly every 700ms; the server now closes such turns, and this
          // guard keeps the client from looping on any stale terminal status.
          const key = `${taskId}:${data.status}`;
          if (this._wsProgressRefreshKey !== key) {
            this._wsProgressRefreshKey = key;
            this._wsScheduleRefresh();
          }
        }
      } catch { /* best-effort poll */ }
    },

    _wsRenderTasksPane(mainEl, ws, tasks) {
      const filter = this._wsTaskFilter || '';
      const filterDefs = [
        ['', 'All'], ['in-progress', 'Working'], ['pending', 'Pending'],
        ['wait-input', 'Waiting'], ['done', 'Done'], ['failed', 'Failed'],
      ];
      const agentOpts = [`<option value="">🤖 Auto</option>`]
        .concat(selectableAgentIds(this._wsAgents || {}).map(id =>
          `<option value="${esc(id)}"${id === (ws.defaultAgent || '') ? ' selected' : ''}>${esc(shortAgent(id))}</option>`)).join('');

      mainEl.innerHTML = `
        ${this._wsHeaderHTML(ws, 'tasks', `<button type="button" class="dsh-btn-primary" id="ws-toggle-new-task"><i data-lucide="plus"></i><span>New task</span></button>`, 'Project Tasks')}
        <div class="ws-panel-scroll">
          <div class="ws-panel-inner">
            <form class="ws-card" id="ws-quick-task-form" style="display:${this._wsTaskFormOpen ? 'flex' : 'none'}">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <strong style="font-size:14px">New task in ${esc(ws.name)}</strong>
                <button type="button" class="dsh-icon-btn" id="ws-close-task-form" aria-label="Close"><i data-lucide="x"></i></button>
              </div>
              <div class="dsh-inline-field">
                <label for="ws-qt-title">Title *</label>
                <input id="ws-qt-title" placeholder="Short imperative task title…" autocomplete="off">
              </div>
              <div class="dsh-inline-field">
                <label for="ws-qt-desc">Brief *</label>
                <textarea id="ws-qt-desc" rows="3" placeholder="What should the agent do? Vendored pstack skills resolve automatically."></textarea>
              </div>
              <div class="dsh-inline-drawer-grid">
                <div class="dsh-inline-field">
                  <label for="ws-qt-priority">Priority</label>
                  <select id="ws-qt-priority">
                    <option value="normal" selected>normal</option><option value="low">low</option>
                    <option value="high">high</option><option value="urgent">urgent</option>
                  </select>
                </div>
                <div class="dsh-inline-field">
                  <label for="ws-qt-agent">Agent</label>
                  <select id="ws-qt-agent" data-routing-auto>${agentOpts}</select>
                </div>
              </div>
              <div class="dsh-inline-drawer-foot">
                <span class="dsh-inline-err" id="ws-qt-err"></span>
                <button type="submit" class="dsh-btn-primary" id="ws-qt-submit"><i data-lucide="plus"></i><span>Create task</span></button>
              </div>
            </form>

            <div class="dsh-filters" role="group" aria-label="Filter project tasks">
              ${filterDefs.map(([k, label]) => `<button type="button" class="dsh-filter-tab${filter === k ? ' is-active' : ''}" data-ws-tf="${esc(k)}" aria-pressed="${filter === k}">${esc(label)}</button>`).join('')}
            </div>

            ${tasks.length ? `
              <div class="dsh-rows">
                ${tasks.map(t => {
                  const st = isTaskFailed(t) ? 'failed' : t.status;
                  const skills = Array.isArray(t.context?.pstackSkills) ? t.context.pstackSkills : [];
                  return `<a class="dsh-row" href="#tasks/${enc(t.id)}">
                    <span class="dsh-row-dot-wrap"><span class="dsh-dot" data-state="${esc(st)}"></span></span>
                    <span class="dsh-row-body">
                      <span class="dsh-row-top">
                        <span class="dsh-row-title">${esc(t.title)}</span>
                        <span class="dsh-row-time">${esc(timeAgo(t.createdAt))}</span>
                      </span>
                      <span class="dsh-row-meta">
                        <span>${esc(st)}</span>
                        ${t.context?.agent ? `<span class="dsh-meta-sep">·</span><span>${esc(shortAgent(t.context.agent))}</span>` : ''}
                        ${t.sessionId ? `<span class="dsh-tag is-business">session</span>` : ''}
                        ${skills.slice(0, 2).map(sk => `<span class="dsh-tag">⚡ ${esc(sk)}</span>`).join('')}
                      </span>
                    </span>
                  </a>`;
                }).join('')}
              </div>` : `
              <div class="dsh-empty-detail">
                <i data-lucide="inbox"></i>
                <p>No tasks in <strong>${esc(ws.name)}</strong>${filter ? ` matching "${esc(filter)}"` : ''}.</p>
                <button type="button" class="dsh-btn-primary" id="ws-empty-new-task"><i data-lucide="plus"></i><span>Create project task</span></button>
              </div>`}
          </div>
        </div>`;

      this._wsBindHeader(mainEl, ws);

      const toggleForm = (open) => {
        this._wsTaskFormOpen = open;
        const f = mainEl.querySelector('#ws-quick-task-form');
        if (f) f.style.display = open ? 'flex' : 'none';
        if (open) mainEl.querySelector('#ws-qt-title')?.focus();
      };
      mainEl.querySelector('#ws-toggle-new-task')?.addEventListener('click', () => toggleForm(!this._wsTaskFormOpen));
      mainEl.querySelector('#ws-empty-new-task')?.addEventListener('click', () => toggleForm(true));
      mainEl.querySelector('#ws-close-task-form')?.addEventListener('click', () => toggleForm(false));

      mainEl.querySelectorAll('[data-ws-tf]').forEach(btn =>
        btn.addEventListener('click', () => {
          this._wsTaskFilter = btn.dataset.wsTf;
          this.renderWorkspaces({ soft: true });
        }));

      mainEl.querySelector('#ws-quick-task-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const title = mainEl.querySelector('#ws-qt-title').value.trim();
        const description = mainEl.querySelector('#ws-qt-desc').value.trim();
        const errEl = mainEl.querySelector('#ws-qt-err');
        const submitBtn = mainEl.querySelector('#ws-qt-submit');
        if (!title || !description) {
          errEl.textContent = 'Title and brief are required.';
          return;
        }
        submitBtn.disabled = true;
        errEl.textContent = '';
        try {
          const routing = window.CoworkRouting ? window.CoworkRouting.readControl(mainEl, 'ws-qt-agent') : { agent: mainEl.querySelector('#ws-qt-agent').value };
          const agent = routing.agent || undefined;
          await this.api.post(`/workspaces/${enc(ws.id)}/tasks`, {
            title,
            description,
            priority: mainEl.querySelector('#ws-qt-priority').value,
            context: window.CoworkRouting ? window.CoworkRouting.applyToContext({}, routing) : (agent ? { agent } : {}),
          });
          this._wsTaskFormOpen = false;
          this.toast('task created', `Scoped to ${ws.name}`);
          await this.renderWorkspaces({ soft: true });
        } catch (err) {
          submitBtn.disabled = false;
          errEl.textContent = err.message;
        }
      });
    },

    _wsRenderSettings(mainEl, ws) {
      const agentOpts = [`<option value="">🤖 Auto — Cowork picks the best available agent</option>`]
        .concat(selectableAgentIds(this._wsAgents || {}).map(id =>
          `<option value="${esc(id)}"${id === (ws.defaultAgent || '') ? ' selected' : ''}>${esc(id)}</option>`)).join('');
      const selectedSkills = new Set(ws.pinnedSkills || []);
      const allSkills = this._wsPstack?.skills || [];
      const dlv = ws.delivery || {};
      const dlvStages = [
        ['', 'Off — only do what each message asks'],
        ['verify', 'Verify (build + tests)'],
        ['commit', 'Verify → commit'],
        ['pr', 'Verify → commit → open PR'],
        ['merge', 'Verify → commit → PR → reviewed merge + sync'],
        ['deploy', 'Verify → commit → PR → reviewed merge + sync → redeploy'],
      ].map(([v, label]) => `<option value="${v}"${v === (dlv.through || '') ? ' selected' : ''}>${esc(label)}</option>`).join('');
      const taskCount = Number(ws.taskCount) || 0;
      const deleteDesc = (withTasks) => withTasks
        ? 'Deleting this project removes its sessions and permanently deletes all of its tasks and their outputs. Running tasks are stopped.'
        : 'Deleting this project removes its sessions. Its tasks are kept in the Inbox, unlinked from the project.';

      mainEl.innerHTML = `
        ${this._wsHeaderHTML(ws, 'settings', `<button type="button" class="dsh-btn-primary" id="ws-set-save"><i data-lucide="check"></i><span>Save</span></button>`, 'Project Settings')}
        <div class="ws-panel-scroll">
          <div class="ws-panel-inner">
            <form class="ws-card" id="ws-set-form">
              <div class="dsh-inline-field">
                <label for="ws-s-name">Project name</label>
                <input id="ws-s-name" value="${esc(ws.name)}">
              </div>
              <div class="dsh-inline-field">
                <label for="ws-s-path">Directory path</label>
                <input id="ws-s-path" value="${esc(ws.path || '')}" placeholder="/path/to/project">
              </div>
              <div class="dsh-inline-field">
                <label for="ws-s-desc">Project brief</label>
                <textarea id="ws-s-desc" rows="3">${esc(ws.description || '')}</textarea>
              </div>
              <div class="dsh-inline-drawer-grid">
                <div class="dsh-inline-field">
                  <label for="ws-s-agent">Default agent</label>
                  <select id="ws-s-agent">${agentOpts}</select>
                </div>
                <div class="dsh-inline-field">
                  <label for="ws-s-thinking">Default thinking</label>
                  <select id="ws-s-thinking">${thinkingOptions(ws.defaultThinking || '')}</select>
                </div>
              </div>
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
                <input type="checkbox" id="ws-s-pstack"${ws.pstackAutoSkills !== false ? ' checked' : ''}>
                <span><strong>Automatically resolve & inject vendored pstack skills</strong> into project sessions</span>
              </label>
              <div class="dsh-inline-field">
                <label>Pinned vendored pstack skills (always active in this project)</label>
                <div class="ws-skill-grid" id="ws-s-skills">
                  ${allSkills.map(sk => `<button type="button" class="ws-skill-chip${selectedSkills.has(sk) ? ' is-selected' : ''}" data-ws-skill="${esc(sk)}" aria-pressed="${selectedSkills.has(sk)}">${esc(sk)}</button>`).join('') || '<span style="font-size:12px;color:var(--dsw-label-caption)">No vendored pstack skills found.</span>'}
                </div>
              </div>
              <div class="dsh-inline-field">
                <label for="ws-s-dlv">Delivery: carry every code change through</label>
                <select id="ws-s-dlv">${dlvStages}</select>
              </div>
              <div class="dsh-inline-drawer-grid">
                <div class="dsh-inline-field">
                  <label for="ws-s-dlv-verify">Verify command</label>
                  <input id="ws-s-dlv-verify" value="${esc(dlv.verifyCommand || '')}" placeholder="repo's documented build + tests">
                </div>
                <div class="dsh-inline-field">
                  <label for="ws-s-dlv-branch">Target branch</label>
                  <input id="ws-s-dlv-branch" value="${esc(dlv.targetBranch || '')}" placeholder="main">
                </div>
              </div>
              <div class="dsh-inline-drawer-grid">
                <div class="dsh-inline-field">
                  <label for="ws-s-dlv-deploy">Deploy command (needed for redeploy)</label>
                  <input id="ws-s-dlv-deploy" value="${esc(dlv.deployCommand || '')}" placeholder="e.g. deploy/redeploy.sh">
                </div>
                <div class="dsh-inline-field">
                  <label for="ws-s-dlv-live">Live check</label>
                  <input id="ws-s-dlv-live" value="${esc(dlv.liveCheck || '')}" placeholder="URL or command">
                </div>
              </div>
              <div class="dsh-inline-err" id="ws-set-err"></div>
            </form>

            <div class="ws-card" style="border-color:color-mix(in srgb, var(--dsw-error) 35%, transparent)">
              <strong style="color:var(--dsw-error);font-size:13.5px">Danger Zone</strong>
              <p style="font-size:13px;color:var(--dsw-label-secondary)" id="ws-set-delete-desc">${deleteDesc(true)}</p>
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
                <input type="checkbox" id="ws-set-delete-tasks" checked>
                <span><strong>Also delete related tasks</strong>${taskCount ? ` (${taskCount} task${taskCount === 1 ? '' : 's'}, including their outputs)` : ''}</span>
              </label>
              <div>
                <button type="button" class="dsh-btn-ghost is-danger" id="ws-set-delete"><i data-lucide="trash-2"></i><span>Delete project</span></button>
              </div>
            </div>
          </div>
        </div>`;

      this._wsBindHeader(mainEl, ws);

      mainEl.querySelectorAll('[data-ws-skill]').forEach(chip =>
        chip.addEventListener('click', () => {
          const sk = chip.dataset.wsSkill;
          if (selectedSkills.has(sk)) selectedSkills.delete(sk);
          else selectedSkills.add(sk);
          chip.classList.toggle('is-selected', selectedSkills.has(sk));
          chip.setAttribute('aria-pressed', String(selectedSkills.has(sk)));
        }));

      mainEl.querySelector('#ws-set-save')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const errEl = mainEl.querySelector('#ws-set-err');
        btn.disabled = true;
        errEl.textContent = '';
        try {
          await this.api.patch(`/workspaces/${enc(ws.id)}`, {
            name: mainEl.querySelector('#ws-s-name').value.trim(),
            path: mainEl.querySelector('#ws-s-path').value.trim() || null,
            description: mainEl.querySelector('#ws-s-desc').value.trim() || null,
            defaultAgent: mainEl.querySelector('#ws-s-agent').value || null,
            defaultThinking: mainEl.querySelector('#ws-s-thinking').value || null,
            pstackAutoSkills: mainEl.querySelector('#ws-s-pstack').checked,
            pinnedSkills: [...selectedSkills],
            delivery: (() => {
              const through = mainEl.querySelector('#ws-s-dlv').value;
              if (!through) return null;
              const val = id => mainEl.querySelector(id).value.trim() || undefined;
              return { through, verifyCommand: val('#ws-s-dlv-verify'), targetBranch: val('#ws-s-dlv-branch'), deployCommand: val('#ws-s-dlv-deploy'), liveCheck: val('#ws-s-dlv-live') };
            })(),
          });
          this.toast('project saved', 'Updated project settings');
          await this.renderWorkspaces({ soft: true });
        } catch (err) {
          btn.disabled = false;
          errEl.textContent = err.message;
        }
      });

      mainEl.querySelector('#ws-set-delete-tasks')?.addEventListener('change', (ev) => {
        const d = mainEl.querySelector('#ws-set-delete-desc');
        if (d) d.textContent = deleteDesc(ev.currentTarget.checked);
      });

      mainEl.querySelector('#ws-set-delete')?.addEventListener('click', async () => {
        const deleteTasks = mainEl.querySelector('#ws-set-delete-tasks')?.checked !== false;
        const msg = deleteTasks
          ? `Delete project "${ws.name}", its sessions and ${taskCount ? `all ${taskCount} related task${taskCount === 1 ? '' : 's'}` : 'all related tasks'}? Running tasks are stopped. This cannot be undone.`
          : `Delete project "${ws.name}" and its sessions? Its tasks will be kept in the Inbox, unlinked from the project.`;
        if (!confirm(msg)) return;
        try {
          const out = await this.api.del(`/workspaces/${enc(ws.id)}?deleteTasks=${deleteTasks ? 'true' : 'false'}`);
          this.toast('project deleted', deleteTasks
            ? `${ws.name} · ${out?.deletedTasks ?? 0} task(s) deleted`
            : `${ws.name} · ${out?.detachedTasks ?? 0} task(s) kept in Inbox`);
          this._wsActiveId = null;
          this._wsActiveSessionId = null;
          location.hash = '#projects';
          await this.renderWorkspaces();
        } catch (err) { this.toast('error', err.message); }
      });
    },
  });
})();
