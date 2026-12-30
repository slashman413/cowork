/**
 * AttentionService: wiring only (ADR attention-hub §4.3). It owns no state of its
 * own beyond a change-detection cache:
 *   - task lifecycle → Store (read)            - "seen" → AttentionLedger
 *   - goal state     → Goals / goal-view (read) - state from facts → attention.ts
 * It answers "what needs me" across every workspace (GET /api/attention, MCP
 * list_attention) and emits `attentionChanged` when a subject's (state,
 * revision, unseen) changes, so the dashboard never polls for it.
 */
import crypto from 'crypto';
import type { Task } from '../types.js';
import type { EventBus } from './events.js';
import type { Store } from './store.js';
import type { Goals } from './goals.js';
import type { GoalSummary } from './goal-view.js';
import {
  ATTENTION_RANK, ATTENTION_STATES, attentionView,
  type AttentionReason, type AttentionState, type AttentionView,
} from './attention.js';
import { isAttentionSubject, type AttentionLedger, type AttentionSubject } from './attention-ledger.js';

export interface AttentionItem {
  subject: AttentionSubject;
  kind: 'task' | 'goal';
  taskId?: string;
  goalId?: string;
  workspaceId?: string;
  workspaceName?: string;
  sessionId?: string;
  title: string;
  state: AttentionState;
  reason: AttentionReason | { kind: 'goal'; goalState: string; action?: string };
  line: string;
  revision: string;
  unseen: boolean;
  updatedAt: string;
  /** Dashboard deep link: #workspaces/<ws>/sessions/<s> | #tasks/<id> | #goals/<id>. */
  href: string;
}

export type AttentionCounts = Record<AttentionState, number> & { unseen: number; needsYou: number };

export interface AttentionSnapshot {
  /** Sorted: rank, then unseen first, then newest first. */
  items: AttentionItem[];
  /** Items matched before `limit`. */
  total: number;
  counts: AttentionCounts;
  generatedAt: string;
}

export interface AttentionQuery {
  workspaceId?: string;
  /** Keep only these states. */
  states?: AttentionState[];
  /** Also list notable results already seen (default: needs-you + unseen only). */
  includeSeen?: boolean;
  /** Default 50, max 500. */
  limit?: number;
}

export interface AttentionServiceDeps {
  store: Store;
  ledger: AttentionLedger;
  bus: EventBus;
  goals?: Goals;
  /** orchestration.autoAnswer.maxAttempts, so "auto-answer gave up" can be shown. */
  maxAutoAnswers?: () => number | undefined;
  /** Ids of archived sessions: their results are put away, not news. */
  archivedSessions?: () => ReadonlySet<string>;
}

/** Finished results older than this are history on the first boot, whatever their state. */
const BASELINE_HISTORY_MS = 14 * 24 * 3600_000;

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

/** Goals are NOT re-derived: goal-view's display state maps onto the task vocabulary. */
function goalAttention(g: GoalSummary): { state: AttentionState; revision: string } | null {
  const st = g.display.state;
  const state: AttentionState | null = st === 'needs-you' ? 'needs-you' : st === 'stuck' ? 'failed' : null;
  if (!state) return null;
  return { state, revision: `${state}:${hash(`${st}\u0000${g.display.line}\u0000${g.display.taskId || ''}`)}` };
}

function workspaceOf(t: Task): string | undefined {
  const id = t.workspaceId || t.context?.workspaceId;
  return typeof id === 'string' && id ? id : undefined;
}
function sessionOf(t: Task): string | undefined {
  const id = t.sessionId || t.context?.sessionId;
  return typeof id === 'string' && id ? id : undefined;
}
function taskTime(t: Task): string {
  return t.completedAt || t.claimedAt || t.createdAt || '';
}

export class AttentionService {
  /** Last emitted (state|revision|unseen) per subject — change detection only, not a source of truth. */
  private last = new Map<string, string>();
  private pruneTimer?: NodeJS.Timeout;

  constructor(private readonly deps: AttentionServiceDeps) {}

