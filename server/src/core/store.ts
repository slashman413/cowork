import fs from 'fs';
import { normalizeTaskContext } from '../legacy-wire.js';
import { normalizeThinking } from './thinking.js';
import path from 'path';
import matter from 'gray-matter';
import { v4 as uuidv4 } from 'uuid';
import { globSync } from 'glob';
import type { Config, ActiveWorker, Task, DashboardData, PersonaCard, InteractionField, AgentUsage, RateLimitReassignmentRecord, TaskTombstone, TaskRemovalReason } from '../types.js';
import type { EventBus } from './events.js';
import { Roster } from './roster.js';
import { sharedIntegrations } from './integrations.js';
import { normalizeRecurrence, recurrenceFromLegacyHours, nextRunAt, type TaskRecurrence } from './recurrence.js';
import { isRateLimitFailure } from './result-verifier.js';
import { canonicalAgentId } from '../config.js';
import { agyWindowMatchesModel } from './usage-probe.js';
import { normalizeContextBrief } from './brief.js';
import { assertTier } from './tiers.js';
import { buildLesson, appendLesson } from './lessons.js';
import { appendRulings } from './rulings.js';
import { safeRelPath } from './recipes.js';

/**
 * A veto the Dispatcher registers on the store so EXTERNAL task completions
 * (a remote agent's client calling complete_task / PATCH inbox) pass through the
 * same result verification as local runs. `handover` means the guard has already
 * re-queued the task for the next fallback agent — do NOT mark it done. `complete`
 * lets completion proceed, optionally rewriting the stored result (e.g. a
 * "chain exhausted" FAILED summary). `wait-input` means the result is really a
 * QUESTION back to the user: park the task on `wait-input` with the questions as
 * an interaction packet instead of marking it done or handing it off.
 */
export type CompletionDecision =
  /** `context` is merged into the task's context on completion (e.g. the
   *  STATUS-footer quality flag / rulings — see parseStatusFooter). */
  | { action: 'complete'; result?: string; context?: Record<string, unknown> }
  | { action: 'handover' }
  | { action: 'wait-input'; questions?: string[] }
  /** The agent is still waiting on long background work it launched — DEFER the
   *  task (re-arm on `scheduled` a short while out) instead of marking it done,
   *  so a later run checks whether the background job finished. */
  | { action: 'defer-background'; note?: string; pollMs?: number };
export type CompletionGuard = (task: Task, result?: string) => Promise<CompletionDecision>;

/** Statuses in which a recurring scheduler's run-child is still in flight
 *  (queued, running, waiting on a person, or deferred on background work). */
const OUTSTANDING_RUN_STATUSES = new Set(['pending', 'claimed', 'in-progress', 'wait-input', 'scheduled', 'paused']);
/** Default for inbox.purgeScheduledRunsAfterDays (0 disables the auto-purge). */
export const DEFAULT_PURGE_SCHEDULED_RUNS_DAYS = 3;
/** Default for orchestration.scheduler.maxPendingBacklog (0 disables the hold). */
const DEFAULT_MAX_PENDING_BACKLOG = 30;

/**
 * Canonical "did this task fail?" predicate — the SINGLE source of truth for the
 * failed/red category, used by both the dashboard counter ({@link Store.getDashboard})
 * and the re-run gate ({@link Store.rerunTask}). It MUST stay in lockstep with the
 * frontend's `isTaskFailed` (server/public/js/app.js): a task is failed when the
 * server flagged it, when it was explicitly rejected, or when it finished with a
 * "FAILED…" summary even if the flag predates that task. Previously getDashboard
 * used a stricter check (done && failed===true), so a rejected task — or a done
 * task whose result starts with "FAILED" but was never flagged — rendered as a red
 * "failed" card while the summary counted 0 failed.
 */
export function isFailedTask(task: Task): boolean {
  return task.failed === true
    || task.status === 'rejected'
    || (task.status === 'done' && typeof task.result === 'string' && /^FAILED\b/i.test(task.result.trim()));
}

/**
 * A `done` task that was CLOSED ADMINISTRATIVELY without ever running an agent —
 * e.g. a scheduled duplicate that a sibling attempt superseded, or a task
 * cancelled before its launch time. Its status/result were set directly, so it
 * never entered the dispatcher's execution path: no `artifacts/<id>/` dir and no
 * `result.md` are created (those are written only by dispatcher.mkdirSync/
 * writeFileSync when an agent actually runs). On the dashboard such a task looks
 * identical to a real "done (ran)" card yet has an empty artifacts list, which
 * reads like a silent failure. This classifier lets the UI badge it distinctly.
 *
 * Detection (either signal suffices, both grounded in the task record):
 *  1. The result opens with an administrative-close marker an agent wrote when
 *     it closed the copy (SUPERSEDED / CLOSED / SKIPPED / CANCELLED / DUPLICATE /
 *     WON'T FIX / NO-OP) — mirrors the `FAILED\b` result-prefix convention.
 *  2. Structural: the task was marked `done` AT OR BEFORE its own `scheduledAt`
 *     launch time. A task cannot have executed before the dispatcher released it,
 *     so `completedAt <= scheduledAt` can only mean it was closed un-run.
 *
 * `failed` takes precedence — a chain-exhausted task is failed, not "closed".
 * MUST stay in lockstep with the frontend's `isTaskClosedNoRun` (app.js).
 */
