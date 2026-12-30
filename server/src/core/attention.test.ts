import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from '../types.js';
import {
  ATTENTION_META, ATTENTION_RANK, ATTENTION_STATES, attentionLine, attentionView, rollupAttention, taskAttention,
  type AttentionState,
} from './attention.js';

/** Attention Hub S2: one row per line of the ADR §4.1 derivation table. */
const base = (over: Partial<Task> = {}): Task => ({
  id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 't', description: '', from: { platform: 'p', agent: 'a' }, to: {},
  priority: 'normal', status: 'pending', createdAt: '2026-12-30T00:00:00.000Z', ...over,
} as Task);
const ix = (labels: string[], status: 'pending' | 'submitted' = 'pending') =>
  ({ prompt: 'p', status, fields: labels.map((label, i) => ({ id: `q${i + 1}`, label, type: 'textarea' as const })) });

const rows: Array<{ name: string; task: Task; state: AttentionState; kind: string; notable: boolean; lookup?: (id: string) => Task | null }> = [
  { name: 'wait-input with an open packet → needs-you', task: base({ status: 'wait-input', interaction: ix(['Which branch?']) }), state: 'needs-you', kind: 'question', notable: true },
  { name: 'wait-input whose answers are in → queued', task: base({ status: 'wait-input', interaction: ix(['Q'], 'submitted') }), state: 'queued', kind: 'queued', notable: false },
  { name: 'chain exhausted → failed', task: base({ status: 'done', failed: true, result: 'FAILED after 3 attempt(s) (chain exhausted)', completedAt: 'c1' }), state: 'failed', kind: 'failed', notable: true },
  { name: 'STATUS: BLOCKED → failed', task: base({ status: 'done', result: 'FAILED — blocked', completedAt: 'c1', context: { resultStatus: 'BLOCKED', blockedReason: 'no creds' } }), state: 'failed', kind: 'failed', notable: true },
  { name: 'rejected → failed', task: base({ status: 'rejected', completedAt: 'c1' }), state: 'failed', kind: 'failed', notable: true },
  { name: 'DONE_WITH_CONCERNS → concerns', task: base({ status: 'done', completedAt: 'c1', result: 'ok', context: { resultStatus: 'DONE_WITH_CONCERNS', concerns: 'deploy unproven', deliveryGaps: ['deploy'] } }), state: 'concerns', kind: 'concerns', notable: true },
  { name: 'clean done → done', task: base({ status: 'done', completedAt: 'c1', result: 'ok', context: { resultStatus: 'DONE' } }), state: 'done', kind: 'none', notable: true },
  { name: 'superseded duplicate → done, not notable', task: base({ status: 'done', completedAt: 'c1', result: 'SUPERSEDED: dup' }), state: 'done', kind: 'none', notable: false },
  { name: 'goal-internal done → not notable', task: base({ status: 'done', completedAt: 'c1', result: 'ok', context: { goalId: 'g1' } }), state: 'done', kind: 'none', notable: false },
  { name: 'goal-internal question → still needs-you', task: base({ status: 'wait-input', interaction: ix(['Q']), context: { goalId: 'g1' } }), state: 'needs-you', kind: 'question', notable: true },
  { name: 'in-progress → working', task: base({ status: 'in-progress', claimedAt: 'k' }), state: 'working', kind: 'none', notable: false },
  { name: 'claimed → working', task: base({ status: 'claimed' }), state: 'working', kind: 'none', notable: false },
  { name: 'background defer → waiting', task: base({ status: 'scheduled', scheduledAt: '2026-12-30T01:00:00.000Z', context: { backgroundWait: { count: 2, note: 'deploy waits for idle' } } }), state: 'waiting', kind: 'background', notable: false },
  { name: 'unmet dependsOn → waiting', task: base({ context: { dependsOn: ['dep-1'] } }), state: 'waiting', kind: 'dependencies', notable: false, lookup: () => base({ id: 'dep-1', status: 'in-progress' }) },
  { name: 'met dependsOn → queued', task: base({ context: { dependsOn: ['dep-1'] } }), state: 'queued', kind: 'queued', notable: false, lookup: () => base({ id: 'dep-1', status: 'done' }) },
  { name: 'future scheduledAt → scheduled', task: base({ status: 'scheduled', scheduledAt: '2027-01-01T00:00:00.000Z' }), state: 'scheduled', kind: 'scheduled', notable: false },
  { name: 'recurring scheduler with stale backgroundWait → scheduled', task: base({ status: 'scheduled', recurrence: { type: 'hours', interval: 1 } as any, context: { backgroundWait: { count: 1 } } }), state: 'scheduled', kind: 'scheduled', notable: false },
  { name: 'pending → queued (with the dispatcher note)', task: base({ context: { pendingReason: 'Waiting for a remote agent' } }), state: 'queued', kind: 'queued', notable: false },
  { name: 'paused → paused', task: base({ status: 'paused' }), state: 'paused', kind: 'none', notable: false },
];

