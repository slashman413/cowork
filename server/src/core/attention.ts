/**
 * Attention: the ONE place that turns a task's lifecycle facts into "does this
 * need a person, and why?" (ADR attention-hub). Sessions, workspaces, the
 * Needs-you panel, chat notifications and the MCP `list_attention` tool all read
 * this, so they cannot disagree. Like goal-view.ts, the result is computed on
 * read and never stored: the task stays the single owner of its lifecycle.
 *
 * Pure: no I/O. Dependencies are resolved through an optional lookup.
 */
import crypto from 'crypto';
import type { DeliveryStage, Task } from '../types.js';
import { isClosedWithoutRunning, isFailedTask } from './store.js';

/** Closed vocabulary, ordered by urgency (ATTENTION_RANK). Display-only: never stored. */
export type AttentionState =
  | 'needs-you'  // a person must act: an unanswered question packet
  | 'failed'     // finished without a deliverable: chain exhausted, STATUS: BLOCKED, rejected
  | 'concerns'   // finished, but DONE_WITH_CONCERNS (delivery gaps, rollup gaps, stated concerns)
  | 'working'    // claimed / in-progress
  | 'waiting'    // waiting on something OUTSIDE the person: background job, upstream task
  | 'queued'     // pending, runnable, not yet claimed
  | 'scheduled'  // a deliberate future launch time
  | 'paused'     // a person paused it
  | 'done';      // clean DONE

export const ATTENTION_STATES: readonly AttentionState[] =
  ['needs-you', 'failed', 'concerns', 'working', 'waiting', 'queued', 'scheduled', 'paused', 'done'];

export const ATTENTION_RANK: Readonly<Record<AttentionState, number>> = {
  'needs-you': 0, failed: 1, concerns: 2, working: 3, waiting: 4, queued: 5, scheduled: 6, paused: 7, done: 8,
};

/** Why. Every surface shows `attentionLine(reason)`; richer UIs read the fields. */
export type AttentionReason =
  | { kind: 'question'; questions: string[]; autoAnswer?: 'pending' | 'escalated' | 'exhausted'; escalateReason?: string }
  | { kind: 'failed'; why: 'chain-exhausted' | 'blocked' | 'rejected' | 'failed'; detail?: string }
  | { kind: 'concerns'; concerns: string; deliveryGaps?: DeliveryStage[]; unaccountedDeps?: string[] }
  | { kind: 'background'; note?: string; deferral: number; nextCheckAt?: string }
  | { kind: 'dependencies'; waitingOn: string[] }
  | { kind: 'scheduled'; at?: string }
  | { kind: 'queued'; note?: string }
  | { kind: 'none' };

export interface TaskAttention {
  state: AttentionState;
  reason: AttentionReason;
  /** Changes iff what a person would read changes (a new question round, a new
   *  result, a new deferral). Seen marks and chat notifications key on it. */
  revision: string;
  /** A person should read this even when nothing is asked: needs-you always;
   *  failed / concerns / done for tasks a person launched. Goal-internal tasks
   *  and administratively-closed duplicates are not notable — their goal or
   *  sibling carries the news (Orca: coordinator-only news never pages a human). */
  notable: boolean;
}

export type TaskLookup = (id: string) => Task | null | undefined;

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const firstLine = (s: string) => String(s || '').trim().split(/\r?\n/)[0] || '';

/** Labels of the open question packet, or null when nothing is being asked. */
function openQuestions(task: Task): string[] | null {
  const ix = task.interaction;
  if (!ix || ix.status === 'submitted' || !Array.isArray(ix.fields) || ix.fields.length === 0) return null;
  return ix.fields.map(f => String(f.label || ''));
}

/** Ids in context.dependsOn that are not finished (and approved, for a gated step).
 *  Mirrors Dispatcher.depsSatisfied so "waiting on an upstream task" means the same
 *  thing everywhere. */
function unmetDeps(task: Task, lookup?: TaskLookup): string[] {
  const deps = task.context?.dependsOn;
  if (!Array.isArray(deps) || deps.length === 0 || !lookup) return [];
  return deps.filter((id: unknown) => {
    if (typeof id !== 'string') return false;
    const dep = lookup(id);
    if (!dep || dep.status !== 'done') return true;
    if (task.context?.gateReviewFor === id) return false;
    const gate = dep.context?.gate as { status?: string } | undefined;
    return !!gate && typeof gate === 'object' && gate.status !== 'approved' && gate.status !== 'ruled';
  }) as string[];
}

function isInternal(task: Task): boolean {
  return typeof task.context?.goalId === 'string' && !!task.context.goalId;
}

