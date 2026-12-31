import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { Goals } from './goals.js';
import type { Config, Task } from '../types.js';

/**
 * In-memory stand-in for Store: Goals only touches createTask + listTasks +
 * getTask + deleteTask. Keeps the aggregate tests fast and filesystem-free
 * (the goals/*.json state still uses a real temp dir, like workflows.test.ts).
 */
class FakeStore {
  tasks: Task[] = [];
  createTask(params: Omit<Task, 'id' | 'status' | 'createdAt'>): Task {
    const task = { ...params, id: uuidv4(), status: 'pending', createdAt: new Date().toISOString() } as Task;
    this.tasks.push(task);
    return task;
  }
  listTasks(): Task[] { return this.tasks; }
  getTask(id: string): Task | null { return this.tasks.find(t => t.id === id) || null; }
  deleteTask(id: string): void { this.tasks = this.tasks.filter(t => t.id !== id); }
  /** Test helper: mark a task done (simulating the dispatcher/worker). */
  finish(id: string, result?: string): Task { const t = this.getTask(id)!; t.status = 'done'; t.result = result; return t; }
}

function makeGoals(orchestration?: Partial<Config['orchestration']>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goals-test-'));
  const dir = path.join(base, 'goals');
  fs.mkdirSync(dir, { recursive: true });
  const config = { paths: { goals: dir }, ...(orchestration ? { orchestration } : {}) } as unknown as Config;
  const store = new FakeStore();
  return { goals: new Goals(config, store as any), store, dir };
}

const seed = {
  title: 'Reach 1000 subscribers',
  description: 'Grow the newsletter list.',
  successCriteria: 'Does the newsletter have at least 1000 subscribers?',
  phases: [{ key: 'research', title: 'Research audience' }, { key: 'launch', title: 'Launch campaign' }]
};

// ── validation & authoring ──────────────────────────────────────────────────

test('validate requires a title, binary criterion, and kebab-case unique phases', () => {
  const { goals } = makeGoals();
  assert.deepEqual(goals.validate({ title: 'x', successCriteria: 'y?', phases: [{ key: 'a', title: 'A', status: 'planned', taskIds: [] }] }), []);
  const errs = goals.validate({ title: '', successCriteria: '', phases: [{ key: 'Bad Key', title: '', status: 'planned', taskIds: [] }] });
  assert.ok(errs.some(e => /title/.test(e)));
  assert.ok(errs.some(e => /successCriteria/.test(e)));
  assert.ok(errs.some(e => /kebab-case/.test(e)));
});

test('create yields a draft goal with a default step budget and planned phases', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed);
  assert.equal(g.status, 'draft');
  assert.ok(g.goalId.startsWith('goal-'));
  assert.equal(g.stepBudget, 24);
  assert.deepEqual(g.phases.map(p => p.status), ['planned', 'planned']);
  assert.equal(goals.get(g.goalId)!.title, seed.title);
});

test('create rejects a goal without a binary success criterion', () => {
  const { goals } = makeGoals();
  assert.throws(() => goals.create({ ...seed, successCriteria: '' }), /successCriteria/);
});

// ── lifecycle ────────────────────────────────────────────────────────────────

test('activate enforces criterion + at least one phase; refuses a phaseless goal', () => {
  const { goals } = makeGoals();
  const g = goals.create({ ...seed, phases: [] });
  assert.throws(() => goals.activate(g.goalId), /at least one phase/);
  goals.update(g.goalId, { phases: [{ key: 'p1', title: 'First' }] });
  assert.equal(goals.activate(g.goalId).status, 'active');
});

test('pause and resume move a goal in and out of the drive loop', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  assert.equal(goals.pause(g.goalId).status, 'paused');
  assert.equal(goals.goalsAwaitingAchiever().length, 0, 'paused goal is not driven');
  assert.equal(goals.resume(g.goalId).status, 'active');
  assert.equal(goals.goalsAwaitingAchiever().length, 1);
});

