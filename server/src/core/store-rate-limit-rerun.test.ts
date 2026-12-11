import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Dispatcher } from './dispatcher.js';
import type { Config, AgentUsage } from '../types.js';

/**
 * Covers the rate-limit auto-re-run plumbing added for the Inbox task-status work:
 *   - completeTask classifies a chain-exhausted RATE-LIMIT failure (context.rateLimited)
 *     and records the soonest usage-window reset (context.rateLimitResetsAt).
 *   - a non-rate-limit failure is NOT flagged (and prior flags are cleared on re-fail).
 *   - auto re-run is DEFAULT-ON for a rate-limited failure (explicit opt-out kept,
 *     config switch restores opt-in); setAutoRerun toggles it.
 *   - Dispatcher.autoRerunRateLimited re-queues after reset + grace, capped.
 *   - readProgressLog tails artifacts/<id>/progress.log.
 */
function makeStore(orchestration: Record<string, any> = {}): { store: Store; root: string; config: Config } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ratelimit-'));
  const paths = {
    inbox: path.join(root, 'inbox'),
    artifacts: path.join(root, 'artifacts'),
    inputs: path.join(root, 'inputs'),
    status: path.join(root, 'status'),
    decisions: path.join(root, 'decisions'),
    workflows: path.join(root, 'workflows'),
    agencyAgents: path.join(root, 'agency-agents'),
  };
  for (const p of Object.values(paths)) fs.mkdirSync(p, { recursive: true });
  const config = { paths, platforms: {}, inbox: { maxRetries: 3 }, orchestration: { agents: {}, ...orchestration } } as unknown as Config;
  return { store: new Store(config, new EventBus()), root, config };
}

function mkTask(store: Store, title: string, context?: Record<string, any>) {
  return store.createTask({
    title,
    description: title,
    from: { platform: 'p', agent: 'a' },
    priority: 'normal',
    context,
  } as any);
}

test('completeTask flags a rate-limit failure + records the window reset time', async () => {
  const { store } = makeStore();
  const resetsAt = new Date(Date.now() + 90 * 60 * 1000).toISOString();   // 90 min out
  const usage: AgentUsage = { exec: 'claude', at: new Date().toISOString(), windows: [
    { label: '5h', usedPct: 100, resetsAt },
    { label: '7d', usedPct: 40, resetsAt: new Date(Date.now() + 5 * 864e5).toISOString() },
  ] };
  store.setAgentUsage('local-cc-opus', usage);

  const t = mkTask(store, 'rate limited', { failedAgents: [{ agent: 'local-cc-opus', reason: 'matched failure pattern "rate limit reached"' }] });
  await store.completeTask({ taskId: t.id, result: 'FAILED after 3 attempt(s) (chain exhausted). Agents that failed: local-cc-opus (rate limit reached).', internal: true });

  const done = store.getTask(t.id)!;
  assert.equal(done.failed, true);
  assert.equal(done.context!.rateLimited, true, 'flagged rate-limited');
  // The exhausted 5h window (used 100%) wins over the 7d window that still has room.
  assert.equal(done.context!.rateLimitResetsAt, resetsAt, 'records the exhausted window reset');
});

test('a non-rate-limit failure is not flagged rate-limited', async () => {
  const { store } = makeStore();
  const t = mkTask(store, 'auth failure', { failedAgents: [{ agent: 'b', reason: 'matched failure pattern "invalid api key"' }] });
  await store.completeTask({ taskId: t.id, result: 'FAILED after 2 attempt(s) (chain exhausted). Agents that failed: b (invalid api key).', internal: true });
  const done = store.getTask(t.id)!;
  assert.equal(done.failed, true);
  assert.notEqual(done.context?.rateLimited, true, 'auth error is not a rate limit');
});

test('setAutoRerun toggles the opt-in flag', () => {
  const { store } = makeStore();
  const t = mkTask(store, 'toggle me');
  store.setAutoRerun(t.id, true);
  assert.equal(store.getTask(t.id)!.context!.autoRerunOnReset, true);
  store.setAutoRerun(t.id, false);
  assert.equal(store.getTask(t.id)!.context?.autoRerunOnReset, false, 'explicit opt-out is stored');
  assert.equal(store.setAutoRerun('nope', true), null, 'missing task → null');
});

test('readProgressLog tails the per-task progress.log', () => {
  const { store, root } = makeStore();
  const t = mkTask(store, 'running');
  const bt = store.getTask(t.id)!;
  bt.status = 'in-progress';
  store.saveTask(bt);

  const dir = path.join(root, 'artifacts', t.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'progress.log'), 'line one\nline two\nline three\n');

  const p = store.readProgressLog(t.id);
  assert.equal(p.running, true);
  assert.equal(p.status, 'in-progress');
  assert.match(p.log, /line three/);
  assert.ok(p.updatedAt, 'reports a mtime');

  // No log on disk → empty string, never throws.
  const t2 = mkTask(store, 'no log');
  assert.equal(store.readProgressLog(t2.id).log, '');
});