/**
 * THE derivation. Reads task.status, failed, result, interaction, scheduledAt,
 * completedAt and context (resultStatus, concerns, deliveryGaps,
 * unaccountedFailedDeps, blockedReason, backgroundWait, autoAnswer, dependsOn,
 * awaitingInputAt, pendingReason, goalId) — nothing else.
 */
export function taskAttention(task: Task, lookup?: TaskLookup, opts: { maxAutoAnswers?: number } = {}): TaskAttention {
  const ctx = task.context || {};
  const internal = isInternal(task);
  const finished = (state: 'failed' | 'concerns' | 'done', reason: AttentionReason, notable = !internal): TaskAttention =>
    ({ state, reason, revision: `${state}:${task.completedAt || ''}`, notable });

  switch (task.status) {
    case 'wait-input': {
      const questions = openQuestions(task);
      if (!questions) break;   // answered but not yet released → treat as queued below
      const aa = ctx.autoAnswer as { count?: number; escalated?: boolean; escalateReason?: string } | undefined;
      const max = opts.maxAutoAnswers;
      const autoAnswer = aa?.escalated ? 'escalated'
        : (max !== undefined && (Number(aa?.count) || 0) >= max) ? 'exhausted'
        : undefined;
      const stamp = typeof ctx.awaitingInputAt === 'string' ? ctx.awaitingInputAt : hash(questions.join('\u0000'));
      return {
        state: 'needs-you',
        reason: { kind: 'question', questions, ...(autoAnswer ? { autoAnswer } : {}), ...(aa?.escalateReason ? { escalateReason: String(aa.escalateReason) } : {}) },
        revision: `needs-you:${stamp}`,
        notable: true,
      };
    }
    case 'rejected':
      return finished('failed', { kind: 'failed', why: 'rejected', ...(task.result ? { detail: firstLine(task.result).slice(0, 200) } : {}) });
    case 'done': {
      if (ctx.resultStatus === 'BLOCKED' || isFailedTask(task)) {
        const why = ctx.resultStatus === 'BLOCKED' ? 'blocked' : task.failed ? 'chain-exhausted' : 'failed';
        const detail = why === 'blocked' && ctx.blockedReason ? String(ctx.blockedReason) : firstLine(task.result || '');
        return finished('failed', { kind: 'failed', why, ...(detail ? { detail: detail.slice(0, 200) } : {}) });
      }
      if (ctx.resultStatus === 'DONE_WITH_CONCERNS' || ctx.qualityFlag === 'concerns') {
        return finished('concerns', {
          kind: 'concerns',
          concerns: String(ctx.concerns || 'The agent reported concerns.'),
          ...(Array.isArray(ctx.deliveryGaps) && ctx.deliveryGaps.length ? { deliveryGaps: ctx.deliveryGaps as DeliveryStage[] } : {}),
          ...(Array.isArray(ctx.unaccountedFailedDeps) && ctx.unaccountedFailedDeps.length ? { unaccountedDeps: ctx.unaccountedFailedDeps as string[] } : {}),
        });
      }
      return finished('done', { kind: 'none' }, !internal && !isClosedWithoutRunning(task));
    }
    case 'claimed':
    case 'in-progress':
      return { state: 'working', reason: { kind: 'none' }, revision: `working:${task.claimedAt || ''}`, notable: false };
    case 'paused':
      return { state: 'paused', reason: { kind: 'none' }, revision: 'paused', notable: false };
    case 'scheduled': {
      const bw = ctx.backgroundWait as { count?: number; note?: string } | undefined;
      if (bw && typeof bw === 'object' && !task.recurrence && !task.loopIntervalHours) {
        const deferral = Number(bw.count) || 0;
        return {
          state: 'waiting',
          reason: { kind: 'background', ...(bw.note ? { note: String(bw.note) } : {}), deferral, ...(task.scheduledAt ? { nextCheckAt: task.scheduledAt } : {}) },
          revision: `waiting:bg${deferral}`,
          notable: false,
        };
      }
      return { state: 'scheduled', reason: { kind: 'scheduled', ...(task.scheduledAt ? { at: task.scheduledAt } : {}) }, revision: `scheduled:${task.scheduledAt || ''}`, notable: false };
    }
    case 'pending':
      break;
    default: {
      // Exhaustiveness: a new Task['status'] member fails the build here until it gets a branch.
      const never: never = task.status;
      void never;
    }
  }
  // pending (or an answered wait-input waiting to be released)
  const waitingOn = unmetDeps(task, lookup);
  if (waitingOn.length) return { state: 'waiting', reason: { kind: 'dependencies', waitingOn }, revision: `waiting:deps:${waitingOn.join(',')}`, notable: false };
  const note = typeof ctx.pendingReason === 'string' && ctx.pendingReason ? ctx.pendingReason : undefined;
  return { state: 'queued', reason: { kind: 'queued', ...(note ? { note } : {}) }, revision: 'queued', notable: false };
}