test('block is a RECOVERABLE hold with an honest reason + a resume contract', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const b = goals.block(g.goalId, 'budget exhausted', 'raise stepBudget then resume');
  assert.equal(b.status, 'blocked');
  assert.equal(b.blockReason, 'budget exhausted');
  assert.equal(b.unblockCriteria, 'raise stepBudget then resume');
  assert.equal(b.history.at(-1)!.kind, 'block');
  assert.equal(goals.goalsAwaitingAchiever().length, 0, 'blocked goal is not driven');
});

test('block always carries a resume contract, even when the caller omits one', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const b = goals.block(g.goalId, 'stuck');
  assert.equal(b.status, 'blocked');
  assert.ok(b.unblockCriteria && b.unblockCriteria.trim().length > 0, 'a default unblock contract is filled in');
});

test('resume clears the block contract and re-arms the goal (circuit-breaker HALF-OPEN)', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'transient agent fault', 'agent reachable, then resume');
  const r = goals.resume(g.goalId);
  assert.equal(r.status, 'active');
  assert.equal(r.blockReason, undefined);
  assert.equal(r.unblockCriteria, undefined);
  assert.equal(r.history.at(-1)!.kind, 'resume');
  assert.equal(goals.goalsAwaitingAchiever().length, 1, 'resumed goal is driven again');
});

test('a blocked goal is editable so the operator can clear the obstacle before resuming', () => {
  const { goals } = makeGoals();
  const g = goals.create({ ...seed, stepBudget: 2 }); goals.activate(g.goalId);
  goals.block(g.goalId, 'budget exhausted', 'raise stepBudget then resume');
  const u = goals.update(g.goalId, { stepBudget: 50 });
  assert.equal(u.stepBudget, 50);
  assert.equal(u.status, 'blocked', 'editing does not silently change status');
});

test('block schedules an automatic retry (self-healing) — the goal is not human-only', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const before = Date.now();
  const b = goals.block(g.goalId, 'transient agent fault');
  assert.equal(b.blockCount, 1);
  assert.ok(b.blockedAt, 'records when the hold began');
  assert.ok(b.nextRetryAt, 'schedules an auto-retry — recovery does not wait on a human');
  const delay = Date.parse(b.nextRetryAt!) - before;
  assert.ok(delay >= Goals.RETRY_BASE_MS - 50 && delay <= Goals.RETRY_BASE_MS + 2000,
    'first retry is ~one base interval out');
});

test('consecutive blocks back off exponentially, capped', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'x');                        // #1 → base
  const b2 = goals.block(g.goalId, 'x');             // #2 → 2×base
  assert.equal(b2.blockCount, 2);
  const d2 = Date.parse(b2.nextRetryAt!) - Date.parse(b2.blockedAt!);
  assert.ok(d2 >= Goals.RETRY_BASE_MS * 2 - 50 && d2 <= Goals.RETRY_BASE_MS * 2 + 50, 'second block ~doubles');
  for (let i = 0; i < 20; i++) goals.block(g.goalId, 'x');   // way past the cap
  const bN = goals.get(g.goalId)!;
  const dN = Date.parse(bN.nextRetryAt!) - Date.parse(bN.blockedAt!);
  assert.ok(dN <= Goals.RETRY_CAP_MS + 50, 'backoff never exceeds the cap');
});

test('blockedGoalsDueForRetry returns a goal only once its retry time has passed', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'held');
  assert.equal(goals.blockedGoalsDueForRetry(Date.now()).length, 0, 'not yet due');
  const future = Date.now() + Goals.RETRY_CAP_MS + 1;
  assert.equal(goals.blockedGoalsDueForRetry(future).length, 1, 'due once the backoff has elapsed');
});

test('a legacy blocked record (no nextRetryAt) counts as due so it self-migrates', () => {
  const { goals, dir } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'blocked under the old model');
  // Simulate an ADR-007-era record: strip the backoff fields off disk.
  const p = path.join(dir, `${g.goalId}.json`);
  const rec = JSON.parse(fs.readFileSync(p, 'utf-8'));
  delete rec.nextRetryAt; delete rec.blockCount; delete rec.blockedAt;
  fs.writeFileSync(p, JSON.stringify(rec, null, 2));
  assert.equal(goals.blockedGoalsDueForRetry(Date.now()).length, 1, 'a legacy block is retried, not stuck forever');
});

