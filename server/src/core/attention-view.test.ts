import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ATTENTION_META, ATTENTION_RANK, ATTENTION_STATES } from './attention.js';

// The dashboard half of the Attention Hub (public/js/attention-view.js +
// the turn callouts in workspaces-view.js), rendered with the REAL shipped
// files in a VM the way index.html loads them. The server decides every
// state; these tests pin what the UI promises on top of that:
//   - one labelled glyph per state (never colour alone), quiet once seen
//   - panel order: questions first and never folded; other groups fold at 5
//   - the first-paint fallback stays identical to the server's ATTENTION_META

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '../..');

function load() {
  const appSrc = fs.readFileSync(path.join(serverDir, 'public/js/app.js'), 'utf8');
  const pick = (re: RegExp) => {
    const m = appSrc.match(re);
    assert.ok(m, `app.js no longer defines ${re}`);
    return m[0];
  };
  const prelude = [
    pick(/function esc\(s\) \{[\s\S]*?\n\}/),
    pick(/function timeAgo\(iso\) \{[\s\S]*?\n\}/),
    pick(/const MEDIA_KIND = \[[\s\S]*?\];/),
    pick(/function mediaKindFor\(f\) \{.*\}/),
    pick(/const TEXT_RE = .*;/),
    pick(/const HTML_RE = .*;/),
  ].join('\n');
  const warnings: string[] = [];
  const ctx: any = {
    document: {}, localStorage: { getItem: () => null, setItem() {} },
    console: { ...console, warn: (m: string) => warnings.push(m) },
  };
  ctx.window = ctx; // in the browser `window` is the global
  vm.createContext(ctx);
  vm.runInContext(`${prelude}\nclass App {}\nfunction shortAgent(a) { return a; }\nthis.App = App;`, ctx);
  for (const f of ['public/js/workspaces-view.js', 'public/js/attention-view.js']) {
    vm.runInContext(fs.readFileSync(path.join(serverDir, f), 'utf8'), ctx);
  }
  return { ctx, proto: ctx.App.prototype, warnings };
}

