import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AUTH_COOKIE,
  KeylessLog,
  canonicalizeUrlPath,
  createStaticAuthGate,
  extractApiKey,
  isHtmlPagePath,
  isLoopbackAddress,
  isLoopbackHost,
  isSecureTransport,
  keyMatches,
  readCookie,
  requireExplicitKey,
  requireSecureTransport,
  resolveApiKey,
} from './auth.js';

const tmpKeyFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-auth-')), 'api-key');

test('loopback hosts', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.1.2.3']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.5', '100.64.0.1']) assert.equal(isLoopbackHost(h), false, h);
});

test('configured key wins; loopback without key stays open', () => {
  const keyFile = tmpKeyFile();
  assert.deepEqual(resolveApiKey({ apiKey: 'k', host: '0.0.0.0', keyFile }), { key: 'k', source: 'config' });
  assert.equal(resolveApiKey({ apiKey: null, host: '127.0.0.1', keyFile }).key, null);
  assert.equal(fs.existsSync(keyFile), false);
});

test('network host without key generates one, persists it 0600, reuses it', () => {
  const keyFile = tmpKeyFile();
  const first = resolveApiKey({ apiKey: null, host: '0.0.0.0', keyFile });
  assert.equal(first.source, 'generated');
  assert.ok(first.key && first.key.length >= 40);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const second = resolveApiKey({ apiKey: null, host: '0.0.0.0', keyFile });
  assert.deepEqual([second.source, second.key], ['file', first.key]);
});

test('explicit opt-out runs open', () => {
  const keyFile = tmpKeyFile();
  const r = resolveApiKey({ apiKey: null, host: '0.0.0.0', allowUnauthenticated: true, keyFile });
  assert.deepEqual(r, { key: null, source: 'none', openOptOut: true });
  assert.equal(fs.existsSync(keyFile), false);
});

test('keyMatches', () => {
  assert.equal(keyMatches('secret', 'secret'), true);
  assert.equal(keyMatches('secreT', 'secret'), false);
  assert.equal(keyMatches('s', 'secret'), false);
  assert.equal(keyMatches(undefined, 'secret'), false);
  assert.equal(keyMatches(['secret'], 'secret'), false);
});

test('readCookie', () => {
  assert.equal(readCookie('a=1; cowork_key=x%2Fy; b=2', 'cowork_key'), 'x/y');
  assert.equal(readCookie('a=1', 'cowork_key'), undefined);
  assert.equal(readCookie(undefined, 'cowork_key'), undefined);
});

test('key plus opt-out is soft (migration) mode', () => {
  const keyFile = tmpKeyFile();
  const r = resolveApiKey({ apiKey: 'k', host: '0.0.0.0', allowUnauthenticated: true, keyFile });
  assert.deepEqual(r, { key: 'k', source: 'config', soft: true });
  assert.equal(resolveApiKey({ apiKey: 'k', host: '0.0.0.0', keyFile }).soft, undefined);
});

test('KeylessLog groups by ip + user agent and reports new callers once', () => {
  const seen: string[] = [];
  const log = new KeylessLog((c) => seen.push(c.ip));
  log.record('1.1.1.1', 'curl', '/api/status', new Date('2026-01-01T00:00:00Z'));
  log.record('1.1.1.1', 'curl', '/api/inbox', new Date('2026-01-01T00:01:00Z'));
  log.record('2.2.2.2', 'node', '/mcp', new Date('2026-01-01T00:00:30Z'));
  assert.deepEqual(seen, ['1.1.1.1', '2.2.2.2']);
  const [first, second] = log.list();
  assert.deepEqual([first.ip, first.count, first.lastPath], ['1.1.1.1', 2, '/api/inbox']);
  assert.equal(second.ip, '2.2.2.2');
});

// ── requireExplicitKey (write gate for mutating plugin-backend routes) ─────
function runGate(gate: ReturnType<typeof requireExplicitKey>, headers: Record<string, string> = {}) {
  let status = 200; let body: any; let passed = false;
  const res = { status(c: number) { status = c; return { json(b: unknown) { body = b; return b; } }; } };
  gate({ headers }, res, () => { passed = true; });
  return { status, body, passed };
}

test('requireExplicitKey refuses when the server has no key (403)', () => {
  const r = runGate(requireExplicitKey(() => null, 'plugin actions'));
  assert.equal(r.passed, false);
  assert.equal(r.status, 403);
  assert.match(r.body.error, /plugin actions requires server.apiKey/);
});