const RL_RESULT = 'FAILED after 2 attempt(s) (chain exhausted). Agents that failed: cc (You\'ve hit your session limit · resets 2am (Asia/Taipei)).';
const rlFailed = (agent = 'cc') => ({ failedAgents: [{ agent, reason: "You've hit your session limit · resets 2am (Asia/Taipei)" }] });

test('a rate-limited failure is auto-re-run by DEFAULT (no toggle needed)', async () => {
  const { store } = makeStore();
  const t = mkTask(store, 'overnight', rlFailed());
  await store.completeTask({ taskId: t.id, result: RL_RESULT, internal: true });
  const done = store.getTask(t.id)!;
  assert.equal(done.context!.rateLimited, true);
  assert.equal(done.context!.autoRerunOnReset, true, 'default-on');
});

test('an explicit opt-out survives a later rate-limit failure', async () => {
  const { store } = makeStore();
  const t = mkTask(store, 'opted out', { ...rlFailed(), autoRerunOnReset: false });
  await store.completeTask({ taskId: t.id, result: RL_RESULT, internal: true });
  assert.equal(store.getTask(t.id)!.context!.autoRerunOnReset, false);
});

test('orchestration.autoRerunRateLimited.enabled=false restores the opt-in', async () => {
  const { store } = makeStore({ autoRerunRateLimited: { enabled: false } });
  const t = mkTask(store, 'opt-in mode', rlFailed());
  await store.completeTask({ taskId: t.id, result: RL_RESULT, internal: true });
  assert.equal(store.getTask(t.id)!.context!.rateLimited, true);
  assert.equal(store.getTask(t.id)!.context!.autoRerunOnReset, undefined);
});

/** Fail a task on a rate limit whose window reset `resetAgoMs` ago. */
async function failRateLimited(store: Store, title: string, resetAgoMs: number) {
  const t = mkTask(store, title, rlFailed());
  await store.completeTask({ taskId: t.id, result: RL_RESULT, internal: true });
  const ft = store.getTask(t.id)!;
  ft.context!.rateLimitResetsAt = new Date(Date.now() - resetAgoMs).toISOString();
  store.saveTask(ft);
  return t.id;
}

test('dispatcher re-queues a default-on rate-limited failure after reset + grace', async () => {
  const { store, config } = makeStore({ autoRerunRateLimited: { graceSeconds: 60 } });
  const d = new Dispatcher(config, store as any, {} as any);
  const due = await failRateLimited(store, 'due', 5 * 60 * 1000);       // reset 5 min ago
  const inGrace = await failRateLimited(store, 'in grace', 10 * 1000);  // reset 10 s ago
  (d as any).autoRerunRateLimited();

  const re = store.getTask(due)!;
  assert.equal(re.status, 'pending', 're-queued');
  assert.equal(re.failed, undefined);
  assert.equal(re.context!.autoRerunCount, 1, 'spent one auto re-run');
  assert.equal(re.context!.autoRerunOnReset, true, 'still armed for a repeat limit');
  assert.equal(store.getTask(inGrace)!.failed, true, 'waits out the grace period');
});

test('dispatcher stops auto re-running after maxAttempts; manual re-run resets the budget', async () => {
  const { store, config } = makeStore({ autoRerunRateLimited: { maxAttempts: 2, graceSeconds: 0 } });
  const d = new Dispatcher(config, store as any, {} as any);
  const id = await failRateLimited(store, 'stuck quota', 60 * 1000);
  const ft = store.getTask(id)!;
  ft.context!.autoRerunCount = 2;
  store.saveTask(ft);
  (d as any).autoRerunRateLimited();
  assert.equal(store.getTask(id)!.failed, true, 'budget exhausted → left failed');

  const manual = store.rerunTask(id)!;
  assert.equal(manual.context!.autoRerunCount, undefined, 'manual re-run starts a fresh budget');
});

test('dispatcher re-runs a rate-limited failure classified before default-on (flag unset)', async () => {
  const { store, config } = makeStore({ autoRerunRateLimited: { graceSeconds: 0 } });
  const d = new Dispatcher(config, store as any, {} as any);
  const legacy = await failRateLimited(store, 'legacy', 60 * 1000);
  const optedOut = await failRateLimited(store, 'opted out', 60 * 1000);
  for (const [id, v] of [[legacy, undefined], [optedOut, false]] as const) {
    const ft = store.getTask(id)!;
    if (v === undefined) delete ft.context!.autoRerunOnReset; else ft.context!.autoRerunOnReset = v;
    store.saveTask(ft);
  }
  (d as any).autoRerunRateLimited();
  assert.equal(store.getTask(legacy)!.status, 'pending', 'unset flag is armed by default');
  assert.equal(store.getTask(optedOut)!.failed, true, 'explicit opt-out is left failed');
});

test('enabled=false: an unset flag is NOT auto re-run', async () => {
  const { store, config } = makeStore({ autoRerunRateLimited: { enabled: false, graceSeconds: 0 } });
  const d = new Dispatcher(config, store as any, {} as any);
  const id = await failRateLimited(store, 'opt-in mode', 60 * 1000);
  (d as any).autoRerunRateLimited();
  assert.equal(store.getTask(id)!.failed, true);
});

