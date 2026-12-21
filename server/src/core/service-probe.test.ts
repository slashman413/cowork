import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { probeServices } from './service-probe.js';

async function withServer(status: number, fn: (url: string) => Promise<void>) {
  const srv = http.createServer((_q, r) => { r.writeHead(status); r.end('x'); });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  try { await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`); }
  finally { srv.close(); }
}

test('any non-gateway HTTP answer counts as online', async () => {
  for (const code of [200, 302, 401, 404, 500]) {
    await withServer(code, async (url) => {
      const r = await probeServices({ s: { url } as any });
      assert.equal(r.s.online, true, `status ${code}`);
      assert.equal(r.s.code, code);
    });
  }
});

test('gateway errors (proxy up, backend down) count as offline', async () => {
  for (const code of [502, 503, 504]) {
    await withServer(code, async (url) => {
      const r = await probeServices({ s: { url } as any });
      assert.equal(r.s.online, false, `status ${code}`);
      assert.equal(r.s.code, code);
      assert.equal(r.s.reason, `upstream ${code}`);
    });
  }
});

test('connection refused is offline', async () => {
  const r = await probeServices({ s: { url: 'http://127.0.0.1:1/' } as any });
  assert.equal(r.s.online, false);
  assert.equal(r.s.code, null);
});

test('HTTPS probe trusts only the configured CA certificate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-probe-tls-'));
  const key = path.join(dir, 'server.key');
  const cert = path.join(dir, 'server.crt');
  const ca = path.join(dir, 'ca.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);
  fs.copyFileSync(cert, ca);
  const srv = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_q, r) => {
    r.writeHead(200); r.end('ok');
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const url = `https://127.0.0.1:${(srv.address() as AddressInfo).port}/health`;
    const bad = await probeServices({ s: { url } as any });
    assert.equal(bad.s.online, false);
    const good = await probeServices({ s: { url, caCert: ca } as any });
    assert.equal(good.s.online, true);
    assert.equal(good.s.code, 200);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a same-origin probe path resolves to the built-in health check, whatever the entry key', async () => {
  const checks = {
    '/api/vault': () => ({ ok: false, reason: 'vault not found' }),
    '/api/ok': () => ({ ok: true }),
  };
  const r = await probeServices({
    notes: { url: '/notes.html', probe: '/api/vault' } as any,
    other: { url: '/other.html', probe: '/api/ok' } as any,
    page: { url: '/page.html' } as any,
  }, 2500, checks);
  assert.equal(r.notes.online, false);
  assert.equal(r.notes.reason, 'vault not found');
  assert.equal(r.other.online, true);
  assert.equal(r.page.reason, 'not probed');
});