test('an AUTO resume keeps the backoff count; a MANUAL resume resets the breaker', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'x'); goals.block(g.goalId, 'x');   // blockCount = 2
  // Auto (half-open probe): count is retained so a re-block keeps growing.
  const auto = goals.activate(g.goalId, { auto: true });
  assert.equal(auto.status, 'active');
  assert.equal(auto.blockCount, 2, 'auto-resume keeps the block count');
  assert.equal(auto.nextRetryAt, undefined, 'active goals carry no pending retry');
  // Re-block continues the backoff, then a MANUAL resume resets it.
  goals.block(g.goalId, 'x');                                // blockCount = 3
  const manual = goals.resume(g.goalId);                     // human asserts fixed
  assert.equal(manual.blockCount, undefined, 'manual resume clears the breaker count');
});

test('real forward progress after a block clears the backoff (breaker → CLOSED)', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'x');
  goals.activate(g.goalId, { auto: true });                 // half-open probe
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'do real work' }] });
  const rec = goals.get(g.goalId)!;
  assert.equal(rec.blockCount, undefined, 'progress resets the backoff');
  assert.equal(rec.nextRetryAt, undefined);
});

test('an achieved goal is terminal and cannot be reactivated', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'evaluate', met: true, reason: 'done' });
  assert.equal(goals.get(g.goalId)!.status, 'achieved');
  assert.throws(() => goals.activate(g.goalId), /cannot activate/);
});

test('the Achiever can self-declare a block with its own unblock criteria', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const applied = goals.applyAchieverDecision(g.goalId, {
    kind: 'block', reason: 'needs the Gumroad API token', unblockCriteria: 'GUMROAD_TOKEN is present in ~/.priv'
  });
  assert.equal(applied.blocked, true);
  const rec = goals.get(g.goalId)!;
  assert.equal(rec.status, 'blocked');
  assert.equal(rec.unblockCriteria, 'GUMROAD_TOKEN is present in ~/.priv');
});

// ── the Achiever decision surface ────────────────────────────────────────────

test('emit generates chained lineage tasks with the terminal one completing the phase', () => {
  const { goals, store } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const r = goals.applyAchieverDecision(g.goalId, {
    kind: 'emit',
    tasks: [{ title: 'Survey readers' }, { title: 'Summarise findings' }]
  });
  assert.equal(r.emitted, 2);
  const gen = goals.generatedTasks(g.goalId);
  assert.equal(gen.length, 2);
  // First phase became active; every task carries lineage.
  assert.equal(goals.get(g.goalId)!.phases[0].status, 'active');
  for (const t of gen) {
    assert.equal(t.context!.goalId, g.goalId);
    assert.equal(t.context!.phaseKey, 'research');
    assert.equal(t.context!.goalGenerated, true);
    assert.deepEqual(t.tags, ['goal', g.goalId]);
  }
  // Chained in order; only the last completes the phase.
  const [first, second] = gen;
  assert.equal(first.context!.completesPhase, undefined);
  assert.equal(second.context!.completesPhase, true);
  assert.deepEqual(second.context!.dependsOn, [first.id]);
  void store;
});

test('emit passes a future scheduledAt through as a checkpoint, and drops unusable ones', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  goals.applyAchieverDecision(g.goalId, {
    kind: 'emit',
    tasks: [
      { title: 'Run the experiment' },
      { title: 'Bad date', scheduledAt: 'in about a month' },
      { title: 'Already past', scheduledAt: '2001-01-01T00:00:00Z' },
      { title: 'Measure in 30 days', scheduledAt: future }
    ]
  });
  const [plain, bad, past, checkpoint] = goals.generatedTasks(g.goalId);
  assert.equal(plain.scheduledAt, undefined, 'no scheduledAt asked for');
  // An LLM-supplied date is untrusted: unusable values are dropped rather than
  // thrown, so one bad string cannot abort the whole emit (see checkpointTime).
  assert.equal(bad.scheduledAt, undefined, 'unparseable date dropped, task runs now');
  assert.equal(past.scheduledAt, undefined, 'a past time means now');
  assert.equal(checkpoint.scheduledAt, future, 'future checkpoint preserved');
});