  private seen = (subject: string, revision: string) => this.deps.ledger.isSeen(subject, revision);
  private lookup = (id: string) => this.deps.store.getTask(id);

  /** One task's attention + unseen (null when the task does not exist). */
  forTask(taskId: string): AttentionView | null {
    const t = this.deps.store.getTask(taskId);
    return t ? this.viewOf(t) : null;
  }

  private viewOf(t: Task): AttentionView {
    return attentionView(t, this.lookup, this.seen, { maxAutoAnswers: this.deps.maxAutoAnswers?.() });
  }

  /** A session turn's index, or null for a task that is not a turn (a Continue
   *  follow-up or a task filed into the session): those are never superseded. */
  private static turnIndex(t: Task): number | null {
    const v = t.context?.sessionTurnIndex;
    return typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
  }

  /** For each session, the id of its latest TURN task: earlier turns are superseded by the conversation. */
  private latestTurnTasks(tasks: Task[]): Map<string, string> {
    const best = new Map<string, { id: string; idx: number; createdAt: string }>();
    for (const t of tasks) {
      const sid = sessionOf(t);
      const idx = AttentionService.turnIndex(t);
      if (!sid || idx === null) continue;
      const cur = best.get(sid);
      if (!cur || idx > cur.idx || (idx === cur.idx && t.createdAt > cur.createdAt)) best.set(sid, { id: t.id, idx, createdAt: t.createdAt });
    }
    return new Map([...best].map(([sid, b]) => [sid, b.id]));
  }

  /** True for an older turn of a session (a newer turn exists). Non-turn tasks never are. */
  private static superseded(t: Task, latest: Map<string, string>): boolean {
    const sid = sessionOf(t);
    if (!sid || AttentionService.turnIndex(t) === null) return false;
    const newest = latest.get(sid);
    return !!newest && newest !== t.id;
  }

  private taskItem(t: Task, a: AttentionView): AttentionItem {
    const ws = workspaceOf(t);
    const sid = sessionOf(t);
    const title = (typeof t.context?.sessionTitle === 'string' && sid ? t.context.sessionTitle : '') || t.title;
    return {
      subject: `task:${t.id}`,
      kind: 'task',
      taskId: t.id,
      ...(typeof t.context?.goalId === 'string' ? { goalId: t.context.goalId } : {}),
      ...(ws ? { workspaceId: ws } : {}),
      ...(typeof t.context?.workspaceName === 'string' ? { workspaceName: t.context.workspaceName } : {}),
      ...(sid ? { sessionId: sid } : {}),
      title,
      state: a.state,
      reason: a.reason,
      line: a.line,
      revision: a.revision,
      unseen: a.unseen,
      updatedAt: taskTime(t),
      href: ws && sid ? `#workspaces/${encodeURIComponent(ws)}/sessions/${encodeURIComponent(sid)}` : `#tasks/${encodeURIComponent(t.id)}`,
    };
  }

  private goalItems(): AttentionItem[] {
    let list: GoalSummary[] = [];
    try { list = this.deps.goals?.summaries() || []; } catch (e) { console.error('Attention: goal summaries failed:', e); }
    const out: AttentionItem[] = [];
    for (const g of list) {
      const ga = goalAttention(g);
      if (!ga) continue;
      const subject = `goal:${g.goalId}` as const;
      out.push({
        subject, kind: 'goal', goalId: g.goalId,
        ...(g.display.taskId ? { taskId: g.display.taskId } : {}),
        title: g.title, state: ga.state,
        reason: { kind: 'goal', goalState: g.display.state, ...(g.display.action ? { action: g.display.action } : {}) },
        line: g.display.line, revision: ga.revision,
        unseen: !this.seen(subject, ga.revision),
        updatedAt: g.updatedAt,
        href: `#goals/${encodeURIComponent(g.goalId)}`,
      });
    }
    return out;
  }