export function isClosedWithoutRunning(task: Task): boolean {
  if (task.status !== 'done' || isFailedTask(task)) return false;
  const result = typeof task.result === 'string' ? task.result.trim() : '';
  if (/^(SUPERSEDED|CLOSED|SKIPPED|CANCELL?ED|DUPLICATE|WON'?T[\s-]?FIX|NO[\s-]?OP)\b/i.test(result)) {
    return true;
  }
  if (task.completedAt && task.scheduledAt) {
    const done = Date.parse(task.completedAt);
    const launch = Date.parse(task.scheduledAt);
    if (Number.isFinite(done) && Number.isFinite(launch) && done <= launch) return true;
  }
  return false;
}

export class Store {
  private config: Config;
  private eventBus: EventBus;
  private roster: Roster;
  private activeWorkers = new Map<string, ActiveWorker>();
  private startTime = Date.now();
  private completionGuard?: CompletionGuard;

  constructor(config: Config, eventBus: EventBus) {
    this.config = config;
    this.eventBus = eventBus;
    // Personas come from installed persona-pack integrations (agency-agents is a
    // default integration). An explicit paths.agencyAgents still wins — tests and
    // hosts that keep a local persona checkout pin the roster to that one dir.
    const explicit = config.paths.agencyAgents;
    this.roster = new Roster(explicit ? explicit : () => sharedIntegrations(config.integrations).personaRoots());
  }

  public getConfig(): Config {
    return this.config;
  }

  public initialize(): void {
    const dirs = [
      this.config.paths.inbox,
      this.config.paths.artifacts,
      this.config.paths.inputs,
      this.config.paths.status,
      this.config.paths.decisions
    ];

    // Skip unset paths — a config predating a newer path key would otherwise
    // crash startup on mkdirSync(undefined).
    for (const dir of dirs) {
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.roster.loadAll();
    this.loadActiveWorkers();
    this.loadAgentUsage();
    this.reportHiddenTasks();
  }

  /**
   * One-shot startup audit: count inbox JSON files that are present on disk but
   * cannot be parsed, i.e. tasks that are silently HIDDEN from every listing and
   * the dashboard. Emits a single summary line naming the offending files so a
   * "my tasks disappeared" report is immediately diagnosable at boot instead of
   * requiring a byte-level dig through the inbox. Purely informational — a
   * malformed file is still tolerated at read time (see readTaskFile).
   */
  private reportHiddenTasks(): void {
    let files: string[];
    try { files = fs.readdirSync(this.config.paths.inbox).filter(f => f.endsWith('.json')); }
    catch { return; }
    const hidden: string[] = [];
    for (const f of files) {
      try { JSON.parse(fs.readFileSync(path.join(this.config.paths.inbox, f), 'utf-8')); }
      catch { hidden.push(f); }
    }
    if (hidden.length) {
      console.error(
        `Store: ${hidden.length} of ${files.length} inbox file(s) are UNPARSEABLE and ` +
        `therefore hidden from the dashboard: ${hidden.join(', ')}. ` +
        `Fix or remove them to restore visibility (inbox/*.json is gitignored — not recoverable from git).`
      );
    }
  }

  private loadActiveWorkers(): void {
    const workersFile = path.join(this.config.paths.status, 'workers.json');
    if (fs.existsSync(workersFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(workersFile, 'utf-8'));
        if (Array.isArray(data)) {
          for (const worker of data) {
            this.activeWorkers.set(worker.id, worker);
          }
        }
      } catch (e) {
        console.error('Failed to load active workers', e);
      }
    }
  }

  private saveActiveWorkers(): void {
    const workersFile = path.join(this.config.paths.status, 'workers.json');
    const data = Array.from(this.activeWorkers.values());
    fs.writeFileSync(workersFile, JSON.stringify(data, null, 2));
  }

  public registerWorker(params: { platform: string; workerName: string; sessionId?: string; capabilities?: string[]; currentTask?: string }): ActiveWorker {
    const id = uuidv4();
    const now = new Date().toISOString();
    const worker: ActiveWorker = {
      id,
      platform: params.platform,
      workerName: params.workerName,
      sessionId: params.sessionId,
      capabilities: params.capabilities || [],
      currentTask: params.currentTask,
      status: 'idle',
      registeredAt: now,
      lastHeartbeat: now
    };
    
    this.activeWorkers.set(id, worker);
    this.saveActiveWorkers();
    this.eventBus.emitWorkerRegistered(worker);
    
    return worker;
  }

  public updateHeartbeat(params: { workerId: string; status?: 'idle' | 'working' | 'blocked'; currentTask?: string }): ActiveWorker | null {
    const worker = this.activeWorkers.get(params.workerId);
    if (!worker) return null;
    
    worker.lastHeartbeat = new Date().toISOString();
    if (params.status) worker.status = params.status;
    if (params.currentTask !== undefined) worker.currentTask = params.currentTask;
    
    this.saveActiveWorkers();
    this.eventBus.emitHeartbeat(worker.id, worker.status, worker.currentTask);
    
    return worker;
  }

  public getActiveWorkers(filters?: { platform?: string; status?: string }): ActiveWorker[] {
    let workers = Array.from(this.activeWorkers.values());
    if (filters?.platform) {
      workers = workers.filter(a => a.platform === filters.platform);
    }
    if (filters?.status) {
      workers = workers.filter(a => a.status === filters.status);
    }
    return workers;
  }

  // ── Per-client × per-agent invocation counters (in-memory, non-persistent;
  //    reset on service restart and when a client re-registers). ──────────────
  private counters = { ran: new Map<string, Map<string, number>>(), submitted: new Map<string, Map<string, number>>() };
  private bump(m: Map<string, Map<string, number>>, client: string, agent: string): void {
    if (!m.has(client)) m.set(client, new Map());
    const b = m.get(client)!;
    b.set(agent, (b.get(agent) || 0) + 1);
  }
  public countRun(client: string, agent: string): void { this.bump(this.counters.ran, client, agent); }
  public countSubmitted(client: string, agent: string): void { this.bump(this.counters.submitted, client, agent); }
  public resetCounters(client: string): void { this.counters.ran.delete(client); this.counters.submitted.delete(client); }
  public getCounters(): { ran: Record<string, Record<string, number>>; submitted: Record<string, Record<string, number>> } {
    const toObj = (m: Map<string, Map<string, number>>) => Object.fromEntries([...m].map(([k, v]) => [k, Object.fromEntries(v)]));
    return { ran: toObj(this.counters.ran), submitted: toObj(this.counters.submitted) };
  }

  // ── Per-agent rate-limit usage snapshots. Refilled by the local UsagePoller
  //    and by remote clients' heartbeats, AND persisted to .status so a server
  //    restart / redeploy doesn't blank every rate-limit meter until the next
  //    poll or heartbeat lands (a remote agent may not re-report for minutes,
  //    so its meter would silently vanish across every redeploy — the "rate
  //    limits sometimes not shown" report). The reloaded snapshot carries its
  //    original `at`, so the UI still flags it as stale once it ages out. Only
  //    METERED agents (claude/codex/…) ever get an entry — hermes/ollama/script
  //    agents have no quota and stay absent. ─────────────────────────────────
  private agentUsage = new Map<string, AgentUsage>();
  private agentUsageSaveTimer: NodeJS.Timeout | null = null;

  private agentUsageFile(): string {
    return path.join(this.config.paths.status, 'agent-usage.json');
  }

  private loadAgentUsage(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.agentUsageFile(), 'utf-8'));
      if (data && typeof data === 'object') {
        // Every configured agent, whatever its location: a `local-` id names this
        // host, and some (local-codex-*) are client-claimed (location "remote").
        const knownAgents = new Set(Object.keys(this.config.orchestration?.agents || {}));
        for (const [rawId, u] of Object.entries(data)) {
          if (u && typeof u === 'object' && Array.isArray((u as any).windows)) {
            // A snapshot written before a rename carries the retired id.
            const id = canonicalAgentId(this.config, rawId);
            // Prune retired local agents that are no longer configured on this host
            if (id.startsWith('local-') && knownAgents.size > 0 && !knownAgents.has(id)) {
              continue;
            }
            if (id !== rawId && this.agentUsage.has(id)) continue;   // canonical entry wins
            const usage = u as AgentUsage;
            let windows = usage.windows;
            if (usage.exec === 'agy' && Array.isArray(windows)) {
              const matched = this.matchingUsageWindows(id, usage);
              if (matched.length || windows.every(w => !!w?.group)) windows = matched;
            }
            this.agentUsage.set(id, { ...usage, windows });
          }
        }
      }
    } catch { /* no snapshot on disk yet — first boot */ }
  }

  /** Usage percent (0–100) for one quota window, derived from usedPct or remainingPct. */
  private windowUsedPct(w: AgentUsage['windows'][number]): number {
    return typeof w.usedPct === 'number' ? w.usedPct
      : (typeof w.remainingPct === 'number' ? 100 - w.remainingPct : 0);
  }

  /** Return the usage windows applicable to `agentId` (filtered by model group for `agy`). */
  private matchingUsageWindows(agentId: string, u: AgentUsage | undefined = this.agentUsage.get(agentId)): AgentUsage['windows'] {
    if (!u || !Array.isArray(u.windows)) return [];
    if (u.exec !== 'agy') return u.windows;
    const cfgModel = this.config.orchestration?.agents?.[agentId]?.model;
    const target = cfgModel ? `${cfgModel} ${agentId}` : agentId;
    return u.windows.filter(w => agyWindowMatchesModel(target, w));
  }

  /**
   * Highest usedPct (0–100) across `agentId`'s live, applicable quota windows, for the route
   * planner's quota pressure (capabilities.ts planRoute). Skips disabled windows, windows whose
   * reset time has passed (stale snapshot), and Claude's `credits` window (pay-as-you-go
   * extra usage, not a subscription cap). undefined = no meter for this agent.
   */
  public agentQuotaUsedPct(agentId: string): number | undefined {
    const now = Date.now();
    let max: number | undefined;
    for (const w of this.matchingUsageWindows(agentId)) {
      if (w.disabledNote || w.label === 'credits') continue;
      const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (Number.isFinite(at) && at <= now) continue;
      const used = this.windowUsedPct(w);
      if (Number.isFinite(used)) max = Math.max(max ?? 0, Math.min(100, Math.max(0, used)));
    }
    return max;
  }

  /** True when at least one active window is at or above `threshold`% used and has not yet reset. */
  private hasNearExhaustedWindow(windows: AgentUsage['windows'], threshold = 80): boolean {
    const now = Date.now();
    return windows.some(w => {
      if (w.disabledNote) return false;
      if (this.windowUsedPct(w) < threshold) return false;
      const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      return !Number.isFinite(at) || at > now;
    });
  }

  // Coalesce writes: usage arrives on every heartbeat (seconds apart), so flush
  // to disk at most once per window instead of on every update.
  private scheduleAgentUsageSave(): void {
    if (this.agentUsageSaveTimer) return;
    this.agentUsageSaveTimer = setTimeout(() => {
      this.agentUsageSaveTimer = null;
      try {
        fs.writeFileSync(this.agentUsageFile(), JSON.stringify(Object.fromEntries(this.agentUsage), null, 2));
      } catch { /* best-effort; a lost snapshot just re-fills on the next poll */ }
    }, 5000);
    this.agentUsageSaveTimer.unref?.();
  }

  public setAgentUsage(agentId: string, usage: AgentUsage): void {
    const existing = this.agentUsage.get(agentId);
    if (existing?.at && usage.at && new Date(usage.at).getTime() < new Date(existing.at).getTime()) {
      return; // Do not overwrite with an older snapshot
    }
    let windows = usage.windows;
    if (usage.exec === 'agy' && Array.isArray(windows)) {
      const matched = this.matchingUsageWindows(agentId, usage);
      if (matched.length || windows.every(w => !!w?.group)) windows = matched;
    }
    const stored: AgentUsage = { ...usage, windows };
    this.agentUsage.set(agentId, stored);
    // When a fresh usage snapshot confirms all applicable windows for this agent have
    // remaining quota (< 80% used), clear any stale observed rate-limit cooldown so
    // an upgraded/refreshed quota window does not stay deadlocked in memory.
    const applicable = this.matchingUsageWindows(agentId, stored);
    if (applicable.length > 0 && !this.hasNearExhaustedWindow(applicable)) {
      this.agentRateLimitedUntil.delete(agentId);
    }
    this.scheduleAgentUsageSave();
  }
  public removeAgentUsage(agentId: string): void {
    if (this.agentUsage.delete(agentId)) {
      this.scheduleAgentUsageSave();
    }
  }
  public getAgentUsage(): Record<string, AgentUsage> {
    return Object.fromEntries(this.agentUsage);
  }

  /**
   * Decide whether a just-failed task died on a RATE LIMIT (as opposed to an auth
   * error, a bad deliverable, a timeout, …) and, if so, record the soonest time its
   * usage window resets so the task can be auto-re-run then. Mutates `task.context`
   * in place (the caller persists it). Inspects the per-agent failure reasons on
   * `context.failedAgents` plus the final result text; the reset time is read from
   * the live rate-limit meters (Store.setAgentUsage) of the agents that failed.
   * Clears the flags when the failure is NOT a rate limit, so a re-run that later
   * fails for a different reason doesn't keep looking rate-limited.
   */
  private classifyRateLimit(task: Task): void {
    const ctx: Record<string, any> = { ...(task.context || {}) };
    const failedAgents: Array<{ agent?: string; reason?: string }> =
      Array.isArray(ctx.failedAgents) ? ctx.failedAgents : [];
    const reasons = failedAgents.map(f => f.reason || '').join('\n');
    const haystack = `${reasons}\n${task.result || ''}`;

    if (!isRateLimitFailure(haystack)) {
      if (ctx.rateLimited || ctx.rateLimitResetsAt) {
        delete ctx.rateLimited;
        delete ctx.rateLimitResetsAt;
        task.context = ctx;
      }
      return;
    }

    ctx.rateLimited = true;
    // Consult the meters of the agents that failed (fall back to every metered
    // agent when no agent ids were recorded) for the soonest future reset.
    const usageAll = this.getAgentUsage();
    const ids = failedAgents.map(f => f.agent).filter((b): b is string => !!b);
    const pool: Array<{ agentId?: string; u: AgentUsage }> = (ids.length
      ? ids.map(id => ({ agentId: id, u: usageAll[id] }))
      : Object.entries(usageAll).map(([agentId, u]) => ({ agentId, u })))
      .filter((item): item is { agentId: string; u: AgentUsage } => !!item.u && Array.isArray(item.u.windows));
    const reset = this.earliestFutureReset(pool);
    if (reset) ctx.rateLimitResetsAt = reset; else delete ctx.rateLimitResetsAt;
    // Auto re-run is DEFAULT-ON (orchestration.autoRerunRateLimited.enabled): the
    // failure usually lands while nobody is watching, so an opt-in toggle the
    // user has to tick before the reset in practice never got ticked. An explicit
    // opt-out (autoRerunOnReset === false) is respected and never overwritten.
    if (ctx.autoRerunOnReset === undefined
        && this.config.orchestration?.autoRerunRateLimited?.enabled !== false) {
      ctx.autoRerunOnReset = true;
    }
    task.context = ctx;
  }

  /** Soonest future `resetsAt` across a set of usage snapshots. Prefers windows
   *  that are actually exhausted (used ≥ 80%) — the one that caused the failure —
   *  and only falls back to the soonest of any future window when none look maxed. */
  private earliestFutureReset(pool: Array<{ agentId?: string; u: AgentUsage }>): string | undefined {
    const now = Date.now();
    const futures: number[] = [];
    const exhausted: number[] = [];
    for (const { agentId, u } of pool) {
      const windows = agentId ? this.matchingUsageWindows(agentId, u) : u.windows;
      for (const w of windows) {
        if (!w.resetsAt) continue;
        const t = Date.parse(w.resetsAt);
        if (!Number.isFinite(t) || t <= now) continue;
        futures.push(t);
        const used = this.windowUsedPct(w);
        if (used >= 80) exhausted.push(t);
      }
    }
    const pick = exhausted.length ? exhausted : futures;
    return pick.length ? new Date(Math.min(...pick)).toISOString() : undefined;
  }

  /**
   * Toggle AUTOMATIC re-run-on-reset for a rate-limited, chain-exhausted task.
   * When enabled, the dispatcher re-queues the task the moment its rate-limit
   * window resets (Dispatcher.autoRerunRateLimited). The dashboard only surfaces
   * the toggle on a failed card the server classified `context.rateLimited`, but
   * enabling is harmless on any task — it is a no-op until the task is both failed
   * and rate-limited. Disabling stores an explicit `false` so the default-on
   * classification (classifyRateLimit) doesn't silently re-enable it; enabling
   * resets the auto re-run budget. Returns the updated task, or null when missing.
   */
  public setAutoRerun(taskId: string, enabled: boolean): Task | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const ctx = { ...(task.context || {}) };
    ctx.autoRerunOnReset = enabled;
    if (enabled) delete ctx.autoRerunCount;
    task.context = ctx;
    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  /**
   * Tail the live PROGRESS LOG the dispatcher streams while a local agent runs a
   * task (`artifacts/<id>/progress.log`). Returns the last ~`maxBytes` of text plus
   * whether the task is still executing, so the dashboard can show a live "what is
   * it doing right now" window on an in-progress card. The log is empty when no run
   * has emitted output yet (a remote task, or one that hasn't printed anything).
   */
  public readProgressLog(taskId: string, maxBytes = 16000): {
    running: boolean; status: string; log: string; updatedAt: string | null;
  } {
    const task = this.getTask(taskId);
    const status = task?.status || 'unknown';
    const running = status === 'in-progress' || status === 'claimed';
    const file = path.join(this.artifactsDir(taskId), 'progress.log');
    let log = '';
    let updatedAt: string | null = null;
    try {
      const st = fs.statSync(file);
      updatedAt = st.mtime.toISOString();
      const start = Math.max(0, st.size - maxBytes);
      const len = st.size - start;
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        log = buf.toString('utf-8');
      } finally { fs.closeSync(fd); }
      // Dropped a partial first line when tailing — trim to the next newline so the
      // window never opens mid-word, and mark that earlier output was elided.
      if (start > 0) {
        const nl = log.indexOf('\n');
        log = (nl >= 0 ? log.slice(nl + 1) : log);
        log = `…(earlier output trimmed)\n${log}`;
      }
    } catch { /* no log on disk yet */ }
    return { running, status, log, updatedAt };
  }

  public removeWorker(id: string): boolean {
    const existed = this.activeWorkers.delete(id);
    if (existed) this.saveActiveWorkers();
    return existed;
  }

  public removeStaleWorkers(timeoutMs: number): void {
    const now = Date.now();
    let changed = false;
    for (const [id, worker] of this.activeWorkers.entries()) {
      if (now - new Date(worker.lastHeartbeat).getTime() > timeoutMs) {
        this.activeWorkers.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.saveActiveWorkers();
    }
  }

  // ── Task input files (attached by a person for the agent to read) ──────────
  // Layout mirrors artifacts/: <repo>/inputs/<taskId>/<file> for a task's inputs,
  // plus <repo>/inputs/_staging/<token>/<file> for uploads that arrive BEFORE
  // their task exists (chat composer). Gitignored. Materializing staged uploads
  // into the task dir at creation time keeps create-with-inputs race-free — the
  // task is only visible as `pending` (claimable) once its inputs are present.

  /** Repo-level inputs root. */
  private inputsRoot(): string {
    return this.config.paths.inputs;
  }
  private inputsDir(taskId: string): string {
    return path.join(this.inputsRoot(), path.basename(taskId));
  }

  /** Best-effort GC of staging slots older than an hour (never-claimed uploads). */
  private gcStaging(): void {
    const staging = path.join(this.inputsRoot(), '_staging');
    if (!fs.existsSync(staging)) return;
    const cutoff = Date.now() - 3_600_000;
    for (const slot of fs.readdirSync(staging)) {
      const p = path.join(staging, slot);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  /**
   * Persist an uploaded file to a staging slot and return a `token` the caller
   * passes back when it creates the task (createTask) or attaches to an existing
   * one (appendInputs). Path-guarded; rejects empty uploads.
   */
  public stageUpload(name: string, data: Buffer): { token: string; name: string; bytes: number } {
    const fileName = path.basename(String(name || '')).trim();
    if (!fileName || fileName === '.' || fileName === '..') throw new Error('invalid filename');
    if (!data || !data.length) throw new Error('empty upload');
    this.gcStaging();
    const token = uuidv4();
    const dir = path.join(this.inputsRoot(), '_staging', token);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), data);
    return { token, name: fileName, bytes: data.length };
  }

  /** Move staged uploads (by token) into the task's inputs dir; returns the
   *  stored filenames. Skips tokens whose slot is gone; collision-suffixes names. */
  private materializeInputs(taskId: string, inputs: Array<{ token?: string; name?: string }>): string[] {
    const dir = this.inputsDir(taskId);
    const stored: string[] = [];
    for (const it of inputs) {
      const token = String(it?.token || '');
      if (!token || /[\\/]/.test(token)) continue;
      const slot = path.join(this.inputsRoot(), '_staging', path.basename(token));
      if (!fs.existsSync(slot)) continue;
      let src: string | undefined;
      try { src = fs.readdirSync(slot).find(f => { try { return fs.statSync(path.join(slot, f)).isFile(); } catch { return false; } }); } catch { continue; }
      if (!src) continue;
      // A name may carry a relative folder (a recipe's src/pipeline.py) so
      // multi-file code keeps its layout; anything escaping the dir is flattened.
      const original = safeRelPath(it?.name) || path.basename(src);
      const sub = path.dirname(original) === '.' ? '' : path.dirname(original);
      const base = path.basename(original), ext = path.extname(base);
      let name = original, dest = path.join(dir, name);
      for (let n = 1; fs.existsSync(dest); n++) {
        name = path.posix.join(sub, `${path.basename(base, ext)}-${n}${ext}`);
        dest = path.join(dir, name);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(path.join(slot, src), dest); }
      catch { try { fs.copyFileSync(path.join(slot, src), dest); } catch { continue; } }
      try { fs.rmSync(slot, { recursive: true, force: true }); } catch { /* ignore */ }
      stored.push(name);
    }
    return stored;
  }

  /** Copy inputs/<fromId>/ into inputs/<toId>/ (layout kept); returns the copied relative paths. */
  private copyInputsDir(fromId: string, toId: string): string[] {
    const src = this.inputsDir(fromId);
    if (!fs.existsSync(src)) return [];
    try { fs.cpSync(src, this.inputsDir(toId), { recursive: true }); } catch { return []; }
    return this.listInputs(toId);
  }

  /** Attach more input files to an existing task (union onto context.inputFiles). */
  public appendInputs(taskId: string, inputs: Array<{ token?: string; name?: string }>): Task | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const names = this.materializeInputs(task.id, Array.isArray(inputs) ? inputs : []);
    if (names.length) {
      const existing = Array.isArray(task.context?.inputFiles) ? task.context!.inputFiles as string[] : [];
      task.context = { ...(task.context || {}), inputFiles: [...new Set([...existing, ...names])] };
      this.saveTask(task);
    }
    return task;
  }

  /** Filenames of a task's attached input files (downloadable). */
  public listInputs(taskId: string): string[] {
    const task = this.getTask(taskId);
    const dir = this.inputsDir(task?.id || taskId);
    if (!fs.existsSync(dir)) return [];
    try {
      const results: string[] = [];
      const scan = (cur: string, base: string) => {
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === '__pycache__') continue;
          const rel = base ? `${base}/${e.name}` : e.name;
          if (e.isDirectory()) scan(path.join(cur, e.name), rel);
          else if (e.isFile()) results.push(rel);
        }
      };
      scan(dir, '');
      return results.sort();
    } catch { return []; }
  }

  /** Absolute path of one input file (path-guarded), or null if absent. */
  public inputFilePath(taskId: string, file: string): string | null {
    const task = this.getTask(taskId);
    const dir = path.resolve(this.inputsDir(task?.id || taskId));
    const p = path.resolve(dir, file);
    if (!p.startsWith(dir + path.sep) || !fs.existsSync(p)) return null;
    try {
      if (!fs.statSync(p).isFile()) return null;
    } catch { return null; }
    return p;
  }

  /** Absolute path of a task's inputs DIR (for the local dispatcher to point the
   *  agent at), or null when the task has no attached inputs. */
  public inputsPath(taskId: string): string | null {
    const task = this.getTask(taskId);
    const dir = this.inputsDir(task?.id || taskId);
    return fs.existsSync(dir) ? dir : null;
  }

  /** Absolute path of a task's artifacts DIR, or null when the task or its dir is gone. */
  public artifactsPath(taskId: string): string | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const dir = this.artifactsDir(task.id);
    return fs.existsSync(dir) ? dir : null;
  }

  public createTask(params: Omit<Task, 'id' | 'status' | 'createdAt'>, opts?: { inputs?: Array<{ token?: string; name?: string }>; copyInputsFrom?: string }): Task {
    const id = uuidv4();
    const task: Task = {
      ...params,
      id,
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    // Brief contract (P0-3): validate + normalize context.acceptance/verify/
    // timeboxMin/scope (throws → 400 on the API / isError on MCP).
    task.context = normalizeTaskContext(task.context, id => !!this.config.orchestration.agents?.[canonicalAgentId(this.config, id)]);
    task.context = normalizeContextBrief(task.context);
    assertTier(task.context?.tier);
    if (task.context?.tier) task.context = { ...task.context, tier: String(task.context.tier).trim().toLowerCase() };
    // Keep top-level workspaceId/sessionId and context.workspaceId/sessionId in lockstep
    const wsId = (typeof task.workspaceId === 'string' && task.workspaceId.trim())
      || (typeof task.context?.workspaceId === 'string' && task.context.workspaceId.trim())
      || undefined;
    if (wsId) {
      task.workspaceId = wsId;
      task.context = { ...(task.context || {}), workspaceId: wsId };
    } else {
      delete task.workspaceId;
    }
    const sessId = (typeof task.sessionId === 'string' && task.sessionId.trim())
      || (typeof task.context?.sessionId === 'string' && task.context.sessionId.trim())
      || undefined;
    if (sessId) {
      task.sessionId = sessId;
      task.context = { ...(task.context || {}), sessionId: sessId };
    } else {
      delete task.sessionId;
    }
    if (task.context === undefined) delete task.context;
    // An orchestrator subtask must say how it will be judged. Not rejected yet —
    // warn and count it in the lesson ledger so the miss rate is measurable.
    if (task.from?.agent === 'orchestrator' && !(Array.isArray(task.context?.acceptance) && task.context!.acceptance.length)) {
      console.warn(`Store: orchestrator-created task ${id} ("${task.title}") has no acceptance criteria`);
      if (this.config.paths?.decisions) {
        appendLesson(this.config.paths.decisions, buildLesson({
          kind: 'brief-missing-acceptance', task: id, title: task.title || '',
          persona: 'orchestrator', agent: String(task.context?.agent || ''), attempt: 0,
          reason: 'orchestrator-created subtask has no context.acceptance'
        }));
      }
    }
    // A pin to a retired agent id (AGENT_ID_ALIASES) is stored as the canonical id.
    if (typeof task.context?.agent === 'string') {
      const canon = canonicalAgentId(this.config, task.context.agent);
      if (canon !== task.context.agent) task.context = { ...task.context, agent: canon };
    }
    // Materialize any staged input uploads into inputs/<id>/ and record the stored
    // filenames on context.inputFiles BEFORE the task is written/emitted, so it is
    // never visible as `pending` (claimable) without its inputs already present.
    // A recurring parent's run-child copies the parent's whole inputs dir (layout
    // kept), so every cycle — not only the first — sees the files it was given.
    if (opts?.copyInputsFrom) {
      const names = this.copyInputsDir(opts.copyInputsFrom, id);
      if (names.length) task.context = { ...(task.context || {}), inputFiles: names };
    }
    if (opts?.inputs && opts.inputs.length) {
      const names = this.materializeInputs(id, opts.inputs);
      if (names.length) {
        const existing = Array.isArray(task.context?.inputFiles) ? task.context!.inputFiles as string[] : [];
        task.context = { ...(task.context || {}), inputFiles: [...new Set([...existing, ...names])] };
      }
    }
    // A task shipped with an unanswered interaction packet is parked on the
    // `wait-input` category — held OUT of the pending pool so the dispatcher never
    // schedules or reassigns it. submitInteraction() releases it to `pending`.
    if (task.interaction && Array.isArray(task.interaction.fields) && task.interaction.fields.length) {
      task.interaction.status ||= 'pending';
      if (task.interaction.status !== 'submitted') task.status = 'wait-input';
    }
    // Scheduled launch. Default is "now": an absent or already-past scheduledAt
    // leaves the task in the pool immediately. A FUTURE time parks it on the
    // `scheduled` status — held out of the pending pool (never claimable or
    // dispatched) until the dispatcher releases it (releaseDueScheduled). This
    // deliberately overrides the wait-input parking above: a person can answer
    // the interaction while the task waits, and the release decides which of
    // pending/wait-input it lands on based on whether the answers arrived.
    if (task.scheduledAt !== undefined) {
      const at = Date.parse(String(task.scheduledAt));
      if (!Number.isFinite(at)) {
        throw new Error(`Invalid scheduledAt "${task.scheduledAt}" — use an ISO 8601 date-time (e.g. 2026-08-08T09:00:00+08:00)`);
      }
      task.scheduledAt = new Date(at).toISOString();
      if (at > Date.now()) task.status = 'scheduled';
    }

    // Flexible periodic cadence. A caller may pass `recurrence` directly, or the
    // legacy `loopIntervalHours`; normalize whichever is present onto `recurrence`
    // (throwing on an invalid spec) and keep loopIntervalHours mirrored so older
    // dashboards/clients still read the interval.
    if (task.recurrence !== undefined) {
      task.recurrence = normalizeRecurrence(task.recurrence);
    } else if (task.loopIntervalHours) {
      task.recurrence = recurrenceFromLegacyHours(task.loopIntervalHours);
    }
    if (task.recurrence === undefined) delete task.recurrence;
    this.syncLegacyLoopField(task);

    // A recurring task is a SCHEDULER, never a runner. It parks on `scheduled` and
    // each due tick spawns a one-shot run-child that becomes the `done` record for
    // that cycle (see releaseDueScheduled / spawnScheduledRun), keeping ONE stable
    // parent identity across the whole series. So force it onto `scheduled` even
    // when its scheduledAt is absent/past (or it carried an interaction): an
    // immediate cadence releases — and spawns its first child — on the next tick.
    // Only the FINAL slot (recurrence exhausted) ever runs the task's own body.
    if (task.recurrence) {
      if (task.scheduledAt === undefined) task.scheduledAt = new Date().toISOString();
      task.status = 'scheduled';
    }

    this.writeTaskFile(`${id}.json`, task);

    this.eventBus.emitTaskCreated(task);
    return task;
  }

  /**
   * Release due SCHEDULED tasks into normal scheduling — the launch check the
   * dispatcher runs every tick. A task parked on `scheduled` whose scheduledAt
   * has arrived flips to `pending` (entering the dispatch pool that same tick),
   * or to `wait-input` when it still carries an unanswered interaction packet so
   * a person's answers are collected before it runs. A missing/garbled
   * scheduledAt on a scheduled task releases immediately (fail open) rather than
   * stranding the task forever. Returns the released tasks for logging.
   */
  public releaseDueScheduled(now: number = Date.now()): Task[] {
    const released: Task[] = [];
    // Flood guard state (see schedulerGuard): which schedulers still have a run in
    // flight, and how deep the runnable backlog is. Built from ONE listTasks pass
    // (mtime-cached) and kept current as this tick spawns children.
    const guard = this.schedulerGuardConfig();
    const all = this.listTasks();
    const inFlight = new Map<string, Task>();   // scheduler id → its outstanding run-child
    let backlog = 0;                             // pending tasks waiting for an agent
    for (const t of all) {
      if (t.status === 'pending') backlog++;
      const pid = t.context?.scheduledParentId;
      if (pid && OUTSTANDING_RUN_STATUSES.has(t.status) && !inFlight.has(pid)) inFlight.set(pid, t);
    }
    for (const task of all.filter(t => t.status === 'scheduled')) {
      const at = Date.parse(String(task.scheduledAt ?? ''));
      if (Number.isFinite(at) && at > now) continue;   // not due yet

      // A recurring task never runs its own body — when due it spawns a one-shot
      // run-child (the `done` record for this cycle, linked back to this stable
      // parent) and RE-ARMS itself to the next slot, staying `scheduled`. The only
      // exception is the FINAL slot: when the cadence has no future run left
      // (interval exhausted / `until` cutoff reached), there is nothing to re-arm
      // to, so the task falls through and runs itself — turning into a `done` task
      // directly, exactly like a plain one-shot scheduled task.
      const recurrence = task.recurrence ? normalizeRecurrence(task.recurrence)
        : recurrenceFromLegacyHours(task.loopIntervalHours);
      if (recurrence) {
        const anchor = task.scheduledAt ? new Date(task.scheduledAt) : new Date(now);
        const next = nextRunAt(recurrence, anchor, new Date(now));
        if (next) {
          // FLOOD GUARD 1 — coalesce. When agents are saturated or rate-limited,
          // the previous cycle's run-child can still be queued when the next slot
          // fires. Spawning another just stacks identical pending copies that all
          // run later, back to back, on the same scarce agents. While a run is
          // still in flight it stands in for this slot: skip the spawn and re-arm
          // to the next slot. Opt out per task with context.allowOverlappingRuns.
          const outstanding = inFlight.get(task.id);
          if (guard.coalesce && outstanding && task.context?.allowOverlappingRuns !== true) {
            task.context = {
              ...(task.context || {}),
              skippedRuns: (Number(task.context?.skippedRuns) || 0) + 1,
              lastSkippedAt: new Date(now).toISOString(),
              lastSkipReason: `previous run ${outstanding.id} still ${outstanding.status}`,
            };
            task.scheduledAt = next.toISOString();
            this.saveTask(task, { notify: 'always' });   // emits taskUpdated
            console.warn(`Store: recurring task ${task.id} skipped this slot: its previous run ${outstanding.id} is still ${outstanding.status}. Next slot is ${task.scheduledAt}. Task: ${task.title}`);
            continue;
          }
          // FLOOD GUARD 2 — backlog pressure. When the runnable queue is already
          // deep (agents can't keep up), HOLD the scheduler due instead of adding
          // to the pile: it stays `scheduled` with its past scheduledAt and is
          // re-checked every tick, spawning ONE run as soon as the backlog drains
          // (nextRunAt then skips any slots missed meanwhile, so no catch-up burst).
          if (guard.maxBacklog > 0 && backlog >= guard.maxBacklog) {
            if (task.context?.heldForBacklog !== true) {
              task.context = { ...(task.context || {}), heldForBacklog: true, heldSince: new Date(now).toISOString() };
              this.saveTask(task);
              console.warn(`Store: recurring task ${task.id} is due but on hold: ${backlog} tasks are already pending (limit ${guard.maxBacklog}). It will start once the queue drains. Task: ${task.title}`);
            }
            continue;
          }
          if (task.context?.heldForBacklog) {
            const { heldForBacklog: _h, heldSince: _s, ...rest } = task.context;
            task.context = rest;
          }
          const child = this.spawnScheduledRun(task);
          inFlight.set(task.id, child);
          backlog++;
          task.scheduledAt = next.toISOString();
          this.saveTask(task, { notify: 'always' });   // emits taskUpdated
          released.push(child);                   // the child is what entered the pool
          continue;
        }
        // no future run → fall through and run the parent itself (done directly)
      }

      const awaiting = task.interaction && Array.isArray(task.interaction.fields)
        && task.interaction.fields.length > 0 && task.interaction.status !== 'submitted';
      task.status = awaiting ? 'wait-input' : 'pending';
      // A `manual`-tagged task is skipped by the dispatcher forever (planFor
      // returns 'skip'). Combined with a scheduledAt that's now due, it releases
      // into `pending` and then silently rots there — never dispatched, never
      // visible as stuck. That contradiction (schedule = "run it automatically"
      // vs manual = "never auto-run") is almost always a mistake at task
      // creation; warn loudly so the stall is diagnosable instead of invisible.
      if (task.tags?.includes('manual') && !awaiting) {
        console.warn(`Store: released scheduled task ${task.id} is tagged \`manual\` — the dispatcher will NOT auto-run it; it will sit in \`pending\`. Remove the manual tag to let it dispatch, or trigger it by hand. — ${task.title}`);
      }
      this.saveTask(task, { notify: 'always' });   // emits taskUpdated
      released.push(task);
    }
    return released;
  }

  /** Resolved `orchestration.scheduler` flood-guard settings (see SchedulerConfig). */
  private schedulerGuardConfig(): { coalesce: boolean; maxBacklog: number } {
    const c = this.config.orchestration?.scheduler || {};
    const max = Number(c.maxPendingBacklog);
    return {
      coalesce: c.coalesceRuns !== false,
      maxBacklog: Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_MAX_PENDING_BACKLOG,
    };
  }

  /**
   * Collapse DUPLICATE queued runs of the same recurring scheduler, which pile up
   * when cycles fire faster than the agents drain them (before the coalesce
   * guard existed, or via a manual "Run now"/re-run). Per scheduler, only the
   * `pending` copies that are NOT running are touched: when a sibling is
   * already in flight (claimed / in-progress / wait-input / deferred) every
   * pending copy is redundant; otherwise the NEWEST pending copy is kept (the
   * freshest cycle; date-sensitive briefs want "today"). The rest are closed
   * `done` with a `SUPERSEDED:` result, which isClosedWithoutRunning badges as
   * closed-unrun. Tasks with context.allowOverlappingRuns are left alone.
   * Returns the closed tasks.
   */
  public collapseDuplicateScheduledRuns(): Task[] {
    if (!this.schedulerGuardConfig().coalesce) return [];
    const groups = new Map<string, Task[]>();
    for (const t of this.listTasks()) {
      const pid = t.context?.scheduledParentId;
      if (!pid || !OUTSTANDING_RUN_STATUSES.has(t.status) || t.context?.allowOverlappingRuns === true) continue;
      (groups.get(pid) || groups.set(pid, []).get(pid)!).push(t);
    }
    const closed: Task[] = [];
    for (const [pid, runs] of groups) {
      if (runs.length < 2) continue;
      const queued = runs.filter(t => t.status === 'pending' && !t.context?.dispatched);
      const active = runs.filter(t => !queued.includes(t));
      // listTasks is newest-first, so queued[0] is the newest pending copy.
      const keeper = active[0] || queued[0];
      for (const dup of queued) {
        if (dup === keeper) continue;
        dup.status = 'done';
        dup.completedAt = new Date().toISOString();
        dup.result = `SUPERSEDED: duplicate queued run of recurring task ${pid}. Run ${keeper.id} (${keeper.status}) covers this cycle. Closed without running so the backlog doesn't flood the agents.`;
        dup.context = { ...(dup.context || {}), supersededBy: keeper.id };
        // Written directly (like completeTask): taskCompleted is the one event for a finish.
        this.writeTaskFile(this.resolveTaskFile(dup.id) || `${dup.id}.json`, dup);
        this.eventBus.emitTaskCompleted(dup);
        closed.push(dup);
      }
    }
    return closed;
  }

  /**
   * True when a run-child of a recurring scheduler is stale: a NEWER run of the
   * same scheduler exists (in flight or finished). Re-running the old cycle
   * would duplicate work the newer cycle already covers.
   */
  public isSupersededScheduledRun(task: Task): boolean {
    const pid = task.context?.scheduledParentId;
    if (!pid || task.context?.allowOverlappingRuns === true) return false;
    const mine = Date.parse(task.createdAt);
    return this.listTasks().some(t => t.id !== task.id && t.context?.scheduledParentId === pid
      && Date.parse(t.createdAt) > mine);
  }

  /**
   * Run a SCHEDULED task NOW instead of waiting for its `scheduledAt`. This is
   * the manual counterpart to releaseDueScheduled: a person hits "Run now" on a
   * scheduled card and the task is released this instant. It flips `scheduled` →
   * `pending` (so the dispatcher claims it next tick), or → `wait-input` when it
   * still carries an unanswered interaction packet (its answers must land in
   * context.humanInput before it runs — same gate the timed release honours).
   * The `scheduledAt` is cleared so the task reads as an ordinary "now" task and
   * won't be re-parked by any later launch check. Returns null when the task is
   * absent or not in `scheduled` state (nothing to release).
   */
  public runScheduledNow(taskId: string): Task | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (task.status !== 'scheduled') return null;   // only a parked task can be released

    // A recurring task doesn't run its own body — "run now" spawns an extra
    // one-shot run-child immediately (the `done` record for this ad-hoc run,
    // linked back to the parent) while leaving the regular cadence untouched, so
    // the next scheduled iteration still fires on its own time.
    const recurrence = task.recurrence ? normalizeRecurrence(task.recurrence)
      : recurrenceFromLegacyHours(task.loopIntervalHours);
    if (recurrence) return this.spawnScheduledRun(task);

    const awaiting = task.interaction && Array.isArray(task.interaction.fields)
      && task.interaction.fields.length > 0 && task.interaction.status !== 'submitted';
    task.status = awaiting ? 'wait-input' : 'pending';
    delete task.scheduledAt;   // it's "now" — drop the future time so nothing re-parks it
    // Mirror releaseDueScheduled's contradiction warning: a `manual`-tagged task
    // won't be auto-dispatched even once pending, so the button appears to do
    // nothing. Surface it so the no-op is diagnosable rather than silent.
    if (task.tags?.includes('manual') && !awaiting) {
      console.warn(`Store: run-now released task ${task.id} is tagged \`manual\` — the dispatcher will NOT auto-run it; it will sit in \`pending\`. Remove the manual tag to let it dispatch, or trigger it by hand. — ${task.title}`);
    }
    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  public claimTask(params: { taskId: string; workerId: string; internal?: boolean }): Task | null {
    const task = this.getTask(params.taskId);
    if (!task) return null;
    // Human-in-the-loop hold: a task with an unanswered interaction packet is not
    // claimable by anyone (dispatcher or a remote client polling directly) until a
    // person submits the questions/checklist from the Inbox card. Otherwise the
    // executor would run before the human input lands in context.humanInput.
    if (task.interaction && Array.isArray(task.interaction.fields)
        && task.interaction.fields.length > 0 && task.interaction.status !== 'submitted') {
      return null;
    }
    // A LOCAL-agent task is the dispatcher's to run (it spawns the CLI directly and
    // injects the roster persona). External clients must not claim it — otherwise a
    // client that registered a local agent races the dispatcher and runs the task
    // WITHOUT the persona/ran-labels. Similarly, a task pinned to an unregistered,
    // disabled, or different remote agent must NEVER be claimed by another external
    // client. Only internal (dispatcher) claims bypass this check.
    if (!params.internal) {
      const rawAgentId = typeof task.context?.agent === 'string' ? task.context.agent.trim() : '';
      if (rawAgentId) {
        const canon = canonicalAgentId(this.config, rawAgentId);
        const agent = this.config.orchestration.agents?.[canon];
        if (!agent || agent.disabled || agent.location === 'local') return null;
        const worker = this.getActiveWorkers().find(w => w.id === params.workerId);
        if (worker && Array.isArray(worker.capabilities) && worker.capabilities.length > 0) {
          const serves = worker.capabilities.some(cap => {
            const capCanon = canonicalAgentId(this.config, cap);
            return cap === rawAgentId || cap === canon || capCanon === canon || (agent.clientId && cap === agent.clientId);
          });
          if (!serves) return null;
        }
      }
    }
    // Atomic compare-and-set: only a pending task can be claimed. The server is
    // single-process, so claimTask runs to completion without interleaving —
    // this makes concurrent claims (many remote clients on one agent) safe:
    // the first wins, the rest get null. Re-claim by the same agent is allowed.
    if (task.status !== 'pending' && task.claimedBy !== params.workerId) return null;

    task.status = 'in-progress';
    task.claimedAt = new Date().toISOString();
    task.claimedBy = params.workerId;
    
    const taskFile = this.resolveTaskFile(task.id) || `${task.id}.json`;
    this.writeTaskFile(taskFile, task);

    this.eventBus.emitTaskClaimed(task, params.workerId);
    return task;
  }

  /** Register the Dispatcher's completion guard (see {@link CompletionGuard}). */
  public setCompletionGuard(fn: CompletionGuard): void { this.completionGuard = fn; }


  public async completeTask(params: { taskId: string; result?: string; internal?: boolean }): Promise<Task | null> {
    const task = this.getTask(params.taskId);
    if (!task) return null;

    // External completions (a remote agent reporting its result) pass through the
    // guard: a soft failure reported as a result — a rate-limit / "you've hit your
    // session limit" notice, a refusal, or an empty answer — is rejected and
    // handed to the next fallback agent instead of being marked done. The
    // dispatcher's own completions are already verified, so they pass internal:true.
    let result = params.result;
    if (!params.internal && this.completionGuard && task.status !== 'done') {
      const decision = await this.completionGuard(task, params.result);
      if (decision.action === 'handover') return this.getTask(params.taskId);
      if (decision.action === 'wait-input') {
        return this.parkForInput({ taskId: task.id, questions: decision.questions || [], result: params.result });
      }
      if (decision.action === 'defer-background') {
        return this.deferForBackground({ taskId: task.id, note: decision.note, result: params.result, pollMs: decision.pollMs });
      }
      if (decision.result !== undefined) result = decision.result;
      if (decision.context) task.context = { ...(task.context || {}), ...decision.context };
    }

    task.status = 'done';
    task.completedAt = new Date().toISOString();
    if (result) task.result = result;
    // Flag a chain-exhausted failure (every fallback agent failed verification) so
    // the UI groups it into the red "failed" category with a confirm-gated re-run,
    // rather than listing it as a green success. Covers BOTH completion paths — the
    // dispatcher's own internal completion and a remote agent's guarded completion
    // — because both finalise here with the same "FAILED after N attempt(s)…" text.
    task.failed = (typeof result === 'string' && /^FAILED after \d+ attempt/i.test(result.trim())) || undefined;

    // Classify WHY it failed: a chain-exhausted failure whose agents all died on a
    // rate limit / quota / overload is flagged `context.rateLimited` + the window's
    // reset time, so the dashboard can offer an auto-re-run-on-reset toggle and the
    // dispatcher can honour it (see classifyRateLimit / Dispatcher.autoRerunRateLimited).
    if (task.failed) this.classifyRateLimit(task);

    // P2-3 decision trail: RULING lines + orchestrator auto-answers → rulings.tsv.
    // The watermark keeps a re-run from re-logging auto-answers already written.
    if (appendRulings(this.config.paths.decisions, task) > 0) {
      task.context = { ...(task.context || {}), rulingsLoggedAt: task.completedAt };
    }

    const taskFile = this.resolveTaskFile(task.id) || `${task.id}.json`;
    this.writeTaskFile(taskFile, task);

    this.eventBus.emitTaskCompleted(task);

    // NOTE: completion no longer spawns the next iteration. A recurring task is now
    // a persistent SCHEDULER (see createTask + releaseDueScheduled): it stays on the
    // `scheduled` status and spawns a one-shot run-child every cycle, so the thing
    // that finishes HERE is either that run-child (which links back to its parent
    // scheduler and just becomes `done`) or a plain one-shot task. Either way this
    // run's own artifacts/result stay on its own card — nothing further to schedule.
    return task;
  }

  /**
   * Spawn a one-shot RUN-CHILD from a recurring parent (its scheduler). The child
   * inherits the parent's brief, routing, agent pin, tags and interaction, but NOT
   * its recurrence or schedule — it enters the pending pool immediately, runs once,
   * and becomes the `done` record for this cycle (carrying that run's own inputs and
   * results on its own card). It links back to the parent via
   * `context.scheduledParentId` so a finished run points at the scheduled task that
   * produced it. Per-run bookkeeping from the parent's context is stripped so it
   * cannot bleed into the child.
   */
  private spawnScheduledRun(parent: Task): Task {
    const ctx = { ...(parent.context || {}) };
    delete ctx.failedAgents;
    const pin = ctx.agentAuto ? undefined : ctx.agent;
    if (pin) ctx.agent = pin; else delete ctx.agent;
    delete ctx.agentAuto;
    delete ctx.claimCount; delete ctx.lastClaimAt; delete ctx.failedCount;
    delete ctx.remoteWaitSince;
    delete ctx.ranPersona; delete ctx.ranDivision; delete ctx.ranAgent; delete ctx.isRoster; delete ctx.liveAgent; delete ctx.liveThinking;
    delete ctx.specVerdict; delete ctx.specFindings;
    delete ctx.dispatched; delete ctx.inputFiles;
    delete ctx.humanInput; delete ctx.awaitingInput; delete ctx.inputQuestions;
    delete ctx.attempts; delete ctx.continuedFrom; delete ctx.continuedInto;
    delete ctx.periodicPrevId; delete ctx.periodicNextId;
    ctx.scheduledParentId = parent.id;   // a finished run links back to its scheduler

    return this.createTask({
      title: parent.title,
      description: parent.description,
      from: parent.from,
      to: parent.to,
      priority: parent.priority,
      skill: parent.skill,
      context: ctx,
      tags: parent.tags,
      interaction: parent.interaction,
      // no recurrence, no scheduledAt → a one-shot that runs now (pending)
    }, { copyInputsFrom: parent.id });
  }

  /**
   * When an agent is COOLING DOWN on a rate limit — its usage meter reports a window
   * that is fully used (≥ 100%, or 0% remaining) and resets in the future — return
   * that reset time (the latest such window, since the agent is unusable until all
   * exhausted windows reset). Undefined when the agent has room or isn't metered.
   */
  public agentCooldownUntil(agentId: string): string | undefined {
    const now = Date.now();
    let until = 0;
    const u = this.agentUsage.get(agentId);
    const applicable = this.matchingUsageWindows(agentId, u);
    // If the live usage meter reports applicable windows for this agent and ALL of
    // them have remaining quota below the near-exhausted threshold (< 80% used),
    // any earlier observed rate-limit hold is stale and must not block dispatch.
    if (applicable.length > 0 && !this.hasNearExhaustedWindow(applicable)) {
      this.agentRateLimitedUntil.delete(agentId);
    }
    // An OBSERVED rate-limit failure counts too: meters poll on an interval and
    // often still read < 100% when the agent is already refusing work.
    const seen = this.agentRateLimitedUntil.get(agentId);
    if (seen !== undefined) {
      if (seen > now) until = seen; else this.agentRateLimitedUntil.delete(agentId);
    }
    for (const w of applicable) {
      const used = this.windowUsedPct(w);
      const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (used >= 100 && Number.isFinite(at) && at > now) until = Math.max(until, at);
    }
    return until ? new Date(until).toISOString() : undefined;
  }

  /** Agents seen failing on a rate limit → epoch ms the cooldown ends (in-memory). */
  private agentRateLimitedUntil = new Map<string, number>();

  /**
   * Record that `agentId` just failed a run on a rate limit / quota / overload, so
   * agentCooldownUntil reports it cooling even before its meter catches up. The
   * cooldown lasts until that agent's nearly-exhausted (≥ 80%) usage window resets;
   * with no such window (unmetered agent, or a transient overload) it is a short
   * fixed hold. Cleared early by clearAgentRateLimited when the agent next succeeds.
   */
  public noteAgentRateLimited(agentId: string, fallbackMs = 15 * 60_000): string {
    const applicable = this.matchingUsageWindows(agentId);
    const now = Date.now();
    let reset = 0;
    for (const w of applicable) {
      const used = this.windowUsedPct(w);
      const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (used >= 80 && Number.isFinite(at) && at > now) reset = reset ? Math.min(reset, at) : at;
    }
    const until = reset || now + fallbackMs;
    this.agentRateLimitedUntil.set(agentId, until);
    return new Date(until).toISOString();
  }

  /** Forget an observed rate-limit cooldown (the agent just completed a run fine). */
  public clearAgentRateLimited(agentId: string): void {
    this.agentRateLimitedUntil.delete(agentId);
  }

  /**
   * MANUALLY move a task that has not started yet (`pending` or `scheduled`) onto
   * another agent — e.g. one held because its agent is cooling down on a rate
   * limit. '' clears the pin so the role's agent chain routes it from the top; '<id>'
   * pins that known agent. Resets the chain bookkeeping (attempts, the
   * dispatcher-published remote pin + its grace clock, the stale pending reason)
   * so the next tick plans it afresh. Returns null when the task is gone or has
   * already been claimed / finished (use rerunTask for a failed task).
   */
  public reassignTask(taskId: string, agent: string, opts?: { rateLimitReassignment?: RateLimitReassignmentRecord }): Task | null {
    const task = this.getTask(taskId);
    if (!task || (task.status !== 'pending' && task.status !== 'scheduled')) return null;
    const targetAgent = this.resolveAgentOverride(agent, undefined);
    const ctx: Record<string, any> = { ...(task.context || {}) };
    // Automatic move off a rate-limited agent (Dispatcher.reassignRateLimitedPending):
    // append its provenance so the card, audits and the hop bound can see every move.
    if (opts?.rateLimitReassignment) {
      const prior = Array.isArray(ctx.rateLimitReassignments) ? ctx.rateLimitReassignments : [];
      ctx.rateLimitReassignments = [...prior, opts.rateLimitReassignment];
    }
    delete ctx.agentAuto;
    if (targetAgent) ctx.agent = targetAgent; else delete ctx.agent;
    ctx.attempts = 0;
    ctx.dispatched = false;
    delete ctx.remoteWaitSince;
    delete ctx.pendingReason;
    delete ctx.pendingReasonAt;
    delete ctx.rateLimited;
    delete ctx.rateLimitResetsAt;
    delete ctx.autoRerunOnReset;
    delete task.claimedBy;
    delete task.claimedAt;
    task.context = ctx;
    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  /**
   * Re-queue a FAILED (chain-exhausted) or rejected task for another run. Resets
   * it to `pending` from the TOP of its chain: clears the failed flag, the prior
   * result/claim/completion, and the scheduling bookkeeping (attempts / dispatched /
   * failedAgents / dispatcher-published agent pin), while preserving the brief, the
   * agent / division / user agent pin, and any attached input files. The UI gates
   * this behind an explicit confirmation. Returns null if the task is gone or is
   * not in a re-runnable (finished-failed) state.
   */
  public rerunTask(taskId: string, agentOverride?: string, opts?: { scheduledAt?: string; auto?: boolean }): Task | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (!isFailedTask(task)) return null;

    const ctx: Record<string, any> = { ...(task.context || {}) };
    delete ctx.failedAgents;
    // Rate-limit auto re-run bookkeeping: the dispatcher's own re-run spends one
    // unit of the per-task budget; a person's manual re-run starts it afresh.
    if (opts?.auto) ctx.autoRerunCount = (Number(ctx.autoRerunCount) || 0) + 1;
    else delete ctx.autoRerunCount;
    // Which agent claims the re-run. Default preserves a deliberate USER pin
    // (context.agent set WITHOUT agentAuto) and drops a dispatcher-published
    // chain pin (agentAuto, transient). The caller may override that default:
    // '' clears the pin (route via chain), '<id>' pins that known agent.
    const existingPin = ctx.agentAuto ? undefined
      : (typeof ctx.agent === 'string' ? ctx.agent : undefined);
    const targetAgent = this.resolveAgentOverride(agentOverride, existingPin);
    delete ctx.agentAuto;
    if (targetAgent) ctx.agent = targetAgent; else delete ctx.agent;
    ctx.attempts = 0;
    ctx.dispatched = false;
    delete ctx.remoteWaitSince;
    delete ctx.ranPersona; delete ctx.ranDivision; delete ctx.ranAgent; delete ctx.isRoster; delete ctx.liveAgent; delete ctx.liveThinking;
    delete ctx.specVerdict; delete ctx.specFindings;
    // The previous run's outcome flags must not outlive it: a re-run that later
    // completes without a STATUS footer would otherwise still read as BLOCKED /
    // DONE_WITH_CONCERNS (core/attention.ts derives state from these).
    for (const k of ['resultStatus', 'qualityFlag', 'concerns', 'deliveryGaps', 'unaccountedFailedDeps', 'blockedReason', 'hasEvidence', 'backgroundWait']) delete ctx[k];

    task.context = ctx;
    task.status = 'pending';
    if (opts?.scheduledAt !== undefined) {
      const at = Date.parse(String(opts.scheduledAt));
      if (!Number.isFinite(at)) {
        throw new Error(`Invalid scheduledAt "${opts.scheduledAt}" — use an ISO 8601 date-time (e.g. 2026-08-08T09:00:00+08:00)`);
      }
      task.scheduledAt = new Date(at).toISOString();
      if (at > Date.now()) task.status = 'scheduled';
    } else {
      delete task.scheduledAt;
    }
    delete task.failed;
    delete task.result;
    delete task.claimedAt;
    delete task.claimedBy;
    delete task.completedAt;
    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  /**
   * EDIT a task's parameters in place — the counterpart to the New-task composer,
   * but with the existing task's fields loaded and saved back. Only a task that is
   * NEITHER running NOR pending is editable: a `pending`/`claimed`/`in-progress`
   * task is (or is about to be) executing, so mutating its brief mid-flight would
   * race the dispatcher. Editable states are therefore `scheduled`, `wait-input`,
   * `done`, `rejected`, and chain-exhausted `failed`.
   *
   * Every field in `patch` is optional; only provided keys are touched. Scheduling
   * follows the same rules as {@link createTask}: a FUTURE `scheduledAt` parks the
   * task on `scheduled`; an empty/past one releases it into the pending pool (or
   * `wait-input` when it still carries unanswered questions). Re-arming a FINISHED
   * task (giving a done/rejected/failed task a fresh run time, or a past time to
   * "run now") clears its previous result/claim/completion and resets the chain
   * bookkeeping so it re-dispatches cleanly from the top — matching the "edit it
   * like a new task and save" intent. Returns null when the task is gone; throws
   * when it is running/pending or the patch is invalid.
   */
  public updateTask(taskId: string, patch: {
    title?: string;
    description?: string;
    priority?: Task['priority'];
    tags?: string[];
    persona?: string | null;
    division?: string | null;
    agent?: string | null;
    /** Thinking level for the run; '' or null falls back to the agent's or the default. */
    thinking?: string | null;
    scheduledAt?: string | null;
    loopIntervalHours?: number | null;
    /** Acceptance criteria update (PS-1). */
    acceptance?: string[] | null;
    /** A flexible recurrence spec (see core/recurrence.ts), or null/'none' to
     *  clear the cadence. Takes precedence over `loopIntervalHours` when both are
     *  supplied. Invalid specs throw. */
    recurrence?: TaskRecurrence | { type?: string } | null;
    /** Workspace scoping update (null or '' detaches from workspace). */
    workspaceId?: string | null;
  }): Task | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (task.status === 'pending' || task.status === 'in-progress' || task.status === 'claimed') {
      throw new Error(`Task is ${task.status} — only tasks that are not running or pending can be edited`);
    }

    if (typeof patch.title === 'string') {
      if (!patch.title.trim()) throw new Error('title cannot be empty');
      task.title = patch.title;
    }
    if (typeof patch.description === 'string') task.description = patch.description;
    if (patch.priority && ['low', 'normal', 'high', 'urgent'].includes(patch.priority)) {
      task.priority = patch.priority;
    }
    if (Array.isArray(patch.tags)) task.tags = patch.tags;

    // Routing context — agent / division / agent pin. An empty string clears the
    // key (back to Auto), a non-empty value sets it, undefined leaves it as-is.
    const ctx: Record<string, any> = { ...(task.context || {}) };
    const setCtx = (key: string, val: string | null | undefined) => {
      if (val === undefined) return;
      if (val === null || val === '') delete ctx[key]; else ctx[key] = val;
    };
    setCtx('persona', patch.persona);
    if (patch.thinking !== undefined) setCtx('thinking', patch.thinking === null || patch.thinking === '' ? null : (normalizeThinking(patch.thinking) ?? null));
    setCtx('division', patch.division);
    if (patch.agent !== undefined) {
      // A pinned agent must exist in the registry (mirrors resolveAgentOverride),
      // else the task would target an agent that can never claim it.
      if (patch.agent && patch.agent.trim()) {
        const agents = this.config.orchestration?.agents || {};
        const agent = canonicalAgentId(this.config, patch.agent);
        if (!agents[agent]) throw new Error(`Unknown agent "${patch.agent}" — not in the registry`);
        ctx.agent = agent;
        delete ctx.agentAuto;   // an explicit edit is a USER pin, not a dispatcher-published one
      } else {
        delete ctx.agent;
        delete ctx.agentAuto;
      }
    }
    if (patch.acceptance !== undefined) {
      if (patch.acceptance === null || (Array.isArray(patch.acceptance) && patch.acceptance.length === 0)) {
        delete ctx.acceptance;
        delete ctx.acceptanceSource;
      } else if (Array.isArray(patch.acceptance)) {
        ctx.acceptance = patch.acceptance.map(s => String(s || '').trim()).filter(Boolean);
        ctx.acceptanceSource = 'human';
      }
    }
    if (patch.workspaceId !== undefined) {
      if (patch.workspaceId === null || patch.workspaceId === '') {
        delete task.workspaceId;
        delete ctx.workspaceId;
        delete ctx.workspaceName;
        delete ctx.workspacePath;
      } else {
        const wsId = String(patch.workspaceId).trim();
        task.workspaceId = wsId;
        ctx.workspaceId = wsId;
      }
    }
    task.context = ctx;

    // Cadence. A `recurrence` patch wins over the legacy hour interval; either
    // key, when present, fully (re)defines the task's periodicity. null / 'none' /
    // a zero interval clears it. loopIntervalHours is kept mirrored via
    // syncLegacyLoopField so old cards keep showing an hour-based loop's value.
    if (patch.recurrence !== undefined) {
      task.recurrence = patch.recurrence == null ? undefined : normalizeRecurrence(patch.recurrence);
      if (task.recurrence === undefined) delete task.recurrence;
      this.syncLegacyLoopField(task);
    } else if (patch.loopIntervalHours !== undefined) {
      task.recurrence = recurrenceFromLegacyHours(
        patch.loopIntervalHours && patch.loopIntervalHours > 0 ? patch.loopIntervalHours : undefined);
      if (task.recurrence === undefined) delete task.recurrence;
      this.syncLegacyLoopField(task);
    }

    // Scheduling. Only touched when the caller included the `scheduledAt` key.
    if (patch.scheduledAt !== undefined) {
      const finished = task.status === 'done' || task.status === 'rejected' || isFailedTask(task);
      // Clear a finished run's completion + chain bookkeeping so a re-armed task
      // dispatches fresh from the top of its chain (shared by both branches below).
      const rearmFinished = () => {
        const c: Record<string, any> = { ...(task.context || {}) };
        c.attempts = 0;
        c.dispatched = false;
        delete c.failedAgents;
        delete c.agentAuto;
        delete c.remoteWaitSince;
        delete c.ranPersona; delete c.ranDivision; delete c.ranAgent; delete c.isRoster; delete c.liveAgent; delete c.liveThinking;
        task.context = c;
        delete task.failed;
        delete task.result;
        delete task.claimedAt;
        delete task.claimedBy;
        delete task.completedAt;
      };
      const awaiting = task.interaction && Array.isArray(task.interaction.fields)
        && task.interaction.fields.length > 0 && task.interaction.status !== 'submitted';

      if (patch.scheduledAt === null || patch.scheduledAt === '') {
        // Cleared: drop the launch time. A parked `scheduled` task releases into the
        // pending pool now (or wait-input if unanswered). A finished task keeps its
        // finished status — clearing the schedule is a metadata edit, not a re-run.
        delete task.scheduledAt;
        if (task.status === 'scheduled') task.status = awaiting ? 'wait-input' : 'pending';
      } else {
        const at = Date.parse(String(patch.scheduledAt));
        if (!Number.isFinite(at)) {
          throw new Error(`Invalid scheduledAt "${patch.scheduledAt}" — use an ISO 8601 date-time (e.g. 2026-08-08T09:00:00+08:00)`);
        }
        task.scheduledAt = new Date(at).toISOString();
        if (finished) rearmFinished();
        if (at > Date.now()) {
          task.status = 'scheduled';
        } else {
          // A past/now time means "run now": release it (finished tasks were just
          // re-armed above, so this re-runs them).
          task.status = awaiting ? 'wait-input' : 'pending';
        }
      }
    }

    // Keep a recurring task a SCHEDULER (mirrors createTask): if an edit left it
    // with a recurrence but sitting in the runnable pool, park it back on
    // `scheduled` so it spawns run-children rather than running its own body. A
    // finished task is untouched unless the scheduledAt edit above already re-armed
    // it into the pool, in which case it too becomes a scheduler again.
    if (task.recurrence && (task.status === 'pending' || task.status === 'wait-input')) {
      if (task.scheduledAt === undefined) task.scheduledAt = new Date().toISOString();
      task.status = 'scheduled';
    }

    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  /** Persistent per-task artifacts dir. */
  private artifactsDir(taskId: string): string {
    return path.join(this.config.paths.artifacts, path.basename(taskId));
  }

  /**
   * Copy a FINISHED task's outputs into a fresh task's inputs dir so a
   * continuation run reads exactly what the prior run produced: its RESULT
   * (written as previous-result.md) plus every OUTPUT ARTIFACT file
   * (artifacts/<prevId>/**, which includes the final OUTPUTS in outputs/). Names collide-suffix like {@link materializeInputs}.
   * Returns the stored input filenames (for context.inputFiles).
   */
  private seedContinuationInputs(newTaskId: string, prev: Task): string[] {
    const dir = this.inputsDir(newTaskId);
    const stored: string[] = [];
    const place = (name: string, write: (dest: string) => void): void => {
      fs.mkdirSync(dir, { recursive: true });
      const original = path.basename(name);
      let out = original, dest = path.join(dir, out);
      for (let n = 1; fs.existsSync(dest); n++) {
        const ext = path.extname(original);
        out = `${path.basename(original, ext)}-${n}${ext}`;
        dest = path.join(dir, out);
      }
      try { write(dest); stored.push(out); } catch { /* ignore */ }
    };

    // 1) The prior result as a readable markdown file the agent can open.
    if (typeof prev.result === 'string' && prev.result.trim()) {
      place('previous-result.md', dest =>
        fs.writeFileSync(dest, `# Result of "${prev.title || prev.id}"\n\n${prev.result}\n`));
    }
    // 2) Every output artifact the prior run produced.
    const artDir = this.artifactsDir(prev.id);
    let artFiles: string[] = [];
    try {
      const scan = (cur: string, base: string) => {
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === '__pycache__') continue;
          const rel = base ? `${base}/${e.name}` : e.name;
          if (e.isDirectory()) scan(path.join(cur, e.name), rel);
          else if (e.isFile()) artFiles.push(rel);
        }
      };
      scan(artDir, '');
    } catch { /* no artifacts */ }
    for (const f of artFiles) {
      place(f, dest => fs.copyFileSync(path.join(artDir, f), dest));
    }
    return stored;
  }

  /**
   * CONTINUE a successfully-finished task: spawn a NEW `pending` task that
   * resumes the work, seeded with the finished run's OUTPUTS as its inputs — the
   * prior result plus every artifact it produced land under inputs/<newId>/ and
   * on context.inputFiles, so the executor picks up exactly where it left off.
   * The continuation is pinned to the same executor that ran the original
   * (agent / division / agent), and records context.continuedFrom = <prevId>.
   *
   * Only a DONE, non-failed task is continuable — a chain-exhausted failure uses
   * {@link rerunTask} instead. Inputs are materialized BEFORE the task is written
   * or emitted (mirrors createTask), so it is never claimable without them.
   * Returns null when the task is gone or not in a continuable state.
   *
   * `opts` carries the extra steer the operator adds in the Continue dialog:
   *   - `prompt`  additional instructions appended to the follow-up's brief, so
   *               the operator can redirect the next run instead of merely
   *               replaying the same task with fresh inputs.
   *   - `inputs`  extra staged uploads (from POST /api/uploads) materialized into
   *               the SAME inputs/<newId>/ dir alongside the seeded outputs and
   *               unioned onto context.inputFiles — reference material for the
   *               continuation, on equal footing with the prior run's outputs.
   */
  public continueTask(
    taskId: string,
    agentOverride?: string,
    opts: { prompt?: string; inputs?: Array<{ token?: string; name?: string }>; scheduledAt?: string } = {}
  ): Task | null {
    const prev = this.getTask(taskId);
    if (!prev) return null;
    const isFailed = prev.failed === true
      || (typeof prev.result === 'string' && /^FAILED\b/i.test(prev.result.trim()));
    if (prev.status !== 'done' || isFailed) return null;

    const id = uuidv4();
    const prevCtx = prev.context || {};
    // Pin to the same executor that ran the original so the follow-up resumes on
    // the same persona/agent, not a fresh routing decision. ranPersona/ranAgent are
    // what actually ran; fall back to the original assignment when unset.
    const ctx: Record<string, any> = { continuedFrom: prev.id };
    const wsId = prev.workspaceId || (typeof prevCtx.workspaceId === 'string' ? prevCtx.workspaceId : undefined);
    const sessId = prev.sessionId || (typeof prevCtx.sessionId === 'string' ? prevCtx.sessionId : undefined);
    if (wsId) ctx.workspaceId = wsId;
    if (typeof prevCtx.workspaceName === 'string') ctx.workspaceName = prevCtx.workspaceName;
    if (typeof prevCtx.workspacePath === 'string') ctx.workspacePath = prevCtx.workspacePath;
    if (sessId) ctx.sessionId = sessId;
    const persona = prevCtx.ranPersona || prevCtx.persona || prevCtx.role;
    const division = prevCtx.ranDivision || prevCtx.division;
    const sameAgent = prevCtx.ranAgent || prevCtx.agent;
    if (persona) ctx.persona = persona;
    if (division) ctx.division = division;
    // Which agent claims the follow-up. The caller may override the same-agent
    // default (see resolveAgentOverride): undefined keeps the original's agent,
    // '' routes via the role's agent chain ("Auto"), '<id>' pins that known agent.
    const targetAgent = this.resolveAgentOverride(agentOverride, sameAgent);
    if (targetAgent) ctx.agent = targetAgent;   // else: no pin → chain routes it

    const title = /^continue\b/i.test(prev.title || '') ? prev.title : `Continue: ${prev.title || 'task'}`;
    // Operator's added steer for THIS continuation — surfaced as its own section
    // so the agent treats it as the current directive over the carried-over brief.
    const extraPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
    const description = [
      prev.description || '',
      '',
      '---',
      `This task CONTINUES a previous run ("${prev.title || prev.id}") that finished successfully.`,
      'Its result and every output file it produced are attached as input files (under inputs/, mirrored on context.inputFiles) — read them first, then carry the work forward from where it left off.',
      ...(extraPrompt ? ['', '## Additional instructions for this continuation', extraPrompt] : [])
    ].join('\n');

    const task: Task = {
      id,
      title,
      description,
      from: prev.from,
      to: prev.to || {},
      priority: prev.priority || 'normal',
      status: 'pending',
      ...(wsId ? { workspaceId: wsId } : {}),
      ...(sessId ? { sessionId: sessId } : {}),
      context: ctx,
      createdAt: new Date().toISOString(),
      ...(prev.skill ? { skill: prev.skill } : {}),
      ...(Array.isArray(prev.tags) ? { tags: [...prev.tags] } : {})
    };

    if (opts?.scheduledAt !== undefined) {
      const at = Date.parse(String(opts.scheduledAt));
      if (!Number.isFinite(at)) {
        throw new Error(`Invalid scheduledAt "${opts.scheduledAt}" — use an ISO 8601 date-time (e.g. 2026-08-08T09:00:00+08:00)`);
      }
      task.scheduledAt = new Date(at).toISOString();
      if (at > Date.now()) task.status = 'scheduled';
    }

    // Seed inputs from the prior run's outputs BEFORE the task is visible/pending,
    // then fold in any extra files the operator attached in the Continue dialog.
    // Both land in inputs/<newId>/ and collide-suffix independently; the union
    // keeps context.inputFiles a faithful listing of that dir.
    const seeded = this.seedContinuationInputs(id, prev);
    const extra = Array.isArray(opts.inputs) && opts.inputs.length
      ? this.materializeInputs(id, opts.inputs) : [];
    const inputFiles = [...new Set([...seeded, ...extra])];
    if (inputFiles.length) ctx.inputFiles = inputFiles;

    this.writeTaskFile(`${id}.json`, task);

    // Durably stamp the ORIGINAL as continued (→ the new task's id) so the
    // dashboard can disable its "Continue" button after a re-render. Without
    // this the button returns enabled on every refresh and a user can spawn
    // unlimited duplicate follow-ups from one done card.
    prev.context = { ...(prev.context || {}), continuedInto: id };
    this.saveTask(prev);

    this.eventBus.emitTaskCreated(task);
    return task;
  }

  /**
   * Resolve a caller-supplied agent choice for a continue/re-run into the agent
   * id to pin (or undefined for "no pin — route via the role's agent chain"):
   *   - `undefined`  → no explicit choice; keep `fallback` (same-agent default)
   *   - `''` (blank) → explicit "Auto"; return undefined so the chain routes it
   *   - `'<id>'`     → pin to exactly that agent; MUST exist in the registry
   * Throws on an unknown agent id so the API surfaces a 400 rather than pinning
   * a task to an agent that can never claim it.
   */
  private resolveAgentOverride(override: string | undefined, fallback: string | undefined): string | undefined {
    if (override === undefined) return fallback;
    const v = canonicalAgentId(this.config, override.trim());
    if (!v) return undefined;
    const agents = this.config.orchestration?.agents || {};
    if (!agents[v]) throw new Error(`Unknown agent "${v}" — not in the registry`);
    return v;
  }

  /**
   * Delete a task and everything filed under it: its inbox JSON, its artifacts
   * dir, and its input files. Emits `taskDeleted` so a running agent is killed.
   */
  public deleteTask(id: string, opts: { reason?: TaskRemovalReason } = {}): { deleted: boolean; artifacts: boolean } {
    const task = this.getTask(id);
    if (!task) return { deleted: false, artifacts: false };
    const reason: TaskRemovalReason = opts.reason || 'deleted';
    // getTask resolves short ids by prefix, so `id` may be an 8-char short id.
    // Everything below keys off the canonical full UUID so a short-id delete
    // can't orphan the task file / artifacts / inputs.
    const fullId = task.id;

    const artDir = path.join(this.config.paths.artifacts, fullId);
    let artifacts = false;
    if (fs.existsSync(artDir)) {
      try { fs.rmSync(artDir, { recursive: true, force: true }); artifacts = true; } catch { /* ignore */ }
    }

    const inDir = path.join(this.config.paths.inputs, fullId);
    if (fs.existsSync(inDir)) {
      try { fs.rmSync(inDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const taskFile = this.resolveTaskFile(fullId) || `${fullId}.json`;
    fs.rmSync(path.join(this.config.paths.inbox, taskFile), { force: true });
    this.taskCache.delete(taskFile);
    // Leave a tombstone so anything still pointing at this id (a project session
    // turn, a deep link) can say "purged on <date>" instead of "not found".
    this.recordTaskTombstone({ id: fullId, title: task.title, status: task.status, reason, at: new Date().toISOString() });
    // Tell the dispatcher: if this task is mid-run, its agent process tree must be
    // killed — deleting the files alone left e.g. a dsh agent hammering the GPU.
    try { this.eventBus?.emitTaskDeleted?.(fullId, task.status, reason); } catch { /* best-effort */ }
    return { deleted: true, artifacts };
  }

  private tombstoneCache: { mtimeMs: number; size: number; list: TaskTombstone[] } | null = null;

  private tombstoneFile(): string | null {
    const dir = this.config.paths?.status;
    return dir ? path.join(dir, 'task-tombstones.jsonl') : null;
  }

  /** Append one removal record (best-effort: a failed write never blocks the delete). */
  public recordTaskTombstone(t: TaskTombstone): void {
    const file = this.tombstoneFile();
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(t) + '\n');
    } catch (e) { console.error('Store: could not record task tombstone:', e); }
  }

  private readTombstones(): TaskTombstone[] {
    const file = this.tombstoneFile();
    if (!file) return [];
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return []; }
    const c = this.tombstoneCache;
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.list;
    const list: TaskTombstone[] = [];
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const t = JSON.parse(line);
          if (t && typeof t.id === 'string' && (t.reason === 'purged' || t.reason === 'deleted' || t.reason === 'session-expired')) list.push(t);
        } catch { /* skip a torn line */ }
      }
    } catch { return []; }
    this.tombstoneCache = { mtimeMs: st.mtimeMs, size: st.size, list };
    return list;
  }

  /**
   * The removal record for a task id that is no longer in the store, or null.
   * Matches a full UUID exactly, and also an 8-char short-id entry (backfilled from
   * old server logs) against a full id. The latest record wins.
   */
  public getTaskTombstone(id: string): TaskTombstone | null {
    if (!id) return null;
    const list = this.readTombstones();
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (t.id === id || (t.id.length >= 8 && id.length > t.id.length && id.startsWith(t.id))
        || (id.length >= 8 && t.id.length > id.length && t.id.startsWith(id))) return t;
    }
    return null;
  }

  /**
   * Bulk-purge finished tasks that are no longer worth keeping. A task is KEPT
   * when any of these hold:
   *   • not finished (pending/claimed/in-progress)
   *   • finished more recently than `olderThanDays`
   *   • it is tagged `keep`/`important`/`pinned` (explicit "this is meaningful")
   *   • it belongs to a goal whose record still exists (`context.goalId`) — the
   *     goal's phases point at these tasks and its Judger minutes live in their
   *     artifacts, so purging them erases a live goal's history. Deleting the
   *     goal (withTasks) is the way to drop them. A task a live goal's record
   *     points at (phases[].taskIds / judgerTaskId / attentionTaskId) is kept too,
   *     even without a goalId stamp.
   *   • a registered purge guard claims it (Workspaces: the task belongs to a
   *     project session that still exists — sessions own their tasks until the
   *     session itself is deleted or expires, see inbox.sessionExpiryDays).
   * NOTE: having artifacts no longer protects a task — an old finished task is
   * purged whether or not it produced files (its artifacts are deleted with it).
   * The dashboard therefore warns before deleting. Pass dryRun to preview
   * exactly what would go.
   */
  public purgeTasks(opts: { olderThanDays?: number; dryRun?: boolean; scheduledRunsOnly?: boolean } = {}): {
    purged: Array<{ id: string; title: string; completedAt?: string }>;
    keptCount: number; dryRun: boolean;
    /** Why tasks were kept: unfinished, recent, tagged, goal, session, … (counts). */
    keptBy: Record<string, number>;
  } {
    const days = opts.olderThanDays ?? 30;
    // scheduledRunsOnly: the auto-purge of spawned recurring runs — only `done`
    // tasks carrying context.scheduledParentId qualify (the recurring parent
    // itself never has that key, so it is never touched).
    const onlyRuns = !!opts.scheduledRunsOnly;
    const cutoff = Date.now() - days * 86400000;
    const keepTags = new Set(['keep', 'important', 'pinned']);
    const purged: Array<{ id: string; title: string; completedAt?: string }> = [];
    let keptCount = 0;
    const goalsDir = this.config.paths.goals;
    const liveGoal = (goalId: unknown): boolean =>
      typeof goalId === 'string' && !!goalsDir && /^[\w-]+$/.test(goalId)
      && fs.existsSync(path.join(goalsDir, `${goalId}.json`));

    const goalTaskIds = this.liveGoalTaskIds();
    const guards = this.purgeGuards.map(build => { try { return build(); } catch { return null; } })
      .filter((g): g is (t: Task) => string | null => typeof g === 'function');
    const keptBy: Record<string, number> = {};
    const keep = (why: string) => { keptCount++; keptBy[why] = (keptBy[why] || 0) + 1; };

    for (const task of this.listTasks({})) {
      const finished = onlyRuns
        ? task.status === 'done' && !!task.context?.scheduledParentId
        : task.status === 'done' || task.status === 'rejected';
      const when = new Date(task.completedAt || task.createdAt).getTime();
      const tagged = (task.tags || []).some(t => keepTags.has(String(t).toLowerCase()));
      // Artifacts no longer keep a task alive — old finished tasks go regardless.
      if (!finished) { keep('unfinished'); continue; }
      if (when >= cutoff) { keep('recent'); continue; }
      if (tagged) { keep('tagged'); continue; }
      if (liveGoal(task.context?.goalId) || goalTaskIds.has(task.id)) { keep('goal'); continue; }
      let guarded: string | null = null;
      for (const g of guards) { try { guarded = g(task); } catch { guarded = null; } if (guarded) break; }
      if (guarded) { keep(guarded); continue; }

      purged.push({ id: task.id, title: task.title, completedAt: task.completedAt });
      if (!opts.dryRun) this.deleteTask(task.id, { reason: 'purged' });
    }
    if (!opts.dryRun && purged.length) {
      console.log(`Store: purged ${purged.length} finished ${onlyRuns ? 'scheduled run' : 'task'}(s) older than ${days}d: ${purged.map(p => p.id.slice(0, 8)).join(' ')}`);
    }
    return { purged, keptCount, dryRun: !!opts.dryRun, keptBy };
  }

  /** Builders of extra purge keep-rules; each purge calls every builder once and
   *  asks the returned predicate per task (a non-empty string = keep, and why). */
  private purgeGuards: Array<() => (task: Task) => string | null> = [];

  /** Register a purge keep-rule (Workspaces keeps the tasks of live sessions). */
  public addPurgeGuard(build: () => (task: Task) => string | null): void {
    this.purgeGuards.push(build);
  }

  /** Task ids the records of existing goals point at (phase tasks, Judger, attention). */
  private liveGoalTaskIds(): Set<string> {
    const ids = new Set<string>();
    const dir = this.config.paths?.goals;
    if (!dir || !fs.existsSync(dir)) return ids;
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return ids; }
    for (const f of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const ph of Array.isArray(rec?.phases) ? rec.phases : []) {
          for (const id of Array.isArray(ph?.taskIds) ? ph.taskIds : []) if (typeof id === 'string') ids.add(id);
          for (const k of ['judgerTaskId', 'attentionTaskId']) if (typeof ph?.[k] === 'string') ids.add(ph[k]);
        }
      } catch { /* unreadable goal file: its goalId stamp still protects its tasks */ }
    }
    return ids;
  }

  /**
   * Auto-purge `done` runs spawned by scheduled (recurring) tasks once they are
   * older than inbox.purgeScheduledRunsAfterDays (default 3; 0 disables), so a
   * daily job doesn't keep piling up task files + artifacts forever. Same keep
   * rules as purgeTasks (keep/important/pinned tags, live goals).
   */
  public purgeScheduledRuns(opts: { dryRun?: boolean } = {}) {
    const raw = Number(this.config.inbox?.purgeScheduledRunsAfterDays ?? DEFAULT_PURGE_SCHEDULED_RUNS_DAYS);
    if (!Number.isFinite(raw) || raw <= 0) return { purged: [], keptCount: 0, keptBy: {}, dryRun: !!opts.dryRun, disabled: true };
    return { ...this.purgeTasks({ olderThanDays: raw, dryRun: opts.dryRun, scheduledRunsOnly: true }), disabled: false };
  }

  // ── Pause / resume (human-controlled hold) ───────────────────────────────
  /** Ids paused in THIS process. A run that was in flight when its task was paused
   *  may still save the task (progress, handover) before its agent dies; any such
   *  write is forced back to `paused` so the pause can't be silently undone. */
  private pausedGuard = new Set<string>();

  /** Statuses a person can pause: anything not finished and not already paused. */
  public static readonly PAUSABLE = new Set(['pending', 'claimed', 'in-progress', 'scheduled', 'wait-input']);

  /**
   * Pause a task: move it to the `paused` queue, out of every scheduling path (the
   * dispatcher only plans `pending`, only releases `scheduled`, remote clients only
   * claim `pending`). The previous status is kept in context.pausedFrom; brief,
   * context, attempts, artifacts and interaction are untouched so resume loses
   * nothing. A RUNNING task's agent is stopped (taskPaused → Dispatcher.cancelTask);
   * its partial artifacts (progress.md) stay for the resumed run to pick up.
   * Returns null when the task is absent or not pausable.
   */
  public pauseTask(taskId: string, opts: { by?: string; reason?: string } = {}): { task: Task; from: string } | null {
    const task = this.getTask(taskId);
    if (!task || !Store.PAUSABLE.has(task.status)) return null;
    const from = task.status;
    task.status = 'paused';
    task.context = {
      ...(task.context || {}),
      pausedFrom: from,
      pausedAt: new Date().toISOString(),
      ...(opts.by ? { pausedBy: opts.by } : {}),
      ...(opts.reason ? { pausedReason: String(opts.reason).slice(0, 500) } : {}),
      pendingReason: 'Paused by a person — it will not run until resumed.',
      pendingReasonAt: new Date().toISOString(),
    };
    this.pausedGuard.add(task.id);
    this.saveTask(task);   // status change → taskUpdated
    this.eventBus.emitTaskPaused?.(task, from);
    console.log(`Store: paused task ${task.id} (was ${from})${opts.by ? ` by ${opts.by}` : ''} — ${task.title}`);
    return { task, from };
  }

  /**
   * Resume a paused task back into execution:
   *   scheduled  → `scheduled` again (a past launch time releases on the next tick;
   *                a recurring scheduler simply re-arms),
   *   wait-input → `wait-input` while its interaction is still unanswered,
   *   anything else (pending / claimed / in-progress) → `pending`, on the SAME
   *                chain rung (context.attempts kept), claim cleared, so the next
   *                tick dispatches it; an interrupted run is flagged so the agent
   *                resumes from its progress ledger instead of redoing work.
   */
  public resumeTask(taskId: string, opts: { by?: string } = {}): Task | null {
    const task = this.getTask(taskId);
    if (!task || task.status !== 'paused') return null;
    const ctx: Record<string, any> = { ...(task.context || {}) };
    const from = String(ctx.pausedFrom || 'pending');
    const awaiting = task.interaction && Array.isArray(task.interaction.fields)
      && task.interaction.fields.length > 0 && task.interaction.status !== 'submitted';
    let next: Task['status'];
    if (from === 'scheduled' && (task.scheduledAt || task.recurrence || task.loopIntervalHours)) next = 'scheduled';
    else if (awaiting) next = 'wait-input';
    else next = 'pending';
    if (from === 'in-progress' || from === 'claimed') ctx.resumedAfterInterrupt = true;
    delete task.claimedBy;   // whoever held it before the pause no longer does
    delete task.claimedAt;
    ctx.dispatched = false;
    ctx.resumedAt = new Date().toISOString();
    if (opts.by) ctx.resumedBy = opts.by;
    for (const k of ['pausedFrom', 'pausedAt', 'pausedBy', 'pausedReason', 'pendingReason', 'pendingReasonAt', 'remoteWaitSince']) delete ctx[k];
    task.context = ctx;
    task.status = next;
    this.pausedGuard.delete(task.id);
    this.saveTask(task);   // status change → taskUpdated
    this.eventBus.emitTaskResumed?.(task);
    console.log(`Store: resumed task ${task.id} → ${next} (was ${from} before the pause) — ${task.title}`);
    return task;
  }

  /**
   * Persist arbitrary task mutations (handover, retries). Every in-place change
   * of `status` emits `taskUpdated` (from → to), so no caller can forget to tell
   * sessions, chat and the dashboard (wait-input parks and dispatcher handovers
   * used to be silent). `notify: 'always'` also emits when only other fields
   * changed (an edit, a reassign, a re-armed recurrence) — once, never twice.
   */
  public saveTask(task: Task, opts: { notify?: 'auto' | 'always' } = {}): void {
    if (this.pausedGuard.has(task.id) && task.status !== 'paused') {
      // A stale in-flight write (the run that was stopped by the pause) — keep it paused.
      // Keep the pause bookkeeping from the paused copy on disk (the stale write
      // carries the pre-pause context, which would lose pausedFrom).
      const onDisk = this.getTask(task.id);
      const keep: Record<string, any> = {};
      for (const k of ['pausedFrom', 'pausedAt', 'pausedBy', 'pausedReason', 'pendingReason', 'pendingReasonAt']) {
        if (onDisk?.context?.[k] !== undefined) keep[k] = onDisk.context[k];
      }
      task.status = 'paused';
      task.context = { ...(task.context || {}), ...keep, dispatched: false };
    }
    const file = this.resolveTaskFile(task.id) || `${task.id}.json`;
    const from = this.readTaskFile(file)?.status;
    this.writeTaskFile(file, task);
    if (from && (opts.notify === 'always' || from !== task.status)) {
      // The write already happened; a failing listener (e.g. a session file that
      // cannot be saved) must not turn a persisted change into a thrown error in
      // dispatcher code that never expected saveTask to fail.
      try { this.eventBus?.emitTaskUpdated?.(task, from); }
      catch (e) { console.error(`Store: a taskUpdated listener failed for task ${task.id}:`, e); }
    }
  }

  /**
   * Atomically persist a task's JSON to `inbox/<file>`. Writes to a unique temp
   * file in the SAME directory, fsyncs it, then renameSync()s it into place — an
   * all-or-nothing swap on POSIX.
   *
   * This closes a silent data-loss window that could make tasks "disappear": the
   * previous write sites did `fs.writeFileSync(dest, …)` directly, which truncates
   * the live task file to zero bytes BEFORE rewriting it. A crash / SIGKILL mid-
   * write — and the server is redeployed/restarted often — left a truncated or
   * empty JSON on disk. `readTaskFile` then swallowed the parse error and returned
   * null, so the task vanished from every listing and the dashboard with no trace.
   * Because `inbox/*.json` is gitignored, such a loss is unrecoverable. A rename is
   * atomic: a reader (this process re-scanning, or an external client) sees either
   * the old complete file or the new complete file, never a half-written one.
   *
   * The temp name is dot-prefixed and ends in `.tmp` so it is invisible to both
   * `listTasks` (readdir → `endsWith('.json')`) and `resolveTaskFile`'s
   * `<id>*.json` glob; a temp leaked by a crash between open and rename is inert
   * and cleaned up by the next write to the same file.
   */
  private writeTaskFile(file: string, task: Task): void {
    const dest = path.join(this.config.paths.inbox, file);
    const tmp = path.join(this.config.paths.inbox, `.${file}.${process.pid}.${Date.now()}.tmp`);
    const json = JSON.stringify(task, null, 2);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    } finally {
      // Two writes inside one mtime tick that happen to produce the same byte
      // size (e.g. a counter going 2 → 3) leave the mtime:size key unchanged, so
      // readTaskFile would keep serving the stale parse. Our own writes must
      // always bust the entry; the key check only guards against external edits.
      this.taskCache.delete(file);
    }
  }

  /**
   * Keep the legacy `loopIntervalHours` field consistent with `recurrence` so
   * older dashboards/clients that only understand the hour interval still show a
   * meaningful value: an hour-based recurrence mirrors its interval onto the
   * legacy field; any other cadence (minutes/daily/weekly/monthly/cron) or no
   * recurrence at all drops it (it can't express those and would mislead).
   */
  private syncLegacyLoopField(task: Task): void {
    if (task.recurrence && task.recurrence.type === 'hours' && task.recurrence.interval) {
      task.loopIntervalHours = task.recurrence.interval;
    } else {
      delete task.loopIntervalHours;
    }
  }

  /**
   * Record a person's answers to a task's interaction (its questions/checklist).
   * Writes each answer onto its field's `value`, flips the packet to `submitted`,
   * and mirrors a clean `{label: value}` map into `context.humanInput` so the
   * answers show up in the executing agent's prompt (buildPrompt dumps context).
   * Returns the updated task, or null if the task has no interaction.
   */
  public submitInteraction(params: {
    taskId: string;
    responses: Record<string, string | boolean>;
    submittedBy?: string;
  }): Task | null {
    const task = this.getTask(params.taskId);
    if (!task || !task.interaction) return null;

    // Accumulate across rounds: an agent that pauses again (parkForInput) gets a
    // FRESH interaction packet, but the answers it already received must not be
    // dropped — otherwise every follow-up loses the earlier context and the agent
    // re-asks the same things, so the task never progresses past wait-input. Seed
    // from any prior humanInput and let this round's answers overwrite by label.
    const prior = (task.context?.humanInput as Record<string, string | boolean>) || {};
    const humanInput: Record<string, string | boolean> = { ...prior };
    for (const field of task.interaction.fields) {
      if (Object.prototype.hasOwnProperty.call(params.responses, field.id)) {
        let val = params.responses[field.id];
        if (field.type === 'checkbox') val = !!val;
        field.value = val;
      }
      // Require required fields to have a non-empty answer.
      if (field.required) {
        const v = field.value;
        const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
        if (empty && field.type !== 'checkbox') {
          throw new Error(`Field "${field.label}" is required`);
        }
      }
      if (field.value !== undefined) humanInput[field.label] = field.value;
    }

    task.interaction.status = 'submitted';
    task.interaction.submittedAt = new Date().toISOString();
    if (params.submittedBy) task.interaction.submittedBy = params.submittedBy;
    task.context = { ...(task.context || {}), humanInput };
    // Release the task into normal scheduling now that the answers are in. Only a
    // task still parked on `wait-input` is promoted — one already claimed/running
    // (e.g. answers edited mid-flight) keeps its live status untouched.
    if (task.status === 'wait-input') task.status = 'pending';

    this.saveTask(task, { notify: 'always' });   // the answers changed even when the status did not
    return task;
  }

  /**
   * Park a task on `wait-input` because its produced result ASKED THE USER a
   * question rather than delivering — so the orchestrator neither marks it done
   * nor hands it to a fallback agent. The questions become an interaction packet
   * the user answers from the Inbox card; submitInteraction() then releases it
   * back to `pending` (re-dispatched with the answers in context.humanInput). The
   * partial output is preserved on task.result so the user sees what was asked.
   */
  public parkForInput(params: { taskId: string; questions: string[]; result?: string }): Task | null {
    const task = this.getTask(params.taskId);
    if (!task) return null;
    const qs = (params.questions || []).map(q => (q || '').trim()).filter(Boolean).slice(0, 8);
    const labels = qs.length ? qs : ['The agent needs more information to proceed. Please provide guidance.'];
    const fields: InteractionField[] = labels.map((label, i) => ({
      id: `q${i + 1}`,
      label,
      type: 'textarea',
      // First question required so the packet can't be submitted empty; the rest optional.
      required: i === 0
    }));
    task.interaction = {
      prompt: 'The assigned agent paused and needs your input before it can finish this task.',
      fields,
      status: 'pending'
    };
    task.status = 'wait-input';
    delete task.claimedAt;
    delete task.claimedBy;
    if (params.result) task.result = params.result;
    // Reset scheduling flags so the resubmitted task re-dispatches cleanly from the
    // top of its chain — the previous run succeeded in producing a question, not a
    // failure, so it must not count against the fallback attempts.
    task.context = {
      ...(task.context || {}),
      dispatched: false,
      attempts: 0,
      remoteWaitSince: undefined,
      awaitingInput: true,
      inputQuestions: qs,
      // A new question round: attention keys its seen marks on it, so the same
      // questions asked again later read as unread on the dashboard. (Chat keeps
      // keying on the question text plus its own re-arm, see chat/service.ts.)
      awaitingInputAt: new Date().toISOString()
    };
    this.saveTask(task, { notify: 'always' });   // taskUpdated: sessions/chat/dashboard learn of the question now
    return task;
  }

  /**
   * DEFER a task whose agent is still waiting on long background work it launched
   * (a background shell, a spawned sub-agent, a CI/deploy/render job). Instead of
   * marking it `done` and closing the session, re-arm it on `scheduled` a short
   * while out so a later run checks whether the background job finished and only
   * then delivers. The partial output is preserved on task.result + carried into
   * context.backgroundWait so the next run's prompt knows what it was waiting on.
   * A bounded deferral count (context.backgroundWait.count) prevents an infinite
   * loop when a background job never finishes — the caller enforces the cap.
   */
  public deferForBackground(params: { taskId: string; note?: string; result?: string; pollMs?: number }): Task | null {
    const task = this.getTask(params.taskId);
    if (!task) return null;
    const pollMs = Number.isFinite(params.pollMs) && (params.pollMs as number) > 0 ? (params.pollMs as number) : 120000;
    const prev = (task.context?.backgroundWait as { count?: number } | undefined) || {};
    const count = (Number(prev.count) || 0) + 1;
    task.status = 'scheduled';
    task.scheduledAt = new Date(Date.now() + pollMs).toISOString();
    delete task.claimedAt;
    delete task.claimedBy;
    if (params.result) task.result = params.result;
    // Reset scheduling flags so the re-armed task re-dispatches cleanly from the
    // top of its chain — the previous run produced a wait, not a failure, so it
    // must not count against the fallback attempts.
    task.context = {
      ...(task.context || {}),
      dispatched: false,
      attempts: 0,
      remoteWaitSince: undefined,
      backgroundWait: { count, note: params.note || prev['note' as keyof typeof prev] || undefined, at: new Date().toISOString() }
    };
    this.saveTask(task, { notify: 'always' });   // emits taskUpdated
    return task;
  }

  // ── Parsed-task read-through cache (keyed on mtime+size) ───────────────────
  // The store is one JSON file per task. The dispatcher re-scans the WHOLE inbox
  // up to three times per 5s tick (releaseDueScheduled, reclaimStaleClaims, and
  // the pending scan) and every dashboard poll re-reads it too — so a few hundred
  // mostly-`done` task files get read + JSON.parsed over and over even though they
  // never change. This cache re-reads a file only when its mtime OR byte size has
  // changed, so callers still observe exact on-disk state (any write busts the
  // entry — a status flip always changes the file's size/mtime) while an unchanged
  // file costs a single stat. Callers mutate the tasks they receive (claim/save),
  // so every read returns a structuredClone; the cached copy is never aliased.
  private taskCache = new Map<string, { key: string; task: Task | null }>();

  private readTaskFile(file: string): Task | null {
    const fullPath = path.join(this.config.paths.inbox, file);
    let st: fs.Stats;
    try { st = fs.statSync(fullPath); }
    catch { this.taskCache.delete(file); return null; }   // gone → drop any stale entry
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = this.taskCache.get(file);
    // A cached entry (including a negative one — task:null for unparseable bytes)
    // is trusted until the file's mtime/size changes, so a persistently malformed
    // file isn't re-read on every tick.
    if (hit && hit.key === key) return hit.task ? structuredClone(hit.task) : null;
    let task: Task | null = null;
    try { task = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as Task; }
    catch (e) {
      // A present-but-unparseable task file used to be dropped SILENTLY here, so a
      // corrupted/truncated task simply vanished from every listing and the
      // dashboard with no trace — indistinguishable from "my task disappeared".
      // We still tolerate the bad file (return null so one broken record can't
      // break listTasks), but we now LOG it loudly. The parse is only reached on a
      // cache miss (new mtime+size), so this warns once per change, not every tick.
      console.error(
        `Store: inbox/${file} is present but UNPARSEABLE — this task is HIDDEN from ` +
        `every listing and the dashboard until it is fixed or removed ` +
        `(${(e as Error).message}). Note: inbox/*.json is gitignored, so it cannot ` +
        `be recovered from git.`
      );
      task = null;
    }
    this.taskCache.set(file, { key, task });
    return task ? structuredClone(task) : null;
  }

  public getTask(id: string): Task | null {
    if (!id) return null;
    // Fast path: exact filename match (full UUID, the canonical stored form).
    const direct = this.readTaskFile(`${id}.json`);
    if (direct) return direct;
    // Slow path: the UI and chat both surface an 8-char SHORT id
    // (first UUID segment, e.g. "6e7fa48c"). When a caller looks a task up by
    // that short id the exact match above misses, even though the task exists
    // on disk as "6e7fa48c-….json". Resolve the short id by prefix.
    const shortId = this.resolveTaskFile(id);
    if (shortId) return this.readTaskFile(shortId);
    return null;
  }

  /**
   * Resolve a task id (full UUID *or* an 8-char short id / any unambiguous
   * prefix) to its on-disk filename. Returns null when nothing matches, or when
   * a short id is ambiguous (matches more than one task) so callers never act on
   * the wrong task. Guards against path separators so an id can't escape inbox.
   */
  private resolveTaskFile(id: string): string | null {
    if (!id || /[\\/]/.test(id)) return null;

    // Fast path: exact canonical filename
    if (fs.existsSync(path.join(this.config.paths.inbox, `${id}.json`))) {
      return `${id}.json`;
    }

    // Only treat plausible id fragments as prefixes (hex + dashes).
    if (/^[0-9a-fA-F-]+$/.test(id)) {
      const matches = globSync(`${id}*.json`, { cwd: this.config.paths.inbox });
      if (matches.length === 1) return matches[0];
    }

    // Fallback: if the filename doesn't match the ID (e.g. manually created test files),
    // we must scan the tasks to find which file holds this ID.
    // Calling listTasks() ensures the cache is hot.
    this.listTasks();
    let shortIdMatch: string | null = null;
    let shortIdMatches = 0;
    
    for (const [file, hit] of this.taskCache.entries()) {
      if (hit.task?.id === id) return file;
      // Guard the .startsWith on a cached task whose `id` is undefined (a
      // malformed / hand-created inbox file): `hit.task?.id.startsWith` only
      // short-circuits on a null task, not a null id, so an id-less cached task
      // would throw here and abort whatever lookup is in flight (observed failing
      // a live dispatch). `?.startsWith` makes the miss a clean no-match instead.
      if (hit.task?.id?.startsWith(id)) {
        shortIdMatch = file;
        shortIdMatches++;
      }
    }
    
    return shortIdMatches === 1 ? shortIdMatch : null;
  }

  public listTasks(filters?: { status?: string; platform?: string; agent?: string; tag?: string; workspaceId?: string; sessionId?: string; limit?: number }): Task[] {
    // Flat directory of <id>.json files — a plain readdir is ~5x cheaper than a
    // glob here and yields the same set (dotfiles can't be task ids).
    let taskFiles: string[];
    try { taskFiles = fs.readdirSync(this.config.paths.inbox).filter(f => f.endsWith('.json')); }
    catch { taskFiles = []; }
    // Evict cache entries for files that no longer exist (deleted/purged tasks)
    // so the parse cache stays bounded to the live inbox.
    if (this.taskCache.size) {
      const present = new Set(taskFiles);
      for (const f of this.taskCache.keys()) if (!present.has(f)) this.taskCache.delete(f);
    }
    let tasks: Task[] = [];

    for (const file of taskFiles) {
      const task = this.readTaskFile(file);   // mtime+size cached; skips re-parsing unchanged files
      if (task) tasks.push(task);
    }

    // Newest first, by creation time. Robust on two fronts the plain
    // `getTime() - getTime()` subtraction got wrong:
    //  1. A missing/unparseable `createdAt` (malformed or hand-created inbox
    //     files — see readTaskFile) yields NaN; `NaN - x` is NaN, which the
    //     sort reads as "equal", scattering that task to a random slot instead
    //     of the top. We sink such tasks to the bottom (they aren't "latest").
    //  2. Tasks stamped in the same millisecond (batch creation) tied at 0 and
    //     reshuffled between reloads. A stable id tiebreaker pins their order.
    const createdMs = (t: Task): number => {
      const ms = Date.parse(t.createdAt);
      return Number.isNaN(ms) ? -Infinity : ms;
    };
    tasks.sort((a, b) => {
      const ta = createdMs(a), tb = createdMs(b);
      if (ta !== tb) return tb > ta ? 1 : -1;   // newer createdAt on top
      return (b.id || '').localeCompare(a.id || '');
    });
    
    if (filters?.status) {
      if (filters.status === 'failed') {
        tasks = tasks.filter(t => t.failed === true || t.status === 'rejected' || (t.status === 'done' && typeof t.result === 'string' && /^FAILED\b/i.test(t.result.trim())));
      } else if (filters.status === 'done') {
        tasks = tasks.filter(t => t.status === 'done' && !(t.failed === true || (typeof t.result === 'string' && /^FAILED\b/i.test(t.result.trim()))));
      } else {
        tasks = tasks.filter(t => t.status === filters.status);
      }
    }
    // Guard t.to / t.from — task files are plain JSON on disk and may be malformed
    if (filters?.platform) tasks = tasks.filter(t => t.to?.platform === filters.platform || (!t.to?.platform && t.from?.platform === filters.platform));
    if (filters?.agent) tasks = tasks.filter(t => t.to?.agent === filters.agent || t.claimedBy === filters.agent);
    if (filters?.tag) tasks = tasks.filter(t => Array.isArray(t.tags) && t.tags.includes(filters.tag!));
    if (filters?.workspaceId) {
      if (filters.workspaceId === 'unassigned') {
        tasks = tasks.filter(t => !(t.workspaceId || t.context?.workspaceId));
      } else {
        tasks = tasks.filter(t => (t.workspaceId || t.context?.workspaceId) === filters.workspaceId);
      }
    }
    if (filters?.sessionId) {
      tasks = tasks.filter(t => (t.sessionId || t.context?.sessionId) === filters.sessionId);
    }
    
    if (filters?.limit && filters.limit > 0) {
      tasks = tasks.slice(0, filters.limit);
    }
    
    return tasks;
  }




  public getRoster(filters?: { search?: string; division?: string }): PersonaCard[] {
    if (filters?.search) {
      return this.roster.search(filters.search);
    }
    if (filters?.division) {
      return this.roster.getByDivision(filters.division);
    }
    return this.roster.loadAll();
  }

  public getDivisions(): any {
    return this.roster.getDivisions();
  }

  public divisionIds(): string[] {
    return this.roster.divisionIds();
  }

  public getPersona(slug: string): { name: string; division: string; persona: string; sourcePath?: string } | null {
    return this.roster.getPersona(slug);
  }

  public personasInDivision(division: string): PersonaCard[] {
    return this.roster.getByDivision(division);
  }

  public getDashboard(): DashboardData {
    const activeWorkers = this.activeWorkers.size;
    const tasks = this.listTasks();
    // Single pass over the task list instead of six full .filter() scans.
    let pending = 0, scheduled = 0, waitingInput = 0, inProgress = 0, paused = 0, failed = 0, completed = 0;
    for (const t of tasks) {
      switch (t.status) {
        case 'pending': pending++; break;
        case 'scheduled': scheduled++; break;
        case 'wait-input': waitingInput++; break;
        case 'in-progress': case 'claimed': inProgress++; break;
        case 'paused': paused++; break;
      }
      // "completed" is every finished task (done or rejected); the UI derives the
      // green "done" pill as completed - failed, so failed must be a subset here.
      if (t.status === 'done' || t.status === 'rejected') completed++;
      if (isFailedTask(t)) failed++;
    }

    const platformStatus: Record<string, boolean> = {};
    for (const [id, p] of Object.entries(this.config.platforms)) {
      platformStatus[id] = p.enabled;
    }

    return {
      activeWorkers,
      inboxSummary: {
        pending,
        scheduled,
        waitingInput,
        inProgress,
        paused,
        completed,
        failed
      },
      platformStatus,
      rosterCount: this.roster.loadAll().length,
      uptime: Math.floor((Date.now() - this.startTime) / 1000)
    };
  }
}
