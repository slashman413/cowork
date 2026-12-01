/**
 * Deleting a project session — the "also delete related child tasks" option.
 *  - default (option omitted) and deleteTasks:true: the session and every child task
 *    (turn tasks + tasks stamped with the sessionId) are removed through Store.deleteTask
 *  - deleteTasks:false: the session is removed, its child tasks are kept in the project
 *    with every session link cleared (no dangling sessionId anywhere)
 * Also covers the HTTP route (DELETE /api/sessions/:id[?deleteTasks=…]).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Workspaces } from './workspaces.js';
import { createApiRouter } from '../api/router.js';
import { createWorkspaceRouter } from '../api/workspaces.js';
import type { Config } from '../types.js';

const SESSION_KEYS = ['sessionId', 'sessionTitle', 'sessionTurnId', 'sessionTurnIndex'];

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-sess-del-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const eventBus = new EventBus();
  const deletedEvents: string[] = [];
  eventBus.on('taskDeleted', (e: any) => deletedEvents.push(e.payload.taskId));
  const store = new Store({ paths, platforms: {}, inbox: { maxRetries: 3 }, orchestration: { agents: {} } } as unknown as Config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  return { root, paths, store, eventBus, workspaces, deletedEvents, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A project with: session S (2 child tasks: an in-progress turn task + a pending task
 *  stamped with S), a sibling session S2 (1 turn task), a plain project task, an unrelated task. */
function seed(env: ReturnType<typeof makeEnv>) {
  const { store, eventBus, workspaces } = env;
  const ws = workspaces.createWorkspace({ name: 'Sess del', path: '/tmp/sess-del' });
  const { session, task: turnTask } = workspaces.createSession(ws.id, { title: 'S', prompt: 'first turn' }) as any;
  const running = store.getTask(turnTask.id)!;
  running.status = 'in-progress';
  store.saveTask(running);
  eventBus.emitTaskClaimed(running, 'w1');
  const extra = workspaces.createWorkspaceTask(ws.id, { title: 'child two', description: 'pending child', sessionId: session.id });
  const { session: s2, task: s2Task } = workspaces.createSession(ws.id, { title: 'S2', prompt: 'sibling' }) as any;
  const projTask = workspaces.createWorkspaceTask(ws.id, { title: 'project-level', description: 'no session' });
  const other = store.createTask({ title: 'unrelated', description: 'x', from: { platform: 't', agent: 'a' } } as any);
  // An artifact dir proves cleanup goes through Store.deleteTask.
  fs.mkdirSync(path.join(env.paths.artifacts, turnTask.id), { recursive: true });
  fs.writeFileSync(path.join(env.paths.artifacts, turnTask.id, 'out.md'), 'x');
  return { ws, session, childIds: [turnTask.id, extra.id], s2, s2TaskId: s2Task.id, projTaskId: projTask.id, otherId: other.id };
}

function assertBystandersUntouched(env: ReturnType<typeof makeEnv>, s: ReturnType<typeof seed>) {
  const { store, workspaces } = env;
  assert.ok(store.getTask(s.otherId), 'unrelated task kept');
  const proj = store.getTask(s.projTaskId)!;
  assert.ok(proj, 'project-level task kept');
  assert.equal(proj.context?.workspaceId, s.ws.id);
  const s2Task = store.getTask(s.s2TaskId)!;
  assert.ok(s2Task, 'sibling session task kept');
  assert.equal(s2Task.context?.sessionId, s.s2.id, 'sibling session link intact');
  const s2 = workspaces.getSession(s.s2.id)!;
  assert.ok(s2, 'sibling session kept');
  assert.equal(s2.activeTaskId, s.s2TaskId);
  const ws = workspaces.getWorkspace(s.ws.id)!;
  assert.ok(ws, 'project kept');
  assert.deepEqual(ws.sessionIds, [s.s2.id], 'deleted session removed from the project, sibling kept');
}

