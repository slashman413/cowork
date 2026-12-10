// Regression for task 0c2a8044: a local-codex-* task runs on the pull client
// (deploy/remote-agent-client.mjs), not the dispatcher. The client buffered the
// child's stdout/stderr in memory until exit and never wrote progress.log, and
// `codex exec` prints its activity only on stderr, so GET /api/inbox/:id/progress
// returned an empty log and the card read "Running — no output captured yet…".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
// @ts-ignore: plain .mjs module without type declarations
import { createProgressRelay } from '../../../deploy/progress-relay.mjs';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-relay-')), 'progress.log');
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 10));
};

test('relay uploads the header at once, then growing output while the run is live', async () => {
  const file = tmpFile();
  const uploads: string[] = [];
  const relay = createProgressRelay({ file, intervalMs: 20, header: '▶ started\n   task: t\n\n', upload: async (b: Buffer) => { uploads.push(b.toString()); } });
  await until(() => uploads.length >= 1);
  assert.equal(uploads[0], '▶ started\n   task: t\n\n');
  relay.write('codex\nI’ll run the requested commands.\n');
  await until(() => uploads.length >= 2);
  relay.write(Buffer.from('exec\n/bin/bash -lc ls\n\x1b[32m succeeded\x1b[0m\n'));
  await until(() => uploads.length >= 3);
  await relay.stop();
  assert.ok(uploads[1].length > uploads[0].length && uploads[2].length > uploads[1].length, 'log keeps growing');
  assert.match(uploads[2], /I’ll run the requested commands\.\nexec\n\/bin\/bash -lc ls\n succeeded\n$/);
  assert.equal(fs.readFileSync(file, 'utf8'), uploads[2], 'local progress.log is the full log');
});

test('relay uploads only the tail, skips idle ticks, and stop() waits for the upload in flight', async () => {
  const file = tmpFile();
  const uploads: string[] = [];
  let release!: () => void;
  let done = false;
  const relay = createProgressRelay({
    file, intervalMs: 20, maxBytes: 8,
    upload: (b: Buffer) => { uploads.push(b.toString()); return new Promise<void>(r => { release = () => { done = true; r(); }; }); }
  });
  relay.write('0123456789abcdef');
  await until(() => uploads.length >= 1);
  assert.equal(uploads[0], '89abcdef');
  relay.write('more');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(uploads.length, 1, 'uploads never overlap');
  const stopping = relay.stop();
  setTimeout(() => release(), 30);
  await stopping;
  assert.ok(done, 'stop() resolved only after the in-flight upload finished');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(uploads.length, 1, 'no upload after stop()');
});

test('a failed upload is retried on the next tick with fresher output', async () => {
  const file = tmpFile();
  const uploads: string[] = [];
  let fail = true;
  const relay = createProgressRelay({ file, intervalMs: 20, upload: async (b: Buffer) => { uploads.push(b.toString()); if (fail) { fail = false; throw new Error('HTTP 502'); } } });
  relay.write('a');
  await until(() => uploads.length >= 1);
  relay.write('b');
  await until(() => uploads.length >= 2);
  await relay.stop();
  assert.equal(uploads[1], 'ab');
});

test('the pull client feeds stdout and stderr into the relay and stops it before uploading artifacts', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'deploy', 'remote-agent-client.mjs'), 'utf-8');
  assert.match(src, /child\.stdout\.on\('data', d => \{[^}]*onOutput\(d\)/);
  assert.match(src, /child\.stderr\.on\('data', d => \{[^}]*onOutput\(d\)/);
  assert.match(src, /\/api\/artifacts\/\$\{encodeURIComponent\(task\.id\)\}\/progress\.log/);
  const h = src.slice(src.indexOf('async function handle('));
  assert.ok(h.indexOf('relay.stop()') > 0 && h.indexOf('relay.stop()') < h.indexOf('uploadArtifacts(task.id, artDir)'),
    'tail uploads must finish before the full progress.log is uploaded with the artifacts');
});