  /** Everything that currently wants a person, across all workspaces. */
  snapshot(q: AttentionQuery = {}): AttentionSnapshot {
    const tasks = this.deps.store.listTasks({});
    const latest = this.latestTurnTasks(tasks);
    let archived: ReadonlySet<string> = new Set();
    try { archived = this.deps.archivedSessions?.() || archived; } catch (e) { console.error('Attention: archived sessions lookup failed:', e); }
    const want = q.states ? new Set(q.states) : null;
    const items: AttentionItem[] = [];
    const needsYouTasks = new Set<string>();

    for (const t of tasks) {
      if (q.workspaceId && workspaceOf(t) !== q.workspaceId) continue;
      const a = this.viewOf(t);
      if (a.state === 'needs-you') needsYouTasks.add(t.id);
      const sid = sessionOf(t);
      const putAway = AttentionService.superseded(t, latest) || (!!sid && archived.has(sid));
      const include = a.state === 'needs-you' || (!putAway && a.notable && (a.unseen || q.includeSeen));
      if (!include) continue;
      if (want && !want.has(a.state)) continue;
      items.push(this.taskItem(t, a));
    }
    if (!q.workspaceId) {
      for (const g of this.goalItems()) {
        // A goal that only waits on one of its task's questions is already listed as that task.
        if (g.state === 'needs-you' && g.taskId && needsYouTasks.has(g.taskId)) continue;
        if (g.state !== 'needs-you' && !g.unseen && !q.includeSeen) continue;
        if (want && !want.has(g.state)) continue;
        items.push(g);
      }
    }

    items.sort((a, b) => ATTENTION_RANK[a.state] - ATTENTION_RANK[b.state]
      || Number(b.unseen) - Number(a.unseen)
      || b.updatedAt.localeCompare(a.updatedAt));

    const counts = Object.fromEntries(ATTENTION_STATES.map(s => [s, 0])) as AttentionCounts;
    counts.unseen = 0;
    for (const it of items) {
      counts[it.state]++;
      if (it.unseen) counts.unseen++;
    }
    counts.needsYou = counts['needs-you'];
    const limit = Math.max(1, Math.min(500, Math.floor(q.limit ?? 50)));
    return { items: items.slice(0, limit), total: items.length, counts, generatedAt: new Date().toISOString() };
  }

  /**
   * First boot only (no ledger file yet): mark existing results as seen so the
   * upgrade doesn't flood "New results" with history — every clean `done`, and
   * failed / done-with-concerns results older than 14 days. Recent failed and
   * concerns results stay unread on purpose: the old UI showed concerns as a
   * green "done", so the person has never been told. Writes the ledger file
   * either way, so this runs once (deleting the file re-runs it).
   */
  baselineFirstRun(now = Date.now()): number {
    if (!this.deps.ledger.fresh) return 0;
    const marks: Array<{ subject: AttentionSubject; revision: string }> = [];
    for (const t of this.deps.store.listTasks({})) {
      const a = this.viewOf(t);
      if (!a.notable || a.state === 'needs-you') continue;
      const finished = Date.parse(t.completedAt || t.createdAt || '');
      const old = Number.isFinite(finished) && now - finished > BASELINE_HISTORY_MS;
      if (a.state === 'done' || ((a.state === 'failed' || a.state === 'concerns') && old)) {
        marks.push({ subject: `task:${t.id}`, revision: a.revision });
      }
    }
    this.deps.ledger.markSeen(marks, 'baseline');
    this.deps.ledger.flush();
    return marks.length;
  }

  /** Just the counts (for /api/status and the nav badge). */
  counts(): AttentionCounts {
    return this.snapshot({ limit: 1 }).counts;
  }

