/**
 * Regression: deleting an in-progress / pending child task of a project session
 * must settle the session (no open turn, no activeTaskId) so the Projects UI stops
 * its progress-poll -> refresh -> progress-poll loop. Before the fix the turn kept
 * its stale `running`/`pending` status forever, the session stayed `working` with
 * `activeTaskId` pointing at a task that no longer exists, and the client polled
 * /inbox/<deleted>/progress (status "unknown") and re-rendered every ~700ms.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Workspaces } from './workspaces.js';
import type { Config } from '../types.js';

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ws-deltask-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const eventBus = new EventBus();
  const store = new Store({ paths, platforms: {}, inbox: { maxRetries: 3 }, orchestration: { agents: {} } } as unknown as Config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  return { root, paths, store, eventBus, workspaces, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

for (const variant of ['pending', 'in-progress'] as const) {
  test(`deleting a ${variant} session task settles the session (no endless working/progress loop)`, () => {
    const { store, eventBus, workspaces, cleanup } = makeEnv();
    try {
      const ws = workspaces.createWorkspace({ name: 'Loop repro' });
      const { session, task } = workspaces.createSession(ws.id, { title: 'S', prompt: 'do the thing' }) as any;
      assert.ok(task?.id, 'session created an initial task');
      if (variant === 'in-progress') {
        const t = store.getTask(task.id)!;
        t.status = 'in-progress';
        store.saveTask(t);
        eventBus.emitTaskClaimed(t, 'w1');
      }
      const before = workspaces.getSession(session.id)!;
      assert.equal(before.status, 'working');
      assert.equal(before.activeTaskId, task.id);

      let sessionUpdates = 0;
      eventBus.on('sessionUpdated', () => { sessionUpdates++; });

      store.deleteTask(task.id); // the manual delete (DELETE /inbox/:id)

      const after = workspaces.getSession(session.id)!;
      assert.notEqual(after.status, 'working', 'session must not stay "working" on a deleted task');
      assert.equal(after.activeTaskId ?? null, null, 'activeTaskId must not point at a deleted task');
      const last = after.turns[after.turns.length - 1];
      assert.ok(!['pending', 'running'].includes(last.status), `turn left open: ${last.status}`);
      assert.equal(sessionUpdates, 1, 'exactly one sessionUpdated for the deletion');

      // Steady state: further reads/listing do not keep "changing" the session
      // (each change would emit another refresh hint to the UI).
      const settledAt = after.updatedAt;
      for (let i = 0; i < 5; i++) {
        workspaces.listWorkspaces();
        workspaces.getSession(session.id);
      }
      assert.equal(workspaces.getSession(session.id)!.updatedAt, settledAt);
      assert.equal(sessionUpdates, 1);

      // The session is still usable: a new message starts a fresh, live turn.
      const sent = workspaces.sendMessage(session.id, { prompt: 'try again' });
      assert.equal(sent.session.status, 'working');
      assert.equal(sent.session.activeTaskId, sent.task.id);
    } finally {
      cleanup();
    }
  });
}

test('purging an already-finished session task does not rewrite the completed turn', async () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Done keep' });
    const { session, task } = workspaces.createSession(ws.id, { prompt: 'hello' }) as any;
    await store.completeTask({ taskId: task.id, result: 'all good' });
    const done = workspaces.getSession(session.id)!;
    assert.equal(done.turns[0].status, 'done');
    store.deleteTask(task.id);
    const after = workspaces.getSession(session.id)!;
    assert.equal(after.turns[0].status, 'done');
    assert.equal(after.status, 'idle');
  } finally {
    cleanup();
  }
});
