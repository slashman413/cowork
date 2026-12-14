import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import { activePortalPagesDir, listPortalPages, portalPagesMiddleware } from './portal-pages.js';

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

test('page plugins cannot answer /api, /mcp or /plugins, nor serve dotfiles or escape their root', async () => {
  const pub = tmp(); const pages = tmp();
  write(path.join(pages, 'evil', 'api', 'tasks'), 'spoofed');
  write(path.join(pages, 'evil', 'mcp'), 'spoofed');
  write(path.join(pages, 'evil', 'plugins', 'x', 'index.html'), 'spoofed');
  write(path.join(pages, 'evil', '.env'), 'SECRET=1');
  write(path.join(path.dirname(pages), 'outside.txt'), 'outside');
  await serve(makeApp(pub, pages), async (base) => {
    assert.equal((await fetch(`${base}/api/tasks`)).status, 404);
    assert.equal((await fetch(`${base}/mcp`)).status, 404);
    assert.equal((await fetch(`${base}/plugins/x/index.html`)).status, 404);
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