/** Min-rank rollup: a session shows its most urgent turn; a workspace its most urgent session. Empty → done. */
export function rollupAttention(states: Iterable<AttentionState>): AttentionState {
  let best: AttentionState = 'done';
  for (const s of states) if (ATTENTION_RANK[s] < ATTENTION_RANK[best]) best = s;
  return best;
}

export type AttentionTone = 'attn' | 'error' | 'warn' | 'busy' | 'quiet' | 'ok' | 'sched';

/** Presentation metadata shared by the server (chat text, MCP) and the UI (via /api/attention/meta). */
export const ATTENTION_META: Readonly<Record<AttentionState, { label: string; icon: string; tone: AttentionTone }>> = {
  'needs-you': { label: 'Needs you', icon: 'circle-question-mark', tone: 'attn' },
  failed: { label: 'Failed', icon: 'circle-x', tone: 'error' },
  concerns: { label: 'Done with concerns', icon: 'triangle-alert', tone: 'warn' },
  working: { label: 'Working', icon: 'loader', tone: 'busy' },
  waiting: { label: 'Waiting', icon: 'hourglass', tone: 'quiet' },
  queued: { label: 'Queued', icon: 'circle-dashed', tone: 'quiet' },
  scheduled: { label: 'Scheduled', icon: 'calendar-clock', tone: 'sched' },
  paused: { label: 'Paused', icon: 'circle-pause', tone: 'quiet' },
  done: { label: 'Done', icon: 'circle-check', tone: 'ok' },
};

/** The one-line "why" every surface shows under the state label ('' when there is nothing to add). */
export function attentionLine(reason: AttentionReason): string {
  const clip = (s: string, n = 140) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
  switch (reason.kind) {
    case 'question': {
      const q = reason.questions[0] ? clip(reason.questions[0], 120) : 'The agent needs your input.';
      const more = reason.questions.length > 1 ? ` (+${reason.questions.length - 1} more)` : '';
      const why = reason.autoAnswer === 'escalated' ? ' · auto-answer handed it to you' : reason.autoAnswer === 'exhausted' ? ' · auto-answer gave up' : '';
      return `${q}${more}${why}`;
    }
    case 'failed':
      return clip(reason.why === 'blocked' ? `Blocked: ${reason.detail || 'no reason given'}`
        : reason.why === 'rejected' ? `Rejected${reason.detail ? `: ${reason.detail}` : ''}`
        : reason.why === 'chain-exhausted' ? 'Every agent in the chain failed' : (reason.detail || 'Failed'));
    case 'concerns':
      return clip(reason.deliveryGaps?.length ? `Not proven: ${reason.deliveryGaps.join(', ')} · ${firstLine(reason.concerns)}` : firstLine(reason.concerns));
    case 'background':
      return clip(`Waiting on: ${reason.note || 'background work it launched'} · check ${reason.deferral}`);
    case 'dependencies':
      return `Waiting on ${reason.waitingOn.length} upstream task${reason.waitingOn.length === 1 ? '' : 's'}: ${reason.waitingOn.map(id => id.slice(0, 8)).join(', ')}`;
    case 'scheduled':
      return reason.at ? `Starts ${reason.at}` : '';
    case 'queued':
      return reason.note ? clip(reason.note) : '';
    case 'none':
      return '';
  }
}

/** What read-models carry (session tree, turns, Needs-you rows): never persisted. */
export interface AttentionView {
  state: AttentionState;
  reason: AttentionReason;
  /** attentionLine(reason), precomputed so thin clients need no logic. */
  line: string;
  revision: string;
  notable: boolean;
  /** notable && the current revision has no seen mark. */
  unseen: boolean;
  /** `task:<id>` — what POST /api/attention/seen takes. Absent when the task is gone. */
  subject?: `task:${string}`;
}

export type SeenCheck = (subject: string, revision: string) => boolean;

export function attentionView(task: Task, lookup?: TaskLookup, seen?: SeenCheck, opts: { maxAutoAnswers?: number } = {}): AttentionView {
  const a = taskAttention(task, lookup, opts);
  const subject = `task:${task.id}` as const;
  return { ...a, line: attentionLine(a.reason), subject, unseen: a.notable && !(seen ? seen(subject, a.revision) : false) };
}
