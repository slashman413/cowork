import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Workspaces } from './workspaces.js';
import { AttentionLedger } from './attention-ledger.js';
import { AttentionService } from './attention-service.js';
import { createAttentionRouter } from '../api/attention.js';
import { createApiRouter } from '../api/router.js';
import type { Config } from '../types.js';

/**
 * Attention Hub S2/S3 against the REAL Store, Workspaces and EventBus in a temp
 * dir. Includes the ADR's reproduced gaps G1–G4 with inverted expectations: each
 * of these assertions failed on main before this change.
 */
function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-attention-'));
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
  const ledgerFile = path.join(paths.status, 'attention-seen.json');
  const ledger = new AttentionLedger(ledgerFile);
  const attention = new AttentionService({ store, ledger, bus });
  attention.attach();
  ws.setSeenCheck((s, r) => ledger.isSeen(s, r));
  const events: Array<{ type: string; payload: any }> = [];
  bus.on('*', (e: any) => events.push(e));
  const project = ws.createWorkspace({ name: 'Proj' });
  const turn = (title = 's') => {
    const { session } = ws.createSession(project.id, { title });
    const { task } = ws.sendMessage(session.id, { prompt: title });
    store.claimTask({ taskId: task.id, workerId: 'w1' });
    return { sessionId: session.id, taskId: task.id };
  };
  const cleanup = () => { attention.detach(); fs.rmSync(root, { recursive: true, force: true }); };
  return { root, paths, store, ws, ledger, ledgerFile, attention, bus, events, project, turn, cleanup };
}

test('G1 flipped: a DONE_WITH_CONCERNS turn reads as concerns with the unproven stage, not a green Ready', async () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.turn('G1');
    const t = env.store.getTask(taskId)!;
    t.context = { ...(t.context || {}), resultStatus: 'DONE_WITH_CONCERNS', qualityFlag: 'concerns', concerns: 'Delivery: deploy not proven', deliveryGaps: ['deploy'] };
    env.store.saveTask(t);
    await env.store.completeTask({ taskId, result: 'did it', internal: true });
    const view = env.ws.sessionView(env.ws.getSession(sessionId)!);
    assert.equal(view.attention.state, 'concerns');
    assert.deepEqual((view.attention.reason as any).deliveryGaps, ['deploy']);
    assert.equal(view.attention.unseen, true);
    const row = env.ws.listWorkspaces().find(w => w.id === env.project.id)!;
    assert.equal(row.attention, 'concerns', 'workspace rolls up');
    assert.equal(row.sessions.find(s => s.id === sessionId)!.attention.state, 'concerns');
  } finally { env.cleanup(); }
});

test('G3 flipped: a background-wait defer reads as waiting, with the note on the session', () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.turn('G3');
    env.store.deferForBackground({ taskId, note: 'deploy waiting for idle server', pollMs: 60000 });
    const view = env.ws.sessionView(env.ws.getSession(sessionId)!);
    assert.equal(view.attention.state, 'waiting');
    assert.equal((view.attention.reason as any).note, 'deploy waiting for idle server');
    assert.match(view.attention.line, /Waiting on: deploy waiting for idle server/);
  } finally { env.cleanup(); }
});

test('G4 flipped: sessions carry unseen, cleared per revision, and a new result is unread again', async () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.turn('G4');
    await env.store.completeTask({ taskId, result: 'first', internal: true });
    let a = env.ws.sessionView(env.ws.getSession(sessionId)!).attention;
    assert.equal(a.unseen, true);
    const r = env.attention.markSeen([{ subject: a.subject!, revision: a.revision }]);
    assert.equal(r.applied.length, 1);
    a = env.ws.sessionView(env.ws.getSession(sessionId)!).attention;
    assert.equal(a.unseen, false);
    // Continue the session: the new turn's result is unread.
    const { task: t2 } = env.ws.sendMessage(sessionId, { prompt: 'more' });
    env.store.claimTask({ taskId: t2.id, workerId: 'w1' });
    await env.store.completeTask({ taskId: t2.id, result: 'second', internal: true });
    a = env.ws.sessionView(env.ws.getSession(sessionId)!).attention;
    assert.equal(a.subject, `task:${t2.id}`);
    assert.equal(a.unseen, true);
  } finally { env.cleanup(); }
});

test('pause and resume reach the session through taskUpdated', () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.turn('P');
    const raw = () => JSON.parse(fs.readFileSync(path.join(env.paths.workspaces, 'sessions', `${sessionId}.json`), 'utf8'));
    env.store.pauseTask(taskId);
    assert.equal(raw().status, 'paused');
    env.store.resumeTask(taskId);
    assert.equal(raw().status, 'working');
  } finally { env.cleanup(); }
});

