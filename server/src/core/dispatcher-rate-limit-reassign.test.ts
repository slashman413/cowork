import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Dispatcher } from './dispatcher.js';
import type { Config, AgentUsage, RateLimitReassignmentRecord } from '../types.js';

/**
 * orchestration.reassignRateLimited end to end through Dispatcher.tick + a real
 * Store: a pending task pinned to a cooling agent is moved to a capable agent and
 * dispatched there on the same tick, with provenance on the task; guard cases
 * leave it safely held without looping.
 */
function setup(over: Record<string, any> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-rl-reassign-'));
  const paths: Record<string, string> = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'goals']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    paths, platforms: {}, inbox: { maxRetries: 3 },
    orchestration: {
      maxConcurrent: 4, pollIntervalMs: 60000,
      roleChains: { generalist: { description: '', agents: ['local-opus', 'local-off', 'local-qwen', 'remote-opus'] } },
      agents: {
        'local-opus': { location: 'local', exec: 'claude', model: 'opus' },
        'local-off': { location: 'local', exec: 'claude', model: 'sonnet', disabled: true },
        'local-qwen': { location: 'local', exec: 'hermes', model: 'qwen' },
        'remote-opus': { location: 'remote', exec: 'claude', model: 'opus' },
      },
      ...over,
    },
  } as unknown as Config;
  const store = new Store(config, new EventBus());
  const d = new Dispatcher(config, store, new EventBus());
  const ran: string[] = [];
  (d as any).workerId = 'dispatcher';
  (d as any).execute = async (task: any, plan: any) => { ran.push(`${task.id}@${plan.agentId}`); };
  const mk = (context: Record<string, any>) => store.createTask({
    title: 't', description: 't', from: { platform: 'p', agent: 'a' }, priority: 'normal', context,
  } as any);
  return { store, d, ran, mk, tick: () => (d as any).tick() };
}

const exhausted = (exec = 'claude'): AgentUsage => ({
  exec, at: new Date().toISOString(),
  windows: [{ label: '5h', usedPct: 100, resetsAt: new Date(Date.now() + 3600e3).toISOString() }],
});

test('happy path: pinned task on a rate-limited agent moves to a capable agent and runs there', () => {
  const { store, ran, mk, tick } = setup();
  store.setAgentUsage('local-opus', exhausted());
  const t = mk({ persona: 'generalist', agent: 'local-opus' });

  tick();

  assert.deepEqual(ran, [`${t.id}@local-qwen`], 'dispatched on the new agent this same tick');
  const after = store.getTask(t.id)!;
  assert.equal(after.context!.agent, 'local-qwen', 'pin moved');
  assert.equal(after.context!.agentAuto, undefined, 'still an explicit pin (retry semantics kept)');
  const recs = after.context!.rateLimitReassignments as RateLimitReassignmentRecord[];
  assert.equal(recs.length, 1);
  assert.equal(recs[0].from, 'local-opus');
  assert.equal(recs[0].to, 'local-qwen');
  assert.equal(recs[0].reason, 'rate-limited');
  assert.equal(recs[0].basis, 'role-chain');
  assert.ok(Date.parse(recs[0].cooldownUntil) > Date.now(), 'records when the original agent frees up');
});

test('guard: a pinned task whose agent is available is not reassigned', () => {
  const { store, ran, mk, tick } = setup();
  const t = mk({ persona: 'generalist', agent: 'local-opus' });
  tick();
  assert.deepEqual(ran, [`${t.id}@local-opus`]);
  assert.equal(store.getTask(t.id)!.context!.rateLimitReassignments, undefined, 'no provenance written');
});

test('guard: no eligible capable agent → held safely, never a disabled/cooling/remote agent, no loop', () => {
  const { store, ran, mk, tick } = setup();
  store.setAgentUsage('local-opus', exhausted());
  store.setAgentUsage('local-qwen', exhausted('hermes'));   // only other local runnable agent is cooling too
  const t = mk({ persona: 'generalist', agent: 'local-opus' });

  for (let i = 0; i < 3; i++) tick();

  assert.deepEqual(ran, [], 'nothing ran (local-off is disabled, remote-opus is another machine)');
  const held = store.getTask(t.id)!;
  assert.equal(held.status, 'pending');
  assert.equal(held.context!.agent, 'local-opus', 'pin untouched');
  assert.equal(held.context!.rateLimitReassignments, undefined, 'no reassignment recorded across ticks');
  assert.match(String(held.context!.pendingReason), /^Rate-limited — agent `local-opus` is cooling down until .*Not auto-reassigned: no other enabled, non-cooling, capable local agent is available\./);
});

test('guard: after one hop the task never bounces back to the agent it left', () => {
  const { store, ran, mk, tick, d } = setup();
  (d as any).execute = async () => {};   // leave it pending after the move
  store.setAgentUsage('local-opus', exhausted());
  const t = mk({ persona: 'generalist', agent: 'local-opus' });
  tick();
  assert.equal(store.getTask(t.id)!.context!.agent, 'local-qwen');
  // Now local-qwen cools down and local-opus recovers: the only candidate is the agent it left.
  store.setAgentUsage('local-opus', { exec: 'claude', at: new Date().toISOString(), windows: [{ label: '5h', usedPct: 10 }] });
  store.setAgentUsage('local-qwen', exhausted('hermes'));
  tick();
  const after = store.getTask(t.id)!;
  assert.equal(after.context!.agent, 'local-qwen', 'held on local-qwen; not ping-ponged to local-opus');
  assert.equal((after.context!.rateLimitReassignments as unknown[]).length, 1);
  void ran;
});

test('guard: master switch off and unpinned chain tasks are left to the existing logic', () => {
  const off = setup({ reassignRateLimited: { enabled: false } });
  off.store.setAgentUsage('local-opus', exhausted());
  const pinned = off.mk({ persona: 'generalist', agent: 'local-opus' });
  off.tick();
  assert.deepEqual(off.ran, [], 'held as before when the feature is disabled');
  assert.equal(off.store.getTask(pinned.id)!.context!.agent, 'local-opus');

  const on = setup();
  on.store.setAgentUsage('local-opus', exhausted());
  const unpinned = on.mk({ persona: 'generalist' });
  on.tick();
  assert.deepEqual(on.ran, [`${unpinned.id}@local-qwen`], 'selectRung already routes past the cooling rung');
  assert.equal(on.store.getTask(unpinned.id)!.context!.rateLimitReassignments, undefined, 'no reassignment record for chain routing');
});
