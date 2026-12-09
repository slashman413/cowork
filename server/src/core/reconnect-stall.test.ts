import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnectStallWatchdog, RECONNECT_LINE_RE } from './reconnect-stall.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test('matches the codex reconnect line seen in the failed task f1ccda3f', () => {
  assert.match('ERROR: Reconnecting... 1/5', RECONNECT_LINE_RE);
  assert.match('ERROR: Reconnecting... 2/5', RECONNECT_LINE_RE);
  assert.doesNotMatch('Reading additional input from stdin...', RECONNECT_LINE_RE);
});

test('fires when the agent goes silent after a reconnect line', async () => {
  const reasons: string[] = [];
  const w = createReconnectStallWatchdog(50, r => reasons.push(r));
  w.feed('warning: Codex is ignoring 3 unrecognized configuration settings.\n');
  w.feed('ERROR: Reconnecting... 1/5\n');
  w.feed('ERROR: Reconnecting... 2/5\n');
  await sleep(120);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /^STALLED: .*Reconnecting\.\.\. 2\/5/);
  w.stop();
});

test('does not fire once the agent produces real output after reconnecting', async () => {
  const reasons: string[] = [];
  const w = createReconnectStallWatchdog(50, r => reasons.push(r));
  w.feed('ERROR: Reconnecting... 1/5\n');
  await sleep(20);
  w.feed('exec git log --oneline -5\n');
  await sleep(100);
  assert.deepEqual(reasons, []);
  w.stop();
});

test('never fires on plain silence (a slow model is not a hung retry)', async () => {
  const reasons: string[] = [];
  const w = createReconnectStallWatchdog(30, r => reasons.push(r));
  w.feed('Reading additional input from stdin...\nOpenAI Codex v0.174.0\n');
  await sleep(100);
  assert.deepEqual(reasons, []);
  w.stop();
});

test('stallMs <= 0 disables it', async () => {
  const reasons: string[] = [];
  const w = createReconnectStallWatchdog(0, r => reasons.push(r));
  w.feed('ERROR: Reconnecting... 2/5\n');
  await sleep(30);
  assert.deepEqual(reasons, []);
});