test('snapshot: needs-you first, unseen results listed, seen ones drop off, superseded turns hidden', async () => {
  const env = makeEnv();
  try {
    const q = env.turn('needs answer');
    env.store.parkForInput({ taskId: q.taskId, questions: ['Which env?'] });
    const f = env.turn('fails');
    await env.store.completeTask({ taskId: f.taskId, result: 'FAILED after 2 attempt(s) (chain exhausted)', internal: true });
    const d = env.turn('done');
    await env.store.completeTask({ taskId: d.taskId, result: 'ok', internal: true });
    env.turn('still working');

    let snap = env.attention.snapshot();
    assert.deepEqual(snap.items.map(i => i.state), ['needs-you', 'failed', 'done']);
    assert.equal(snap.counts.needsYou, 1);
    assert.equal(snap.counts.unseen, 3);
    assert.equal(snap.items[0].line, 'Which env?');
    assert.match(snap.items[0].href, /^#workspaces\/.+\/sessions\/.+/);

    const done = snap.items.find(i => i.state === 'done')!;
    env.attention.markSeen([{ subject: done.subject, revision: done.revision }]);
    snap = env.attention.snapshot();
    assert.ok(!snap.items.some(i => i.subject === done.subject), 'seen result leaves the default list');
    assert.ok(env.attention.snapshot({ includeSeen: true }).items.some(i => i.subject === done.subject), 'all=1 keeps it');

    // Superseded: a follow-up turn in the failed session hides the old failure.
    const { task: t2 } = env.ws.sendMessage(f.sessionId, { prompt: 'retry differently' });
    snap = env.attention.snapshot();
    assert.ok(!snap.items.some(i => i.taskId === f.taskId), 'old turn superseded');
    assert.ok(!snap.items.some(i => i.taskId === t2.id), 'new turn is queued, not notable');
    assert.equal(env.attention.snapshot({ states: ['needs-you'] }).items.length, 1);
    assert.equal(env.attention.snapshot({ workspaceId: 'nope' }).items.length, 0);
  } finally { env.cleanup(); }
});

test('markSeen ignores a stale revision; markUnseen restores; attentionChanged is emitted on real changes only', async () => {
  const env = makeEnv();
  try {
    const { taskId } = env.turn('x');
    env.events.length = 0;
    await env.store.completeTask({ taskId, result: 'ok', internal: true });
    const changed = env.events.filter(e => e.type === 'attentionChanged' && e.payload.subject === `task:${taskId}`);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].payload.state, 'done');
    assert.equal(changed[0].payload.unseen, true);
    assert.ok(changed[0].payload.sessionId && changed[0].payload.workspaceId);

    const stale = env.attention.markSeen([{ subject: `task:${taskId}`, revision: 'done:older' }]);
    assert.deepEqual(stale, { applied: [], ignored: 1 });
    const bogus = env.attention.markSeen([{ subject: '../etc/passwd', revision: 'x' } as any]);
    assert.equal(bogus.ignored, 1);

    const rev = env.attention.forTask(taskId)!.revision;
    env.events.length = 0;
    env.attention.markSeen([{ subject: `task:${taskId}`, revision: rev }]);
    assert.equal(env.events.filter(e => e.type === 'attentionChanged').length, 1);
    assert.equal(env.events[0].payload.unseen, false);
    env.events.length = 0;
    env.attention.markSeen([{ subject: `task:${taskId}`, revision: rev }]);
    assert.equal(env.events.filter(e => e.type === 'attentionChanged').length, 0, 'idempotent');

    assert.equal(env.attention.markUnseen(`task:${taskId}`), true);
    assert.equal(env.attention.forTask(taskId)!.unseen, true);
  } finally { env.cleanup(); }
});

test('ledger: survives a restart, prunes deleted subjects, tolerates a corrupt file', async () => {
  const env = makeEnv();
  try {
    const { taskId } = env.turn('x');
    await env.store.completeTask({ taskId, result: 'ok', internal: true });
    const rev = env.attention.forTask(taskId)!.revision;
    env.attention.markSeen([{ subject: `task:${taskId}`, revision: rev }], 'dashboard');
    const reopened = new AttentionLedger(env.ledgerFile);
    assert.equal(reopened.isSeen(`task:${taskId}`, rev), true);
    assert.equal(reopened.get(`task:${taskId}`)!.by, 'dashboard');
    env.store.deleteTask(taskId);
    assert.equal(env.attention.prune(), 1);
    assert.equal(new AttentionLedger(env.ledgerFile).size(), 0);
    fs.writeFileSync(env.ledgerFile, '{not json');
    assert.equal(new AttentionLedger(env.ledgerFile).size(), 0);
  } finally { env.cleanup(); }
});

