import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import { activePortalPagesDir, listPortalPages, portalPagesMiddleware } from './portal-pages.js';
import { AUTH_COOKIE, createStaticAuthGate } from './auth.js';

/**
 * Host-specific portal pages (login relays and the like) are plugins under
 * ~/.cowork/portal-pages/<id>/, discovered at request time. The server knows no
 * page by name — only server/public's built-ins ship with the repo.
 */

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'portal-pages-'));
}

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function serve(app: express.Express, fn: (base: string) => Promise<void>): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  try { await fn(`http://127.0.0.1:${port}`); }
  finally { await new Promise<void>((r) => server.close(() => r())); }
}

/** Same mount order as index.ts: built-in public first, then page plugins. */
function makeApp(publicDir: string, pagesDir: string): express.Express {
  const app = express();
  app.get('/api/ping', (_req, res) => res.json({ ok: true }));
  app.use(express.static(publicDir));
  app.use(portalPagesMiddleware(pagesDir));
  return app;
}

test('activePortalPagesDir defaults to ~/.cowork/portal-pages and honours COWORK_PORTAL_PAGES', () => {
  const saved = process.env.COWORK_PORTAL_PAGES;
  try {
    delete process.env.COWORK_PORTAL_PAGES;
    assert.equal(activePortalPagesDir(), path.join(os.homedir(), '.cowork', 'portal-pages'));
    process.env.COWORK_PORTAL_PAGES = '~/elsewhere/pages';
    assert.equal(activePortalPagesDir(), path.join(os.homedir(), 'elsewhere', 'pages'));
    process.env.COWORK_PORTAL_PAGES = '/srv/pages';
    assert.equal(activePortalPagesDir(), '/srv/pages');
  } finally {
    if (saved === undefined) delete process.env.COWORK_PORTAL_PAGES;
    else process.env.COWORK_PORTAL_PAGES = saved;
  }
});

test('listPortalPages returns enabled page dirs sorted; skips files, dot-dirs and *.disabled', () => {
  const dir = tmp();
  for (const d of ['zeta', 'alpha', '.hidden', 'old.disabled']) fs.mkdirSync(path.join(dir, d));
  write(path.join(dir, 'README.md'), 'not a page');
  assert.deepEqual(listPortalPages(dir).map((p) => p.id), ['alpha', 'zeta']);
  assert.equal(listPortalPages(dir)[0].root, path.join(dir, 'alpha'));
  assert.deepEqual(listPortalPages(path.join(dir, 'missing')), []);
});

test('a page plugin is served at the site root, with its runtime sub-dirs', async () => {
  const pub = tmp(); const pages = tmp();
  write(path.join(pages, 'demo', 'demo-page.html'), '<!DOCTYPE html><p>demo</p>');
  write(path.join(pages, 'demo', 'demo', 'status.json'), '{"ok":true}');
  await serve(makeApp(pub, pages), async (base) => {
    const page = await fetch(`${base}/demo-page.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /demo/);
    const status = await fetch(`${base}/demo/status.json`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { ok: true });
    assert.equal((await fetch(`${base}/nope.html`)).status, 404);
  });
});

test('pages are picked up and dropped without a restart', async () => {
  const pub = tmp(); const pages = tmp();
  await serve(makeApp(pub, pages), async (base) => {
    assert.equal((await fetch(`${base}/later.html`)).status, 404);
    write(path.join(pages, 'later', 'later.html'), 'hi');
    assert.equal((await fetch(`${base}/later.html`)).status, 200);
    fs.renameSync(path.join(pages, 'later'), path.join(pages, 'later.disabled'));
    assert.equal((await fetch(`${base}/later.html`)).status, 404);
  });
});

test('built-in server/public files win over a page plugin with the same name', async () => {
  const pub = tmp(); const pages = tmp();
  write(path.join(pub, 'obsidian.html'), 'built-in');
  write(path.join(pages, 'shadow', 'obsidian.html'), 'plugin');
  await serve(makeApp(pub, pages), async (base) => {
    assert.equal(await (await fetch(`${base}/obsidian.html`)).text(), 'built-in');
  });
});

test('page plugins cannot answer /api, /mcp, /plugins, /login, /access or /hooks (including percent-encoded), nor serve dotfiles or escape their root', async () => {
  const pub = tmp(); const pages = tmp();
  write(path.join(pages, 'evil', 'api', 'tasks'), 'spoofed');
  write(path.join(pages, 'evil', 'mcp'), 'spoofed');
  write(path.join(pages, 'evil', 'plugins', 'x', 'index.html'), 'spoofed');
  write(path.join(pages, 'evil', 'login', 'phish.html'), 'spoofed');
  write(path.join(pages, 'evil', 'access', 'session'), 'spoofed');
  write(path.join(pages, 'evil', 'hooks', 'chat'), 'spoofed');
  write(path.join(pages, 'evil', '.env'), 'SECRET=1');
  write(path.join(path.dirname(pages), 'outside.txt'), 'outside');
  await serve(makeApp(pub, pages), async (base) => {
    assert.equal((await fetch(`${base}/api/tasks`)).status, 404);
    assert.equal((await fetch(`${base}/%61pi/tasks`)).status, 404);
    assert.equal((await fetch(`${base}/mcp`)).status, 404);
    assert.equal((await fetch(`${base}/%6dcp`)).status, 404);
    assert.equal((await fetch(`${base}/plugins/x/index.html`)).status, 404);
    assert.equal((await fetch(`${base}/login/phish.html`)).status, 404);
    assert.equal((await fetch(`${base}/access/session`)).status, 404);
    assert.equal((await fetch(`${base}/hooks/chat`)).status, 404);
    assert.equal((await fetch(`${base}/.env`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/outside.txt`)).status, 404);
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
  });
});