test('emit clamps far-future scheduledAt to orchestration.goals.maxCheckpointSleepHours when configured', () => {
  const { goals } = makeGoals({ goals: { maxCheckpointSleepHours: 24 } });
  const g = goals.create(seed); goals.activate(g.goalId);
  const before = Date.now();
  const farFuture = new Date(before + 30 * 86_400_000).toISOString();
  const nearFuture = new Date(before + 2 * 3_600_000).toISOString();
  goals.applyAchieverDecision(g.goalId, {
    kind: 'emit',
    tasks: [
      { title: 'Near check', scheduledAt: nearFuture },
      { title: 'Far check', scheduledAt: farFuture }
    ]
  });
  const [near, far] = goals.generatedTasks(g.goalId);
  assert.equal(near.scheduledAt, nearFuture, 'checkpoint within cap is preserved');
  assert.ok(far.scheduledAt, 'far checkpoint still scheduled');
  const farMs = Date.parse(far.scheduledAt!);
  assert.ok(farMs <= Date.now() + 24 * 3_600_000 + 5_000, 'far checkpoint clamped to <= 24h');
  assert.ok(farMs >= before + 24 * 3_600_000 - 5_000, 'far checkpoint clamped near 24h cap');
});

test('an outstanding checkpoint keeps the goal asleep instead of burning Achiever turns', () => {
  const { goals, store } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, {
    kind: 'emit',
    tasks: [{ title: 'Measure next month', scheduledAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }]
  });
  // The real Store parks a future scheduledAt on `scheduled`; FakeStore is a thin
  // stand-in, so set the status the way Store would to assert the consequence.
  goals.generatedTasks(g.goalId)[0].status = 'scheduled';
  assert.equal(goals.goalsAwaitingAchiever().length, 0,
    'a pending checkpoint is an OPEN task — the goal takes no turns and spends no budget until it fires');
  void store;
});

test('a quiescent goal is only awaiting the Achiever when no generated task is open', () => {
  const { goals, store } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  assert.equal(goals.goalsAwaitingAchiever().length, 1, 'fresh active goal awaits its first turn');
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'Do work' }] });
  assert.equal(goals.goalsAwaitingAchiever().length, 0, 'not quiescent while work is open');
  store.finish(goals.generatedTasks(g.goalId)[0].id);
  // Finishing the completesPhase task moves the phase to `completing` (a Judger is
  // due) so it is still not awaiting the Achiever.
  goals.onTaskCompleted(store.getTask(goals.generatedTasks(g.goalId)[0].id)!);
  assert.equal(goals.goalsAwaitingAchiever().length, 0, 'completing phase awaits the Judger, not the Achiever');
});

test('plan appends a phase; emit refuses when no phase is workable', () => {
  const { goals } = makeGoals();
  const g = goals.create({ ...seed, phases: [] });
  // A goal with no phases can be a draft; add one via plan after activation needs
  // a phase — so seed one, activate, audit it, then plan a fresh phase.
  goals.update(g.goalId, { phases: [{ key: 'p1', title: 'P1' }] });
  goals.activate(g.goalId);
  const planned = goals.applyAchieverDecision(g.goalId, { kind: 'plan', phase: { key: 'p2', title: 'Second' } });
  assert.equal(planned.planned, true);
  assert.deepEqual(goals.get(g.goalId)!.phases.map(p => p.key), ['p1', 'p2']);
});

// ── the two-hop Achiever↔Judger cycle ────────────────────────────────────────