test('REST: GET /attention, /attention/meta, POST seen/unseen', async () => {
  const env = makeEnv();
  const app = express();
  app.use(express.json());
  app.use('/api', createAttentionRouter(env.attention));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const { taskId } = env.turn('api');
    await env.store.completeTask({ taskId, result: 'ok', internal: true });
    const meta = await (await fetch(`${base}/attention/meta`)).json() as any;
    assert.equal(meta.states[0], 'needs-you');
    assert.equal(meta.meta['needs-you'].label, 'Needs you');
    let snap = await (await fetch(`${base}/attention?limit=5`)).json() as any;
    assert.equal(snap.counts.unseen, 1);
    const it = snap.items[0];
    const r = await (await post('/attention/seen', { marks: [{ subject: it.subject, revision: it.revision }] })).json() as any;
    assert.equal(r.applied.length, 1);
    snap = await (await fetch(`${base}/attention`)).json() as any;
    assert.equal(snap.counts.unseen, 0);
    assert.equal((await post('/attention/seen', { nope: 1 })).status, 400);
    assert.equal((await fetch(`${base}/attention?states=bogus`)).status, 400, 'unknown states are an error, not "everything"');
    const u = await (await post('/attention/unseen', { subject: it.subject })).json() as any;
    assert.equal(u.ok, true);
    snap = await (await fetch(`${base}/attention?states=done`)).json() as any;
    assert.equal(snap.items.length, 1);
  } finally {
    server.closeAllConnections();
    server.close();
    env.cleanup();
  }
});

test('first boot baselines existing clean results as seen; failed and concerns stay unread; runs once', async () => {
  const env = makeEnv();
  try {
    const d = env.turn('old done');
    await env.store.completeTask({ taskId: d.taskId, result: 'ok', internal: true });
    const c = env.turn('old concerns');
    const ct = env.store.getTask(c.taskId)!;
    ct.context = { ...(ct.context || {}), resultStatus: 'DONE_WITH_CONCERNS', concerns: 'gap' };
    env.store.saveTask(ct);
    await env.store.completeTask({ taskId: c.taskId, result: 'ok', internal: true });
    fs.rmSync(env.ledgerFile, { force: true });
    const ledger = new AttentionLedger(env.ledgerFile);
    assert.equal(ledger.fresh, true);
    const svc = new AttentionService({ store: env.store, ledger, bus: env.bus });
    assert.equal(svc.baselineFirstRun(), 1);
    assert.equal(svc.forTask(d.taskId)!.unseen, false);
    assert.equal(svc.forTask(c.taskId)!.unseen, true, 'concerns were never surfaced before: stay unread');
    const again = new AttentionLedger(env.ledgerFile);
    assert.equal(again.fresh, false, 'file written even on first run');
    assert.equal(new AttentionService({ store: env.store, ledger: again, bus: env.bus }).baselineFirstRun(), 0);
  } finally { env.cleanup(); }
});

test('review fix: a session task that is not a turn (Continue follow-up) is never superseded', async () => {
  const env = makeEnv();
  try {
    const { taskId } = env.turn('turn');
    await env.store.completeTask({ taskId, result: 'ok', internal: true });
    const cont = env.store.continueTask(taskId)!;
    assert.ok(cont.sessionId || cont.context?.sessionId, 'continuation keeps the session link');
    assert.equal(cont.context?.sessionTurnIndex, undefined, 'but is not a turn');
    env.store.claimTask({ taskId: cont.id, workerId: 'w1' });
    await env.store.completeTask({ taskId: cont.id, result: 'FAILED: broke', internal: true });
    const snap = env.attention.snapshot();
    const mine = snap.items.find(i => i.taskId === cont.id);
    assert.ok(mine, `failed continuation is listed (got ${snap.items.map(i => `${i.taskId?.slice(0, 8)}:${i.state}`).join(',')})`);
    assert.equal(mine!.state, 'failed');
    assert.equal(snap.counts.failed, 1);
  } finally { env.cleanup(); }
});

