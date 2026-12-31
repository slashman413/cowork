import fs from 'fs';
import path from 'path';
import { globSync } from 'glob';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import type { Config, GoalRecord, GoalPhase, GoalDecision, GoalBlockCode, GoalUnblockCheck, AchieverDecision, GoalTemplate, Task } from '../types.js';
import { GOAL_TEMPLATES, withLoopDriver } from './goal-templates.js';
import { appendGoalDecision, goalTrailPath, readGoalTrail, taskTrailRows, trailLine, type GoalDecisionRow } from './goal-trail.js';
import { agentFamily, reviewChain, taskTier } from './tiers.js';
import { internalRequirements, TIER_ROLE } from './auto-route.js';
import { extractEvidenceBlock } from './result-verifier.js';
import { extractNextMove } from './achiever-prompt.js';
import {
  appendAchieverTurn, appendHistory, BLOCK_TEXT, classifyBlockReason, coalesceHistory, deriveDisplayState, flagsIn, goalSummary,
  readAchieverTurns, readHistory, rollupAchieverTurns, rollupTaskUsage, sortSummaries, taskRow,
  type AchieverTurn, type GoalSummary
} from './goal-view.js';

/** The slice of Store that Goals touches. Keeping it structural lets the unit
 *  tests drive Goals with an in-memory fake. */
export interface GoalStore {
  createTask(params: Omit<Task, 'id' | 'status' | 'createdAt'>): Task;
  listTasks(filter?: any): Task[];
  getTask(id: string): Task | null;
  deleteTask?(id: string): unknown;
}

/** Statuses that mean a task is still OPEN (not finished). A goal is only
 *  "quiescent" — ready for the Achiever's next turn — when none of its
 *  generated tasks are in one of these. */
const OPEN_STATUSES = new Set(['pending', 'claimed', 'in-progress', 'scheduled', 'wait-input']);

/** Roles that review a phase rather than execute it — not counted by stepBudget. */
const REVIEW_ROLES = new Set(['goal-judger', 'goal-attention']);

/**
 * pstack figure-it-out rigour rules for the goal planner (PS-7). Injected into
 * the Achiever prompt; they shape which phase is planned next and when the
 * criterion may be called met.
 */
export const FIGURE_IT_OUT_RULES = [
  `Figure-it-out rules for planning:`,
  `  1. FALSIFIABLE CRITERION — treat the success criterion as a predicate that a concrete check can prove FALSE (a number read from a named source, a URL that loads, a test that passes). If it is vague ("improve", "better", "grow"), your first move is to plan a phase that pins it to a measurable threshold and source — and evaluate it only by running that check, never by opinion.`,
  `  2. RISKIEST UNKNOWN FIRST — order phases so the assumption most likely to kill the goal (an API that may not exist, a credential, a platform rule, whether anyone wants it) is tested first, cheaply, before effort is spent on the parts that depend on it.`,
  `  3. VERIFY/BASELINE BEFORE FEATURES — before any feature or build phase, plan a verification/baseline phase that measures where the criterion stands today and sets up the check that will prove it later. Without a baseline, no later phase can show it moved the needle.`
].join('\n');

/** Block rows drop text the renderer can produce from the code. */
function compactBlockRow(row: GoalDecision): GoalDecision {
  if (!row.code || !BLOCK_TEXT[row.code]) return row;
  const { unblockCriteria: _drop, reason, ...rest } = row;
  return { ...rest, ...(reason ? { reason: reason.slice(0, 160) } : {}) };
}

const cleanList = (v: unknown): string[] => (Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean).slice(0, 8) : []);
/** An agent-id list from an untrusted body: a lone string becomes one id; non-strings and blanks drop. */
const agentList = (v: unknown): string[] =>
  (typeof v === 'string' ? [v] : Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(Boolean);

/** Canonical goal identifier check — prevents path traversal and mismatched files. */
export function isValidGoalId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]+$/.test(id);
}

/** Validate a parsed JSON value at the disk boundary before treating it as a GoalRecord. */
function parseGoalRecord(raw: unknown, expectedId?: string): GoalRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!('goalId' in raw) || !isValidGoalId(raw.goalId)) return null;
  if (expectedId !== undefined && raw.goalId !== expectedId) return null;
  return raw as GoalRecord;
}

/** Stable 50/50 split for the A/B arms. */
export function hashArm(id: string): boolean {
  return createHash('sha1').update(id).digest()[0] % 2 === 0;
}

const CHECK_TYPES = new Set(['agent-available', 'file-exists', 'http-200', 'after-time']);

/** The check comes from an LLM: keep only well-formed ones. */
export function sanitizeCheck(raw: unknown): GoalUnblockCheck | undefined {
  const c = raw as GoalUnblockCheck | undefined;
  if (!c || typeof c !== 'object' || !CHECK_TYPES.has(c.type) || typeof c.value !== 'string' || !c.value.trim()) return undefined;
  return { type: c.type, value: c.value.trim().slice(0, 500) };
}

/** Public HTTPS only. The server fetches this URL because an LLM named it, so it
 *  must not reach the loopback or private ranges. Hostnames are not resolved, so
 *  this is a guard against the obvious cases, and only the status code is read. */