/** VM-realm objects → this realm, so deepEqual compares values, not prototypes. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

const item = (state: string, n: number, extra: Record<string, unknown> = {}) => ({
  subject: `task:${state}-${n}`, kind: 'task', state, title: `${state} ${n}`, line: `${state} line ${n}`,
  revision: `${state}:r${n}`, unseen: true, href: `#tasks/${state}-${n}`,
  updatedAt: new Date().toISOString(), workspaceName: 'Proj', ...extra,
});

test('every state renders one labelled glyph (role=img + aria-label), quiet check once a done result is seen', () => {
  const { ctx } = load();
  for (const s of ATTENTION_STATES) {
    const html: string = ctx.attnGlyph(s, { unseen: true });
    assert.match(html, /role="img"/, s);
    assert.match(html, new RegExp(`aria-label="${ATTENTION_META[s].label}"`), s);
    assert.match(html, new RegExp(`data-lucide="${ATTENTION_META[s].icon}"`), s);
    assert.match(html, new RegExp(`data-tone="${ATTENTION_META[s].tone}"`), s);
  }
  const seenDone: string = ctx.attnGlyph('done', { unseen: false });
  assert.match(seenDone, /data-tone="quiet"/);
  assert.match(seenDone, /data-lucide="check"/);
});

test('unknown state from a newer server renders a labelled fallback and warns once (skew is visible, not blank)', () => {
  const { ctx, warnings } = load();
  const a: string = ctx.attnGlyph('brand-new-state');
  ctx.attnGlyph('brand-new-state');
  assert.match(a, /aria-label="brand-new-state"/);
  assert.equal(warnings.length, 1);
  assert.equal(ctx.attnRank('brand-new-state'), 99);
});

test('first-paint fallback meta is identical to the server ATTENTION_META / ATTENTION_RANK', () => {
  const { ctx } = load();
  for (const s of ATTENTION_STATES) {
    assert.equal(ctx.attnLabel(s), ATTENTION_META[s].label, s);
    assert.equal(ctx.attnRank(s), ATTENTION_RANK[s], s);
  }
});

test('panel: needs-you first and never folded; failed/concerns/new results fold at 5 with "Show N more"', () => {
  const { proto } = load();
  const items = [
    ...Array.from({ length: 7 }, (_, i) => item('done', i)),
    ...Array.from({ length: 7 }, (_, i) => item('needs-you', i)),
    ...Array.from({ length: 6 }, (_, i) => item('failed', i)),
  ];
  const self = Object.create(proto);
  const html: string = self._attnPanelHTML({ items });
  const order = [...html.matchAll(/data-attn-group="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(order, ['needs-you', 'failed', 'done']);
  const rowsIn = (g: string) => {
    const seg = html.split(`data-attn-group="${g}"`)[1].split('data-attn-group=')[0];
    return (seg.match(/class="attn-row[" ]/g) || []).length;
  };
  assert.equal(rowsIn('needs-you'), 7, 'questions are never folded');
  assert.equal(rowsIn('failed'), 5);
  assert.equal(rowsIn('done'), 5);
  assert.match(html, /data-attn-expand="failed">Show 1 more/);
  assert.match(html, /data-attn-expand="done">Show 2 more/);
  assert.doesNotMatch(html, /data-attn-seen-group="needs-you"/, 'questions cannot be bulk-dismissed');
  assert.match(html, /data-attn-seen-group="done"/);
  // Rows stay plain links (no role override) and carry the revision the seen-mark needs.
  assert.doesNotMatch(html, /role="listitem"/);
  assert.match(html, /href="#tasks\/needs-you-0"[\s\S]*?data-attn-revision="needs-you:r0"/);
});

test('panel: a focused row deep in a folded group stays visible; expanding shows all', () => {
  const { proto } = load();
  const items = Array.from({ length: 9 }, (_, i) => item('failed', i));
  const self = Object.create(proto);
  self._attnFocus = 'task:failed-7';
  let html: string = self._attnPanelHTML({ items });
  assert.match(html, /data-attn-subject="task:failed-7"/);
  assert.match(html, /Show 1 more/);
  self._attnExpanded = { failed: true };
  html = self._attnPanelHTML({ items });
  assert.equal((html.match(/class="attn-row[" ]/g) || []).length, 9);
});

test('panel: empty snapshot says "You\'re all caught up" as a status region', () => {
  const { proto } = load();
  const html: string = Object.create(proto)._attnPanelHTML({ items: [] });
  assert.match(html, /role="status"[\s\S]*You're all caught up/);
});

test('turn callouts: concerns show unproven stages + prove/accept on the last turn; needs-you explains auto-answer escalation', () => {
  const { proto } = load();
  const self = Object.create(proto);
  const concerns = {
    state: 'concerns', unseen: true, subject: 'task:abc', revision: 'concerns:2026-12-30T00:00:00Z',
    reason: { kind: 'concerns', concerns: 'deploy not proven', deliveryGaps: ['deploy'] },
  };
  const last: string = self._wsTurnCalloutHTML({ id: 't9' }, concerns, true);
  assert.match(last, /Not proven:[\s\S]*>deploy</);
  assert.match(last, /data-ws-prove="t9"/);
  assert.match(last, /data-ws-accept="task:abc" data-ws-accept-rev="concerns:2026-12-30T00:00:00Z"/);
  const older: string = self._wsTurnCalloutHTML({ id: 't1' }, concerns, false);
  assert.doesNotMatch(older, /data-ws-prove|data-ws-accept/, 'actions only on the live (last) turn');
  const seen: string = self._wsTurnCalloutHTML({ id: 't9' }, { ...concerns, unseen: false }, true);
  assert.doesNotMatch(seen, /data-ws-accept/, 'already-read concerns need no Accept');

  const ask: string = self._wsTurnCalloutHTML({ id: 't2' }, {
    state: 'needs-you', reason: { kind: 'question', questions: ['Which env?'], autoAnswer: 'escalated', escalateReason: 'needs a human decision' },
  }, true);
  assert.match(ask, /is-attn/);
  assert.match(ask, /Auto-answer handed this to you: needs a human decision/);
  assert.equal(self._wsTurnCalloutHTML({ id: 't3' }, { state: 'done', reason: { kind: 'none' } }, true), '');
});

// ── Seen only when actually on screen ────────────────────────────────────────

test('attnVisibleEnough: half of a short result, or half the pane for a report taller than the pane', () => {
  const { ctx } = load();
  const pane = { top: 100, bottom: 700 }; // 600px pane
  const v = (top: number, bottom: number) => ctx.attnVisibleEnough({ top, bottom }, pane);
  assert.equal(v(100, 300), true, 'short result fully shown');
  assert.equal(v(550, 750), true, '150 of 200px shown');
  assert.equal(v(620, 820), false, '80 of 200px shown');
  // A 3000px report scrolled to its end (what _wsRenderSessionPane does): ratio is
  // 600/3000 = 0.2, so an intersectionRatio >= 0.5 rule would never mark it seen.
  assert.equal(v(-2300, 700), true, 'long report filling the pane');
  assert.equal(v(500, 3500), false, 'long report only peeking 200px into the pane');
  assert.equal(v(400, 3400), true, 'long report covering half the pane');
  assert.equal(v(800, 900), false, 'below the pane');
  assert.equal(ctx.attnVisibleEnough({ top: 0, bottom: 0 }, pane), false, 'empty element');
  assert.equal(ctx.attnVisibleEnough({ top: 0, bottom: 100 }, { top: 0, bottom: 0 }), false, 'collapsed pane');
});

function seenHarness(elRect: { top: number; bottom: number }) {
  const { ctx, proto } = load();
  ctx.innerHeight = 900;
  ctx.document.visibilityState = 'visible';
  let focused = true;
  ctx.document.hasFocus = () => focused;
  const self = Object.create(proto);
  const marks: any[] = [];
  self._attnMarkSeen = async (m: any[]) => { marks.push(...m); };
  const el = { isConnected: true, getBoundingClientRect: () => elRect };
  self._attnWatched = { subject: 'task:a', revision: 'done:1', el, pane: { getBoundingClientRect: () => ({ top: 100, bottom: 700 }) } };
  return { ctx, self, marks, el, setFocus: (f: boolean) => { focused = f; } };
}

test('seen gate: a long on-screen report is marked once, and only with the tab visible and the window focused', async () => {
  const h = seenHarness({ top: -2300, bottom: 700 });
  h.ctx.document.visibilityState = 'hidden';
  h.self._attnCheckOnScreen();
  assert.equal(h.marks.length, 0, 'background tab marks nothing');
  h.ctx.document.visibilityState = 'visible';
  h.setFocus(false);
  h.self._attnCheckOnScreen();
  assert.equal(h.marks.length, 0, 'unfocused window marks nothing');
  h.setFocus(true);
  h.self._attnCheckOnScreen();
  h.self._attnCheckOnScreen();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(plain(h.marks), [{ subject: 'task:a', revision: 'done:1' }], 'marked exactly once');
});

test('seen gate: scrolled away marks nothing; a turn that left the DOM stops the watch', () => {
  const off = seenHarness({ top: 800, bottom: 1200 });
  off.self._attnCheckOnScreen();
  assert.equal(off.marks.length, 0);
  const gone = seenHarness({ top: 100, bottom: 300 });
  gone.el.isConnected = false;
  gone.self._attnCheckOnScreen();
  assert.equal(gone.marks.length, 0);
  assert.equal(gone.self._attnWatched, null, 'navigating away releases the watch');
});

test('mark-unread on the open session sticks: the watcher does not re-mark it until another session is opened', async () => {
  const { proto } = load();
  const self = Object.create(proto);
  const posts: any[] = [];
  self.api = { post: async (p: string, b: any) => { posts.push([p, b]); return {}; } };
  self._attnRefresh = async () => {};
  self.contentEl = { querySelector: () => { throw new Error('must not look for a target to watch'); } };
  const session = { attention: { subject: 'task:a', revision: 'done:1', unseen: true } };
  self._attnOpenSubject = 'task:a';
  await self._attnMarkUnseen('task:a');
  assert.deepEqual(plain(posts), [['/attention/unseen', { subject: 'task:a' }]]);
  self._attnWatchSession(session);
  assert.equal(self._attnWatched, null, 'no watch on a session the person just marked unread');
  self._attnWatchSession({ attention: { subject: 'task:b', revision: 'done:2', unseen: false } });
  assert.equal(self._attnKeepUnread, null, 'opening another session releases keep-unread');
});

// ── Panel keyboard ──────────────────────────────────────────────────────────

function keyHarness() {
  const { ctx, proto } = load();
  ctx.location = { hash: '' };
  const mkRow = (id: string) => {
    const row: any = {
      dataset: { attnSubject: `task:${id}`, attnRevision: `done:${id}`, attnUnseen: '1' },
      classList: { toggle() {} }, focus() { ctx.document.activeElement = row; },
      getAttribute: (n: string) => (n === 'href' ? `#tasks/${id}` : null),
      closest: (sel: string) => (sel === '.attn-row' ? row : null),
    };
    return row;
  };
  const rows = [mkRow('a'), mkRow('b'), mkRow('c')];
  const button = { closest: () => null };
  const panel: any = { querySelectorAll: () => rows, querySelector: () => null, closest: () => null };
  const self = Object.create(proto);
  const seen: any[] = [];
  self._attnMarkSeen = async (m: any[]) => { seen.push(...m); };
  const key = (k: string) => {
    let prevented = false;
    self._attnPanelKey(panel, { key: k, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  return { ctx, self, rows, panel, button, seen, key };
}

test('panel keys act on the FOCUSED row, not a stale clicked one; Enter on a row or button stays native', () => {
  const h = keyHarness();
  h.self._attnFocus = 'task:a'; // clicked earlier
  h.ctx.document.activeElement = h.rows[1]; // then Tabbed to B
  assert.equal(h.key('Enter'), false, 'Enter on a focused row is the link\'s own activation');
  assert.equal(h.ctx.location.hash, '', 'not hijacked to the stale row');
  h.key('e');
  assert.deepEqual(h.seen.map(m => m.subject), ['task:b'], 'e marks the focused row');
  assert.equal(h.self._attnFocus, 'task:c', 'and moves on');
  h.ctx.document.activeElement = h.button; // "Show N more" / "Mark all read"
  assert.equal(h.key('Enter'), false, 'Enter on a panel button activates the button');
  h.ctx.document.activeElement = h.panel;
  h.self._attnFocus = 'task:a';
  assert.equal(h.key('Enter'), true);
  assert.equal(h.ctx.location.hash, '#tasks/a', 'from the panel itself, Enter opens the current row');
  h.ctx.document.activeElement = h.rows[0];
  h.key('j');
  assert.equal(h.ctx.document.activeElement, h.rows[1]);
  h.key('k'); h.key('k');
  assert.equal(h.ctx.document.activeElement, h.rows[0], 'clamped at the top');
});

test('Inbox fold: shell follows the saved pref, the toggle hides the list and saves it, keys skip a folded list', () => {
  const { ctx, proto } = load();
  const store: Record<string, string> = {};
  ctx.localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } };
  const self = Object.create(proto);
  self._dshLoadPrefs = (k: string, d: any) => ({ ...d, ...JSON.parse(store[k] || '{}') });
  self._dshSavePrefs = (k: string, p: any) => { store[k] = JSON.stringify({ ...JSON.parse(store[k] || '{}'), ...p }); };

  let html: string = self._attnPanelShellHTML();
  assert.match(html, /data-attn-collapse aria-expanded="true"/, 'expanded by default');
  assert.doesNotMatch(html, /id="attn-panel-body" hidden/);

  const body: any = { hidden: false };
  const btn: any = { attrs: {} as Record<string, string>, setAttribute(n: string, v: string) { this.attrs[n] = v; }, title: '' };
  const classes = new Set<string>();
  const panel: any = {
    classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) },
    querySelector: (sel: string) => (sel === '#attn-panel-body' ? body : sel === '[data-attn-collapse]' ? btn : null),
    querySelectorAll: () => [{ dataset: {} }],
  };
  self._attnSetPanelCollapsed(panel, true);
  assert.equal(body.hidden, true, 'list hidden');
  assert.equal(btn.attrs['aria-expanded'], 'false');
  assert.ok(classes.has('is-collapsed'));
  assert.equal(self._attnPanelCollapsed(), true, 'saved');
  html = self._attnPanelShellHTML();
  assert.match(html, /aria-expanded="false"/, 'a rebuilt panel (reload, coming back to Projects) stays folded');
  assert.match(html, /id="attn-panel-body" hidden/);

  let prevented = false;
  self._attnPanelKey(panel, { key: 'j', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false, 'j/k do nothing on a folded list');

  self._attnSetPanelCollapsed(panel, false);
  assert.equal(body.hidden, false);
  assert.equal(self._attnPanelCollapsed(), false);
});

test('rows read from the panel stay (shown read) so u can undo; they come back unread from the snapshot', async () => {
  const { proto } = load();
  const self = Object.create(proto);
  self.api = { post: async () => ({}) };
  self._attnRefresh = async () => {};
  const it = item('failed', 1);
  self._attnSnap = { items: [it, item('needs-you', 1)] };
  await self._attnMarkSeen([{ subject: it.subject, revision: it.revision }]);
  self._attnSnap = { items: [item('needs-you', 1)] }; // the server drops read items
  let html: string = self._attnPanelHTML(self._attnSnap);
  assert.match(html, /data-attn-subject="task:failed-1"[^>]*data-attn-unseen="0"/, 'still listed, as read');
  assert.doesNotMatch(html.split('data-attn-group="failed"')[1].split('attn-rows')[0], /ws-count-pill/, 'a read-only leftover adds nothing to the group count');
  self._attnSnap = { items: [item('needs-you', 1), it] }; // u → unseen again
  html = self._attnPanelHTML(self._attnSnap);
  assert.equal((html.match(/data-attn-subject="task:failed-1"/g) || []).length, 1, 'listed once');
  assert.match(html, /data-attn-subject="task:failed-1"[^>]*data-attn-unseen="1"/);
});

// ── Inbox on the Tasks page: rows open in place ─────────────────────────────

test('Inbox rows: a task (session turn too) links to its task in Tasks; a goal keeps its Goals link', () => {
  const { proto } = load();
  const self = Object.create(proto);
  const session = self._attnRowHTML(item('done', 1, { taskId: 't 1', href: '#workspaces/w/sessions/s' }), 0);
  assert.match(session, /href="#tasks\/t%201"/, 'session turn opens as a task on the Tasks page');
  assert.match(session, /data-attn-task="t 1"/);
  const plainTask = self._attnRowHTML(item('failed', 2, { taskId: 'x' }), 1);
  assert.match(plainTask, /href="#tasks\/x"/);
  const goal = self._attnRowHTML(item('needs-you', 3, { kind: 'goal', subject: 'goal:g', goalId: 'g', taskId: 'gt', href: '#goals/g' }), 2);
  assert.match(goal, /href="#goals\/g"/, 'a goal is not a task: it opens on Goals');
  assert.doesNotMatch(goal, /data-attn-task/);
});

function openHarness(page: string) {
  const { ctx, proto } = load();
  ctx.location = { hash: '' };
  const self = Object.create(proto);
  const opened: any[] = [];
  self.currentPage = { type: page };
  self.contentEl = { querySelector: (sel: string) => (sel === '#tasks-page' && page === 'tasks' ? {} : null) };
  self.selectInboxTask = (id: string, opts: any) => { opened.push([id, plain(opts)]); };
  return { ctx, self, opened };
}

test('Inbox open: on Tasks a task row opens in the detail pane (no page switch); elsewhere it follows the link', () => {
  const on = openHarness('tasks');
  const row = { dataset: { attnTask: 't1', attnSubject: 'task:t1' } };
  assert.equal(on.self._attnOpenRow(row), true);
  assert.deepEqual(on.opened, [['t1', { reveal: true }]]);
  assert.equal(on.self._attnOpenedTask, 't1', 'remembered so a list refresh does not close it');
  assert.equal(on.ctx.location.hash, '', 'the hash is not changed (selectInboxTask replaces it in place)');
  assert.equal(on.self._attnOpenRow({ dataset: { attnSubject: 'goal:g' } }), false, 'goal rows follow their link');
  const off = openHarness('workspaces');
  assert.equal(off.self._attnOpenRow(row), false, 'not on Tasks: the caller follows the link');
  assert.equal(off.opened.length, 0);
});

test('Inbox click: a plain click opens in place and cancels the link; ctrl/⌘/middle-click keeps "open in new tab"', () => {
  const h = openHarness('tasks');
  let onClick: any;
  const panel: any = { dataset: {}, addEventListener: (type: string, fn: any) => { if (type === 'click') onClick = fn; } };
  h.self._attnBindPanel(panel);
  const row = { dataset: { attnTask: 't1', attnSubject: 'task:t1' } };
  const click = (extra: Record<string, unknown> = {}) => {
    let prevented = false;
    const target = { closest: (sel: string) => (sel === '.attn-row' ? row : null) };
    onClick({ target, button: 0, preventDefault: () => { prevented = true; }, ...extra });
    return prevented;
  };
  assert.equal(click(), true);
  assert.equal(h.opened.length, 1);
  assert.equal(click({ ctrlKey: true }), false);
  assert.equal(click({ metaKey: true }), false);
  assert.equal(click({ button: 1 }), false);
  assert.equal(h.opened.length, 1, 'modified clicks are left to the browser');
});

test('Inbox seen gate in Tasks: the open task is watched only while its Inbox item is unread; same revision keeps the watch', () => {
  const { ctx, proto } = load();
  ctx.requestAnimationFrame = () => 1; ctx.cancelAnimationFrame = () => {};
  const self = Object.create(proto);
  const scroll = { addEventListener() {}, removeEventListener() {} };
  const result = { isConnected: true, closest: (sel: string) => (sel === '.dsh-detail-scroll' ? scroll : null) };
  const preview = { closest: (sel: string) => (sel === '.dsh-section' ? result : null) };
  const pane = { querySelector: (sel: string) => (sel === '[data-detail-task]' ? { dataset: { detailTask: 't1' } } : sel === '.dsh-result-preview' ? preview : null) };
  self.contentEl = { querySelector: (sel: string) => (sel === '#task-detail-pane' ? pane : null) };
  self._attnCheckOnScreen = () => {};
  self._attnSnap = { items: [item('done', 1, { subject: 'task:t1', taskId: 't1', revision: 'done:r1' })] };
  self._attnWatchTask('t1');
  assert.equal(self._attnWatched?.el, result, 'watches the Result section');
  assert.equal(self._attnWatched?.pane, scroll, 'measured against the detail pane\'s scroller');
  const first = self._attnWatched;
  self._attnWatchTask('t1');
  assert.equal(self._attnWatched, first, 'a snapshot refresh with the same revision leaves the watch alone');
  self._attnWatchTask('other');
  assert.equal(self._attnWatched, null, 'a task not in the Inbox marks nothing');
  self._attnSnap = { items: [item('done', 1, { subject: 'task:t1', taskId: 't1', unseen: false })] };
  self._attnWatchTask('t1');
  assert.equal(self._attnWatched, null, 'already read: nothing to watch');
});

test('nav badge sits on Tasks, where the Inbox now is', () => {
  const { ctx, proto } = load();
  const created: any[] = [];
  const tasksItem: any = { querySelector: () => null, appendChild: (b: any) => created.push(b) };
  const asked: string[] = [];
  ctx.document.title = 'Cowork';
  ctx.document.querySelector = (sel: string) => { asked.push(sel); return sel === '.nav-item[data-view="tasks"]' ? tasksItem : null; };
  ctx.document.createElement = () => ({ setAttribute(this: any, k: string, v: string) { this[k] = v; }, getAttribute(this: any, k: string) { return this[k]; }, dataset: {} });
  const self = Object.create(proto);
  self._attnUpdateBadge({ counts: { needsYou: 2, unseen: 5 } });
  assert.deepEqual(asked, ['.nav-item[data-view="tasks"]']);
  assert.equal(created.length, 1);
  assert.equal(created[0].textContent, '2');
  assert.equal(ctx.document.title, '(2) Cowork');
});