for (const mode of ['default', 'explicit-true'] as const) {
  test(`deleteSession (${mode}) removes the session and all its child tasks`, () => {
    const env = makeEnv();
    try {
      const s = seed(env);
      const out = mode === 'default'
        ? env.workspaces.deleteSession(s.session.id)
        : env.workspaces.deleteSession(s.session.id, { deleteTasks: true });
      assert.deepEqual(out, { deleted: true, deletedTasks: 2, detachedTasks: 0 });
      assert.equal(env.workspaces.getSession(s.session.id), null);
      for (const id of s.childIds) assert.equal(env.store.getTask(id), null, `child ${id} deleted`);
      assert.deepEqual([...env.deletedEvents].sort(), [...s.childIds].sort(), 'taskDeleted fired per child (dispatcher stops live agents)');
      assert.equal(fs.existsSync(path.join(env.paths.artifacts, s.childIds[0])), false, 'child artifacts removed');
      assertBystandersUntouched(env, s);
      // Session listing still works and no longer includes the deleted session.
      assert.deepEqual(env.workspaces.listSessions(s.ws.id).map(x => x.id), [s.s2.id]);
    } finally { env.cleanup(); }
  });
}

test('deleteSession(deleteTasks:false) keeps child tasks in the project with every session link cleared', () => {
  const env = makeEnv();
  try {
    const s = seed(env);
    const out = env.workspaces.deleteSession(s.session.id, { deleteTasks: false });
    assert.deepEqual(out, { deleted: true, deletedTasks: 0, detachedTasks: 2 });
    assert.equal(env.workspaces.getSession(s.session.id), null);
    assert.deepEqual(env.deletedEvents, [], 'no task deleted');
    for (const id of s.childIds) {
      const t = env.store.getTask(id)!;
      assert.ok(t, `child ${id} kept`);
      assert.equal(t.sessionId, undefined, 'task.sessionId cleared');
      for (const k of SESSION_KEYS) assert.equal(t.context?.[k], undefined, `context.${k} cleared on ${id}`);
      assert.equal(t.context?.workspaceId, s.ws.id, 'still belongs to the project');
    }
    assert.equal(env.store.getTask(s.childIds[0])!.status, 'in-progress', 'kept task status untouched');
    // No dangling reference: nothing in the inbox points at the deleted session.
    assert.equal(env.store.listTasks({ sessionId: s.session.id }).length, 0);
    const projectTaskIds = new Set(env.workspaces.listWorkspaceTasks(s.ws.id).map(t => t.id));
    for (const id of s.childIds) assert.ok(projectTaskIds.has(id), `${id} still listed under the project`);
    // Later lifecycle events on a kept task must not resurrect / touch any session.
    env.store.saveTask({ ...env.store.getTask(s.childIds[1])!, status: 'done', result: 'ok' } as any);
    env.eventBus.emitTaskCompleted(env.store.getTask(s.childIds[1])!);
    assert.equal(env.workspaces.getSession(s.session.id), null);
    assertBystandersUntouched(env, s);
  } finally { env.cleanup(); }
});

test('deleteSession on an unknown id reports not deleted in both modes', () => {
  const env = makeEnv();
  try {
    assert.deepEqual(env.workspaces.deleteSession('nope'), { deleted: false, deletedTasks: 0, detachedTasks: 0 });
    assert.deepEqual(env.workspaces.deleteSession('nope', { deleteTasks: false }), { deleted: false, deletedTasks: 0, detachedTasks: 0 });
  } finally { env.cleanup(); }
});

// ── HTTP route: option parsing (omitted / true / false / body) ────────────────

async function withApp(fn: (h: { env: ReturnType<typeof makeEnv>; req: (m: string, u: string, b?: any) => Promise<{ status: number; data: any }> }) => Promise<void>) {
  const env = makeEnv();
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(env.store, env.eventBus));
  app.use('/api', createWorkspaceRouter(env.workspaces));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const req = async (method: string, url: string, body?: any) => {
    const res = await fetch(base + url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() as any };
  };
  try { await fn({ env, req }); } finally { server.close(); env.cleanup(); }
}

