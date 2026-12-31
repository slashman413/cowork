import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { Dispatcher } from './dispatcher.js';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Goals } from './goals.js';
import { createApiRouter } from '../api/router.js';
import { normalizeTaskContext } from '../legacy-wire.js';
import type { Config } from '../types.js';

function mkTempStore(agents: Record<string, any> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-pin-test-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'agencyAgents', 'goals']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    paths,
    platforms: {},
    inbox: { maxRetries: 3 },
    orchestration: {
      enabled: true,
      maxConcurrent: 4,
      pollIntervalMs: 10000,
      defaultChain: ['local-fallback'],
      roleChains: { generalist: { description: '', agents: ['local-fallback'] } },
      sharpener: { enabled: false },
      agents: {
        'local-fallback': { location: 'local', exec: 'agy', model: 'gemini-4-neon', description: '' },
        ...agents
      }
    }
  } as unknown as Config;
  const eventBus = new EventBus();
  const store = new Store(config, eventBus);
  return { root, config, store, eventBus, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('planFor fails closed (skip, never reroutes) when explicit context.agent is nonexistent or disabled', () => {
  const d = Object.create(Dispatcher.prototype) as any;
  d.config = {
    orchestration: {
      defaultChain: ['local-codex-gpt-5-6-terra'],
      roleChains: { generalist: { description: '', agents: ['local-codex-gpt-5-6-terra'] } },
      agents: {
        'local-codex-gpt-5-6-terra': { location: 'remote', exec: 'codex', model: 'gpt-5.6-terra' },
        'local-disabled-agent': { location: 'local', exec: 'hermes', model: 'qwen3.8-27b', disabled: true }
      }
    }
  };
  d.store = { getPersona: () => null, getRoster: () => [] };

  const nonexistent = {
    id: 't1', title: 'pin nonexistent', description: 'd', tags: [],
    context: { agent: 'local-does-not-exist-999', agentAuto: false, persona: 'generalist' }
  } as any;
  const p1 = d.planFor(nonexistent);
  assert.equal(p1.action, 'skip');
  assert.match(p1.reason || '', /offline or not registered/i);

  const disabled = {
    id: 't2', title: 'pin disabled', description: 'd', tags: [],
    context: { agent: 'local-disabled-agent', agentAuto: false }
  } as any;
  const p2 = d.planFor(disabled);
  assert.equal(p2.action, 'skip');
  assert.match(p2.reason || '', /disabled/i);

  // An auto-published chain rung (agentAuto: true) still falls through to the chain.
  const autoRung = {
    id: 't3', title: 'auto rung', description: 'd', tags: [],
    context: { agent: 'local-disabled-agent', agentAuto: true, persona: 'generalist' }
  } as any;
  const p3 = d.planFor(autoRung);
  assert.equal(p3.action, 'remote');
  assert.equal(p3.exec.agentId, 'local-codex-gpt-5-6-terra');
});

test('normalizeTaskContext preserves bare nonexistent agent id when agentAuto is false', () => {
  const out = normalizeTaskContext({ agent: 'nonexistent-agent-xyz', agentAuto: false }, () => false);
  assert.equal(out?.agent, 'nonexistent-agent-xyz');
  assert.equal(out?.agentAuto, false);
  assert.equal(out?.persona, undefined);
});

test('Store.claimTask blocks external claims for nonexistent, disabled, local, or wrong-worker pinned tasks', () => {
  const { store, cleanup } = mkTempStore({
    'local-hermes-qwen3.8-27b': { location: 'local', exec: 'hermes', model: 'qwen3.8-27b' },
    'remote-box-a': { location: 'remote', exec: 'codex', model: 'gpt-5.6-terra' },
    'remote-box-b': { location: 'remote', exec: 'codex', model: 'gpt-5.6-terra' },
    'remote-disabled': { location: 'remote', exec: 'codex', model: 'gpt-5.6-terra', disabled: true }
  });
  try {
    const wA = store.registerWorker({ platform: 'codex', workerName: 'box-a', capabilities: ['remote-box-a'] });
    const wB = store.registerWorker({ platform: 'codex', workerName: 'box-b', capabilities: ['remote-box-b'] });

    const tNonexistent = store.createTask({
      title: 'missing', description: 'd', from: { platform: 'p', agent: 'a' }, to: {}, priority: 'normal',
      context: { agent: 'nonexistent-agent-xyz', agentAuto: false }
    });
    assert.equal(store.claimTask({ taskId: tNonexistent.id, workerId: wA.id }), null);

    const tDisabled = store.createTask({
      title: 'disabled', description: 'd', from: { platform: 'p', agent: 'a' }, to: {}, priority: 'normal',
      context: { agent: 'remote-disabled', agentAuto: false }
    });
    assert.equal(store.claimTask({ taskId: tDisabled.id, workerId: wA.id }), null);

    const tLocal = store.createTask({
      title: 'local', description: 'd', from: { platform: 'p', agent: 'a' }, to: {}, priority: 'normal',
      context: { agent: 'local-hermes-qwen3.8-27b', agentAuto: false }
    });
    assert.equal(store.claimTask({ taskId: tLocal.id, workerId: wA.id }), null);

    const tRemoteA = store.createTask({
      title: 'remote-a', description: 'd', from: { platform: 'p', agent: 'a' }, to: {}, priority: 'normal',
      context: { agent: 'remote-box-a', agentAuto: false }
    });
    assert.equal(store.claimTask({ taskId: tRemoteA.id, workerId: wB.id }), null, 'wrong worker cannot steal pin');
    const ok = store.claimTask({ taskId: tRemoteA.id, workerId: wA.id });
    assert.equal(ok?.claimedBy, wA.id);
  } finally {
    cleanup();
  }
});

test('POST /api/inbox sets agentAuto=false for explicit pins and GET /api/tasks/:id returns task view', async () => {
  const { store, eventBus, cleanup } = mkTempStore({
    'local-hermes-qwen3.8-27b': { location: 'local', exec: 'hermes', model: 'qwen3.8-27b' }
  });
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(store, eventBus));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    const res = await fetch(`${base}/inbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'hermes pin api test',
        description: 'noop',
        from: { platform: 'cowork', agent: 'test' },
        context: { agent: 'local-hermes-qwen3.8-27b' }
      })
    });
    assert.equal(res.status, 201);
    const created = await res.json() as any;
    assert.equal(created.context.agent, 'local-hermes-qwen3.8-27b');
    assert.equal(created.context.agentAuto, false);
    assert.equal(created.agentAuto, false);

    const fetched = await (await fetch(`${base}/tasks/${created.id}`)).json() as any;
    assert.equal(fetched.id, created.id);
    assert.equal(fetched.context.agent, 'local-hermes-qwen3.8-27b');
    assert.equal(fetched.agentAuto, false);

    // /tasks/paused is not shadowed by /tasks/:id
    const paused = await (await fetch(`${base}/tasks/paused`)).json() as any;
    assert.ok(Array.isArray(paused));
  } finally {
    server.close();
    server.closeAllConnections?.();
    cleanup();
  }
});

test('Goals emit honors explicit spec.agent and spec.context.agent with agentAuto=false', () => {
  const { config, store, cleanup } = mkTempStore({
    'local-hermes-qwen3.8-27b': { location: 'local', exec: 'hermes', model: 'qwen3.8-27b' }
  });
  try {
    const goals = new Goals(config, store);
    const g = goals.create({
      title: 'pin test',
      description: 'd',
      successCriteria: 'yes',
      phases: [{ key: 'p1', title: 'P1' }]
    });
    goals.activate(g.goalId);
    goals.applyAchieverDecision(g.goalId, {
      kind: 'emit',
      tasks: [
        { title: 'via spec.agent', tier: 'mechanical', agent: 'local-hermes-qwen3.8-27b' },
        { title: 'via spec.context.agent', tier: 'judgment', context: { agent: 'local-hermes-qwen3.8-27b' } } as any
      ]
    });
    const [t1, t2] = goals.generatedTasks(g.goalId);
    assert.equal(t1.context?.agent, 'local-hermes-qwen3.8-27b');
    assert.equal(t1.context?.agentAuto, false);
    assert.equal(t2.context?.agent, 'local-hermes-qwen3.8-27b');
    assert.equal(t2.context?.agentAuto, false);
  } finally {
    cleanup();
  }
});

test('Dispatcher.buildArgv for hermes uses hermes chat -Q --yolo --accept-hooks -q', () => {
  const d = Object.create(Dispatcher.prototype) as any;
  d.config = { orchestration: { defaultThinking: 'medium', taskTimeoutMs: 60000 } };
  const argv = d.buildArgv({ exec: 'hermes', model: 'qwen3.8-27b' }, 'say PONG');
  assert.deepEqual(argv, ['hermes', 'chat', '-m', 'qwen3.8-27b', '-Q', '--yolo', '--accept-hooks', '-q', 'say PONG']);
});