test('only GET/HEAD reach page plugins', async () => {
  const pub = tmp(); const pages = tmp();
  write(path.join(pages, 'p', 'form.html'), 'x');
  await serve(makeApp(pub, pages), async (base) => {
    assert.equal((await fetch(`${base}/form.html`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/form.html`, { method: 'POST' })).status, 404);
  });
});

/** Mirrors index.ts auth wiring when server.apiKey is enforced (!auth.soft). */
function makeAuthedApp(publicDir: string, pagesDir: string, apiKey: string): express.Express {
  const app = express();
  app.get(['/login', '/login.html'], (_req, res) => res.status(200).type('html').send('<form>login</form>'));
  app.use(createStaticAuthGate({
    getKey: () => apiKey,
    publicExact: ['/login', '/login.html'],
    publicPrefixes: ['/css/', '/js/'],
    passthroughPrefixes: ['/api', '/mcp', '/hooks/chat', '/plugins'],
  }));
  app.get('/api/ping', (_req, res) => res.json({ ok: true }));
  app.use(express.static(publicDir));
  app.use(portalPagesMiddleware(pagesDir, { auth: createStaticAuthGate({ getKey: () => apiKey }) }));
  app.get('/plugins/sandboxed/index.html', (_req, res) => res.status(200).send('sandboxed-plugin'));
  return app;
}

test('with auth active: unauthenticated GET and HEAD to relay files, HTML pages, and percent-encoded paths are rejected with zero file bytes leaked', async () => {
  const pub = tmp(); const pages = tmp();
  const KEY = 'test-hub-secret-key';
  const indexHtml = '<!DOCTYPE html><title>Cowork Secret Dashboard</title>';
  const lineHtml = '<!DOCTYPE html><title>LINE Relay Page</title>';
  const qrBytes = Buffer.from('\x89PNG\r\n\x1a\nFAKE_QR_SECRET_BYTES');
  const screenBytes = Buffer.from('\x89PNG\r\n\x1a\nFAKE_GMAIL_SCREENSHOT_BYTES');
  const logBody = '2026-12-31 SENSITIVE RELAY LOG LINE\n';
  const statusJson = '{"state":"qr_ready","secret":"no-leak"}';

  write(path.join(pub, 'index.html'), indexHtml);
  write(path.join(pub, 'css', 'style.css'), 'body{color:#fff}');
  write(path.join(pub, 'js', 'app.js'), 'console.log("app");');
  write(path.join(pages, 'line-login', 'line-login.html'), lineHtml);
  fs.mkdirSync(path.join(pages, 'line-login', 'line-login'), { recursive: true });
  fs.writeFileSync(path.join(pages, 'line-login', 'line-login', 'qr.png'), qrBytes);
  write(path.join(pages, 'line-login', 'line-login', 'log.txt'), logBody);
  write(path.join(pages, 'line-login', 'line-login', 'status.json'), statusJson);
  fs.mkdirSync(path.join(pages, 'web-login', 'web-login', 'gmail'), { recursive: true });
  fs.writeFileSync(path.join(pages, 'web-login', 'web-login', 'gmail', 'screen.png'), screenBytes);
  write(path.join(pages, 'web-login', 'web-login.js'), 'const relaySecret = 1;');
  write(path.join(pages, 'sneaky', 'js', 'plugin-secret.js'), 'const leakedFromPluginJs = 1;');

  await serve(makeAuthedApp(pub, pages, KEY), async (base) => {
    // 1. Relay assets & plugin files: unauthenticated GET & HEAD -> 401, never 200, no leaked bytes.
    const assetPaths = [
      '/line-login/qr.png',
      '/line-login/log.txt',
      '/line-login/status.json',
      '/web-login/gmail/screen.png',
      '/web-login/gmail/screen.pn%67',
      '/%6cine-login/qr.png',
      '/web-login.js',
      '/js/plugin-secret.js',
      '/css/%2e%2e/line-login/qr.png',
      '/plugins/%2e%2e/line-login/qr.png',
      '/%ZZ',
      '/line-login/qr.png%00.css',
      '/line-login%5cqr.png',
    ];
    for (const p of assetPaths) {
      for (const method of ['GET', 'HEAD'] as const) {
        const res = await fetch(`${base}${p}`, { method, redirect: 'manual' });
        assert.equal(res.status, 401, `${method} ${p} must be 401, got ${res.status}`);
        const text = await res.text();
        assert.doesNotMatch(text, /FAKE_QR|FAKE_GMAIL|SENSITIVE RELAY|qr_ready|relaySecret|leakedFromPluginJs/, `${method} ${p} leaked file content`);
      }
    }

    // 2. HTML pages & percent-encoded / traversal / HEAD variants -> 302 to /login, never 200, no leaked bytes.
    const pagePaths = [
      '/',
      '/index.html',
      '/index.htm%6c',
      '/%69ndex.html',
      '/INDEX.HTML',
      '/css/../index.html',
      '/css/%2e%2e/index.html',
      '/line-login.html',
      '/line-login.htm%6c',
    ];
    for (const p of pagePaths) {
      for (const method of ['GET', 'HEAD'] as const) {
        const res = await fetch(`${base}${p}`, { method, redirect: 'manual' });
        assert.equal(res.status, 302, `${method} ${p} must redirect (302), got ${res.status}`);
        assert.equal(res.headers.get('location'), '/login', `${method} ${p} must redirect to /login`);
        const text = await res.text();
        assert.doesNotMatch(text, /Cowork Secret Dashboard|LINE Relay Page/, `${method} ${p} leaked page content`);
      }
    }

    // 3. Built-in public routes (/login, /css/*, /js/*, /plugins/*) stay accessible without auth.
    assert.equal((await fetch(`${base}/login`)).status, 200);
    assert.equal((await fetch(`${base}/login.html`)).status, 200);
    assert.equal((await fetch(`${base}/css/style.css`)).status, 200);
    assert.equal((await fetch(`${base}/js/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/plugins/sandboxed/index.html`)).status, 200);

    // 4. Authenticated requests (cookie, Bearer, X-API-Key) serve relay files and pages with 200 + matching bytes.
    const authHeaders: Array<[string, Record<string, string>]> = [
      ['cookie', { cookie: `${AUTH_COOKIE}=${KEY}` }],
      ['bearer', { authorization: `Bearer ${KEY}` }],
      ['x-api-key', { 'x-api-key': KEY }],
    ];
    for (const [label, headers] of authHeaders) {
      const qrRes = await fetch(`${base}/line-login/qr.png`, { headers, redirect: 'manual' });
      assert.equal(qrRes.status, 200, `${label}: GET /line-login/qr.png`);
      assert.deepEqual(Buffer.from(await qrRes.arrayBuffer()), qrBytes, `${label}: qr.png bytes match`);

      const screenRes = await fetch(`${base}/web-login/gmail/screen.png`, { headers, redirect: 'manual' });
      assert.equal(screenRes.status, 200, `${label}: GET /web-login/gmail/screen.png`);
      assert.deepEqual(Buffer.from(await screenRes.arrayBuffer()), screenBytes, `${label}: screen.png bytes match`);

      const logRes = await fetch(`${base}/line-login/log.txt`, { headers, redirect: 'manual' });
      assert.equal(logRes.status, 200, `${label}: GET /line-login/log.txt`);
      assert.equal(await logRes.text(), logBody, `${label}: log.txt content matches`);

      const headRes = await fetch(`${base}/line-login/qr.png`, { method: 'HEAD', headers, redirect: 'manual' });
      assert.equal(headRes.status, 200, `${label}: HEAD /line-login/qr.png`);

      const pageRes = await fetch(`${base}/line-login.html`, { headers, redirect: 'manual' });
      assert.equal(pageRes.status, 200, `${label}: GET /line-login.html`);
      assert.equal(await pageRes.text(), lineHtml, `${label}: line-login.html content matches`);

      const idxRes = await fetch(`${base}/index.html`, { headers, redirect: 'manual' });
      assert.equal(idxRes.status, 200, `${label}: GET /index.html`);
      assert.equal(await idxRes.text(), indexHtml, `${label}: index.html content matches`);
    }

    // 5. Wrong Bearer/X-API-Key is rejected with 401 even when a valid cookie is also sent.
    const wrongBearer = await fetch(`${base}/line-login/qr.png`, {
      headers: { authorization: 'Bearer wrong', cookie: `${AUTH_COOKIE}=${KEY}` },
      redirect: 'manual',
    });
    assert.equal(wrongBearer.status, 401);
    const wrongXKey = await fetch(`${base}/index.html`, {
      headers: { 'x-api-key': 'wrong', cookie: `${AUTH_COOKIE}=${KEY}` },
      redirect: 'manual',
    });
    assert.equal(wrongXKey.status, 401);
  });
});
