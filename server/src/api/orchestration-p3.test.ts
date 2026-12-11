import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'net';
import { createOrchestrationRouter, routingHealth } from './orchestration.js';
import { loadRegistry, REPO_REGISTRY_PATH } from '../core/auto-route.js';
import type { Config, Task } from '../types.js';

// V2-UI Phase 3: R9 route preview (read-only) + R10 routing health.
const reg = loadRegistry({ repoPath: REPO_REGISTRY_PATH, livePath: '' });
const agents = {
  'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5', description: '' },
  'local-cc-sonnet-5-5': { location: 'local', exec: 'claude', model: 'claude-sonnet-5-5', description: '' },
  'local-agy-gemini-4-hydrogen': { location: 'local', exec: 'agy', model: 'gemini-4-hydrogen', description: '' },
};
const config = { orchestration: { agents, autoRoute: { mode: 'on', legacyPins: 'honor' } }, platforms: {} } as unknown as Config;

async function withApp(fn: (base: string) => Promise<void>, deps: any = {}) {
  const app = express(); app.use(express.json());
  app.use('/api', createOrchestrationRouter(() => config, { registry: () => reg, ...deps }));
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`); } finally { server.close(); }
}

test('POST /route/preview: keyword-estimated role + a planned chain, never a trial pick', async () => {
  await withApp(async (base) => {
    const r = await fetch(`${base}/route/preview`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Fix the crash on login', description: 'login page fails with 500' }) });
    assert.equal(r.status, 200);
    const p: any = await r.json();
    assert.equal(p.estimate, true);
    assert.equal(p.role, 'bug-fix');
    assert.equal(p.roleSource, 'keyword');
    assert.equal(p.explored, false);
    assert.ok(Array.isArray(p.chain) && p.chain.length >= 1, JSON.stringify(p));
    assert.ok(p.chain.every((a: string) => a in agents));
  });
});

test('POST /route/preview: context.workRole wins; a pin in the body is ignored; prefer.avoid is honoured', async () => {
  await withApp(async (base) => {
    const r = await fetch(`${base}/route/preview`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', description: 'y', context: { workRole: 'mechanical', agent: 'local-cc-opus-5-5', prefer: { avoid: ['local-agy-gemini-4-hydrogen'] } } }) });
    const p: any = await r.json();
    assert.equal(p.role, 'mechanical');
    assert.equal(p.roleSource, 'context');
    assert.ok(!p.chain.includes('local-agy-gemini-4-hydrogen'), JSON.stringify(p.chain));
  });
});

test('POST /route/preview is read-only: no task store is touched', async () => {
  let listed = 0;
  await withApp(async (base) => {
    await fetch(`${base}/route/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  }, { listTasks: () => { listed++; return []; } });
  assert.equal(listed, 0);
});

const T = (o: Partial<Task> & { context?: any }): Task => ({ id: Math.random().toString(36).slice(2), title: 't', description: '', status: 'done',
  createdAt: new Date().toISOString(), from: { platform: 'x', agent: 'x' }, ...o } as unknown as Task);

test('routingHealth: auto vs pinned share, trial outcomes, below-bar, top agent per role, pins to migrate', () => {
  const tasks = [
    T({ context: { agent: 'local-cc-opus-5-5' } }),                                                   // pinned
    T({ context: { legacyPin: 'local-cc-opus-5-5', route: { chain: ['local-cc-sonnet-5-5'] }, requirements: { role: 'feature' } } }), // converted pin
    T({ context: { route: { chain: ['local-cc-sonnet-5-5'] }, requirements: { role: 'feature' } } }),
    T({ context: { route: { chain: ['local-cc-sonnet-5-5'], belowBar: true }, requirements: { role: 'feature' } } }),
    T({ context: { route: { chain: ['local-agy-gemini-4-hydrogen'], explored: true }, requirements: { role: 'mechanical' }, specVerdict: { verdict: 'APPROVED' } } }),
    T({ status: 'rejected', context: { route: { chain: ['local-dsh-qwen3-8-27b'], explored: true }, requirements: { role: 'mechanical' } } }),
    T({ context: { agentAuto: true, agent: 'local-cc-opus-5-5' } }),                                 // dispatcher rung, not a pin
    T({ createdAt: new Date(Date.now() - 9 * 86_400_000).toISOString(), context: { agent: 'old' } }),  // outside window
    T({ status: 'scheduled', recurrence: { type: 'daily' } as any, title: 'warmup', createdAt: '2026-01-01T00:00:00Z', context: { agent: 'local-agy-gemini-4-neon' } }),
  ];
  const h = routingHealth(tasks, [{ id: 'r1', name: 'Locked', carry: { agent: 'local-cc-opus-5-5', agentMode: 'lock' } }, { id: 'r2', carry: { agent: 'a', agentMode: 'suggest' } }]);
  assert.equal(h.created, 7);
  assert.equal(h.pinned, 2);
  assert.equal(h.auto, 5);
  assert.equal(h.pinnedPct, 28.6);
  assert.equal(h.routed, 5);
  assert.deepEqual(h.trials, { total: 2, approved: 1, changesRequested: 0, failed: 1, pending: 0 });
  assert.equal(h.belowBar, 1);
  assert.deepEqual(h.topAgentByRole[0], { role: 'feature', agent: 'local-cc-sonnet-5-5', count: 3, of: 3 });
  assert.deepEqual(h.pinsToMigrate.map(p => p.kind + ':' + p.agent).sort(), ['recipe:local-cc-opus-5-5', 'recurring:local-agy-gemini-4-neon']);
});

test('GET /orchestration/health wires the deps and clamps days', async () => {
  await withApp(async (base) => {
    const r: any = await (await fetch(`${base}/orchestration/health?days=999`)).json();
    assert.equal(r.windowDays, 90);
    assert.equal(r.created, 1);
    assert.equal(r.pinnedPct, 0);
  }, { listTasks: () => [T({ context: {} })], listRecipes: () => [] });
});