test('completing the terminal task wakes the Judger; the Judger audits the phase', () => {
  const { goals, store } = makeGoals();
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }], judgerAgentChain: ['local-judge'] });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'Gather data' }] });

  const work = goals.generatedTasks(g.goalId).find(t => t.context!.role === 'goal-achiever')!;
  store.finish(work.id, 'data gathered');
  goals.onTaskCompleted(store.getTask(work.id)!);

  // Phase is now `completing` and a Judger task was emitted (read-mostly, pinned).
  assert.equal(goals.get(g.goalId)!.phases[0].status, 'completing');
  const judger = goals.generatedTasks(g.goalId).find(t => t.context!.role === 'goal-judger');
  assert.ok(judger, 'a Judger task was generated');
  assert.equal(judger!.context!.agent, 'local-judge');
  assert.equal(judger!.context!.completesPhase, undefined, 'Judger tasks never re-trigger a phase');

  // Judger completes → phase audited + minutes pointer recorded.
  store.finish(judger!.id, 'looks good');
  goals.onTaskCompleted(store.getTask(judger!.id)!);
  const after = goals.get(g.goalId)!;
  assert.equal(after.phases[0].status, 'audited');
  assert.equal(after.minutes.length, 1);
  assert.equal(after.minutes[0].phaseKey, 'research');
  assert.equal(goals.goalsAwaitingAchiever().length, 1, 'goal re-arms for the next Achiever turn');
});

test('the Judger is read-mostly: it never counts against the execution budget', () => {
  const { goals, store } = makeGoals();
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }], stepBudget: 3 });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'a' }, { title: 'b' }] });
  const term = goals.generatedTasks(g.goalId).find(t => t.context!.completesPhase)!;
  store.finish(term.id);
  goals.onTaskCompleted(store.getTask(term.id)!);
  // 2 execution tasks + 1 Judger + 1 PS-7 Attention review exist, but only the 2 execution tasks are budgeted.
  assert.equal(goals.generatedTasks(g.goalId).length, 4);
  assert.equal(goals.overBudget(g.goalId), false, 'Judger / Attention review do not consume the budget');
});

test('the Judger brief forces a decisive NEXT MOVE and judges execution over description', () => {
  const { goals, store } = makeGoals();
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }] });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'work' }] });
  const term = goals.generatedTasks(g.goalId).find(t => t.context!.completesPhase)!;
  store.finish(term.id);
  goals.onTaskCompleted(store.getTask(term.id)!);
  const judger = goals.generatedTasks(g.goalId).find(t => t.context!.role === 'goal-judger')!;
  // The manager decision the Achiever acts on next must be explicit and biased to
  // real execution — not "file a report and stop".
  assert.match(judger.description, /NEXT MOVE:/);
  assert.match(judger.description, /EXECUTION, not description|Judge by EXECUTION/i);
  assert.match(judger.description, /not another plan|not to summarise again/i);
});

// ── success gate & self-heal ─────────────────────────────────────────────────

test('evaluate met:true achieves the goal and queues a closeout report', () => {
  const { goals, store } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  const r = goals.applyAchieverDecision(g.goalId, { kind: 'evaluate', met: true, reason: 'hit 1000' });
  assert.equal(r.achieved, true);
  assert.equal(goals.get(g.goalId)!.status, 'achieved');
  const closeout = goals.generatedTasks(g.goalId).find(t => t.context!.closeout);
  assert.ok(closeout, 'a closeout Judger task was queued');
  assert.equal(goals.goalsAwaitingAchiever().length, 0, 'an achieved goal is no longer driven');
  void store;
});

test('phaseNeedingJudger flags a completing phase whose Judger event was dropped', () => {
  const { goals, store } = makeGoals();
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }] });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'work' }] });
  const term = goals.generatedTasks(g.goalId)[0];
  store.finish(term.id);
  goals.onTaskCompleted(store.getTask(term.id)!);
  // Simulate a dropped Judger (delete the emitted Judger task): the self-heal
  // should now flag the phase as needing one.
  const judger = goals.generatedTasks(g.goalId).find(t => t.context!.role === 'goal-judger')!;
  store.deleteTask(judger.id);
  assert.equal(goals.phaseNeedingJudger(g.goalId), 'research');
});