test('requireExplicitKey lets a keyless loopback-only server through only when allowed', () => {
  assert.equal(runGate(requireExplicitKey(() => null, 'x', { allowKeylessLoopback: () => true })).passed, true);
  assert.equal(runGate(requireExplicitKey(() => null, 'x', { allowKeylessLoopback: () => false })).status, 403);
});

test('requireExplicitKey rejects keyless and wrong-key requests without the keyless opt-out (401)', () => {
  const gate = requireExplicitKey(() => 'secret');
  assert.equal(runGate(gate).status, 401);
  assert.equal(runGate(gate, { authorization: 'Bearer nope' }).status, 401);
  assert.equal(runGate(gate, { 'x-api-key': 'nope' }).passed, false);
});

test('requireExplicitKey follows the keyless opt-out: no key passes, a wrong key still 401s', () => {
  const soft = requireExplicitKey(() => 'secret', 'x', { allowKeyless: () => true });
  assert.equal(runGate(soft).passed, true);
  assert.equal(runGate(soft, { authorization: 'Bearer nope' }).status, 401);
  assert.equal(runGate(soft, { 'x-api-key': 'nope' }).status, 401);
  assert.equal(runGate(soft, { cookie: `${AUTH_COOKIE}=nope` }).status, 401);
  assert.equal(runGate(soft, { authorization: 'Bearer secret' }).passed, true);
  // Open opt-out (no key at all on a network bind): keyless passes instead of 403.
  assert.equal(runGate(requireExplicitKey(() => null, 'x', { allowKeyless: () => true })).passed, true);
  // Opt-out turned off again: back to the strict gate.
  assert.equal(runGate(requireExplicitKey(() => 'secret', 'x', { allowKeyless: () => false })).status, 401);
});

test('requireExplicitKey accepts bearer, X-API-Key and cookie', () => {
  const gate = requireExplicitKey(() => 'secret');
  assert.equal(runGate(gate, { authorization: 'Bearer secret' }).passed, true);
  assert.equal(runGate(gate, { 'x-api-key': 'secret' }).passed, true);
  assert.equal(runGate(gate, { cookie: `a=b; ${AUTH_COOKIE}=secret` }).passed, true);
});

test('login throttle blocks an IP after max failures until the window passes', async () => {
  const { LoginThrottle } = await import('./auth.js');
  let t = 0;
  const th = new LoginThrottle(3, 1000, () => t);
  for (let i = 0; i < 3; i++) { assert.equal(th.blocked('a'), false); th.fail('a'); }
  assert.equal(th.blocked('a'), true);
  assert.equal(th.blocked('b'), false, 'other IPs unaffected');
  t = 1000;
  assert.equal(th.blocked('a'), false, 'window expired');
  th.fail('a'); th.fail('a'); th.reset('a');
  th.fail('a');
  assert.equal(th.blocked('a'), false, 'reset clears the count');
});

test('isLoopbackAddress and isSecureTransport judge the actual socket, not hostnames or config', () => {
  for (const a of ['127.0.0.1', '127.0.1.5', '127.255.255.254', '::1', '::ffff:127.0.0.1', '::FFFF:127.1.2.3']) {
    assert.equal(isLoopbackAddress(a), true, a);
    assert.equal(isSecureTransport({ encrypted: false, remoteAddress: a }), true, a);
  }
  for (const a of ['100.64.0.10', '::ffff:100.64.0.10', '192.168.1.10', '127.999.0.1', 'localhost', '', undefined]) {
    assert.equal(isLoopbackAddress(a), false, String(a));
    assert.equal(isSecureTransport({ encrypted: false, remoteAddress: a }), false, String(a));
  }
  assert.equal(isSecureTransport({ encrypted: true, remoteAddress: '100.64.0.10' }), true);
  assert.equal(isSecureTransport(undefined), false);

  const gate = requireSecureTransport();
  const runTls = (socket?: { encrypted?: boolean; remoteAddress?: string }) => {
    let status = 200; let body: any; let passed = false;
    const res = { status(c: number) { status = c; return { json(b: unknown) { body = b; return b; } }; } };
    gate({ socket }, res, () => { passed = true; });
    return { status, body, passed };
  };
  assert.equal(runTls({ encrypted: true, remoteAddress: '100.64.0.10' }).passed, true);
  assert.equal(runTls({ encrypted: false, remoteAddress: '127.0.0.1' }).passed, true);
  const bad = runTls({ encrypted: false, remoteAddress: '100.64.0.10' });
  assert.equal(bad.passed, false);
  assert.equal(bad.status, 403);
  assert.equal(bad.body.code, 'tls-required');
  assert.equal(runTls(undefined).status, 403);
});

