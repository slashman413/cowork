import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Workspaces } from './workspaces.js';
import type { Config } from '../types.js';

/**
 * Attention Hub S1 — honest events. Every in-place task change emits ONE
 * `taskUpdated {task, from}`; `taskCreated` means only "a new task exists".
 * Before this, a dispatcher wait-input park emitted nothing (the session file
 * kept saying "working"), and a dozen in-place changes fired fake taskCreated
 * nudges that the dashboard toasted as new tasks.
 */
function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-task-updated-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    server: { port: 0, host: '127.0.0.1' }, paths, platforms: {}, inbox: { maxRetries: 3 },
    orchestration: { maxConcurrent: 1, agents: { 'local-cc': { location: 'local', exec: 'claude', model: 'x' } }, roleChains: {} },
  } as unknown as Config;
  const bus = new EventBus();
  const store = new Store(config, bus);
  store.initialize();
  const ws = new Workspaces(paths.workspaces, store, bus);
  ws.attachToEventBus();
  const events: Array<{ type: string; payload: any }> = [];
  bus.on('*', (e: any) => events.push(e));
  const rawSession = (id: string) => JSON.parse(fs.readFileSync(path.join(paths.workspaces, 'sessions', `${id}.json`), 'utf8'));
  const project = ws.createWorkspace({ name: 'P' });
  const runningTurn = () => {
    const { session } = ws.createSession(project.id, { title: 's' });
    const { task } = ws.sendMessage(session.id, { prompt: 'do it' });
    store.claimTask({ taskId: task.id, workerId: 'w1' });
    return { sessionId: session.id, taskId: task.id };
  };
  const since = (n: number) => events.slice(n);
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { store, ws, events, since, rawSession, runningTurn, cleanup };
}

test('parkForInput emits taskUpdated and the persisted session flips to wait-input with no read in between', () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.runningTurn();
    assert.equal(env.rawSession(sessionId).status, 'working');
    const n = env.events.length;
    env.store.parkForInput({ taskId, questions: ['Which branch?'] });
    const upd = env.since(n).filter(e => e.type === 'taskUpdated');
    assert.equal(upd.length, 1, 'exactly one taskUpdated');
    assert.equal(upd[0].payload.from, 'in-progress');
    assert.equal(upd[0].payload.task.status, 'wait-input');
    // Raw file, not getSession() (which would reconcile on read and hide the bug).
    assert.equal(env.rawSession(sessionId).status, 'wait-input');
    assert.ok(env.since(n).some(e => e.type === 'sessionUpdated'), 'session subscribers are told');
  } finally { env.cleanup(); }
});

test('answering the question emits taskUpdated and the session leaves wait-input', () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.runningTurn();
    env.store.parkForInput({ taskId, questions: ['Which branch?'] });
    const n = env.events.length;
    env.store.submitInteraction({ taskId, responses: { q1: 'main' } });
    const upd = env.since(n).filter(e => e.type === 'taskUpdated');
    assert.equal(upd.length, 1);
    assert.equal(upd[0].payload.from, 'wait-input');
    assert.equal(env.rawSession(sessionId).status, 'working');
  } finally { env.cleanup(); }
});

test('background defer emits taskUpdated (not a fake taskCreated)', () => {
  const env = makeEnv();
  try {
    const { taskId } = env.runningTurn();
    const n = env.events.length;
    env.store.deferForBackground({ taskId, note: 'deploy waits for idle', pollMs: 60000 });
    const types = env.since(n).map(e => e.type);
    assert.equal(types.filter(t => t === 'taskUpdated').length, 1);
    assert.ok(!types.includes('taskCreated'), `no taskCreated nudge, got ${types.join(',')}`);
  } finally { env.cleanup(); }
});

test('a dispatcher-style handover through saveTask (status change) emits; a context-only save does not', () => {
  const env = makeEnv();
  try {
    const { taskId } = env.runningTurn();
    const t = env.store.getTask(taskId)!;
    t.context = { ...(t.context || {}), liveAgent: 'local-cc' };
    let n = env.events.length;
    env.store.saveTask(t);
    assert.equal(env.since(n).filter(e => e.type === 'taskUpdated').length, 0, 'same status → silent');
    t.status = 'pending';
    delete t.claimedBy; delete t.claimedAt;
    n = env.events.length;
    env.store.saveTask(t);
    const upd = env.since(n).filter(e => e.type === 'taskUpdated');
    assert.equal(upd.length, 1);
    assert.equal(upd[0].payload.from, 'in-progress');
  } finally { env.cleanup(); }
});

test('no in-place change emits taskCreated; each emits exactly one taskUpdated', async () => {
  const env = makeEnv();
  try {
    const s = env.store;
    const t = s.createTask({ title: 't', from: { platform: 'p', agent: 'a' } } as any);
    const steps: Array<[string, () => unknown]> = [
      ['setAutoRerun', () => s.setAutoRerun(t.id, true)],
      ['reassignTask', () => s.reassignTask(t.id, '')],
      ['pauseTask', () => s.pauseTask(t.id)],
      ['resumeTask', () => s.resumeTask(t.id)],
    ];
    for (const [name, run] of steps) {
      const n = env.events.length;
      assert.ok(run(), `${name} applied`);
      const types = env.since(n).map(e => e.type);
      assert.ok(!types.includes('taskCreated'), `${name}: no taskCreated (${types.join(',')})`);
      assert.equal(types.filter(x => x === 'taskUpdated').length, 1, `${name}: one taskUpdated (${types.join(',')})`);
    }
    await s.completeTask({ taskId: t.id, result: 'FAILED after 1 attempt(s) (chain exhausted)', internal: true });
    for (const [name, run] of [
      ['updateTask', () => s.updateTask(t.id, { title: 't2' } as any)],
      ['rerunTask', () => s.rerunTask(t.id)],
    ] as Array<[string, () => unknown]>) {
      const n = env.events.length;
      assert.ok(run(), `${name} applied`);
      const types = env.since(n).map(e => e.type);
      assert.deepEqual(types.filter(x => x === 'taskCreated' || x === 'taskUpdated'), ['taskUpdated'], name);
    }
  } finally { env.cleanup(); }
});

test('creating and continuing still emit taskCreated (a new task exists)', async () => {
  const env = makeEnv();
  try {
    const n = env.events.length;
    const t = env.store.createTask({ title: 'new', from: { platform: 'p', agent: 'a' } } as any);
    assert.deepEqual(env.since(n).map(e => e.type).filter(x => x.startsWith('task')), ['taskCreated']);
    await env.store.completeTask({ taskId: t.id, result: 'ok', internal: true });
    const m = env.events.length;
    const next = env.store.continueTask(t.id);
    assert.ok(next);
    assert.ok(env.since(m).some(e => e.type === 'taskCreated' && e.payload.task.id === next!.id));
  } finally { env.cleanup(); }
});