for (const r of rows) {
  test(`taskAttention: ${r.name}`, () => {
    const a = taskAttention(r.task, r.lookup);
    assert.equal(a.state, r.state);
    assert.equal(a.reason.kind, r.kind);
    assert.equal(a.notable, r.notable);
    assert.ok(a.revision.startsWith(`${r.state}:`) || a.revision === r.state, `revision ${a.revision}`);
  });
}

test('reasons carry what the person needs to act', () => {
  const c = taskAttention(rows.find(r => r.state === 'concerns')!.task);
  assert.deepEqual(c.reason, { kind: 'concerns', concerns: 'deploy unproven', deliveryGaps: ['deploy'] });
  assert.equal(attentionLine(c.reason), 'Not proven: deploy · deploy unproven');
  const b = taskAttention(rows[3].task);
  assert.deepEqual(b.reason, { kind: 'failed', why: 'blocked', detail: 'no creds' });
  const w = taskAttention(rows.find(r => r.kind === 'background')!.task);
  assert.deepEqual(w.reason, { kind: 'background', note: 'deploy waits for idle', deferral: 2, nextCheckAt: '2026-12-30T01:00:00.000Z' });
  assert.match(attentionLine(w.reason), /Waiting on: deploy waits for idle/);
  assert.equal(attentionLine(taskAttention(rows[rows.length - 2].task).reason), 'Waiting for a remote agent');
});

test('revision: a new question round or a new completion is a new revision; working progress is not', () => {
  const q1 = taskAttention(base({ status: 'wait-input', interaction: ix(['Q']), context: { awaitingInputAt: 't1' } }));
  const q2 = taskAttention(base({ status: 'wait-input', interaction: ix(['Q']), context: { awaitingInputAt: 't2' } }));
  assert.notEqual(q1.revision, q2.revision, 'same question asked again later is new');
  const d1 = taskAttention(base({ status: 'done', completedAt: 'c1' }));
  const d2 = taskAttention(base({ status: 'done', completedAt: 'c2' }));
  assert.notEqual(d1.revision, d2.revision);
  const w1 = taskAttention(base({ status: 'in-progress', claimedAt: 'k', context: { liveAgent: 'a' } }));
  const w2 = taskAttention(base({ status: 'in-progress', claimedAt: 'k', context: { liveAgent: 'b' } }));
  assert.equal(w1.revision, w2.revision);
});

test('auto-answer escalation and exhaustion are visible on needs-you', () => {
  const esc = taskAttention(base({ status: 'wait-input', interaction: ix(['Q']), context: { autoAnswer: { escalated: true, escalateReason: 'money' } } }));
  assert.equal((esc.reason as any).autoAnswer, 'escalated');
  assert.match(attentionLine(esc.reason), /handed it to you/);
  const ex = taskAttention(base({ status: 'wait-input', interaction: ix(['Q']), context: { autoAnswer: { count: 3 } } }), undefined, { maxAutoAnswers: 3 });
  assert.equal((ex.reason as any).autoAnswer, 'exhausted');
});

test('rollup is min-rank; empty is done', () => {
  assert.equal(rollupAttention([]), 'done');
  assert.equal(rollupAttention(['done', 'working', 'concerns']), 'concerns');
  assert.equal(rollupAttention(['queued', 'needs-you', 'failed']), 'needs-you');
});

test('vocabulary: rank, meta and states agree; needs-you has its own tone', () => {
  assert.deepEqual([...ATTENTION_STATES].sort((a, b) => ATTENTION_RANK[a] - ATTENTION_RANK[b]), [...ATTENTION_STATES]);
  for (const s of ATTENTION_STATES) assert.ok(ATTENTION_META[s].label && ATTENTION_META[s].icon, s);
  const tones = ATTENTION_STATES.map(s => ATTENTION_META[s].tone);
  assert.equal(tones.filter(t => t === ATTENTION_META['needs-you'].tone).length, 1, 'needs-you colour is not shared');
});

test('attentionView: unseen = notable and no mark for this revision', () => {
  const t = base({ status: 'done', completedAt: 'c1' });
  const marks = new Map<string, string>();
  const seen = (s: string, r: string) => marks.get(s) === r;
  assert.equal(attentionView(t, undefined, seen).unseen, true);
  marks.set(`task:${t.id}`, 'done:c1');
  assert.equal(attentionView(t, undefined, seen).unseen, false);
  assert.equal(attentionView({ ...t, completedAt: 'c2' }, undefined, seen).unseen, true, 'new result → unread again');
  assert.equal(attentionView(base({ status: 'in-progress' }), undefined, seen).unseen, false, 'not notable → never unseen');
});
