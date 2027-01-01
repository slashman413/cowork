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

// Regression (task 6782c84e, 2026-12-28): a dashboard bulk purge removed a finished
// session task. The session kept the turn but still showed a live "Task 6782c84e"
// link and 88 file chips, all pointing at nothing ("task not found"). The session
// payload must now say the task was purged, and when.
test('a purged session task is surfaced as purged (reason + time) in the session payload', async () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'GitHub Maintenance' });
    const { session, task } = workspaces.createSession(ws.id, { prompt: 'review repos' }) as any;
    await store.completeTask({ taskId: task.id, result: 'merged 25 PRs' });
    const t = store.getTask(task.id)!;
    t.completedAt = new Date(Date.now() - 20 * 86400000).toISOString();
    store.saveTask(t);

    // Since 2027-01-01 a bulk purge keeps the tasks of a live session...
    const out = store.purgeTasks({ olderThanDays: 10 });
    assert.deepEqual(out.purged, [], 'a live session task survives the purge');
    assert.ok(store.getTask(task.id));
    // ...so replay a purge from before that rule (like 6782c84e's) directly.
    store.deleteTask(task.id, { reason: 'purged' });
    assert.ok(!store.getTask(task.id));

    const after = workspaces.getSession(session.id)!;
    const turn = after.turns[0];
    assert.equal(turn.status, 'done', 'finished turn keeps its outcome');
    assert.equal(turn.response, 'merged 25 PRs', 'response is kept');
    assert.equal(turn.taskRemoved?.reason, 'purged');
    assert.ok(turn.taskRemoved?.at && !Number.isNaN(Date.parse(turn.taskRemoved.at)), 'purge time recorded');
    assert.equal(store.getTaskTombstone(task.id)?.reason, 'purged');
    assert.equal(store.getTaskTombstone(task.id.slice(0, 8))?.id, task.id, 'short id resolves too');

    // Persisted, and stable across reads (no churn).
    const settledAt = after.updatedAt;
    workspaces.getSession(session.id);
    workspaces.listWorkspaces();
    assert.equal(workspaces.getSession(session.id)!.updatedAt, settledAt);
  } finally {
    cleanup();
  }
});

test('an explicitly deleted session task is surfaced as deleted', async () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Del' });
    const { session, task } = workspaces.createSession(ws.id, { prompt: 'x' }) as any;
    await store.completeTask({ taskId: task.id, result: 'ok' });
    store.deleteTask(task.id);
    assert.equal(workspaces.getSession(session.id)!.turns[0].taskRemoved?.reason, 'deleted');
  } finally {
    cleanup();
  }
});

test('a task that vanished without a tombstone shows "unknown", upgraded once a (short-id) tombstone exists; a restored task clears it', async () => {
  const { store, paths, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Legacy' });
    const { session, task } = workspaces.createSession(ws.id, { prompt: 'x' }) as any;
    await store.completeTask({ taskId: task.id, result: 'ok' });
    const file = path.join(paths.inbox, `${task.id}.json`);
    const saved = fs.readFileSync(file, 'utf8');
    // Removed before tombstones existed (e.g. the 2026-12-28 purge): file just gone.
    fs.rmSync(file);
    (store as any).taskCache?.clear?.();
    assert.ok(!store.getTask(task.id));
    assert.deepEqual(workspaces.getSession(session.id)!.turns[0].taskRemoved, { reason: 'unknown' });

    // Backfilled from the server log, which only carries 8-char short ids.
    store.recordTaskTombstone({ id: task.id.slice(0, 8), reason: 'purged', at: '2026-12-28T15:37:03.000Z' });
    assert.deepEqual(workspaces.getSession(session.id)!.turns[0].taskRemoved,
      { reason: 'purged', at: '2026-12-28T15:37:03.000Z' });

    // Restored from a backup: the marker goes away.
    fs.writeFileSync(file, saved);
    (store as any).taskCache?.clear?.();
    assert.ok(store.getTask(task.id));
    assert.equal(workspaces.getSession(session.id)!.turns[0].taskRemoved, undefined);
  } finally {
    cleanup();
  }
});
