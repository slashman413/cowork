import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { zipFiles } from './zip.js';
import { unzipFiles } from './test-helpers.js';

test('zipFiles round-trips stored and deflated entries with UTF-8 names', () => {
  const entries = [
    { path: 'result.md', data: Buffer.from('# 報告\n\n' + 'repeat '.repeat(500)) },   // compresses → deflate
    { path: 'outputs/進度.md', data: Buffer.from('短') },                              // tiny → stored
    { path: 'outputs/empty.txt', data: Buffer.alloc(0) },
    { path: 'outputs/bin.dat', data: Buffer.from([0, 255, 1, 254]) },
  ];
  const zip = zipFiles(entries, new Date(2026, 11, 29, 10, 30, 20));
  const back = unzipFiles(zip);
  assert.deepEqual(Object.keys(back), entries.map(e => e.path));
  for (const e of entries) assert.ok(back[e.path].equals(e.data), e.path);
  assert.ok(zip.length < entries[0].data.length, 'the repetitive entry was deflated');
});

test('zipFiles output is accepted by the system unzip, when one is installed', (t) => {
  try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch { t.skip('no unzip on PATH'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-zip-'));
  const file = path.join(dir, 'x.zip');
  fs.writeFileSync(file, zipFiles([{ path: 'result.md', data: Buffer.from('hello '.repeat(100)) }, { path: 'outputs/a.md', data: Buffer.from('A') }]));
  const out = execFileSync('unzip', ['-t', file], { encoding: 'utf-8' });
  assert.match(out, /No errors detected/);
});
