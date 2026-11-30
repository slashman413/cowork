import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import { registerInboxArtifactRoutes } from './inbox-artifact-route.js';

// Regression: the Projects view links output files as
//   /api/inbox/<taskId>/artifacts/outputs/<encodeURIComponent(file)>
// so a nested output like screenshots/roche-limit-approach.png arrives with its
// slash percent-encoded (screenshots%2Froche-limit-approach.png). No route served
// /api/inbox/:id/artifacts/*, so Express answered with its HTML "Cannot GET".

const TASK_ID = 'c1ad4135-1152-4f90-a92b-19e94665eb5f';
// Minimal valid PNG header + IHDR-ish bytes; content only needs to round-trip.
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

let tmp: string;
let artifactsRoot: string;
let server: http.Server;
let base: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-artifact-route-'));
  artifactsRoot = path.join(tmp, 'artifacts');
  const shots = path.join(artifactsRoot, TASK_ID, 'outputs', 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, 'roche-limit-approach.png'), PNG);
  fs.writeFileSync(path.join(artifactsRoot, TASK_ID, 'notes.md'), '# notes\n');
  // A sibling task and a file next to the artifacts root: must never be reachable.
  fs.mkdirSync(path.join(artifactsRoot, 'other-task'), { recursive: true });
  fs.writeFileSync(path.join(artifactsRoot, 'other-task', 'secret.txt'), 'OTHER');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'OUTSIDE');

  const app = express();
  registerInboxArtifactRoutes(app, artifactsRoot);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

after(() => {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Raw request so the path is sent byte-for-byte (fetch/URL would normalise ../).
function get(rawPath: string): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}`, { method: 'GET', path: rawPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const prefix = `/api/inbox/${TASK_ID}/artifacts`;

test('serves a nested output whose slash is percent-encoded (%2F)', async () => {
  const r = await get(`${prefix}/outputs/screenshots%2Froche-limit-approach.png`);
  assert.equal(r.status, 200, r.body.toString());
  assert.match(r.type, /^image\/png/);
  assert.deepEqual(r.body, PNG);
});

test('serves the same file with an unencoded slash', async () => {
  const r = await get(`${prefix}/outputs/screenshots/roche-limit-approach.png`);
  assert.equal(r.status, 200);
  assert.match(r.type, /^image\/png/);
  assert.deepEqual(r.body, PNG);
});

test('serves a top-level working artifact', async () => {
  const r = await get(`${prefix}/notes.md`);
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), '# notes\n');
});

test('missing file is a 404 JSON, not the HTML "Cannot GET" page', async () => {
  const r = await get(`${prefix}/outputs/screenshots%2Fnope.png`);
  assert.equal(r.status, 404);
  assert.match(r.type, /application\/json/);
  assert.deepEqual(JSON.parse(r.body.toString()), { error: 'not found' });
});

test('a directory is not served', async () => {
  const r = await get(`${prefix}/outputs/screenshots`);
  assert.ok([400, 404].includes(r.status), `got ${r.status}`);
  assert.match(r.type, /application\/json/);
});

for (const evil of [
  `${prefix}/..%2F..%2Foutside.txt`,
  `${prefix}/..%2F..%2F..%2F..%2F..%2F..%2F..%2Fetc%2Fpasswd`,
  `${prefix}/%2e%2e%2f%2e%2e%2foutside.txt`,
  `${prefix}/%2e%2e/%2e%2e/outside.txt`,
  `${prefix}/../../outside.txt`,
  `${prefix}/..%2Fother-task%2Fsecret.txt`,
  `${prefix}/outputs/..%2F..%2F..%2Foutside.txt`,
  `/api/inbox/..%2F/artifacts/outside.txt`,
  `/api/inbox/%2e%2e/artifacts/outside.txt`,
  `/api/inbox/./artifacts/outside.txt`,
  `${prefix}/notes.md%00.png`,
]) {
  test(`rejects path traversal: ${evil}`, async () => {
    const r = await get(evil);
    assert.ok([400, 403, 404].includes(r.status), `got ${r.status}: ${r.body.toString()}`);
    const text = r.body.toString();
    assert.ok(!text.includes('OUTSIDE') && !text.includes('OTHER') && !text.includes('root:'), `leaked: ${text}`);
  });
}
