import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import type { AddressInfo } from 'net';
import { requireExplicitKey } from './auth.js';
import { portalBackendsMiddleware } from './portal-backends.js';
import type { ServiceConfig } from '../types.js';

/**
 * Page plugins' server halves are declared in portal.json (`backend`) and
 * mounted at /api/<key>/ — the server source names no plugin. These tests run
 * the real middleware in a real Express app against a real upstream.
 */

const KEY = 'secret';

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backends-')));
}

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function listen(handler: http.RequestListener | express.Express): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(handler as http.RequestListener);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

/** Same order as index.ts: JSON parser, built-in /api routes first, then plugin backends. */
function makeApp(services: () => Record<string, ServiceConfig>, pagesDir: string): express.Express {
  const app = express();
  app.use(express.json());
  app.get('/api/builtin', (_req, res) => res.json({ builtin: true }));
  const gate = requireExplicitKey(() => KEY, 'plugin actions');
  app.use('/api', portalBackendsMiddleware({
    services,
    pagesDir: () => pagesDir,
    requireKey: gate as express.RequestHandler,
    requireTls: (_req, _res, next) => next(),
  }));
  return app;
}

/** Upstream that echoes what it received. */
function echoUpstream(): http.RequestListener {
  return (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.startsWith('/api/gone')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"no such job","code":"not-found"}'); return; }
      res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'yes', 'set-cookie': 'cowork_key=evil' });
      res.end(JSON.stringify({
        method: req.method, url: req.url,
        auth: req.headers.authorization ?? null,
        cookie: req.headers.cookie ?? null,
        xApiKey: req.headers['x-api-key'] ?? null,
        type: req.headers['content-type'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
  };
}

test('proxy backend: path + query rewritten onto the base, upstream token sent, dashboard credentials never leaked', async () => {
  const up = await listen(echoUpstream());
  const dir = tmp();
  write(path.join(dir, 'tok'), 'upstream-token\n');
  const app = await listen(makeApp(() => ({
    vid: { url: '/vid.html', backend: { proxy: `${up.base}/api`, tokenFile: path.join(dir, 'tok') } },
  }), dir));
  try {
    const r = await fetch(`${app.base}/api/vid/jobs/abc?x=1`, { headers: { authorization: `Bearer ${KEY}`, cookie: `cowork_key=${KEY}` } });
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('x-upstream'), 'yes');
    assert.equal(r.headers.get('set-cookie'), null, 'upstream may not set cookies on the dashboard origin');
    const j: any = await r.json();
    assert.equal(j.method, 'GET');
    assert.equal(j.url, '/api/jobs/abc?x=1');
    assert.equal(j.auth, 'Bearer upstream-token');
    assert.equal(j.cookie, null);
    assert.equal(j.xApiKey, null);

    // ?apiKey= must be stripped before forwarding upstream (alone, mixed, repeated, or encoded).
    const rQuery = await fetch(`${app.base}/api/vid/jobs/abc?apiKey=${KEY}&a=1&b=two`);
    assert.equal(((await rQuery.json()) as any).url, '/api/jobs/abc?a=1&b=two');

    const rOnlyKey = await fetch(`${app.base}/api/vid/jobs/abc?apiKey=${KEY}`);
    assert.equal(((await rOnlyKey.json()) as any).url, '/api/jobs/abc');

    const rEncodedKey = await fetch(`${app.base}/api/vid/jobs/abc?%61piKey=${KEY}&x=2`);
    assert.equal(((await rEncodedKey.json()) as any).url, '/api/jobs/abc?x=2');
  } finally { await app.close(); await up.close(); }
});

test('proxy backend: JSON bodies (already parsed) and raw uploads both reach the upstream; mutations need the key', async () => {
  const up = await listen(echoUpstream());
  const dir = tmp();
  const app = await listen(makeApp(() => ({ vid: { url: '/v.html', backend: { proxy: `${up.base}/api` } } }), dir));
  try {
    const noKey = await fetch(`${app.base}/api/vid/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"path":"/x.mp4"}' });
    assert.equal(noKey.status, 401, 'POST without the key is refused before reaching the upstream');

    const json = await fetch(`${app.base}/api/vid/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': KEY }, body: '{"path":"/x.mp4","ocr":true}',
    });
    const jj: any = await json.json();
    assert.equal(jj.method, 'POST');
    assert.deepEqual(JSON.parse(jj.body), { path: '/x.mp4', ocr: true });
    assert.equal(jj.type, 'application/json');

    const bytes = Buffer.alloc(200_000, 7);
    const raw = await fetch(`${app.base}/api/vid/jobs?name=a.mp4`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-api-key': KEY }, body: bytes,
    });
    const rj: any = await raw.json();
    assert.equal(rj.url, '/api/jobs?name=a.mp4');
    assert.equal(Buffer.byteLength(rj.body), bytes.length);

    const del = await fetch(`${app.base}/api/vid/jobs/1`, { method: 'DELETE', headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(((await del.json()) as any).method, 'DELETE');
  } finally { await app.close(); await up.close(); }
});

test('proxy backend: upstream errors pass through; an unreachable upstream is a clear 503', async () => {
  const up = await listen(echoUpstream());
  const dir = tmp();
  const app = await listen(makeApp(() => ({
    vid: { url: '/v.html', backend: { proxy: `${up.base}/api` } },
    down: { url: '/d.html', backend: { proxy: 'http://127.0.0.1:9/api' } },
  }), dir));
  try {
    const gone = await fetch(`${app.base}/api/vid/gone`);
    assert.equal(gone.status, 404);
    assert.deepEqual(await gone.json(), { error: 'no such job', code: 'not-found' });
    const down = await fetch(`${app.base}/api/down/health`);
    assert.equal(down.status, 503);
    const dj: any = await down.json();
    assert.equal(dj.code, 'unavailable');
    assert.match(dj.error, /down backend is not reachable/);
  } finally { await app.close(); await up.close(); }
});

test('module backend: register(router, ctx) mounts at /api/<key>/ with options and the key gate', async () => {
  const dir = tmp();
  write(path.join(dir, 'tool', '.server', 'index.mjs'), `
    export function register(router, ctx) {
      router.get('/status', (_req, res) => res.json({ key: ctx.key, opt: ctx.options.greeting, dir: ctx.pluginDir }));
      router.post('/act', ctx.requireKey, (req, res) => res.json({ did: req.body.what }));
    }
  `);
  const app = await listen(makeApp(() => ({
    tool: { url: '/tool.html', backend: { module: 'tool/.server/index.mjs', options: { greeting: 'hi' } } },
  }), dir));
  try {
    const st = await fetch(`${app.base}/api/tool/status`);
    assert.equal(st.status, 200);
    assert.deepEqual(await st.json(), { key: 'tool', opt: 'hi', dir: path.join(dir, 'tool') });
    assert.equal((await fetch(`${app.base}/api/tool/act`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"what":"x"}' })).status, 401);
    const ok = await fetch(`${app.base}/api/tool/act`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': KEY }, body: '{"what":"x"}' });
    assert.deepEqual(await ok.json(), { did: 'x' });
    assert.equal((await fetch(`${app.base}/api/tool/nope`)).status, 404, 'unmatched plugin route falls through to 404');
  } finally { await app.close(); }
});

test('module backend: edits are picked up without a restart; a broken module is a 503, not a crash', async () => {
  const dir = tmp();
  const file = path.join(dir, 'tool', '.server', 'index.mjs');
  write(file, `export function register(r) { r.get('/v', (_q, s) => s.json({ v: 1 })); }`);
  const app = await listen(makeApp(() => ({ tool: { url: '/t.html', backend: { module: 'tool/.server/index.mjs' } } }), dir));
  try {
    assert.deepEqual(await (await fetch(`${app.base}/api/tool/v`)).json(), { v: 1 });
    write(file, `export function register(r) { r.get('/v', (_q, s) => s.json({ v: 2 })); }`);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(await (await fetch(`${app.base}/api/tool/v`)).json(), { v: 2 });
    write(file, `export const nothing = 1;`);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
    const bad = await fetch(`${app.base}/api/tool/v`);
    assert.equal(bad.status, 503);
    assert.equal(((await bad.json()) as any).code, 'plugin-error');
  } finally { await app.close(); }
});

test('backends follow the catalog: disabled, removed, missing or symlink-escaping plugins are not served; built-ins win', async () => {
  const dir = tmp();
  const outside = tmp();
  write(path.join(outside, 'evil.mjs'), `export function register(r) { r.get('/x', (_q, s) => s.json({ evil: true })); }`);
  fs.mkdirSync(path.join(dir, 'esc'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'esc', '.server'));
  write(path.join(dir, 'tool', '.server', 'index.mjs'), `export function register(r) { r.get('/x', (_q, s) => s.json({ ok: true })); }`);
  let services: Record<string, ServiceConfig> = {
    tool: { url: '/t.html', enabled: false, backend: { module: 'tool/.server/index.mjs' } },
    gone: { url: '/g.html', backend: { module: 'gone/.server/index.mjs' } },
    esc: { url: '/e.html', backend: { module: 'esc/.server/evil.mjs' } },
    builtin: { url: '/b.html', backend: { module: 'tool/.server/index.mjs' } },
  };
  const app = await listen(makeApp(() => services, dir));
  try {
    assert.equal((await fetch(`${app.base}/api/tool/x`)).status, 404, 'disabled entry has no backend');
    const missing = await fetch(`${app.base}/api/gone/x`);
    assert.equal(missing.status, 503);
    assert.equal(((await missing.json()) as any).code, 'plugin-missing');
    const esc = await fetch(`${app.base}/api/esc/x`);
    assert.equal(esc.status, 503, 'a symlink out of the portal-pages dir is refused');
    assert.deepEqual(await (await fetch(`${app.base}/api/builtin`)).json(), { builtin: true });
    services = { tool: { url: '/t.html', backend: { module: 'tool/.server/index.mjs' } } };
    assert.deepEqual(await (await fetch(`${app.base}/api/tool/x`)).json(), { ok: true }, 're-enabled in the catalog → served');
    services = {};
    assert.equal((await fetch(`${app.base}/api/tool/x`)).status, 404, 'removed from the catalog → gone');
  } finally { await app.close(); }
});