export function isPublicHttpsUrl(value: string): boolean {
  let u: URL;
  try { u = new URL(value); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.ts.net') || h.startsWith('[')) return false;
  return !/^\d+\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * Run a zero-token probe. False means the obstacle is still there. A malformed
 * check returns true, so a bad check costs one LLM probe and never strands a goal.
 */
export async function runUnblockCheck(check: GoalUnblockCheck, deps: { agentAvailable: (id: string) => boolean; now?: number; fetchStatus?: (url: string) => Promise<number> }): Promise<boolean> {
  switch (check.type) {
    case 'after-time': {
      const at = Date.parse(check.value);
      return !Number.isFinite(at) || at <= (deps.now ?? Date.now());
    }
    case 'agent-available': return deps.agentAvailable(check.value);
    case 'file-exists': return !path.isAbsolute(check.value) || fs.existsSync(check.value);
    case 'http-200': {
      if (!isPublicHttpsUrl(check.value)) return true;
      const get = deps.fetchStatus ?? (async (url: string) => (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })).status);
      try { return (await get(check.value)) === 200; } catch { return false; }
    }
    default: return true;
  }
}

/** The "## Attention" section of a review, or '' when absent. */
export function extractAttention(text: string | undefined): string {
  const m = /^#{1,3}\s*Attention\b[\s\S]*/im.exec(text || '');
  return m ? m[0].trim().slice(0, 8000) : '';
}

/**
 * Goals — a long-lived, phase-tracked, self-terminating orchestration aggregate.
 *
 * A Goal drives toward a BINARY success criterion by repeatedly asking its
 * Achiever role to evaluate → plan → emit work, and its Judger role to audit each
 * completed phase (reports + meeting minutes). It reuses the platform's task /
 * agent / dispatcher machinery wholesale — the only genuinely new parts are this
 * aggregate + its reasoning-context builders
 * and the dispatcher's driveGoals() tick + taskCompleted subscriber.
 *
 * State is filesystem JSON (goals/<goalId>.json), consistent with inbox/*.json
 * (ADR-006). Every generated task carries goal lineage
 * on its free-form context (goalId, phaseKey, goalGenerated, completesPhase,
 * role) — zero task-schema change (ADR: §7.2).
 */
export class Goals {
  private config: Config;
  private store: GoalStore;
  /** Goals with an Achiever turn in flight, for the `thinking` display state. */
  private deciding = new Set<string>();
  /** Stray/non-canonical JSON filenames in goals/ already warned about once. */
  private warnedStrayFiles = new Set<string>();
  /** Called after every write, so the page can patch one row. */
  onChange?: (goalId: string) => void;

  /**
   * Auto-resume backoff for a blocked goal (ADR-008 — self-healing circuit
   * breaker). A blocked goal is retried automatically after RETRY_BASE_MS,
   * doubling on each consecutive re-block up to RETRY_CAP_MS. The point: a
   * transient fault (the exact thing that killed the first real goal) recovers in
   * ~10 minutes with NO human, while a goal that keeps re-blocking settles into a
   * cheap, capped heartbeat — still re-checking the world every few hours, so it
   * self-resumes the instant the obstacle actually clears, but never spinning.
   * This is what makes `blocked` genuinely different from the old terminal
   * `abandoned`: recovery does not depend on a person clicking Resume.
   */
  static readonly RETRY_BASE_MS = 10 * 60_000;         // 10 min — first retry
  static readonly RETRY_CAP_MS = 6 * 60 * 60_000;      // 6 h — steady-state ceiling

  constructor(config: Config, store: GoalStore) {
    this.config = config;
    this.store = store;
  }

  /** Exponential backoff (base·2^(n-1), capped) for the n-th consecutive block. */
  private backoffMs(blockCount: number): number {
    const n = Math.max(1, blockCount);
    return Math.min(Goals.RETRY_CAP_MS, Goals.RETRY_BASE_MS * 2 ** (n - 1));
  }

  /** Clear the circuit-breaker backoff state — called when a goal makes real
   *  forward progress or an operator manually resumes it (the breaker resets to
   *  CLOSED). */
  private clearBackoff(rec: GoalRecord): void {
    delete rec.blockedAt;
    delete rec.blockCount;
    delete rec.nextRetryAt;
  }

  private dir(): string {
    return this.config.paths.goals;
  }

  /** PS-7: append rows to goals/<id>/decisions.tsv (never throws). */
  private trail(goalId: string, ...rows: Partial<GoalDecisionRow>[]): void {
    appendGoalDecision(this.dir(), goalId, ...rows);
  }

  /** The phase's decision trail rows (PS-7), oldest first. */
  decisionTrail(goalId: string, phaseKey?: string): GoalDecisionRow[] {
    return readGoalTrail(this.dir(), goalId, phaseKey);
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  private save(rec: GoalRecord): GoalRecord {
    const dir = this.dir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
    rec.updatedAt = new Date().toISOString();
    if (rec.historyInJsonl === undefined) this.migrateHistory(rec);
    rec.history = coalesceHistory(rec.history);
    fs.writeFileSync(path.join(dir, `${rec.goalId}.json`), JSON.stringify(rec, null, 2));
    try { this.onChange?.(rec.goalId); } catch { /* a listener must not break a write */ }
    return rec;
  }

  /** One audit row: appended to history.jsonl now, coalesced into the record's tail on save. */
  private addHistory(rec: GoalRecord, row: GoalDecision): void {
    if (rec.historyInJsonl === undefined) this.migrateHistory(rec);
    appendHistory(this.dir(), rec.goalId, row);
    rec.history.push(row);
  }

  /** Move an old record's rows to history.jsonl. Tagging block rows lets them coalesce. */
  private migrateHistory(rec: GoalRecord): void {
    appendHistory(this.dir(), rec.goalId, ...(rec.history || []));
    rec.history = (rec.history || []).map(r => (r.kind === 'block' && !r.code
      ? compactBlockRow({ ...r, code: classifyBlockReason(r.reason || '') }) : r));
    rec.historyInJsonl = true;
  }

  /**
   * One-way, idempotent upgrade of one stored record to the compact shape: history
   * to JSONL, inline Attention text to its artifact. Returns whether it wrote.
   * Reads tolerate the old shape, so an unmigrated record still works.
   */
  migrateRecord(goalId: string): boolean {
    const rec = this.load(goalId);
    if (!rec) return false;
    let changed = false;
    if (rec.historyInJsonl === undefined) { this.migrateHistory(rec); changed = true; }
    const coalesced = coalesceHistory(rec.history);
    if (JSON.stringify(coalesced) !== JSON.stringify(rec.history)) { rec.history = coalesced; changed = true; }
    for (const ph of rec.phases) {
      if (typeof ph.attention !== 'string') continue;
      const merged = this.mergeAttention(ph);
      const kept = this.persistAttention(ph, ph.attention);
      if (merged || kept) { ph.attentionFlags = flagsIn(ph.attention); delete ph.attention; changed = true; }
    }
    if (changed) fs.writeFileSync(path.join(this.dir(), `${rec.goalId}.json`), JSON.stringify(rec, null, 2));
    return changed;
  }

  /** Upgrade every record, backing up the originals once. Safe to re-run. */
  migrateAll(): { migrated: string[]; backupDir?: string } {
    const dir = this.dir();
    const all = this.list();
    const pending = all.filter(r => r.historyInJsonl === undefined || r.phases.some(p => typeof p.attention === 'string'));
    if (!pending.length) return { migrated: [] };
    const backupDir = path.join(dir, `.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(backupDir, { recursive: true });
    for (const r of all) fs.copyFileSync(path.join(dir, `${r.goalId}.json`), path.join(backupDir, `${r.goalId}.json`));
    return { migrated: pending.filter(r => this.migrateRecord(r.goalId)).map(r => r.goalId), backupDir };
  }

  /** Write Attention text to its artifact unless the file already holds it. */
  private persistAttention(phase: GoalPhase, text: string): boolean {
    const dir = this.config.paths.artifacts;
    if (!dir || !phase.attentionArtifact) return false;
    const file = path.join(dir, phase.attentionArtifact);
    try {
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim() : '';
      // Only a section counts as kept: the report merge reads it back by its heading.
      if (extractAttention(existing)) return true;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${existing ? `${existing}\n\n` : ''}${text}\n`);
      return true;
    } catch { return false; }
  }

  load(goalId: string): GoalRecord | null {
    if (!isValidGoalId(goalId)) return null;
    const p = path.join(this.dir(), `${goalId}.json`);
    if (!fs.existsSync(p)) return null;
    try { return parseGoalRecord(JSON.parse(fs.readFileSync(p, 'utf-8')), goalId); } catch { return null; }
  }

  /** Every goal on disk, newest first. Unreadable, invalid, or non-canonical files
   *  (e.g. a stray `goals.json` whose filename does not match `<goalId>.json`) are
   *  skipped so `list()` never exposes a ghost goal that `load()` cannot find. */
  list(): GoalRecord[] {
    const dir = this.dir();
    if (!fs.existsSync(dir)) return [];
    const out: GoalRecord[] = [];
    for (const file of globSync('*.json', { cwd: dir })) {
      try {
        const rec = parseGoalRecord(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')));
        if (!rec || file !== `${rec.goalId}.json`) {
          if (!this.warnedStrayFiles.has(file)) {
            this.warnedStrayFiles.add(file);
            console.warn(`Goals: skipping non-canonical goal file "${file}" (expected "<goalId>.json")`);
          }
          continue;
        }
        out.push(rec);
      } catch { /* skip */ }
    }
    return out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  get(goalId: string): GoalRecord | null { return this.load(goalId); }

  /**
   * The curated goal starter library — the "/goal" half of the goal+loop idiom
   * (ADR-010). One source of truth (`core/goal-templates.ts`) that the dashboard,
   * `GET /api/goals/templates`, and CLI/agents all read, so a starter can never
   * drift between the UI and the programmatic surfaces the way it did while the
   * list lived only inside `public/js/app.js`.
   */
  templates(): GoalTemplate[] { return GOAL_TEMPLATES.map(withLoopDriver); }

  // ── Authoring ────────────────────────────────────────────────────────────

  /**
   * Validate a goal's authoring discipline. [] = valid. The guardrails from the
   * spec's Good/Bad table are enforced HERE, at the boundary: a binary success
   * criterion and well-formed, unique kebab-case phase keys. Returned so the
   * create-goal form / API can show the reason instead of silently failing.
   */
  validate(rec: Pick<GoalRecord, 'title' | 'successCriteria' | 'phases'>): string[] {
    const errors: string[] = [];
    if (!rec.title || !String(rec.title).trim()) errors.push('title is required');
    if (!rec.successCriteria || !String(rec.successCriteria).trim()) {
      errors.push('successCriteria (the binary Yes/No question) is required — a goal with no criterion can never terminate');
    }
    const keys = new Set<string>();
    for (const p of rec.phases || []) {
      if (!p.key || !/^[a-z0-9][a-z0-9-]*$/.test(p.key)) {
        errors.push(`phase key "${p.key}" must be kebab-case (lowercase letters, digits, hyphens)`);
        continue;
      }
      if (keys.has(p.key)) errors.push(`duplicate phase key "${p.key}"`);
      keys.add(p.key);
      if (!p.title || !String(p.title).trim()) errors.push(`phase "${p.key}" needs a title`);
    }
    return errors;
  }

  /**
   * Create a goal in `draft`. It is NOT driven until activated (which enforces
   * the "good goal setup" guardrails: a binary criterion + ≥1 phase). Phases are
   * seeded here (user waypoints) and normalised to `planned`/empty task lists.
   */
  create(input: {
    title: string;
    description?: string;
    successCriteria: string;
    reportBrief?: string;
    phases?: { key: string; title: string }[];
    achieverAgentChain?: string[];
    judgerAgentChain?: string[];
    workerAgentChain?: string[];
    stepBudget?: number;
    tokenBudget?: number;
  }): GoalRecord {
    const phases: GoalPhase[] = (input.phases || []).map(p => ({
      key: String(p.key || '').trim().toLowerCase(),
      title: String(p.title || '').trim(),
      status: 'planned',
      taskIds: []
    }));
    const errors = this.validate({ title: input.title, successCriteria: input.successCriteria, phases });
    if (errors.length) throw new Error(errors.join('; '));
    const now = new Date().toISOString();
    const rec: GoalRecord = {
      goalId: 'goal-' + uuidv4().slice(0, 8),
      title: String(input.title).trim(),
      description: String(input.description || '').trim(),
      successCriteria: String(input.successCriteria).trim(),
      reportBrief: input.reportBrief ? String(input.reportBrief).trim() : undefined,
      status: 'draft',
      phases,
      achieverAgentChain: input.achieverAgentChain,
      judgerAgentChain: input.judgerAgentChain,
      ...(agentList(input.workerAgentChain).length ? { workerAgentChain: agentList(input.workerAgentChain) } : {}),
      history: [],
      historyInJsonl: true,
      minutes: [],
      stepBudget: typeof input.stepBudget === 'number' && input.stepBudget > 0 ? Math.floor(input.stepBudget) : 24,
      ...(typeof input.tokenBudget === 'number' && input.tokenBudget > 0 ? { tokenBudget: Math.floor(input.tokenBudget) } : {}),
      createdAt: now,
      updatedAt: now
    };
    this.save(rec);
    console.log(`Goals: created draft "${rec.goalId}" — ${rec.title}`);
    return rec;
  }

  /** Patch an editable goal (draft or active): criteria, description, agents,
   *  budget, and appended phases. Never mutates history or terminal goals. */
  update(goalId: string, patch: Partial<Pick<GoalRecord,
    'title' | 'description' | 'successCriteria' | 'reportBrief' | 'achieverAgentChain' | 'judgerAgentChain' | 'workerAgentChain' | 'stepBudget' | 'tokenBudget'>>
    & { phases?: { key: string; title: string }[] }): GoalRecord {
    const rec = this.load(goalId);
    if (!rec) throw new Error('goal not found');
    // Only `achieved` is uneditable. A `blocked` goal is editable ON PURPOSE:
    // raising the budget or narrowing the criterion is often exactly what clears
    // the block before a resume.
    if (rec.status === 'achieved') throw new Error(`cannot edit an ${rec.status} goal`);
    if (patch.title !== undefined) rec.title = String(patch.title).trim();
    if (patch.description !== undefined) rec.description = String(patch.description).trim();
    if (patch.successCriteria !== undefined) rec.successCriteria = String(patch.successCriteria).trim();
    if (patch.reportBrief !== undefined) rec.reportBrief = String(patch.reportBrief).trim() || undefined;
    if (patch.achieverAgentChain !== undefined) rec.achieverAgentChain = patch.achieverAgentChain;
    if (patch.judgerAgentChain !== undefined) rec.judgerAgentChain = patch.judgerAgentChain;
    if (patch.workerAgentChain !== undefined) {
      const workers = agentList(patch.workerAgentChain);
      if (workers.length) rec.workerAgentChain = workers; else delete rec.workerAgentChain;
    }
    if (patch.stepBudget !== undefined && patch.stepBudget > 0) rec.stepBudget = Math.floor(patch.stepBudget);
    if (patch.tokenBudget !== undefined) {
      // 0 clears the cap.
      if (patch.tokenBudget > 0) rec.tokenBudget = Math.floor(patch.tokenBudget); else delete rec.tokenBudget;
    }
    if (patch.phases !== undefined) {
      // Merge: keep existing phases' progress, append new keys, update titles.
      const byKey = new Map(rec.phases.map(p => [p.key, p]));
      for (const p of patch.phases) {
        const key = String(p.key || '').trim().toLowerCase();
        if (!key) continue;
        const existing = byKey.get(key);
        if (existing) existing.title = String(p.title || existing.title).trim();
        else rec.phases.push({ key, title: String(p.title || '').trim(), status: 'planned', taskIds: [] });
      }
    }
    const errors = this.validate(rec);
    if (errors.length) throw new Error(errors.join('; '));
    return this.save(rec);
  }

  /** draft/paused/blocked → active. Refuses a goal that violates the
   *  terminate-ability guardrails: it must carry a binary criterion AND at least
   *  one phase to work (ADR-003). Resuming from `blocked` clears the block
   *  contract (blockReason/unblockCriteria) — the circuit-breaker HALF-OPEN retry.
   *
   *  `opts.auto` distinguishes the two resume paths (ADR-008):
   *   - MANUAL (`auto` falsy — a human via the API/UI): asserts the obstacle is
   *     fixed, so the breaker RESETS — `blockCount` clears and the next block (if
   *     any) starts backoff from scratch.
   *   - AUTO (`auto:true` — the drive loop's scheduled retry): a HALF-OPEN probe.
   *     `blockCount` is KEPT so that if the probe re-blocks, the backoff keeps
   *     growing instead of restarting.
   *
   *  `achieved` is terminal and cannot be reactivated. */
  activate(goalId: string, opts: { auto?: boolean } = {}): GoalRecord {
    const rec = this.load(goalId);
    if (!rec) throw new Error('goal not found');
    if (rec.status === 'active') {
      // Retry now on a rate-limit hold: the goal is active, but it is waiting.
      if (!opts.auto && rec.achieverRetryAt) { delete rec.achieverRetryAt; return this.save(rec); }
      return rec;
    }
    if (rec.status !== 'draft' && rec.status !== 'paused' && rec.status !== 'blocked') {
      throw new Error(`cannot activate an ${rec.status} goal`);
    }
    if (!rec.successCriteria.trim()) throw new Error('cannot activate: successCriteria (binary Yes/No) is required');
    if (!rec.phases.length) throw new Error('cannot activate: at least one phase (waypoint) is required');
    if (rec.status === 'blocked') {
      const how = opts.auto ? 'auto-resumed (circuit-breaker half-open probe)' : 'resumed by operator';
      this.addHistory(rec, { kind: 'resume', reason: how, at: new Date().toISOString() });
      if (opts.auto && rec.blockCode === 'achiever_declared' && rec.blockReason) {
        rec.lastBlock = { reason: rec.blockReason, ...(rec.unblockCriteria ? { unblockCriteria: rec.unblockCriteria } : {}), at: rec.blockedAt || new Date().toISOString() };
      } else delete rec.lastBlock;
      delete rec.blockReason;
      delete rec.unblockCriteria;
      delete rec.blockedAt;
      delete rec.nextRetryAt;
      delete rec.blockCode;
      delete rec.unblockCheck;
      if (!opts.auto) delete rec.blockCount;   // manual resume resets the breaker
    }
    rec.status = 'active';
    if (!opts.auto) delete rec.achieverRetryAt;   // an operator's retry skips the hold
    return this.save(rec);
  }

  pause(goalId: string): GoalRecord {
    const rec = this.load(goalId);
    if (!rec) throw new Error('goal not found');
    if (rec.status !== 'active') throw new Error(`cannot pause a ${rec.status} goal`);
    rec.status = 'paused';
    return this.save(rec);
  }

  resume(goalId: string): GoalRecord { return this.activate(goalId); }

  /** A person answers the goal's open question (usually a block's "CEO question").
   *  The answer is stored as a standing decision the Achiever sees on every turn,
   *  logged in the history, and a blocked goal resumes at once (a manual resume, so
   *  the breaker resets). An answer to a paused or active goal is recorded as a
   *  steering note and does not change its status. */
  answer(goalId: string, text: string): GoalRecord {
    const answer = String(text || '').trim().slice(0, 4000);
    if (!answer) throw new Error('answer is required');
    const rec = this.load(goalId);
    if (!rec) throw new Error('goal not found');
    if (rec.status === 'achieved') throw new Error('cannot answer an achieved goal');
    const at = new Date().toISOString();
    const question = rec.status === 'blocked' ? (rec.blockReason || rec.unblockCriteria) : undefined;
    rec.operatorAnswers = [...(rec.operatorAnswers || []), { ...(question ? { question: question.slice(0, 1000) } : {}), answer, at }].slice(-5);
    this.addHistory(rec, { kind: 'answer', reason: answer, at });
    this.trail(goalId, { phase: this.currentPhase(rec)?.key || 'goal', decision: 'operator answered', why: question || 'steering note',
      evidence: 'goal history', result: answer.slice(0, 300) });
    this.save(rec);
    return rec.status === 'blocked' ? this.activate(goalId) : this.load(goalId)!;
  }

  /**
   * Recoverable hold — the replacement for the old terminal `abandon` (ADR-007).
   * A blocked goal is NOT thrown away: it records the obstacle (`reason`) and the
   * specific, checkable condition that would let it continue (`unblockCriteria` —
   * the WOOP obstacle→plan contract). It stops consuming turns and budget (blocked
   * is excluded from the drive loop, like paused) and waits for a human to clear
   * the obstacle and `resume`, or to `delete` it if the objective is genuinely
   * dead. This is the circuit-breaker OPEN state: stop compounding, name the fault,
   * stay recoverable — never a silent "done" AND never a silent "gave up".
   *
   * A block is SELF-HEALING (ADR-008): it schedules an automatic HALF-OPEN retry
   * at `nextRetryAt` (exponential backoff on `blockCount`). The drive loop resumes
   * the goal on its own once that time passes, so a block never depends on a human
   * being present to recover — the fix for the old `blocked`, whose human-only
   * resume made it as terminal as `abandoned` on an unattended system.
   *
   * Idempotent: re-blocking an already-blocked goal advances the backoff (a
   * consecutive block, so the next retry is further out). An `achieved` goal is
   * terminal and is left untouched.
   */
  block(goalId: string, reason: string, unblockCriteria?: string, opts: { code?: GoalBlockCode; check?: GoalUnblockCheck } = {}): GoalRecord {
    const rec = this.load(goalId);
    if (!rec) throw new Error('goal not found');
    if (rec.status === 'achieved') return rec;
    const code = opts.code ?? classifyBlockReason(reason);
    rec.status = 'blocked';
    rec.blockReason = reason;
    rec.blockCode = code;
    if (opts.check) rec.unblockCheck = opts.check; else delete rec.unblockCheck;
    rec.unblockCriteria = unblockCriteria && unblockCriteria.trim()
      ? unblockCriteria.trim()
      : BLOCK_TEXT[code]?.resume || 'Addressed automatically on the next scheduled retry, or by a human who resolves the reason above and resumes.';
    rec.blockCount = (rec.blockCount || 0) + 1;
    rec.blockedAt = new Date().toISOString();
    rec.nextRetryAt = new Date(Date.now() + this.backoffMs(rec.blockCount)).toISOString();
    this.addHistory(rec, { kind: 'block', code, reason, unblockCriteria: rec.unblockCriteria, at: rec.blockedAt });
    rec.history[rec.history.length - 1] = compactBlockRow(rec.history[rec.history.length - 1]);
    console.log(`Goals: blocked ${goalId} — ${reason} | unblock when: ${rec.unblockCriteria} | auto-retry #${rec.blockCount} at ${rec.nextRetryAt}`);
    return this.save(rec);
  }

  /** A zero-token probe failed: advance the backoff with no LLM turn and no row. */
  deferRetry(goalId: string): GoalRecord | null {
    const rec = this.load(goalId);
    if (!rec || rec.status !== 'blocked') return rec;
    rec.blockCount = (rec.blockCount || 0) + 1;
    let next = Date.now() + this.backoffMs(rec.blockCount);
    // A timed check knows when it passes, so the backoff must not overshoot it.
    if (rec.unblockCheck?.type === 'after-time') {
      const at = Date.parse(rec.unblockCheck.value);
      if (Number.isFinite(at)) next = Math.min(next, at);
    }
    rec.nextRetryAt = new Date(next).toISOString();
    return this.save(rec);
  }

  /**
   * Every Achiever agent is rate limited. The goal stays active and takes no turn
   * until `until`. This is not a failure: nothing is counted and no row is written,
   * which is what stops a weekly limit turning into a storm of false blocks.
   */
  holdForRateLimit(goalId: string, until: string): void {
    const rec = this.load(goalId);
    if (!rec || rec.status !== 'active' || rec.achieverRetryAt === until) return;
    rec.achieverRetryAt = until;
    this.save(rec);
  }

  setDeciding(goalId: string, on: boolean): void {
    if (on) this.deciding.add(goalId); else this.deciding.delete(goalId);
    try { this.onChange?.(goalId); } catch { /* a listener must not break the loop */ }
  }

  /** Blocked goals whose scheduled auto-retry time has arrived — the population
   *  the dispatcher resumes for a single HALF-OPEN probe (ADR-008). A LEGACY
   *  blocked record with no `nextRetryAt` (blocked under ADR-007, before backoff
   *  existed) counts as due, so it self-migrates into the auto-resume loop on the
   *  first tick instead of staying stuck forever. `now` is injectable for tests. */
  blockedGoalsDueForRetry(now: number = Date.now()): GoalRecord[] {
    return this.list().filter(rec => {
      if (rec.status !== 'blocked') return false;
      if (typeof rec.nextRetryAt !== 'string') return true;   // legacy → due now
      return Date.parse(rec.nextRetryAt) <= now;
    });
  }

  /** Remove a goal (its canonical JSON record and per-goal log directory),
   *  optionally deleting the tasks it generated too (mirrors Workflows.deleteRun). */
  delete(goalId: string, opts: { withTasks?: boolean } = {}): void {
    if (!isValidGoalId(goalId)) return;
    const p = path.join(this.dir(), `${goalId}.json`);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    const subDir = path.join(this.dir(), goalId);
    if (fs.existsSync(subDir)) fs.rmSync(subDir, { recursive: true, force: true });
    try { this.onChange?.(goalId); } catch { /* a listener must not break a delete */ }
    if (opts.withTasks && this.store.deleteTask) {
      for (const t of this.generatedTasks(goalId)) this.store.deleteTask(t.id);
    }
    console.log(`Goals: deleted ${goalId}${opts.withTasks ? ' (+ generated tasks)' : ''}`);
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  /** The list view: every goal's derived state, sorted by what needs attention. */
  summaries(): GoalSummary[] {
    const byGoal = this.tasksByGoal();
    return sortSummaries(this.list().map(rec => goalSummary(rec, byGoal.get(rec.goalId) || [], this.displayOpts(rec))));
  }

  private displayOpts(rec: GoalRecord) {
    return {
      deciding: this.deciding.has(rec.goalId),
      ...(rec.status === 'blocked' && rec.blockCode === 'token_budget' ? { overTokens: this.overTokenBudget(rec.goalId) } : {})
    };
  }

  /** Summaries plus the full record, usage rollups and compact task rows. */
  detail(goalId: string) {
    const rec = this.load(goalId);
    if (!rec) return null;
    const tasks = this.generatedTasks(goalId);
    const summary = goalSummary(rec, tasks, this.displayOpts(rec));
    const usagePhases: Record<string, ReturnType<typeof rollupTaskUsage>> = {};
    for (const ph of rec.phases) usagePhases[ph.key] = rollupTaskUsage(tasks.filter(t => t.context?.phaseKey === ph.key));
    const last = rec.minutes[rec.minutes.length - 1];
    return {
      ...rec,
      display: summary.display,
      budget: summary.budget,
      progress: summary.tasks,
      nextMove: last ? this.readNextMove(last.artifact) : undefined,
      usage: {
        tasks: rollupTaskUsage(tasks),
        achiever: rollupAchieverTurns(this.achieverTurns(goalId)),
        phases: usagePhases
      },
      taskRows: tasks.map(taskRow)
    };
  }

  /** The complete audit trail, oldest first. Old records fall back to their own rows. */
  fullHistory(goalId: string): GoalDecision[] {
    const rows = readHistory(this.dir(), goalId);
    return rows.length ? rows : this.load(goalId)?.history || [];
  }

  logAchieverTurn(goalId: string, turn: AchieverTurn): void { appendAchieverTurn(this.dir(), goalId, turn); }
  achieverTurns(goalId: string): AchieverTurn[] { return readAchieverTurns(this.dir(), goalId); }

  private tasksByGoal(): Map<string, Task[]> {
    const out = new Map<string, Task[]>();
    for (const t of this.store.listTasks()) {
      const id = t.context?.goalId;
      if (typeof id !== 'string' || !t.context?.goalGenerated) continue;
      (out.get(id) || out.set(id, []).get(id)!).push(t);
    }
    return out;
  }

  private readNextMove(artifact: string): string | undefined {
    const dir = this.config.paths.artifacts;
    if (!dir) return undefined;
    try { return extractNextMove(fs.readFileSync(path.join(dir, artifact), 'utf-8')) || undefined; }
    catch { return undefined; }
  }

  // ── Lineage helpers ────────────────────────────────────────────────────────

  /** All tasks the goal generated (bottom-up lineage rides context.goalId). */
  generatedTasks(goalId: string): Task[] {
    return this.store.listTasks().filter(t => t.context?.goalId === goalId && t.context?.goalGenerated);
  }

  /** Count of EXECUTION tasks generated (excludes the read-mostly Judger) — the
   *  number the stepBudget caps. */
  private executionTaskCount(goalId: string): number {
    return this.generatedTasks(goalId).filter(t => !REVIEW_ROLES.has(t.context?.role)).length;
  }

  private isOpen(t: Task | null): boolean { return !!t && OPEN_STATUSES.has(t.status); }

  /**
   * Sanitise an Achiever-supplied checkpoint time into a `{ scheduledAt }` patch
   * for createTask, or null to run the task now.
   *
   * The value comes from an LLM, so it is untrusted: Store.createTask THROWS on an
   * unparseable date, and a throw mid-`emit` would leave the phase holding a
   * half-created, unchained batch. Dropping a bad date (the task simply runs now)
   * is strictly better than losing the turn — the Achiever still made progress,
   * and a checkpoint that fires early is visible and recoverable, whereas an
   * aborted emit counts against MAX_GOAL_FAILURES. A past time is dropped for the
   * same reason Store does: it means "now".
   */
  private checkpointTime(raw: unknown, goalId: string): { scheduledAt: string } | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    let ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      console.warn(`Goals: ${goalId} ignoring unparseable scheduledAt "${raw}" — task will run now`);
      return null;
    }
    const now = Date.now();
    if (ms <= now) return null;
    const maxHours = this.config.orchestration?.goals?.maxCheckpointSleepHours;
    if (typeof maxHours === 'number' && Number.isFinite(maxHours) && maxHours > 0) {
      const capMs = now + maxHours * 3_600_000;
      if (ms > capMs) {
        console.log(`Goals: ${goalId} clamping scheduledAt "${new Date(ms).toISOString()}" to ${maxHours}h cap (${new Date(capMs).toISOString()})`);
        ms = capMs;
      }
    }
    return { scheduledAt: new Date(ms).toISOString() };
  }

  /** True when the goal has NO open generated task and no phase mid-audit — i.e.
   *  it is edge-triggered ready for the Achiever's next turn. The direct analogue
   *  of Workflows.runsAwaitingDecision. */
  private quiescent(rec: GoalRecord): boolean {
    // The PS-7 Attention review is for the CEO, not the Achiever: it never holds the loop.
    if (this.generatedTasks(rec.goalId).some(t => t.context?.role !== 'goal-attention' && this.isOpen(t))) return false;
    if (rec.phases.some(p => p.status === 'completing')) return false;
    return true;
  }

  // ── The Achiever drive surface (called by the dispatcher's driveGoals) ──────

  /** Every goal currently `active` — the population the dispatcher's self-heal
   *  pass scans (a completing phase makes a goal non-quiescent, so it would be
   *  invisible to goalsAwaitingAchiever). */
  activeGoals(): GoalRecord[] {
    return this.list().filter(rec => rec.status === 'active');
  }

  /** Active goals whose last work has finished — the ones the Achiever should
   *  take a turn on this tick. */
  goalsAwaitingAchiever(now: number = Date.now()): GoalRecord[] {
    return this.activeGoals().filter(rec => this.quiescent(rec)
      && !(rec.achieverRetryAt && Date.parse(rec.achieverRetryAt) > now));
  }

  /** A goal that is stuck with a `completing` phase but no live Judger task — a
   *  self-heal target (dropped taskCompleted event). Returns the phase key to
   *  re-wake the Judger on, or null. */
  phaseNeedingJudger(goalId: string): string | null {
    const rec = this.load(goalId);
    if (!rec) return null;
    for (const ph of rec.phases) {
      if (ph.status !== 'completing') continue;
      const judger = ph.judgerTaskId ? this.store.getTask(ph.judgerTaskId) : null;
      if (!judger || !this.isOpen(judger)) return ph.key;
    }
    return null;
  }

  /** Whether the goal has already blown its execution-task budget. */
  overBudget(goalId: string): boolean {
    const rec = this.load(goalId);
    if (!rec) return false;
    return this.executionTaskCount(goalId) >= (rec.stepBudget ?? 24);
  }

  /** Whether the goal has used up its optional token budget. Unmetered runs count 0. */
  overTokenBudget(goalId: string): boolean {
    const rec = this.load(goalId);
    if (!rec?.tokenBudget) return false;
    const used = rollupTaskUsage(this.generatedTasks(goalId)).total + rollupAchieverTurns(this.achieverTurns(goalId)).total;
    return used >= rec.tokenBudget;
  }

  /** The current workable phase: the earliest one not yet done/audited. */
  private currentPhase(rec: GoalRecord): GoalPhase | null {
    return rec.phases.find(p => p.status !== 'audited' && p.status !== 'done') || null;
  }

  /**
   * The state the Achiever reasons over to choose its next move: the goal +
   * binary criterion, the phase list with status, each completed phase's task
   * results, and the Judger's latest minutes. Mirrors Workflows.decisionContext.
   */
  achieverContext(goalId: string): {
    record: GoalRecord;
    successCriteria: string;
    phases: { key: string; title: string; status: string; results: { title: string; status: string; result?: string }[] }[];
    currentPhaseKey: string | null;
    latestMinutes?: string;
    nextMove?: string;
    budget: { used: number; cap: number };
  } | null {
    const rec = this.load(goalId);
    if (!rec) return null;
    const phases = rec.phases.map(ph => ({
      key: ph.key,
      title: ph.title,
      status: ph.status,
      results: ph.taskIds.map(id => {
        const t = this.store.getTask(id);
        return { title: t?.title || id, status: t?.status || 'unknown', result: t?.result };
      })
    }));
    return {
      record: rec,
      successCriteria: rec.successCriteria,
      phases,
      currentPhaseKey: this.currentPhase(rec)?.key || null,
      latestMinutes: rec.minutes.length ? rec.minutes[rec.minutes.length - 1].artifact : undefined,
      nextMove: rec.minutes.length ? this.readNextMove(rec.minutes[rec.minutes.length - 1].artifact) : undefined,
      budget: { used: this.executionTaskCount(goalId), cap: rec.stepBudget ?? 24 }
    };
  }

  /**
   * Apply the Achiever's structured decision (ADR-002). Exactly one move:
   *   evaluate → answer the binary gate; met:true ends the goal (→ achieved) and
   *             queues a closeout Judger report.
   *   plan     → append the next phase.
   *   emit     → generate a phase's worth of chained tasks (last flagged
   *             completesPhase), stamped with lineage.
   * Returns a small summary the dispatcher uses to manage idle/failure counters.
   */
  applyAchieverDecision(goalId: string, decision: AchieverDecision):
    { achieved?: boolean; planned?: boolean; emitted?: number; evaluated?: boolean; blocked?: boolean; rejected?: string } {
    const rec = this.load(goalId);
    if (!rec || rec.status !== 'active') return {};
    const at = new Date().toISOString();
    // A move that changes nothing has a reason, and the next turn must see it.
    const reject = (reason: string) => {
      console.warn(`Goals: ${goalId} move rejected — ${reason}`);
      rec.lastRejected = { reason, at };
      this.save(rec);
      return { rejected: reason };
    };
    delete rec.achieverRetryAt;   // a turn ran, so the rate-limit hold is over

    if (decision.kind === 'block') {
      // The Achiever recognised a genuine obstacle it cannot clear itself and
      // named the recovery condition. Hold the goal honestly rather than spinning
      // turns until the failure ceiling kills it. This is the intended, graceful
      // stop — it counts as PROGRESS (the loop resolved), not a failure.
      delete rec.lastRejected;   // this move was accepted, so that note is stale
      delete rec.lastBlock;      // and block() records the new obstacle
      this.save(rec);
      this.block(goalId, decision.reason || 'Achiever declared the goal blocked', decision.unblockCriteria,
        { code: 'achiever_declared', check: sanitizeCheck(decision.unblockCheck) });
      this.trail(goalId, { phase: this.currentPhase(rec)?.key || 'goal', decision: 'blocked the goal', why: decision.reason,
        evidence: 'goal history', result: `blocked; unblock when: ${decision.unblockCriteria || 'auto-retry'}` });
      return { blocked: true };
    }

    if (decision.kind === 'evaluate') {
      const met = decision.met === true;
      this.addHistory(rec, { kind: 'evaluate', met, reason: decision.reason, at });
      this.trail(goalId, { phase: this.currentPhase(rec)?.key || 'goal', decision: 'evaluated the success criterion',
        why: decision.reason, evidence: `criterion: ${rec.successCriteria}`, result: met ? 'MET' : 'not met' });
      if (met) {
        rec.status = 'achieved';
        this.clearBackoff(rec);
        rec.closedReason = decision.reason || 'success criteria met';
        delete rec.lastRejected;
        delete rec.lastBlock;
        this.addHistory(rec, { kind: 'finish', reason: rec.closedReason, at });
        this.save(rec);
        console.log(`Goals: ${goalId} ACHIEVED — ${rec.closedReason}`);
        // Closeout audit — a final report over the whole goal.
        this.emitJudgerTask(goalId, 'closeout', { closeout: true });
        return { achieved: true, evaluated: true };
      }
      rec.lastRejected = { reason: 'evaluate met:false changed nothing. Plan or emit the work that moves the criterion, or block.', at };
      this.save(rec);
      return { evaluated: true };
    }

    if (decision.kind === 'plan') {
      const key = String(decision.phase?.key || '').trim().toLowerCase();
      const title = String(decision.phase?.title || '').trim();
      if (!key || !/^[a-z0-9][a-z0-9-]*$/.test(key)) return reject(`plan: bad phase key "${key}", use kebab-case`);
      if (rec.phases.some(p => p.key === key)) return reject(`plan: phase "${key}" already exists, pick a new key`);
      rec.phases.push({ key, title: title || key, status: 'planned', taskIds: [] });
      this.addHistory(rec, { kind: 'plan', phaseKey: key, reason: decision.reason, at });
      delete rec.lastRejected;
      delete rec.lastBlock;
      this.trail(goalId, { phase: key, decision: `planned phase "${title || key}"`, why: decision.reason,
        evidence: 'goal history', result: 'planned' });
      this.clearBackoff(rec);   // forward progress → breaker back to CLOSED
      this.save(rec);
      console.log(`Goals: ${goalId} planned phase "${key}"`);
      return { planned: true };
    }

    if (decision.kind === 'emit') {
      const phase = this.currentPhase(rec);
      if (!phase) return reject('emit: no workable phase, every phase is audited. Plan one first.');
      const specs = (decision.tasks || []).filter(t => t && t.title && String(t.title).trim());
      if (!specs.length) return reject('emit: no task had a title');
      const created: string[] = [];
      let prevId: string | undefined;
      specs.forEach((spec, i) => {
        const isTerminal = i === specs.length - 1;
        const context: Record<string, any> = {
          goalId, phaseKey: phase.key, goalGenerated: true, role: 'goal-achiever'
        };
        // A tiered task routes by class; pinning it to the Achiever's agent would defeat that.
        // The goal's Worker agents setting (a human choice) pins every task first; then an
        // explicit pin on spec.agent (or spec.context.agent). Either sets agentAuto=false.
        const tier = taskTier({ tier: spec.tier });
        if (tier) context.tier = tier;
        const specCtxAgent = typeof (spec as any).context?.agent === 'string' && (spec as any).context.agent.trim()
          ? (spec as any).context.agent.trim() : undefined;
        const workerAgent = agentList(rec.workerAgentChain)[0];
        const explicitAgent = workerAgent
          || (typeof spec.agent === 'string' && spec.agent.trim() ? spec.agent.trim() : undefined) || specCtxAgent;
        // v2.0: unpinned emits carry capability requirements, never the Achiever chain head.
        const emitReq = explicitAgent ? undefined : internalRequirements(this.config, (tier && TIER_ROLE[tier]) || 'feature');
        if (emitReq) context.requirements = emitReq;
        const agent = explicitAgent || (tier || emitReq ? undefined : rec.achieverAgentChain?.[0]);
        if (agent) {
          context.agent = agent;
          if (explicitAgent) context.agentAuto = false;
        }
        const acceptance = cleanList(spec.acceptance);
        const verify = cleanList(spec.verify);
        if (acceptance.length) context.acceptance = acceptance;
        if (verify.length) context.verify = verify;
        // The Achiever already wrote the brief's contract: no sharpening call needed.
        if (acceptance.length && verify.length) context.sharpen = false;
        if (isTerminal) context.completesPhase = true;
        if (prevId) context.dependsOn = [prevId];   // chain in order → terminal runs last
        const task = this.store.createTask({
          title: String(spec.title).trim(),
          description: String(spec.description || spec.title).trim(),
          from: { platform: 'cowork', agent: 'goal-achiever' },
          to: {},
          priority: 'normal',
          context,
          tags: ['goal', goalId],
          ...(this.checkpointTime(spec.scheduledAt, goalId) ?? {})
        });
        created.push(task.id);
        prevId = task.id;
        this.addHistory(rec, { kind: 'emit', phaseKey: phase.key, taskId: task.id, at });
      });
      phase.taskIds.push(...created);
      phase.status = 'active';
      this.trail(goalId, { phase: phase.key, decision: `emitted ${created.length} task(s): ${specs.map(t => String(t.title).trim()).join('; ')}`,
        why: decision.reason, evidence: `tasks ${created.map(id => id.slice(0, 8)).join(', ')}`, result: 'open' });
      this.clearBackoff(rec);   // forward progress → breaker back to CLOSED
      delete rec.lastRejected;
      delete rec.lastBlock;
      this.save(rec);
      console.log(`Goals: ${goalId} emitted ${created.length} task(s) for phase "${phase.key}"`);
      return { emitted: created.length };
    }

    return reject(`unknown move "${(decision as any).kind}"`);
  }

  // ── The Judger (event-triggered auditor) ────────────────────────────────────

  /**
   * Generate the Judger task for a completed phase. A normal inbox task with
   * role goal-judger, pinned to the goal's judger chain — so it rides the
   * verifier, artifacts dir, and fallback like any task. It is read-mostly
   * (ADR-005): its only side effects are a report + minutes artifact and the
   * phase→audited transition its completion drives.
   */
  emitJudgerTask(goalId: string, phaseKey: string, opts: { closeout?: boolean } = {}): Task | null {
    const rec = this.load(goalId);
    if (!rec) return null;
    const phase = rec.phases.find(p => p.key === phaseKey);
    const context: Record<string, any> = {
      goalId, phaseKey, goalGenerated: true, role: 'goal-judger'
    };
    // v2.0: a capability request (review, never explores), not a pin to judgerAgentChain[0].
    const judgeReq = internalRequirements(this.config, 'goal-judger');
    const agent = judgeReq ? undefined : rec.judgerAgentChain?.[0];
    if (judgeReq) context.requirements = judgeReq;
    if (agent) context.agent = agent;
    if (opts.closeout) context.closeout = true;
    // A/B (plan phase 3): half of Judgers get evidence and a length cap inline.
    const digest = this.config.orchestration?.goals?.judgerDigestAB === true && hashArm(`${goalId}/${phaseKey}`);
    if (this.config.orchestration?.goals?.judgerDigestAB === true) context.usageArm = digest ? 'judger-digest' : 'judger-plain';

    const doneWork = digest ? this.judgerDigest(rec, phase) : phase
      ? phase.taskIds.map(id => this.store.getTask(id)).filter(Boolean).map(t => `- ${t!.title} [${t!.status}]`).join('\n')
      : rec.phases.flatMap(p => p.taskIds).map(id => this.store.getTask(id)).filter(Boolean).map(t => `- ${t!.title} [${t!.status}]`).join('\n');

    const description = [
      opts.closeout
        ? `You are the GOAL JUDGER writing the CLOSEOUT report for goal "${rec.title}".`
        : `You are the GOAL JUDGER auditing phase "${phase?.title || phaseKey}" of goal "${rec.title}".`,
      '',
      `Goal: ${rec.description || rec.title}`,
      `Success criteria (binary): ${rec.successCriteria}`,
      rec.reportBrief ? `Report focus: ${rec.reportBrief}` : '',
      '',
      'Work in scope:',
      doneWork || '(no completed tasks found)',
      '',
      `Decision trail (TSV: ts phase decision why evidence result): ${goalTrailPath(this.dir(), goalId)}`,
      opts.closeout ? '' : 'A reviewer from a different model family appends an "## Attention" section to your report — do not write one yourself.',
      '',
      'Judge by EXECUTION, not description. A plan, analysis, strategy, or report is NOT',
      'progress toward the criterion — it is at most the setup for the work that is. For',
      'each task in scope, decide whether it actually CARRIED OUT real work and whether that',
      'work was VERIFIED (a test/review/live check that really ran and passed), or whether it',
      'only produced words. If the phase only planned or reported, say so plainly — that is a',
      'gap, and the next move is to EXECUTE, not to summarise again.',
      '',
      'Produce TWO artifacts in your artifacts dir (relative paths):',
      `  1. report-${phaseKey}.md — a ${rec.reportBrief ? rec.reportBrief + ' style' : 'concise'} status report on what was actually built/executed/verified this phase vs. the success criteria, calling out any step that was merely planned or reported but not done.`,
      `  2. minutes-${phaseKey}.md — meeting minutes of the Achiever↔Judger sync. End with a section "NEXT MOVE:" giving the Achiever ONE concrete, decisive instruction — the specific execution work to emit next (real build/change/run/deploy/test, not another plan), the specific phase to plan, or "evaluate met" WITH the evidence that the criterion is genuinely satisfied. Never make the next move "write another report".`,
      ...(digest ? ['', 'Keep the report under 400 words and the minutes under 200. Open a task\'s artifact only when its evidence above does not settle a claim.'] : []),
      '',
      'You are read-mostly: do NOT create execution tasks yourself. But your minutes ARE the',
      "manager's decision the Achiever acts on next — make the NEXT MOVE unambiguous and biased",
      'toward real, verified execution, so the goal keeps moving instead of stalling on reports.'
    ].filter(l => l !== '').join('\n');

    const task = this.store.createTask({
      title: opts.closeout ? `Goal closeout report — ${rec.title}` : `Judge phase "${phase?.title || phaseKey}" — ${rec.title}`,
      description,
      from: { platform: 'cowork', agent: 'goal-judger' },
      to: {},
      priority: 'normal',
      context,
      tags: ['goal', goalId, 'goal-judger']
    });
    if (phase) { phase.judgerTaskId = task.id; }
    this.addHistory(rec, { kind: 'judge', phaseKey, taskId: task.id, at: new Date().toISOString() });
    this.save(rec);
    console.log(`Goals: ${goalId} → Judger task ${task.id} for phase "${phaseKey}"`);
    return task;
  }

  /** Each in-scope task's evidence block and artifact list, in place of bare titles. */
  private judgerDigest(rec: GoalRecord, phase: GoalPhase | undefined): string {
    const ids = phase ? phase.taskIds : rec.phases.flatMap(p => p.taskIds);
    const root = this.config.paths.artifacts;
    return ids.map(id => this.store.getTask(id)).filter((t): t is Task => !!t).map(t => {
      let files: string[] = [];
      try { if (root) files = fs.readdirSync(path.join(root, t.id)).filter(f => !f.startsWith('.')).slice(0, 15); } catch { /* none */ }
      const evidence = extractEvidenceBlock(t.result || '') || (t.result || '').slice(0, 500);
      return [`- ${t.title} [${t.status}] (artifacts/${t.id}/)`,
        evidence ? `  evidence: ${evidence.replace(/\s*\n\s*/g, ' | ').slice(0, 800)}` : '  evidence: (none)',
        files.length ? `  files: ${files.join(', ')}` : ''].filter(Boolean).join('\n');
    }).join('\n');
  }

  /**
   * PS-7 cross-family trail review. At phase close an agent of a DIFFERENT model
   * family than the phase's executor (tiers.reviewChain — Gemini reviews Claude,
   * an opus-class Claude reviews Gemini/qwen/other) reads the decision trail plus
   * the phase's task results and writes an "## Attention" section: weak evidence,
   * skipped verification, scope creep. "No flags" is a valid result. Its section
   * is merged into the Judger's phase report on whichever finishes last.
   * `orchestration.goalAttention: false` turns it off.
   */
  emitAttentionTask(goalId: string, phaseKey: string): Task | null {
    const orch = this.config.orchestration;
    if (orch?.goalAttention === false) return null;
    const rec = this.load(goalId);
    const phase = rec?.phases.find(p => p.key === phaseKey);
    if (!rec || !phase || (phase.attentionTaskId && this.isOpen(this.store.getTask(phase.attentionTaskId)))) return null;

    const tasks = phase.taskIds.map(id => this.store.getTask(id)).filter((t): t is Task => !!t);
    // Executor = the agent that ran most of the phase (fallback: the Achiever chain head).
    const counts = new Map<string, number>();
    for (const t of tasks) {
      const b = String(t.context?.ranAgent || t.context?.agent || '');
      if (b) counts.set(b, (counts.get(b) || 0) + 1);
    }
    const executor = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || rec.achieverAgentChain?.[0] || '';
    const agents = orch?.agents || {};
    const reviewer = reviewChain(executor, orch?.tiers, agents)[0];

    const context: Record<string, any> = {
      goalId, phaseKey, goalGenerated: true, role: 'goal-attention',
      reviewOf: executor ? `${executor} [${agentFamily(agents[executor], executor)}]` : 'unknown'
    };
    // v2.0: cross-family review as a requirement (notFamily executor), not a pinned reviewer.
    const attnReq = internalRequirements(this.config, 'goal-attention', { reviewOf: executor });
    if (attnReq) context.requirements = attnReq;
    else if (reviewer) context.agent = reviewer;

    const trailRows = this.decisionTrail(goalId, phaseKey).slice(-60);
    const results = tasks.map(t => {
      const res = (t.result || '').slice(0, 1500);
      return `### ${t.title} [${t.status}] — ran on ${t.context?.ranAgent || '?'}\nartifacts: ${t.id}/\n${res || '(no result)'}`;
    }).join('\n\n');

    const description = [
      `You are the CROSS-FAMILY TRAIL REVIEWER for phase "${phase.title || phaseKey}" of goal "${rec.title}".`,
      `The phase ran on ${context.reviewOf}; you are a different model family on purpose — self-review is not a substitute.`,
      '',
      `Success criteria (binary): ${rec.successCriteria}`,
      '',
      `Decision trail — ${goalTrailPath(this.dir(), goalId)} (this phase's rows):`,
      'ts\tphase\tdecision\twhy\tevidence\tresult',
      trailRows.length ? trailRows.map(trailLine).join('\n') : '(no rows)',
      '',
      'Phase task results:',
      results || '(no tasks found)',
      '',
      'Do NOT redo the work. Scan the trail and the results for what the CEO should pay attention to:',
      '  - decisions or claims with weak or absent evidence (no command output, URL, id, or file behind them);',
      '  - verification that was skipped, or claimed without proof in the result;',
      '  - scope creep, premature or risky choices, or a symptom papered over;',
      '  - gaps someone skimming the trail would miss.',
      '',
      `Write attention-${phaseKey}.md in your artifacts dir (relative path) and print the same text as your result. Format:`,
      '## Attention',
      'reviewed by <your model id>',
      '- <flag, pointing to the trail row (ts / decision) or task it concerns>',
      '',
      '"No flags" is a valid value — write it on its own line when nothing deserves attention. Do not invent flags to look thorough.'
    ].join('\n');

    const task = this.store.createTask({
      title: `Attention review — phase "${phase.title || phaseKey}" — ${rec.title}`,
      description,
      from: { platform: 'cowork', agent: 'goal-attention' },
      to: {},
      priority: 'normal',
      context,
      tags: ['goal', goalId, 'goal-attention']
    });
    phase.attentionTaskId = task.id;
    this.save(rec);
    this.trail(goalId, { phase: phaseKey, decision: 'requested cross-family Attention review', why: `executor ${context.reviewOf}`,
      evidence: `task ${task.id.slice(0, 8)} on ${reviewer || 'router'}`, result: 'open' });
    console.log(`Goals: ${goalId} → Attention review ${task.id} for phase "${phaseKey}" on ${reviewer || '(router)'}`);
    return task;
  }

  /** Append the phase's Attention section to the Judger report once both exist.
   *  Idempotent: a report that already carries an Attention heading is left alone. */
  private mergeAttention(phase: GoalPhase): boolean {
    const dir = this.config.paths.artifacts;
    if (!phase.reportArtifact || !dir) return false;
    // New records keep the text only in its artifact; old ones may still hold it inline.
    let attention = phase.attention || '';
    if (!attention && phase.attentionArtifact) {
      try { attention = extractAttention(fs.readFileSync(path.join(dir, phase.attentionArtifact), 'utf-8')); } catch { /* not written yet */ }
    }
    if (!attention) return false;
    const file = path.join(dir, phase.reportArtifact);
    try {
      const report = fs.readFileSync(file, 'utf-8');
      if (/^#{1,3}\s*Attention\b/im.test(report)) return false;
      fs.appendFileSync(file, `${report.endsWith('\n') ? '' : '\n'}\n${attention}\n`);
      return true;
    } catch { return false; }
  }

  /**
   * The taskCompleted subscriber's core. Reacts to a goal-generated task
   * finishing — the two-hop, poll-free Achiever↔Judger cycle (§8.2):
   *   completesPhase execution task done  → phase `completing`, emit Judger.
   *   goal-judger task done               → record review, phase `audited`,
   *                                          minutes pointer; goal re-arms.
   * Ignores non-goal and non-terminal tasks. Idempotent per task.
   */
  onTaskCompleted(task: Task): void {
    const ctx = task.context || {};
    if (!ctx.goalGenerated || typeof ctx.goalId !== 'string') return;
    const rec = this.load(ctx.goalId);
    if (!rec) return;

    if (ctx.role === 'goal-attention') {
      const phaseKey = String(ctx.phaseKey || '');
      const phase = rec.phases.find(p => p.key === phaseKey);
      if (!phase) return;
      const artifact = `${task.id}/attention-${phaseKey}.md`;
      let text = '';
      try { text = extractAttention(fs.readFileSync(path.join(this.config.paths.artifacts, artifact), 'utf-8')); } catch { /* fall back to result */ }
      text = text || extractAttention(task.result);
      const section = text || `## Attention\nreviewed by ${ctx.agent || 'unknown'}\n(review produced no Attention section — status ${task.status})`;
      phase.attentionArtifact = artifact;
      // No artifact directory to keep it in (tests, odd configs): stay inline.
      if (this.persistAttention(phase, section)) delete phase.attention; else phase.attention = section;
      this.mergeAttention(phase);
      const flags = flagsIn(text);
      phase.attentionFlags = flags;
      this.save(rec);
      this.trail(rec.goalId, { phase: phaseKey, decision: 'cross-family Attention review', why: `reviewer family ≠ executor (${ctx.reviewOf || '?'})`,
        evidence: `artifacts/${artifact}`, result: !text ? `no Attention section (${task.status})` : /no flags/i.test(text) && !flags ? 'no flags' : `${flags} flag(s)` });
      return;
    }

    if (ctx.role === 'goal-judger') {
      const phaseKey = String(ctx.phaseKey || '');
      const phase = rec.phases.find(p => p.key === phaseKey);
      if (phase && phase.status !== 'audited') {
        phase.status = 'audited';
        phase.reportArtifact = `${task.id}/report-${phaseKey}.md`;
      }
      if (phase) this.mergeAttention(phase);
      rec.minutes.push({ phaseKey, artifact: `${task.id}/minutes-${phaseKey}.md`, at: new Date().toISOString() });
      this.save(rec);
      this.trail(rec.goalId, { phase: phaseKey, decision: ctx.closeout ? 'closeout report' : 'Judger audited the phase',
        why: 'phase close', evidence: `artifacts/${task.id}/report-${phaseKey}.md`, result: task.status });
      console.log(`Goals: ${rec.goalId} phase "${phaseKey}" audited (task ${task.id})`);
      return;
    }

    // PS-7: every finished phase task lands in the trail, with its RULING lines.
    if (typeof ctx.phaseKey === 'string' && ctx.phaseKey) this.trail(rec.goalId, ...taskTrailRows(task, ctx.phaseKey));

    if (ctx.completesPhase) {
      const phaseKey = String(ctx.phaseKey || '');
      const phase = rec.phases.find(p => p.key === phaseKey);
      if (phase && (phase.status === 'active' || phase.status === 'planned')) {
        phase.status = 'completing';
        this.save(rec);
        // Wake the Judger immediately — completing→judger-emitted is atomic so
        // `completing` is only ever seen by the self-heal after a dropped event.
        this.emitJudgerTask(rec.goalId, phaseKey);
        this.emitAttentionTask(rec.goalId, phaseKey);
      }
    }
  }
}
