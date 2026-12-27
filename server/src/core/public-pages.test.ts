import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * server/public is served as-is by express.static, so a page that is deleted
 * while something still links to it becomes a bare Express 404 in the browser.
 * That happened to the LINE login page on 2026-12-10 (e892f48): the portal
 * cleanup removed it from server/public while its relay service and the
 * unified login registry still pointed at it. Host-specific pages now live in
 * ~/.cowork/portal-pages/ instead (core/portal-pages.ts).
 */

const SERVER_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');
const REPO_DIR = path.dirname(SERVER_DIR);

/** Same-origin page/script/stylesheet references: '/x.html', "/js/app.js", url(/css/a.css). */
const LOCAL_REF = /['"(](\/[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:html|js|css))(?:[?#][^'")]*)?['")]/g;

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.(?:html|js|css)$/.test(e.name) ? [p] : [];
  });
}

function localRefs(text: string): string[] {
  return [...text.matchAll(LOCAL_REF)].map((m) => m[1]);
}

test('every local page/script/stylesheet linked from server/public exists', () => {
  const missing: string[] = [];
  for (const file of walk(PUBLIC_DIR)) {
    for (const ref of localRefs(fs.readFileSync(file, 'utf-8'))) {
      if (!fs.existsSync(path.join(PUBLIC_DIR, ref))) {
        missing.push(`${path.relative(PUBLIC_DIR, file)} -> ${ref}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'dangling same-origin links (served as 404)');
});

test('every same-origin portal.json card url resolves to a file in server/public', () => {
  const portal = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'portal.json'), 'utf-8')) as unknown;
  const services = (portal as { services?: Record<string, { url?: unknown }> }).services ?? {};
  const missing = Object.entries(services)
    .map(([key, svc]) => [key, typeof svc.url === 'string' ? svc.url : ''] as const)
    .filter(([, url]) => url.startsWith('/') && !url.startsWith('//'))
    .map(([key, url]) => [key, url.replace(/[?#].*$/, '')] as const)
    .filter(([, url]) => !fs.existsSync(path.join(PUBLIC_DIR, url)))
    .map(([key, url]) => `${key} -> ${url}`);
  assert.deepEqual(missing, []);
});

/**
 * Built-in pages: the ones backed by this server's own routes and shipped with
 * the repo. Everything else on the Portal (login relays, host tools) is a page
 * plugin under ~/.cowork/portal-pages/ (core/portal-pages.ts) — the 2026-12-10
 * cleanup (e892f48) trimmed the repo's portal.json to built-ins for that reason.
 */
const BUILT_IN_PAGES = ['index.html', 'integrations.html', 'login.html', 'obsidian.html'];
const BUILT_IN_DIRS = ['css', 'js'];

test('server/public holds only the built-in pages (host pages are ~/.cowork/portal-pages plugins)', () => {
  const entries = fs.readdirSync(PUBLIC_DIR, { withFileTypes: true });
  const pages = entries.filter((e) => e.isFile() && /\.html?$/.test(e.name)).map((e) => e.name).sort();
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(pages, BUILT_IN_PAGES);
  assert.deepEqual(dirs, BUILT_IN_DIRS);
});

test('no helper script publishes runtime files into server/public', () => {
  // Relay services (LINE / web login) used to drop QR codes, screenshots and
  // status into server/public/<page>/; they now write into their page plugin dir.
  const scriptsDir = path.join(REPO_DIR, 'scripts');
  const offenders = fs.readdirSync(scriptsDir)
    .filter((f) => /\.(?:py|sh|mjs|js|ts)$/.test(f))
    .filter((f) => fs.readFileSync(path.join(scriptsDir, f), 'utf-8').includes('server/public'));
  assert.deepEqual(offenders, []);
});

test('the LINE login relay publishes into its portal-pages plugin dir, not a hard-coded path', () => {
  const service = fs.readFileSync(path.join(REPO_DIR, 'scripts/line_login_service.py'), 'utf-8');
  assert.match(service, /COWORK_PORTAL_PAGES/);
  assert.doesNotMatch(service, /\/home\/\w+\/workspace/);
});

test('no tracked helper script hard-codes a task artifact dir (artifacts/<task-uuid>)', () => {
  // scripts/line_login_service.py once pinned one sticker task's artifact dir
  // as a mirror target + login hook. Task dirs are throwaway run output, so a
  // script that needs one must take it from config/env, never from source.
  // Only git-tracked files count: other agents' untracked WIP is not shipped.
  const tracked = execFileSync('git', ['ls-files', '-z', 'scripts'], { cwd: REPO_DIR, encoding: 'utf-8' })
    .split('\0')
    .filter((f) => /\.(?:py|sh|mjs|js|ts|json)$/.test(f));
  const TASK_DIR = /artifacts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
  const offenders = tracked.filter((f) => TASK_DIR.test(fs.readFileSync(path.join(REPO_DIR, f), 'utf-8')));
  assert.deepEqual(offenders, []);
});