for (const flag of ['', '?deleteTasks=true', '?deleteTasks=false', '?deleteTasks=0', 'body:false'] as const) {
  test(`DELETE /sessions/:id ${flag || '(option omitted)'} honours the cascade option`, async () => {
    await withApp(async ({ env, req }) => {
      const s = seed(env);
      const keep = flag === '?deleteTasks=false' || flag === '?deleteTasks=0' || flag === 'body:false';
      const del = flag === 'body:false'
        ? await req('DELETE', `/sessions/${s.session.id}`, { deleteTasks: false })
        : await req('DELETE', `/sessions/${s.session.id}${flag}`);
      assert.equal(del.status, 200);
      assert.equal(del.data.ok, true);
      assert.equal(del.data.deletedTasks, keep ? 0 : 2);
      assert.equal(del.data.detachedTasks, keep ? 2 : 0);
      assert.equal((await req('GET', `/sessions/${s.session.id}`)).status, 404);
      for (const id of s.childIds) {
        const got = await req('GET', `/inbox/${id}`);
        assert.equal(got.status, keep ? 200 : 404);
        if (keep) assert.equal(got.data.sessionId ?? got.data.context?.sessionId, undefined);
      }
      assertBystandersUntouched(env, s);
      assert.equal((await req('DELETE', `/sessions/${s.session.id}${flag.startsWith('?') ? flag : ''}`)).status, 404, 'second delete is 404');
    });
  });
}

// ── Forks share turn tasks with their source session ──────────────────────────

test('deleting a FORK (default) never deletes the source session\'s shared turn tasks, nor stops its live run', () => {
  const env = makeEnv();
  try {
    const s = seed(env); // S has an in-progress turn task (childIds[0])
    const fork = env.workspaces.forkSession(s.session.id)!;
    assert.ok(fork.turns.some(t => t.taskId === s.childIds[0]), 'fork shares the turn task id');
    const out = env.workspaces.deleteSession(fork.id);
    assert.equal(out.deleted, true);
    assert.equal(out.deletedTasks, 0, 'shared tasks are not deleted');
    assert.deepEqual(env.deletedEvents, [], 'no taskDeleted -> source agent keeps running');
    const shared = env.store.getTask(s.childIds[0])!;
    assert.ok(shared, 'source turn task kept');
    assert.equal(shared.status, 'in-progress');
    assert.equal(shared.context?.sessionId, s.session.id, 'source link intact (task belongs to the source, not the fork)');
    assert.ok(fs.existsSync(path.join(env.paths.artifacts, s.childIds[0])), 'source artifacts kept');
    const src = env.workspaces.getSession(s.session.id)!;
    assert.equal(src.status, 'working');
    assert.equal(src.activeTaskId, s.childIds[0]);
  } finally { env.cleanup(); }
});

test('deleting the SOURCE of a fork (default) keeps tasks the fork still references, unlinked from the deleted source', () => {
  const env = makeEnv();
  try {
    const s = seed(env);
    const fork = env.workspaces.forkSession(s.session.id)!;
    const out = env.workspaces.deleteSession(s.session.id);
    assert.equal(out.deleted, true);
    // childIds[0] is a turn task shared with the fork -> kept; childIds[1] is stamped-only -> deleted.
    assert.equal(out.deletedTasks, 1);
    assert.equal(out.detachedTasks, 1);
    assert.equal(env.store.getTask(s.childIds[1]), null);
    const kept = env.store.getTask(s.childIds[0])!;
    assert.ok(kept, 'task referenced by the fork kept');
    for (const k of SESSION_KEYS) assert.equal(kept.context?.[k], undefined, `context.${k} cleared (source is gone)`);
    assert.equal(env.store.listTasks({ sessionId: s.session.id }).length, 0, 'nothing points at the deleted source');
    const f = env.workspaces.getSession(fork.id)!;
    assert.ok(f.turns.every(t => t.status !== 'failed' || !t.taskId), 'fork turns not rewritten as failed');
  } finally { env.cleanup(); }
});