  /**
   * Record what a person saw. A mark for a revision that is no longer current is
   * ignored: they saw an older result, so the newer one stays unread. A task may
   * be named by its short id; the mark is stored under the full id.
   */
  markSeen(marks: Array<{ subject: string; revision: string }>, by?: string): { applied: AttentionSubject[]; ignored: number } {
    const valid: Array<{ subject: AttentionSubject; revision: string }> = [];
    let goalRevs: Map<string, string> | null = null;   // goal summaries are computed once per call
    let ignored = 0;
    for (const m of marks.slice(0, 500)) {
      if (!isAttentionSubject(m?.subject) || typeof m.revision !== 'string') { ignored++; continue; }
      const id = m.subject.slice(m.subject.indexOf(':') + 1);
      if (m.subject.startsWith('task:')) {
        const t = this.deps.store.getTask(id);
        if (!t || this.viewOf(t).revision !== m.revision) { ignored++; continue; }
        valid.push({ subject: `task:${t.id}`, revision: m.revision });
      } else {
        if (!goalRevs) {
          goalRevs = new Map();
          let list: GoalSummary[] = [];
          try { list = this.deps.goals?.summaries() || []; } catch { /* none */ }
          for (const g of list) { const ga = goalAttention(g); if (ga) goalRevs.set(g.goalId, ga.revision); }
        }
        if (goalRevs.get(id) !== m.revision) { ignored++; continue; }
        valid.push({ subject: m.subject, revision: m.revision });
      }
    }
    const applied = this.deps.ledger.markSeen(valid, by);
    for (const s of applied) this.recheck(s);
    return { applied, ignored };
  }

  markUnseen(subject: string): boolean {
    if (!isAttentionSubject(subject)) return false;
    let canonical: AttentionSubject = subject;
    if (subject.startsWith('task:')) {
      const t = this.deps.store.getTask(subject.slice(5));
      if (t) canonical = `task:${t.id}`;
    }
    const had = this.deps.ledger.markUnseen(canonical);
    if (had) this.recheck(canonical);
    return had;
  }

  /** Recompute one subject and emit attentionChanged iff (state, revision, unseen) moved. */
  private recheck(subject: AttentionSubject): void {
    const id = subject.slice(subject.indexOf(':') + 1);
    if (subject.startsWith('task:')) {
      const t = this.deps.store.getTask(id);
      if (!t) { this.last.delete(subject); return; }
      const a = this.viewOf(t);
      this.emitIfChanged(subject, a.state, a.revision, a.unseen, workspaceOf(t), sessionOf(t));
      return;
    }
    for (const g of this.goalItems()) if (g.subject === subject) this.emitIfChanged(subject, g.state, g.revision, g.unseen);
  }

  private emitIfChanged(subject: string, state: AttentionState, revision: string, unseen: boolean, workspaceId?: string, sessionId?: string): void {
    const key = `${state}|${revision}|${unseen ? 1 : 0}`;
    if (this.last.get(subject) === key) return;
    this.last.set(subject, key);
    this.deps.bus.emitEvent('attentionChanged', {
      subject, state, revision, unseen,
      ...(workspaceId ? { workspaceId } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  /** Subscribe to lifecycle events; prune seen marks of deleted subjects hourly. */
  attach(): void {
    const onTask = (evt: any) => {
      const id: string | undefined = evt?.payload?.task?.id || evt?.payload?.taskId;
      if (!id) return;
      try { this.recheck(`task:${id}`); } catch (e) { console.error('Attention: recheck failed:', e); }
    };
    for (const type of ['taskCreated', 'taskClaimed', 'taskUpdated', 'taskCompleted', 'taskDeleted'] as const) this.deps.bus.on(type, onTask);
    this.deps.bus.on('goalUpdated', (evt: any) => {
      const id = evt?.payload?.goalId;
      if (typeof id === 'string') { try { this.recheck(`goal:${id}`); } catch (e) { console.error('Attention: goal recheck failed:', e); } }
    });
    this.pruneTimer = setInterval(() => { try { this.prune(); } catch (e) { console.error('Attention: prune failed:', e); } }, 3600_000);
    this.pruneTimer.unref?.();
  }

  detach(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }

  /** Drop seen marks for tasks/goals that no longer exist. */
  prune(): number {
    const live = new Set<string>(this.deps.store.listTasks({}).map(t => `task:${t.id}`));
    try { for (const g of this.deps.goals?.summaries() || []) live.add(`goal:${g.goalId}`); } catch { return 0; }
    return this.deps.ledger.prune(live);
  }
}