test('canonicalizeUrlPath decodes percent-encoding, normalizes dot segments, and fails closed on invalid input', () => {
  assert.equal(canonicalizeUrlPath('/index.htm%6c'), '/index.html');
  assert.equal(canonicalizeUrlPath('/%69ndex.html'), '/index.html');
  assert.equal(canonicalizeUrlPath('/css/../index.html'), '/index.html');
  assert.equal(canonicalizeUrlPath('/css/%2e%2e/line-login/qr.png'), '/line-login/qr.png');
  assert.equal(canonicalizeUrlPath('//index.html'), '/index.html');
  assert.equal(canonicalizeUrlPath('/sub/'), '/sub/');
  assert.equal(canonicalizeUrlPath('/'), '/');
  assert.equal(canonicalizeUrlPath('/%ZZ'), null);
  assert.equal(canonicalizeUrlPath('/index.html%00.css'), null);
  assert.equal(canonicalizeUrlPath('/css%5c..%5cindex.html'), null);

  assert.equal(isHtmlPagePath('/'), true);
  assert.equal(isHtmlPagePath('/sub/'), true);
  assert.equal(isHtmlPagePath('/index.html'), true);
  assert.equal(isHtmlPagePath('/INDEX.HTM'), true);
  assert.equal(isHtmlPagePath('/line-login/qr.png'), false);
  assert.equal(isHtmlPagePath('/line-login/log.txt'), false);
});

test('extractApiKey preserves credential precedence (Bearer > X-API-Key > optional query > cookie)', () => {
  assert.equal(extractApiKey({ headers: { authorization: 'Bearer b', 'x-api-key': 'x', cookie: `${AUTH_COOKIE}=c` }, query: { apiKey: 'q' } }, { allowQuery: true }), 'b');
  assert.equal(extractApiKey({ headers: { 'x-api-key': 'x', cookie: `${AUTH_COOKIE}=c` }, query: { apiKey: 'q' } }, { allowQuery: true }), 'x');
  assert.equal(extractApiKey({ headers: { cookie: `${AUTH_COOKIE}=c` }, query: { apiKey: 'q' } }, { allowQuery: true }), 'q');
  assert.equal(extractApiKey({ headers: { cookie: `${AUTH_COOKIE}=c` }, query: { apiKey: 'q' } }), 'c');
});

test('createStaticAuthGate fails closed on encoded/traversal paths and is a no-op when getKey returns null', () => {
  const run = (gate: ReturnType<typeof createStaticAuthGate>, method: string, reqPath: string, headers: Record<string, string> = {}) => {
    let status = 200; let body: any; let redirectTo: string | null = null; let passed = false;
    const resHeaders: Record<string, string> = {};
    const res = {
      setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v; },
      redirect(u: string) { status = 302; redirectTo = u; },
      status(c: number) { status = c; return { json(b: unknown) { body = b; return b; } }; },
    };
    gate({ method, path: reqPath, headers }, res, () => { passed = true; });
    return { status, body, redirectTo, passed, resHeaders };
  };

  const open = createStaticAuthGate({ getKey: () => null });
  assert.equal(run(open, 'GET', '/line-login/qr.png').passed, true);

  const gate = createStaticAuthGate({
    getKey: () => 'secret',
    publicExact: ['/login', '/login.html'],
    publicPrefixes: ['/css/', '/js/'],
    passthroughPrefixes: ['/api', '/plugins'],
  });
  assert.equal(run(gate, 'GET', '/login').passed, true);
  assert.equal(run(gate, 'GET', '/css/style.css').passed, true);
  assert.equal(run(gate, 'GET', '/api/portal').passed, true);
  assert.equal(run(gate, 'GET', '/plugins/a/index.html').passed, true);

  // Encoded passthrough prefix must NOT bypass auth
  assert.equal(run(gate, 'GET', '/%61pi/portal').status, 401);
  assert.equal(run(gate, 'GET', '/plugins/%2e%2e/line-login/qr.png').status, 401);
  assert.equal(run(gate, 'GET', '/css/../index.html').redirectTo, '/login');
  assert.equal(run(gate, 'HEAD', '/index.htm%6c').redirectTo, '/login');
  assert.equal(run(gate, 'GET', '/line-login/qr.png').status, 401);
  assert.equal(run(gate, 'GET', '/line-login/qr.png').resHeaders['cache-control'], 'no-store');
  assert.equal(run(gate, 'GET', '/line-login/qr.png', { 'x-api-key': 'secret' }).passed, true);
  assert.equal(run(gate, 'GET', '/line-login/qr.png', { authorization: 'Bearer secret' }).passed, true);
  assert.equal(run(gate, 'GET', '/line-login/qr.png', { cookie: `${AUTH_COOKIE}=secret` }).passed, true);
});
