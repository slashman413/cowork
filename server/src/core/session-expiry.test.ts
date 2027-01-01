/**
 * Session-owned tasks survive a bulk purge; sessions idle past
 * inbox.sessionExpiryDays are deleted together with their finished tasks.
 *
 * Background (task 6782c84e, 2026-12-28): the dashboard Purge removed a finished
 * task that was turn 1 of a live project session, taking its 88 artifacts with it.
 * The CEO asked (2027-01-01) that purge keep session and goal tasks, and that a
 * session idle for 7 days (configurable) be purged with its child tasks instead.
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

const DAY = 86400000;

function makeEnv(inbox: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-sess-expiry-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const eventBus = new EventBus();
  const store = new Store({ paths, platforms: {}, inbox: { maxRetries: 3, ...inbox }, orchestration: { agents: {} } } as unknown as Config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  return { paths, store, workspaces, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A session with one finished turn whose task (and turn) completed `ageDays` ago. */
async function finishedSession(env: ReturnType<typeof makeEnv>, title: string, ageDays: number, opts: { tags?: string[] } = {}) {
  const { store, workspaces, paths } = env;
  const ws = workspaces.createWorkspace({ name: `P-${title}` });
  const { session, task } = workspaces.createSession(ws.id, { title, prompt: 'do it' }) as any;
  await store.completeTask({ taskId: task.id, result: `result of ${title}` });
  fs.mkdirSync(path.join(paths.artifacts, task.id), { recursive: true });
  fs.writeFileSync(path.join(paths.artifacts, task.id, 'out.md'), 'x');
  const when = new Date(Date.now() - ageDays * DAY).toISOString();
  const t = store.getTask(task.id)!;
  Object.assign(t, { createdAt: when, completedAt: when }, opts.tags ? { tags: opts.tags } : {});
  store.saveTask(t);
  // Back-date the session itself (file on disk = what the sweep reads).
  const file = path.join(paths.workspaces, 'sessions', `${session.id}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.createdAt = when;
  for (const turn of raw.turns) { turn.createdAt = when; turn.completedAt = when; }
  fs.writeFileSync(file, JSON.stringify(raw));
  return { ws, session, task };
}

test('purge keeps finished tasks of a live session; once the session is deleted they can go', async () => {
  const env = makeEnv({ sessionExpiryDays: 0 });
  try {
    const { store, workspaces } = env;
    const { session, task } = await finishedSession(env, 'GitHub Maintenance', 20);
    // A task stamped with the session but not (yet) a turn task is the session's too.
    const stamped = store.createTask({ title: 'helper', from: { platform: 'p', agent: 'a' }, context: { sessionId: session.id } } as any);
    const old = new Date(Date.now() - 20 * DAY).toISOString();
    const st = store.getTask(stamped.id)!; Object.assign(st, { status: 'done', createdAt: old, completedAt: old }); store.saveTask(st);
    const plain = store.createTask({ title: 'one-off', from: { platform: 'p', agent: 'a' } } as any);
    const pt = store.getTask(plain.id)!; Object.assign(pt, { status: 'done', createdAt: old, completedAt: old }); store.saveTask(pt);

    const out = store.purgeTasks({ olderThanDays: 10 });
    assert.deepEqual(out.purged.map(p => p.id), [plain.id], 'only the session-less task is purged');
    assert.equal(out.keptBy.session, 2, 'both session tasks counted as kept by session');
    assert.ok(store.getTask(task.id) && store.getTask(stamped.id));

    workspaces.deleteSession(session.id, { deleteTasks: false });
    const again = store.purgeTasks({ olderThanDays: 10 });
    assert.deepEqual(again.purged.map(p => p.id).sort(), [task.id, stamped.id].sort(), 'unlinked tasks are purgeable again');
  } finally { env.cleanup(); }
});

test('purge keeps a task a live goal record points at, even without a goalId stamp', () => {
  const env = makeEnv({ sessionExpiryDays: 0 });
  try {
    const { store, paths } = env;
    const old = new Date(Date.now() - 60 * DAY).toISOString();
    const mk = (title: string) => {
      const t = store.createTask({ title, from: { platform: 'p', agent: 'a' } } as any);
      const x = store.getTask(t.id)!; Object.assign(x, { status: 'done', createdAt: old, completedAt: old }); store.saveTask(x);
      return x;
    };
    const phaseTask = mk('phase task'), judger = mk('judger'), plain = mk('plain');
    fs.writeFileSync(path.join(paths.goals, 'goal-x.json'), JSON.stringify({
      goalId: 'goal-x', phases: [{ key: 'p1', taskIds: [phaseTask.id], judgerTaskId: judger.id }],
    }));
    const out = store.purgeTasks({ olderThanDays: 30 });
    assert.deepEqual(out.purged.map(p => p.id), [plain.id]);
    assert.equal(out.keptBy.goal, 2);
  } finally { env.cleanup(); }
});

test('a session idle past inbox.sessionExpiryDays is deleted with its finished tasks', async () => {
  const env = makeEnv({ sessionExpiryDays: 7 });
  try {
    const { store, workspaces, paths } = env;
    const stale = await finishedSession(env, 'stale', 8);
    const fresh = await finishedSession(env, 'fresh', 2);
    const pinned = await finishedSession(env, 'pinned', 30);
    workspaces.updateSession(pinned.session.id, { pinned: true });
    // updateSession bumps nothing the sweep reads, so the pinned one is still 30 days idle.
    const keepTagged = await finishedSession(env, 'keep-tagged', 9, { tags: ['keep'] });

    const preview = workspaces.expireInactiveSessions({ dryRun: true });
    assert.deepEqual(preview.expired.map(e => e.id).sort(), [stale.session.id, keepTagged.session.id].sort());
    assert.ok(workspaces.getSession(stale.session.id), 'dry run deletes nothing');
    assert.ok(store.getTask(stale.task.id));

    const out = workspaces.expireInactiveSessions();
    assert.deepEqual(out.expired.map(e => e.id).sort(), [stale.session.id, keepTagged.session.id].sort());
    assert.equal(workspaces.getSession(stale.session.id), null, 'stale session gone');
    assert.equal(store.getTask(stale.task.id), null, 'its finished task gone');
    assert.ok(!fs.existsSync(path.join(paths.artifacts, stale.task.id)), 'its artifacts gone');
    assert.equal(store.getTaskTombstone(stale.task.id)?.reason, 'session-expired');

    const kept = store.getTask(keepTagged.task.id);
    assert.ok(kept, 'a keep-tagged task is unlinked, not deleted');
    assert.equal(kept!.sessionId ?? kept!.context?.sessionId ?? null, null);

    assert.ok(workspaces.getSession(fresh.session.id) && store.getTask(fresh.task.id), 'recent session kept');
    assert.ok(workspaces.getSession(pinned.session.id) && store.getTask(pinned.task.id), 'pinned session kept');

    const v = workspaces.sessionView(workspaces.getSession(fresh.session.id)!);
    assert.ok(v.expiresAt && Math.abs(Date.parse(v.expiresAt) - (Date.now() + 5 * DAY)) < 60_000, 'expiresAt = last activity + 7d');
    assert.equal(workspaces.sessionView(workspaces.getSession(pinned.session.id)!).expiresAt, null);
  } finally { env.cleanup(); }
});

test('an open turn or sessionExpiryDays=0 stops the sweep', async () => {
  const env = makeEnv({ sessionExpiryDays: 7 });
  try {
    const { store, workspaces } = env;
    const ws = workspaces.createWorkspace({ name: 'busy' });
    const { session, task } = workspaces.createSession(ws.id, { prompt: 'long job' }) as any;
    // Pending turn created "long ago" — still open, so never expired.
    const t = store.getTask(task.id)!; t.createdAt = new Date(Date.now() - 30 * DAY).toISOString(); store.saveTask(t);
    assert.equal(workspaces.expireInactiveSessions({ now: Date.now() + 30 * DAY }).expired.length, 0);
    assert.ok(workspaces.getSession(session.id));

    const off = makeEnv({ sessionExpiryDays: 0 });
    try {
      await finishedSession(off, 'old', 100);
      const r = off.workspaces.expireInactiveSessions();
      assert.equal(r.disabled, true);
      assert.equal(r.expired.length, 0);
    } finally { off.cleanup(); }
  } finally { env.cleanup(); }
});

test('the first expiry sweep archives sessions + task files before deleting; later sweeps delete outright', async () => {
  const env = makeEnv({ sessionExpiryDays: 7 });
  try {
    const { store, workspaces, paths } = env;
    const a = await finishedSession(env, 'Old A', 20);
    const archiveRoot = path.join(path.dirname(paths.status), '.archive');

    const preview = workspaces.expireInactiveSessions({ dryRun: true });
    assert.equal(preview.archive?.mode, 'first-run');
    assert.ok(!fs.existsSync(archiveRoot), 'dry run writes nothing');

    const first = workspaces.expireInactiveSessions();
    assert.deepEqual(first.expired.map(e => e.id), [a.session.id]);
    const dir = path.join(archiveRoot, a.session.id);
    assert.equal(first.expired[0].archivedTo, dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).id, a.session.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'tasks', `${a.task.id}.json`), 'utf8')).result, 'result of Old A');
    assert.equal(fs.readFileSync(path.join(dir, 'artifacts', a.task.id, 'out.md'), 'utf8'), 'x');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.tasks[0].artifacts, true);
    const log = fs.readFileSync(path.join(archiveRoot, 'archive-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(log.map(l => l.id), [a.session.id]);
    // Originals are gone and the task is tombstoned as expired.
    assert.equal(workspaces.getSession(a.session.id), null);
    assert.equal(store.getTask(a.task.id), null);
    assert.ok(!fs.existsSync(path.join(paths.artifacts, a.task.id)));
    assert.ok(fs.existsSync(path.join(paths.status, 'session-expiry-state.json')));

    const b = await finishedSession(env, 'Old B', 20);
    const second = workspaces.expireInactiveSessions();
    assert.deepEqual(second.expired.map(e => e.id), [b.session.id]);
    assert.equal(second.archive, null);
    assert.equal(second.expired[0].archivedTo, undefined);
    assert.ok(!fs.existsSync(path.join(archiveRoot, b.session.id)), 'after the first run, no archive copy');
  } finally { env.cleanup(); }
});

test('sessionExpiryArchive=always archives every sweep; a failed archive keeps the session', async () => {
  const env = makeEnv({ sessionExpiryDays: 7, sessionExpiryArchive: 'always' });
  try {
    const { workspaces, paths } = env;
    const a = await finishedSession(env, 'Old A', 20);
    // Make the archive root unwritable: a plain file where the directory should be.
    const blocker = path.join(path.dirname(paths.status), '.archive');
    fs.writeFileSync(blocker, 'not a dir');
    const out = workspaces.expireInactiveSessions();
    assert.equal(out.expired.length, 0);
    assert.ok(workspaces.getSession(a.session.id), 'no backup, no delete');
    fs.rmSync(blocker);
    const again = workspaces.expireInactiveSessions();
    assert.deepEqual(again.expired.map(e => e.id), [a.session.id]);
    const b = await finishedSession(env, 'Old B', 20);
    const third = workspaces.expireInactiveSessions();
    assert.ok(third.expired[0].archivedTo, 'always mode archives later sweeps too');
    assert.ok(fs.existsSync(path.join(blocker, b.session.id, 'manifest.json')));
  } finally { env.cleanup(); }
});