test('store: setAgentUsage does not overwrite newer snapshot with older one', () => {
  const { store } = makeStore();
  const newer: AgentUsage = { exec: 'agy', at: '2026-10-13T12:00:00.000Z', windows: [{ label: '5h', usedPct: 10 }] };
  const older: AgentUsage = { exec: 'agy', at: '2026-10-10T12:00:00.000Z', windows: [{ label: '5h', usedPct: 80 }] };

  store.setAgentUsage('local-agy', newer);
  assert.equal(store.getAgentUsage()['local-agy'].at, '2026-10-13T12:00:00.000Z');

  // Attempting to overwrite with older timestamp is ignored
  store.setAgentUsage('local-agy', older);
  assert.equal(store.getAgentUsage()['local-agy'].at, '2026-10-13T12:00:00.000Z');
  assert.equal(store.getAgentUsage()['local-agy'].windows[0].usedPct, 10);
});

test('store: loadAgentUsage prunes retired local agents from disk snapshot', () => {
  const { store, root, config } = makeStore({
    agents: {
      'local-agy-gemini-4-hydrogen': { location: 'local', exec: 'agy' }
    }
  });
  // Write a snapshot containing both an active local agent and a retired local agent
  const file = path.join(config.paths.status, 'agent-usage.json');
  fs.writeFileSync(file, JSON.stringify({
    'local-agy-gemini-4-hydrogen': { exec: 'agy', at: '2026-10-13T12:00:00.000Z', windows: [{ label: '5h', usedPct: 10 }] },
    'local-agy-gemini-3.7-flash': { exec: 'agy', at: '2026-10-10T12:00:00.000Z', windows: [{ label: '5h', usedPct: 50 }] }
  }));

  (store as any).loadAgentUsage();
  const usage = store.getAgentUsage();
  assert.equal('local-agy-gemini-4-hydrogen' in usage, true);
  assert.equal('local-agy-gemini-3.7-flash' in usage, false, 'retired local agent must be pruned');
});

test('completeTask & setAgentUsage: agy-neon and agy-hydrogen clear stale rate-limit holds when Gemini quota refreshes and record Gemini reset when exhausted', async () => {
  const { store } = makeStore({
    agents: {
      'local-agy-gemini-4-neon': { location: 'local', exec: 'agy', model: 'gemini-4-neon' },
      'local-agy-gemini-4-hydrogen': { location: 'local', exec: 'agy', model: 'gemini-4-hydrogen' },
    }
  });
  const geminiReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const claudeReset = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  // 1. Exhausted Gemini window latches cooldown on noteAgentRateLimited
  const exhaustedSnapshot: AgentUsage = {
    exec: 'agy',
    at: '2026-11-21T01:01:05.000Z',
    windows: [
      { label: '7d', usedPct: 100, remainingPct: 0, resetsAt: geminiReset, group: 'Gemini Models', groupModels: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'] },
      { label: '7d', usedPct: 100, remainingPct: 0, resetsAt: claudeReset, group: 'Claude and GPT models', groupModels: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'] }
    ]
  };
  for (const id of ['local-agy-gemini-4-neon', 'local-agy-gemini-4-hydrogen']) {
    store.setAgentUsage(id, exhaustedSnapshot);
    assert.equal(store.noteAgentRateLimited(id), geminiReset);
    assert.equal(store.agentCooldownUntil(id), geminiReset);
  }

  // 2. Quota refreshes on Gemini Models while Claude/GPT stays 100% exhausted → stale hold clears
  const refreshedSnapshot: AgentUsage = {
    exec: 'agy',
    at: '2026-11-23T07:40:00.000Z',
    windows: [
      { label: '7d', usedPct: 16, remainingPct: 84, resetsAt: geminiReset, group: 'Gemini Models', groupModels: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'] },
      { label: '5h', usedPct: 2, remainingPct: 98, resetsAt: geminiReset, group: 'Gemini Models', groupModels: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'] },
      { label: '7d', usedPct: 100, remainingPct: 0, resetsAt: claudeReset, group: 'Claude and GPT models', groupModels: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'] }
    ]
  };
  for (const id of ['local-agy-gemini-4-neon', 'local-agy-gemini-4-hydrogen']) {
    store.setAgentUsage(id, refreshedSnapshot);
    assert.equal(store.agentCooldownUntil(id), undefined, `${id} must not stay cooling down once Gemini quota is available`);
  }

  // 3. A task pinned via shorthand agy-neon or agy-hydrogen resolves to canonical local-agy-gemini-4-*
  const tNeon = mkTask(store, 'neon task', { agent: 'agy-neon' });
  const tHydrogen = mkTask(store, 'hydrogen task', { agent: 'agy-hydrogen' });
  assert.equal(tNeon.context?.agent, 'local-agy-gemini-4-neon');
  assert.equal(tHydrogen.context?.agent, 'local-agy-gemini-4-hydrogen');
});