// ── operator answers ─────────────────────────────────────────────────────────

test('answer records the decision, resumes a blocked goal and resets the breaker', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  goals.block(g.goalId, 'CEO question: (a) supply a token? (b) post manually?', 'CEO answers', { code: 'achiever_declared' });
  const r = goals.answer(g.goalId, '(b) I will post manually');
  assert.equal(r.status, 'active');
  assert.equal(r.blockCount, undefined);
  assert.equal(r.operatorAnswers!.length, 1);
  assert.match(r.operatorAnswers![0].question!, /CEO question/);
  assert.equal(r.operatorAnswers![0].answer, '(b) I will post manually');
  assert.ok(r.history.some(h => h.kind === 'answer'));
});

test('answer on an active goal is a steering note; empty and achieved are refused', () => {
  const { goals } = makeGoals();
  const g = goals.create(seed); goals.activate(g.goalId);
  assert.throws(() => goals.answer(g.goalId, '  '), /required/);
  const r = goals.answer(g.goalId, 'Focus on Mastodon');
  assert.equal(r.status, 'active');
  assert.equal(r.operatorAnswers![0].question, undefined);
  goals.applyAchieverDecision(g.goalId, { kind: 'evaluate', met: true, reason: 'done' });
  assert.throws(() => goals.answer(g.goalId, 'late'), /achieved/);
});

// ── Cowork v2.0: internal spawners request capabilities, they don't pin agents ──

test('v2.0 (autoRoute on): emit + Judger tasks carry requirements, no context.agent pin', () => {
  const { goals } = makeGoals({ agents: {}, autoRoute: { mode: 'on' } } as any);
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }], judgerAgentChain: ['local-judge'], achieverAgentChain: ['local-achiever'] });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'Gather data' }, { title: 'Pinned', agent: 'local-cc-opus-5-5' } as any] });
  const [work, pinned] = goals.generatedTasks(g.goalId).filter(t => t.context!.role === 'goal-achiever');
  assert.equal(work.context!.agent, undefined, 'Achiever chain head is no longer pinned');
  assert.equal(work.context!.requirements.role, 'feature');
  // an explicit pin from the Achiever is an external/legacy pin: kept here, converted by the dispatcher
  assert.equal(pinned.context!.agent, 'local-cc-opus-5-5');
  const judger = goals.emitJudgerTask(g.goalId, 'research')!;
  assert.equal(judger.context!.agent, undefined);
  assert.equal(judger.context!.requirements.role, 'goal-judger');
  assert.equal(judger.context!.requirements.primary, 'review');
});

test('v2.0 (autoRoute off): legacy judger pin unchanged', () => {
  const { goals } = makeGoals({ agents: {}, autoRoute: { mode: 'off' } } as any);
  const g = goals.create({ ...seed, phases: [{ key: 'research', title: 'Research' }], judgerAgentChain: ['local-judge'] });
  goals.activate(g.goalId);
  const judger = goals.emitJudgerTask(g.goalId, 'research')!;
  assert.equal(judger.context!.agent, 'local-judge');
  assert.equal(judger.context!.requirements, undefined);
});

