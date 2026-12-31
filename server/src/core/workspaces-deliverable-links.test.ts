import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';

// Regression: a Projects session turn lists its deliverables (turn.outputs) and
// working files (turn.artifacts) as chips. They were linked as
//   /api/inbox/<taskId>/artifacts/outputs/<encodeURIComponent(file)>
// but the server serves task files only at /api/outputs/:taskId/*file and
// /api/artifacts/:taskId/*file, so clicking REPORT.md or
// screenshots%2Froche-limit-approach.png got Express's "Cannot GET" page.
//
// This test renders a turn with the REAL public/js/workspaces-view.js, takes
// every URL a click on a chip opens (the href, and the URL the in-app viewer
// builds from the data-* attributes the same way App.openMarkdownModal /
// openMediaModal do), and fetches it from Express routes registered with the
// same path patterns the server uses (asserted against the task-file-routes.ts source below).

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '../..');
const TASK_ID = 'c1ad4135-1152-4f90-a92b-19e94665eb5f';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const REPORT = '# Final Report\n\nall good\n';

/** Load workspaces-view.js + attention-view.js the way the browser does (classic scripts after app.js, in index.html order). */
function loadView() {
  const appSrc = fs.readFileSync(path.join(serverDir, 'public/js/app.js'), 'utf8');
  // Pull the globals workspaces-view.js relies on from app.js itself, so the
  // test tracks the shipped helpers rather than copies of them.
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
  const ctx: any = { window: {}, document: {}, localStorage: { getItem: () => null, setItem() {} }, console };
  vm.createContext(ctx);
  // In the browser `window` IS the global, so window.attnGlyph etc. (set by
  // attention-view.js) resolve as bare names inside workspaces-view.js.
  ctx.window = ctx;
  vm.runInContext(`${prelude}\nclass App {}\nfunction shortAgent(a) { return a; }\nthis.App = App;`, ctx);
  for (const f of ['public/js/workspaces-view.js', 'public/js/attention-view.js']) {
    vm.runInContext(fs.readFileSync(path.join(serverDir, f), 'utf8'), ctx);
  }
  return ctx.App.prototype;
}

const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (tag: string, name: string) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};

/** Render one completed turn and return its file chips (<a> tags) keyed by label. */
function renderChips(outputs: string[], artifacts: string[]) {
  const proto = loadView();
  const html: string = proto._wsTurnsHTML.call(Object.create(proto), {
    turns: [{ id: 't1', index: 1, status: 'done', taskId: TASK_ID, prompt: 'p', createdAt: new Date().toISOString(), outputs, artifacts }],
  }, { name: 'P' });
  return [...html.matchAll(/<a class="dsh-tag[^>]*>[^<]*<\/a>/g)].map(m => m[0]);
}

/** Every URL a click on this chip can open: the href, plus the in-app viewer's fetch URL. */
function chipUrls(tag: string): string[] {
  const urls = [attr(tag, 'href')!];
  for (const p of ['md', 'html', 'media']) {
    const task = attr(tag, `data-${p}-task`);
    if (!task) continue;
    const file = attr(tag, `data-${p}-file`)!;
    const kind = attr(tag, `data-${p}-kind`) || 'artifacts';
    // Same construction as App.openMarkdownModal / openMediaModal / openHtmlModal.
    urls.push(`/api/${kind}/${encodeURIComponent(task)}/${file.split('/').map(encodeURIComponent).join('/')}`);
  }
  return urls;
}

let tmp: string;
let server: http.Server;
let base: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-deliverables-'));
  const taskDir = path.join(tmp, TASK_ID);
  fs.mkdirSync(path.join(taskDir, 'outputs', 'screenshots'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'outputs', 'REPORT.md'), REPORT);
  fs.writeFileSync(path.join(taskDir, 'outputs', 'screenshots', 'roche-limit-approach.png'), PNG);
  fs.writeFileSync(path.join(taskDir, 'notes.md'), '# notes\n');

  // The route patterns must be the ones the server registers.
  const routesSrc = fs.readFileSync(path.join(serverDir, 'src/core/task-file-routes.ts'), 'utf8');
  for (const route of ['/api/outputs/:taskId/*file', '/api/artifacts/:taskId/*file']) {
    assert.ok(routesSrc.includes(`app.get('${route}'`), `the server no longer serves ${route}`);
  }
  const serve = (sub: string): express.RequestHandler => (req, res) => {
    const dir = path.resolve(tmp, path.basename(String(req.params.taskId)), sub);
    const raw = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
    const file = path.resolve(dir, raw);
    if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return void res.status(404).json({ error: 'not found' });
    res.sendFile(file);
  };
  const app = express();
  app.get('/api/outputs/:taskId/*file', serve('outputs'));
  app.get('/api/artifacts/:taskId/*file', serve('.'));
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function fetchOk(url: string) {
  const res = await fetch(base + url);
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200, `${url} → ${res.status}: ${body.toString('utf8').slice(0, 120)}`);
  return { type: res.headers.get('content-type') || '', body };
}

test('session deliverable chip: top-level REPORT.md opens (href + markdown viewer) with 200 and its content', async () => {
  const [chip] = renderChips(['REPORT.md'], []);
  assert.ok(chip, 'REPORT.md chip rendered');
  assert.doesNotMatch(chip, /\/api\/inbox\//, 'no link to the non-existent /api/inbox/:id/artifacts route');
  assert.match(chip, /md-artifact/, 'markdown deliverable opens in the in-app viewer');
  for (const url of chipUrls(chip)) {
    const r = await fetchOk(url);
    assert.match(r.type, /markdown/);
    assert.equal(r.body.toString('utf8'), REPORT);
  }
});

test('session deliverable chip: nested screenshots/roche-limit-approach.png opens as image/png', async () => {
  const [chip] = renderChips(['screenshots/roche-limit-approach.png'], []);
  assert.ok(chip);
  assert.doesNotMatch(chip, /\/api\/inbox\//);
  assert.doesNotMatch(attr(chip, 'href')!, /%2F/i, 'nested path keeps a real slash between segments');
  assert.match(chip, /media-artifact/);
  for (const url of chipUrls(chip)) {
    const r = await fetchOk(url);
    assert.equal(r.type, 'image/png');
    assert.deepEqual(r.body, PNG);
  }
});

test('session artifact chip (working file) opens from /api/artifacts', async () => {
  const [chip] = renderChips([], ['notes.md']);
  assert.ok(chip);
  for (const url of chipUrls(chip)) {
    const r = await fetchOk(url);
    assert.equal(r.body.toString('utf8'), '# notes\n');
  }
});

test('the old /api/inbox/:id/artifacts/outputs/... shape is what 404s (documents the bug)', async () => {
  const res = await fetch(`${base}/api/inbox/${TASK_ID}/artifacts/outputs/screenshots%2Froche-limit-approach.png`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /Cannot GET/);
});