test('review fix: archived sessions leave Needs-you; short ids mark the full id; unknown states are rejected', async () => {
  const env = makeEnv();
  try {
    const a = env.turn('archive me');
    await env.store.completeTask({ taskId: a.taskId, result: 'FAILED: x', internal: true });
    const ws = env.ws;
    const attention = new AttentionService({ store: env.store, ledger: env.ledger, bus: env.bus, archivedSessions: () => ws.archivedSessionIds() });
    assert.ok(attention.snapshot().items.some(i => i.taskId === a.taskId));
    ws.updateSession(a.sessionId, { archived: true } as any);
    assert.ok(!attention.snapshot().items.some(i => i.taskId === a.taskId), 'archived → put away');

    const b = env.turn('short id');
    await env.store.completeTask({ taskId: b.taskId, result: 'ok', internal: true });
    const rev = attention.forTask(b.taskId)!.revision;
    const r = attention.markSeen([{ subject: `task:${b.taskId.slice(0, 8)}`, revision: rev }]);
    assert.deepEqual(r.applied, [`task:${b.taskId}`]);
    assert.equal(attention.forTask(b.taskId)!.unseen, false);
  } finally { env.cleanup(); }
});

test('review fix: first-boot baseline also puts away failed/concerns older than 14 days', async () => {
  const env = makeEnv();
  try {
    const old = env.turn('old failure');
    await env.store.completeTask({ taskId: old.taskId, result: 'FAILED: old', internal: true });
    const t = env.store.getTask(old.taskId)!;
    t.completedAt = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    env.store.saveTask(t);
    const recent = env.turn('recent failure');
    await env.store.completeTask({ taskId: recent.taskId, result: 'FAILED: new', internal: true });
    fs.rmSync(env.ledgerFile, { force: true });
    const svc = new AttentionService({ store: env.store, ledger: new AttentionLedger(env.ledgerFile), bus: env.bus });
    assert.equal(svc.baselineFirstRun(), 1);
    assert.equal(svc.forTask(old.taskId)!.unseen, false);
    assert.equal(svc.forTask(recent.taskId)!.unseen, true);
  } finally { env.cleanup(); }
});

test('review fix: session views show "auto-answer gave up" exactly like /api/attention', () => {
  const env = makeEnv();
  try {
    const { sessionId, taskId } = env.turn('aa');
    env.store.parkForInput({ taskId, questions: ['Q?'] });
    const t = env.store.getTask(taskId)!;
    t.context = { ...(t.context || {}), autoAnswer: { count: 3 } };
    env.store.saveTask(t);
    env.ws.setSeenCheck((s, r) => env.ledger.isSeen(s, r), { maxAutoAnswers: () => 3 });
    const svc = new AttentionService({ store: env.store, ledger: env.ledger, bus: env.bus, maxAutoAnswers: () => 3 });
    const fromSession = env.ws.sessionView(env.ws.getSession(sessionId)!).attention;
    const fromHub = svc.snapshot().items.find(i => i.taskId === taskId)!;
    assert.equal((fromSession.reason as any).autoAnswer, 'exhausted');
    assert.equal(fromSession.line, fromHub.line);
  } finally { env.cleanup(); }
});

test('dashboard contract: /api/inbox + /api/tasks items carry attention {state,line}; /api/status counts; session rows carry notable/subject/revision', async () => {
  const env = makeEnv();
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(env.store, env.bus, { attentionCounts: () => env.attention.counts() }));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
  try {
    const ask = env.turn('ask');
    env.store.parkForInput({ taskId: ask.taskId, questions: ['Which env?'] });
    const c = env.turn('concerns');
    const t = env.store.getTask(c.taskId)!;
    t.context = { ...(t.context || {}), resultStatus: 'DONE_WITH_CONCERNS', qualityFlag: 'concerns', concerns: 'deploy not proven', deliveryGaps: ['deploy'] };
    env.store.saveTask(t);
    await env.store.completeTask({ taskId: c.taskId, result: 'ok', internal: true });

    const inbox: any[] = await get('/inbox');
    const byId = (list: any[], id: string) => list.find(x => x.id === id);
    assert.deepEqual(byId(inbox, ask.taskId).attention, { state: 'needs-you', line: 'Which env?' });
    assert.equal(byId(inbox, c.taskId).attention.state, 'concerns');
    assert.match(byId(inbox, c.taskId).attention.line, /deploy/);
    const { tasks } = await get('/tasks');
    assert.equal(byId(tasks, ask.taskId).attention.state, 'needs-you');
    assert.equal((await get(`/inbox/${c.taskId}`)).attention?.state, 'concerns', 'single-task GET (live patches) carries it too');

    const status = await get('/status');
    assert.equal(status.inboxSummary.needsYou, 1);
    assert.equal(status.inboxSummary.unseen, 2);

    const row = env.ws.listWorkspaces().find(w => w.id === env.project.id)!;
    const s = row.sessions.find(x => x.id === c.sessionId)!.attention;
    assert.equal(s.notable, true);
    assert.equal(s.subject, `task:${c.taskId}`);
    assert.match(s.revision, /^concerns:/);
    assert.equal(row.unseenCount, 2);
  } finally {
    server.closeAllConnections();
    server.close();
    env.cleanup();
  }
});
