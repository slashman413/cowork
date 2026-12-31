/**
 * The Projects page lives at #projects (it was #workspaces until 2026-12-31). Runs the
 * REAL shipped navigate(), handleSSEEvent() and _parseWorkspacesHash() so an old
 * bookmark, the nav highlight and the live-refresh hooks are checked together.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import vm from 'node:vm';
import { fileURLToPath } from 'url';
import { APP_PAGES, LAYOUT_TEMPLATE, LEGACY_PAGE_IDS, normalizeLayout } from './layout-config.js';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');
const read = (f: string) => fs.readFileSync(path.join(publicDir, f), 'utf8');
const appJs = read('js/app.js');

/** A method of class App, taken verbatim from app.js (two-space indented, closed by `  }`). */
function method(name: string): string {
  const m = new RegExp(`^  (?:async )?${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^  \\}$`, 'm').exec(appJs);
  assert.ok(m, `app.js has ${name}()`);
  return m[0];
}

function open(hash: string, defaultPage?: string) {
  const layout = normalizeLayout(JSON.parse(fs.readFileSync(LAYOUT_TEMPLATE, 'utf8')), 'mem');
  if (defaultPage) layout.defaultPage = defaultPage;
  const location: any = { hash, href: '' };
  const nav = layout.sections.flatMap((s) => s.pages).map((id) => {
    const item: any = { dataset: { view: id }, active: false };
    item.classList = { toggle: (_: string, on: boolean) => { item.active = on; } };
    return item;
  });
  const ctx: any = {
    location, layout, console, setTimeout: () => 0, clearTimeout() {},
    history: { replaceState: (_s: unknown, _t: string, url: string) => { location.hash = url; } },
    document: { querySelectorAll: () => nav, activeElement: null },
    localStorage: { getItem: () => null, setItem() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`class App {\n${['navigate', 'handleSSEEvent', 'resyncAfterReconnect'].map(method).join('\n')}\n}\nthis.App = App;`, ctx);
  vm.runInContext(read('js/workspaces-view.js'), ctx);
  const app = new ctx.App();
  const calls = { render: 0, refresh: 0, toast: 0 };
  Object.assign(app, {
    layout, activity: [], viewTitleEl: {}, contentEl: { querySelector: () => null },
    renderCurrentView: () => { calls.render++; }, _wsScheduleRefresh: () => { calls.refresh++; },
    toast: () => { calls.toast++; }, updateConnectionStatus() {}, refreshWorkers() {}, describeEvent: () => '',
  });
  app.navigate();
  return { app, calls, location, active: nav.filter((n) => n.active).map((n) => n.dataset.view),
    route: JSON.parse(JSON.stringify(app._parseWorkspacesHash())) };
}

const ROUTES: Array<[string, object]> = [
  ['', { mode: 'root' }],
  ['/new', { mode: 'new-workspace' }],
  ['/p%201', { mode: 'workspace', workspaceId: 'p 1' }],
  ['/p1/tasks', { mode: 'tasks', workspaceId: 'p1' }],
  ['/p1/settings', { mode: 'settings', workspaceId: 'p1' }],
  ['/p1/sessions/s1', { mode: 'session', workspaceId: 'p1', sessionId: 's1' }],
];

test('#projects and its sub-routes open the Projects page and highlight it in the nav', () => {
  for (const [sub, route] of ROUTES) {
    const o = open(`#projects${sub}`);
    assert.equal(o.app.currentPage.type, 'projects', sub);
    assert.equal(o.location.hash, `#projects${sub}`);
    assert.deepEqual(o.active, ['projects'], sub);
    assert.deepEqual(o.route, route, sub);
    assert.equal(o.calls.render, 1, sub);
  }
});

test('old #workspaces links open the same view, once, and the address bar changes to #projects', () => {
  for (const [sub, route] of ROUTES) {
    const o = open(`#workspaces${sub}`);
    assert.equal(o.location.hash, `#projects${sub}`, 'sub-path kept as it was');
    assert.equal(o.app.currentPage.type, 'projects', sub);
    assert.deepEqual(o.active, ['projects'], sub);
    assert.deepEqual(o.route, route, sub);
    assert.equal(o.calls.render, 1, sub);
  }
});

test('the Projects page can be the default page (empty hash)', () => {
  const o = open('', 'projects');
  assert.equal(o.app.currentPage.type, 'projects');
  assert.deepEqual(o.route, { mode: 'root' });
});

test('live events and reconnects refresh the open Projects page in place', () => {
  const o = open('#projects/p1/sessions/s1');
  for (const type of ['workspaceUpdated', 'sessionUpdated', 'attentionChanged']) o.app.handleSSEEvent({ type });
  assert.equal(o.calls.refresh, 3);
  o.app.handleSSEEvent({ type: 'taskCreated', payload: { task: { id: 't', sessionId: 's1' } } });
  assert.equal(o.calls.refresh, 4);
  assert.equal(o.calls.toast, 0, 'no toast for a turn the user just sent');
  o.app.resyncAfterReconnect();
  assert.equal(o.calls.refresh, 5);
  assert.equal(o.calls.render, 1, 'never a full re-render');

  const elsewhere = open('#agents');
  elsewhere.app.handleSSEEvent({ type: 'sessionUpdated' });
  assert.equal(elsewhere.calls.refresh, 0);
});

test('app.js agrees with layout-config: every app page has a renderer, every renamed id a redirect', () => {
  const render = method('renderCurrentView');
  for (const id of APP_PAGES) assert.ok(render.includes(`case '${id}':`), `renderCurrentView handles ${id}`);
  const legacy = /const legacy = (\{.*\});/.exec(method('navigate'));
  assert.ok(legacy);
  const { dashboard, ...ids } = vm.runInNewContext(`(${legacy[1]})`);
  assert.deepEqual({ ...ids }, LEGACY_PAGE_IDS);
  assert.equal(dashboard, 'overview');
  const fallback = method('loadLayout');
  assert.ok(fallback.includes("'portal', 'projects', 'tasks'") && fallback.includes("projects: ['Projects'"), 'offline nav');
});

test('no dashboard file links to the old address', () => {
  const files = ['index.html', ...fs.readdirSync(path.join(publicDir, 'js')).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`)];
  for (const f of files) assert.doesNotMatch(read(f), /#workspaces\b/, f);
});
