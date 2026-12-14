import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

/**
 * server/public is served as-is by express.static, so a page that is deleted
 * while something still links to it becomes a bare Express 404 in the browser.
 * That happened to /line-login.html on 2026-12-10 (e892f48): the portal cleanup
 * removed the page, but line-login.service kept publishing its QR/status into
 * server/public/line-login/ and the web-login registry still linked the page.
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

test('the LINE login page exists for the line-login relay service and reads what it publishes', () => {
  // scripts/line_login_service.py writes qr.png + status.json/status.txt into
  // server/public/line-login/ for this page; without the page that output is unreachable.
  const service = fs.readFileSync(path.join(REPO_DIR, 'scripts/line_login_service.py'), 'utf-8');
  assert.match(service, /server\/public\/line-login'/);
  assert.match(service, /\/line-login\.html/);

  const page = path.join(PUBLIC_DIR, 'line-login.html');
  assert.ok(fs.existsSync(page), 'server/public/line-login.html is missing');
  const html = fs.readFileSync(page, 'utf-8');
  assert.match(html, /^<!DOCTYPE html>/i);
  assert.match(html, /<\/html>\s*$/i);
  for (const published of ['/line-login/qr.png', '/line-login/status.json', '/line-login/status.txt']) {
    assert.ok(html.includes(published), `line-login.html does not read ${published}`);
  }
});