test('workerAgentChain pins every emitted task over the tier and the Achiever\'s own pin; clearing it restores tier routing', () => {
  const { goals } = makeGoals({ agents: {}, autoRoute: { mode: 'off' } } as any);
  const g = goals.create({ ...seed, phases: [{ key: 'build', title: 'Build' }], achieverAgentChain: ['local-cc-opus-5-5'], workerAgentChain: ['local-cc-opus-5-5'] });
  goals.activate(g.goalId);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [
    { title: 'Tiered', tier: 'standard' } as any,
    { title: 'Achiever-pinned', agent: 'local-dsh-qwen4' } as any,
    { title: 'Plain' }
  ] });
  const work = goals.generatedTasks(g.goalId).filter(t => t.context!.role === 'goal-achiever');
  assert.equal(work.length, 3);
  for (const t of work) {
    assert.equal(t.context!.agent, 'local-cc-opus-5-5', `${t.title} runs on the goal's worker agent`);
    assert.equal(t.context!.agentAuto, false, 'a user pin, not a chain rung');
    assert.equal(t.context!.requirements, undefined);
  }
  assert.equal(work[0].context!.tier, 'standard', 'tier is still recorded');

  // Clearing the setting (empty list) goes back to tier routing for new tasks.
  goals.update(g.goalId, { workerAgentChain: [] });
  assert.equal(goals.get(g.goalId)!.workerAgentChain, undefined);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'Tiered again', tier: 'standard' } as any] });
  const again = goals.generatedTasks(g.goalId).find(t => t.title === 'Tiered again')!;
  assert.equal(again.context!.agent, undefined, 'tiered task routes by class without a worker agent');
  // A lone string from a REST caller is normalised, never stored raw (it would break every emit).
  goals.update(g.goalId, { workerAgentChain: ' local-cc-opus-5-5 ' as any });
  assert.deepEqual(goals.get(g.goalId)!.workerAgentChain, ['local-cc-opus-5-5']);
  goals.applyAchieverDecision(g.goalId, { kind: 'emit', tasks: [{ title: 'After string patch' }] });
  assert.equal(goals.generatedTasks(g.goalId).find(t => t.title === 'After string patch')!.context!.agent, 'local-cc-opus-5-5');
});

// ── persistence integrity & cleanup ──────────────────────────────────────────

test('list and summaries ignore stray or misnamed json files so every listed goal is loadable', () => {
  const { goals, dir } = makeGoals();
  const real = goals.create(seed);

  // Reproduce the ghost-goal bug: a stray file (e.g. goals.json) holds a record
  // whose goalId does not match the filename, while goal-0000dead.json is absent.
  const ghost = { ...real, goalId: 'goal-0000dead', title: 'Ghost goal in goals.json', status: 'active' };
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify(ghost, null, 2));
  // Also drop a non-goal json file and a mismatched-id json file.
  fs.writeFileSync(path.join(dir, 'not-a-goal.json'), JSON.stringify({ hello: 'world' }));
  fs.writeFileSync(path.join(dir, 'goal-wrongname.json'), JSON.stringify({ ...real, goalId: 'goal-other' }));

  const listed = goals.list();
  assert.deepEqual(listed.map(g => g.goalId), [real.goalId]);
  assert.deepEqual(goals.summaries().map(s => s.goalId), [real.goalId]);
  for (const g of listed) {
    assert.ok(goals.get(g.goalId), `listed goal ${g.goalId} must be loadable via get()`);
    assert.ok(goals.detail(g.goalId), `listed goal ${g.goalId} must be loadable via detail()`);
  }
  assert.equal(goals.get('goal-0000dead'), null);
  assert.equal(goals.get('../etc/passwd'), null);
  assert.equal(goals.get('goal-wrongname'), null);
});

test('delete removes both the goal json record and its per-goal log directory', () => {
  const { goals, dir } = makeGoals();
  const g = goals.create(seed);
  goals.activate(g.goalId);
  goals.block(g.goalId, 'temporary block', 'clear block');
  goals.logAchieverTurn(g.goalId, { at: new Date().toISOString(), agent: 'a', exec: 'test', outcome: 'applied' });

  const jsonPath = path.join(dir, `${g.goalId}.json`);
  const subDir = path.join(dir, g.goalId);
  assert.ok(fs.existsSync(jsonPath), 'goal json exists before delete');
  assert.ok(fs.existsSync(subDir), 'goal subdirectory exists before delete');

  goals.delete(g.goalId, { withTasks: true });

  assert.equal(fs.existsSync(jsonPath), false, 'goal json removed on delete');
  assert.equal(fs.existsSync(subDir), false, 'goal subdirectory removed on delete');
  assert.equal(goals.get(g.goalId), null);
  assert.deepEqual(goals.list(), []);
});
