import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { registerTaskFileRoutes } from './task-file-routes.js';
import type { Config } from '../types.js';

// Regression (2026-12-31): the runtime dirs moved to ~/.cowork/{artifacts,inputs}.
// The routes gave res.sendFile/res.download an ABSOLUTE path, and `send` refuses
// any path with a dot-segment by default, so the `.cowork` parent made every
// existing file fail: 500 on download, 404 with ?inline=1. The root here
// therefore sits under a dot-directory, like the live one.

const ID = '27331bd7-8ad0-495d-9541-d92b8e4fae0c';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452ff00fe', 'hex');
let tmp: string;
let home: string;
let port: number;
let server: http.Server;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-task-files-'));
  home = path.join(tmp, '.cowork');
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals']) {
    paths[k] = path.join(home, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const put = (rel: string, data: string | Buffer) => {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data);
  };
  put('config.json', '{"secret":"hub"}');
  put('outputs/leak.md', 'secret');
  put(`artifacts/${ID}/result.md`, '# Result\n');
  put(`artifacts/${ID}/sub/notes.txt`, 'nested note');
  put(`artifacts/${ID}/.env`, 'TOKEN=secret');
  put(`artifacts/${ID}/outputs/REPORT.md`, '# Report\n');
  put(`artifacts/${ID}/outputs/shots/a b.png`, PNG);
  put(`inputs/${ID}/shot.png`, PNG);
  const config = {
    server: { port: 0, host: '127.0.0.1' }, paths, platforms: {}, inbox: { maxRetries: 3 },
    orchestration: { maxConcurrent: 1, agents: {}, roleChains: {} },
  } as unknown as Config;
  const store = new Store(config, new EventBus());
  store.initialize();
  const app = express();
  registerTaskFileRoutes(app, paths.artifacts, store);
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
});

after(() => {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Raw request: fetch() would normalize the `..` segments the guards must see. */
function request(url: string, opts: http.RequestOptions = {}, body?: string) {
  return new Promise<{ status: number; type: string; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, ...opts }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, type: String(res.headers['content-type'] || ''), headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const FILES: Array<[string, string | Buffer, RegExp]> = [
  [`/api/artifacts/${ID}/result.md`, '# Result\n', /^text\/markdown/],
  [`/api/artifacts/${ID}/sub/notes.txt`, 'nested note', /^text\/plain/],
  [`/api/artifacts/${ID}/outputs/REPORT.md`, '# Report\n', /^text\/markdown/],
  [`/api/outputs/${ID}/REPORT.md`, '# Report\n', /^text\/markdown/],
  [`/api/outputs/${ID}/shots/a%20b.png`, PNG, /^image\/png/],
  [`/api/inputs/${ID}/shot.png`, PNG, /^image\/png/],
];
for (const [url, content, type] of FILES) {
  for (const inline of [false, true]) {
    test(`runtime dir under ~/.cowork: ${url}${inline ? '?inline=1' : ''} → 200`, async () => {
      const r = await request(url + (inline ? '?inline=1' : ''));
      assert.equal(r.status, 200, r.body.toString('utf8').slice(0, 200));
      assert.deepEqual(r.body, Buffer.from(content));
      assert.match(r.type, type);
      assert.equal(/^attachment/.test(String(r.headers['content-disposition'] || '')), !inline);
    });
  }
}

test('missing files are 404, never 500', async () => {
  for (const kind of ['artifacts', 'outputs', 'inputs']) {
    for (const q of ['', '?inline=1']) {
      assert.equal((await request(`/api/${kind}/${ID}/nope.md${q}`)).status, 404, kind + q);
      assert.equal((await request(`/api/${kind}/no-such-task/nope.md${q}`)).status, 404, kind + q);
    }
  }
});

test('a dotfile inside the task dir stays unserved, as a JSON 404', async () => {
  for (const q of ['', '?inline=1']) {
    const r = await request(`/api/artifacts/${ID}/.env${q}`);
    assert.equal(r.status, 404);
    assert.deepEqual(JSON.parse(r.body.toString()), { error: 'not found' });
    assert.equal(r.headers['content-disposition'], undefined);
  }
});

test('requests escaping the task dir are refused, never served and never 500', async () => {
  for (const url of [
    `/api/artifacts/${ID}/..%2F..%2Fconfig.json`,
    `/api/artifacts/${ID}/%2e%2e/%2e%2e/config.json`,
    `/api/artifacts/${ID}/%2Fetc%2Fpasswd`,
    `/api/artifacts/${ID}/a%00b`,
    '/api/artifacts/%2e%2e/config.json',
    '/api/artifacts/%2e/config.json',
    '/api/artifacts/x%2F%2e%2e/config.json',
    `/api/outputs/${ID}/..%2F..%2F..%2Fconfig.json`,
    '/api/outputs/%2e%2e/leak.md',
    `/api/inputs/${ID}/..%2F..%2Fconfig.json`,
    '/api/inputs/%2e%2e/config.json',
  ]) {
    for (const q of ['', '?inline=1']) {
      const r = await request(url + q);
      assert.ok([400, 403, 404].includes(r.status), `${url}${q} → ${r.status}`);
      assert.doesNotMatch(r.body.toString(), /secret/);
    }
  }
});

test('a `..` task id can neither list nor write the parent of the runtime dir', async () => {
  for (const kind of ['artifacts', 'outputs', 'inputs']) {
    assert.deepEqual(JSON.parse((await request(`/api/${kind}/%2e%2e`)).body.toString()), [], kind);
  }
  for (const [kind, file] of [['artifacts', 'config.json'], ['outputs', 'leak.md']]) {
    const r = await request(`/api/${kind}/%2e%2e/${file}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } }, 'pwned');
    assert.equal(r.status, 400, kind);
  }
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), '{"secret":"hub"}');
  assert.equal(fs.readFileSync(path.join(home, 'outputs/leak.md'), 'utf8'), 'secret');
});
