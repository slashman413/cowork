/**
 * Cowork v2.0: pin-free auto-orchestration glue.
 *
 * capabilities.ts is the PURE planner (no I/O). This module is the thin, I/O-owning
 * layer around it: load the registry (repo default + live overlay), keep observed
 * stats on disk, turn a task's context into TaskRequirements, convert legacy agent
 * pins, and decide the pin deprecation policy (CEO decision 3: convert for 7 days
 * after P2 ships, then reject).
 *
 * Plan: artifacts/5d93b2b8-…/outputs/AUTO-ORCHESTRATION-PLAN.md (P0–P2).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { AgentConfig, Config, Task } from '../types.js';
import {
  planRoute, requirementsFor, resolveModel, wantsPersona, recordOutcome,
  type Capability, type CapabilityRegistry, type ObservedStats, type RouteDecision,
  type RouteOutcome, type TaskRequirements, type ModelFamily, type RouteConstraint, type RouteAffinity, CAPABILITIES,
} from './capabilities.js';
import type { Budget } from './work-roles.js';

/** Major version of the orchestration model. v2.0 = capability routing, no agent pins. */
export const COWORK_ORCHESTRATION_VERSION = '2.0';

export type AutoRouteMode = 'off' | 'shadow' | 'on';
export type LegacyPinPolicy = 'honor' | 'convert' | 'reject';

export interface AutoRouteConfig {
  /** off = today's tiers/defaultChain; shadow = plan + record on context.routeShadow, don't use;
   *  on = planRoute owns every chain (v2.0). */
  mode: AutoRouteMode;
  /** honor = explicit pins run as before; convert = pin → requirements (constraints + affinity);
   *  reject = API answers 400 AGENT_PIN_REMOVED. 'convert' turns into 'reject' on its own
   *  `deprecationDays` after `p2ShippedAt`. */
  legacyPins: LegacyPinPolicy;
  /** ISO date P2 (pin conversion) went live. Starts the deprecation window. */
  p2ShippedAt?: string;
  /** CEO decision 3 (2026-12-11): 7. */
  deprecationDays?: number;
  registryPath?: string;
  statsPath?: string;
  maxChain?: number;
  /** Clamped to EXPLORE_CAP_PCT (5) by the planner whatever is set here. */
  explorePct?: number;
  /** 'roster-models' = roster personas only for models whose profile says persona:'roster'
   *  (qwen3.8-27b); everyone else gets the role line. Default: 'roster-models' when mode is 'on',
   *  else 'all' (today's behaviour). */
  personaScope?: 'all' | 'roster-models';
  /** QWEN-PERSONA-OPTIMIZATION O3: a roster-persona model that the router could not give a
   *  persona gets a work-role card instead of a keyword guess / the generalist one-liner. Default on in v2. */
  roleCards?: boolean;
  /** Operator preference: agent id → soft score bonus (clamped ±PREFER_MAX = 0.15). Use it to favour
   *  agents with spare capacity (e.g. agy Gemini Neon behind a multi-account pool) over equally capable
   *  but scarcer ones. Never a pin: hard constraints (location / exclude / notFamily …) still filter
   *  first, and a cooling agent loses the bonus. */
  preferAgents?: Record<string, number>;
  /** Roles that ignore preferAgents and route on capability alone. Default: ['hardest']. */
  preferExemptRoles?: string[];
  /** O2: retry an empty router reply once on this exec/model before falling back. */
  routerRetry?: { exec: string; model: string; timeoutMs?: number };
}

export const DEFAULT_AUTO_ROUTE: AutoRouteConfig = { mode: 'off', legacyPins: 'honor', deprecationDays: 7 };
export const DEFAULT_PREFER_EXEMPT_ROLES = ['hardest'];

/** The operator preference that applies to a task of `role` (undefined = none). */
export function preferAgentsFor(ar: AutoRouteConfig, role: string): Record<string, number> | undefined {
  const p = ar.preferAgents;
  if (!p || typeof p !== 'object' || Array.isArray(p) || !Object.keys(p).length) return undefined;
  const exempt = Array.isArray(ar.preferExemptRoles) ? ar.preferExemptRoles : DEFAULT_PREFER_EXEMPT_ROLES;
  return exempt.includes(role) ? undefined : p;
}

export function autoRouteConfig(config: Pick<Config, 'orchestration'>): AutoRouteConfig {
  const raw = (config.orchestration as any)?.autoRoute || {};
  return { ...DEFAULT_AUTO_ROUTE, ...raw };
}

export function personaScope(ar: AutoRouteConfig): 'all' | 'roster-models' {
  return ar.personaScope || (ar.mode === 'on' ? 'roster-models' : 'all');
}

export function roleCardsEnabled(ar: AutoRouteConfig): boolean {
  return ar.roleCards ?? ar.mode === 'on';
}

// ── Pin deprecation policy ───────────────────────────────────────────────────

const DAY_MS = 86_400_000;

/** The Sunset date of legacy pins (P2 + deprecationDays), or undefined before P2 ships. */
export function pinSunset(ar: AutoRouteConfig): Date | undefined {
  if (!ar.p2ShippedAt) return undefined;
  const t = Date.parse(ar.p2ShippedAt);
  if (!Number.isFinite(t)) return undefined;
  return new Date(t + (ar.deprecationDays ?? 7) * DAY_MS);
}

/** Effective policy at `now`: a 'convert' window closes into 'reject' on its own. */
export function pinPolicy(ar: AutoRouteConfig, now: number = Date.now()): LegacyPinPolicy {
  if (ar.legacyPins !== 'convert') return ar.legacyPins;
  const sunset = pinSunset(ar);
  return sunset && now >= sunset.getTime() ? 'reject' : 'convert';
}

/** True for a context carrying a USER/legacy pin (not a dispatcher-published rung). */
export function hasLegacyPin(ctx: Record<string, any> | undefined): boolean {
  return !!ctx && typeof ctx.agent === 'string' && !!ctx.agent.trim() && ctx.agentAuto !== true;
}

// ── Registry loading (repo default + live overlay, cached by mtime) ─────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** server/config/capabilities.json — same relative path from src/core and dist/core. */
export const REPO_REGISTRY_PATH = path.resolve(HERE, '../../config/capabilities.json');
export const LIVE_REGISTRY_PATH = path.join(os.homedir(), '.cowork', 'capabilities.json');
export const LIVE_STATS_PATH = path.join(os.homedir(), '.cowork', 'capability-stats.json');

export function validateRegistry(reg: any): string[] {
  const errs: string[] = [];
  if (!reg || typeof reg !== 'object') return ['registry is not an object'];
  if (reg.schemaVersion !== 1) errs.push('schemaVersion must be 1');
  if (typeof reg.version !== 'string') errs.push('version missing');
  if (!reg.models || typeof reg.models !== 'object') errs.push('models missing');
  if (!reg.roles || typeof reg.roles !== 'object') errs.push('roles missing');
  if (!reg.roles?.generalist) errs.push('roles.generalist is required (fallback template)');
  if (!reg.observed || typeof reg.observed.priorWeight !== 'number') errs.push('observed.priorWeight missing');
  for (const [k, m] of Object.entries<any>(reg.models || {})) {
    for (const [cap, v] of Object.entries<any>(m?.scores || {})) {
      if (!(CAPABILITIES as readonly string[]).includes(cap)) errs.push(`models.${k}.scores.${cap}: unknown capability`);
      else if (typeof v !== 'number' || v < 0 || v > 1) errs.push(`models.${k}.scores.${cap}: must be 0..1`);
    }
  }
  for (const [k, r] of Object.entries<any>(reg.roles || {})) {
    if (!(CAPABILITIES as readonly string[]).includes(r?.primary)) errs.push(`roles.${k}.primary: unknown capability`);
  }
  return errs;
}

/** Overlay wins per model / role / harness / agent key; scalars replaced. */
export function mergeRegistry(base: CapabilityRegistry, overlay: Partial<CapabilityRegistry> | undefined): CapabilityRegistry {
  if (!overlay) return base;
  return {
    ...base, ...overlay,
    models: { ...base.models, ...(overlay.models || {}) },
    harnesses: { ...base.harnesses, ...(overlay.harnesses || {}) },
    agents: { ...(base.agents || {}), ...(overlay.agents || {}) },
    roles: { ...base.roles, ...(overlay.roles || {}) },
    familyRules: overlay.familyRules || base.familyRules,
  } as CapabilityRegistry;
}

function readJson(p: string): any | undefined {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; }
}
function mtime(p: string): number {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

let cache: { key: string; reg: CapabilityRegistry } | null = null;

/** Load + validate. A broken live overlay is ignored (logged once), never fatal. */
export function loadRegistry(opts: { repoPath?: string; livePath?: string } = {}): CapabilityRegistry {
  const repoPath = opts.repoPath || REPO_REGISTRY_PATH;
  const livePath = opts.livePath ?? LIVE_REGISTRY_PATH;
  const key = `${repoPath}@${mtime(repoPath)}|${livePath}@${livePath ? mtime(livePath) : 0}`;
  if (cache?.key === key) return cache.reg;
  const base = readJson(repoPath);
  const errs = validateRegistry(base);
  if (errs.length) throw new Error(`capability registry ${repoPath} invalid: ${errs.join('; ')}`);
  let reg = base as CapabilityRegistry;
  const overlay = livePath ? readJson(livePath) : undefined;
  if (overlay) {
    const merged = mergeRegistry(reg, overlay);
    const oe = validateRegistry(merged);
    if (oe.length) console.warn(`[auto-route] live capability overlay ${livePath} ignored: ${oe.join('; ')}`);
    else reg = merged;
  }
  cache = { key, reg };
  return reg;
}

// ── Observed stats ───────────────────────────────────────────────────────────

export function loadStats(p: string = LIVE_STATS_PATH): ObservedStats {
  return readJson(p) || {};
}

/** Fold one outcome in and persist atomically (tmp + rename). Never throws. */
export function persistOutcome(o: RouteOutcome, reg: CapabilityRegistry, p: string = LIVE_STATS_PATH): boolean {
  try {
    const next = recordOutcome(loadStats(p), o, reg.observed.halfLifeDays);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 1));
    fs.renameSync(tmp, p);
    return true;
  } catch (e: any) {
    console.error(`[auto-route] persistOutcome failed (ignored): ${e?.message || e}`);
    return false;
  }
}

// ── Requirements ─────────────────────────────────────────────────────────────

/** Legacy tier tag → registry role. */
export const TIER_ROLE: Record<string, string> = {
  mechanical: 'mechanical', standard: 'feature', judgment: 'hardest', review: 'spec-judge',
};

/** Family of an agent per the registry (falls back to 'other'). */
export function familyOf(reg: CapabilityRegistry, agentId: string, agent: AgentConfig | undefined): ModelFamily {
  if (!agent) {
    const r = reg.familyRules.find(f => new RegExp(f.match, 'i').test(agentId));
    return r?.family || 'other';
  }
  return resolveModel(reg, agentId, agent).profile.family;
}

/** The registry role a task belongs to. Precedence: requirements → internal role
 *  (goal-judger …) → work role → tier → special persona → generalist. */
export function roleForContext(reg: CapabilityRegistry, ctx: Record<string, any> = {}, persona?: string): string {
  const has = (r: unknown): r is string => typeof r === 'string' && !!reg.roles[r];
  if (has(ctx.requirements?.role)) return ctx.requirements.role;
  if (has(ctx.role) && !['generalist'].includes(ctx.role)) return ctx.role;
  if (has(ctx.workRole)) return ctx.workRole;
  const tierRole = typeof ctx.tier === 'string' ? TIER_ROLE[ctx.tier] : undefined;
  if (tierRole && has(tierRole)) return tierRole;
  if (has(persona)) return persona;
  return 'generalist';
}

function isRequirements(x: any): x is TaskRequirements {
  return !!x && typeof x === 'object' && typeof x.role === 'string' && typeof x.primary === 'string' && Array.isArray(x.constraints);
}

/** Cross-family constraint for a review of `reviewOf` (an agent id, optionally "id [family]"). */
function reviewConstraint(reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, reviewOf: unknown) {
  if (typeof reviewOf !== 'string' || !reviewOf.trim()) return [];
  const id = reviewOf.trim().split(/\s+/)[0];
  const fam = familyOf(reg, id, config.orchestration?.agents?.[id]);
  return fam === 'other' ? [] : [{ kind: 'notFamily' as const, value: fam }];
}

/** Requirements for a task: its own `context.requirements` if present, else derived. */
export function requirementsForTask(
  reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, task: Pick<Task, 'context'>, persona?: string,
): TaskRequirements {
  const ctx = task.context || {};
  if (isRequirements(ctx.requirements)) return ctx.requirements;
  const role = roleForContext(reg, ctx, persona);
  const budget = (config.orchestration as any)?.workRoles?.budget as Budget | undefined;
  const pref = preferFromContext(ctx);
  const affinity: RouteAffinity = {
    ...(typeof ctx.continuedFromAgent === 'string' && ctx.continuedFromAgent ? { continueFromAgent: ctx.continuedFromAgent } : {}),
    ...pref.affinity,
  };
  return requirementsFor(reg, role, {
    source: ctx.workRole ? 'router' : 'internal',
    budget,
    constraints: [...reviewConstraint(reg, config, ctx.reviewOf), ...pref.constraints],
    ...(Object.keys(affinity).length ? { affinity } : {}),
  });
}

const PREFER_FAMILIES = ['claude', 'gemini', 'openai', 'qwen', 'deepseek'];

/** v2 dashboard preferences (V2-UI R2): `context.prefer = { local?, family?, avoid?[] }` →
 *  hard constraints (location / exclude) + a soft family affinity. Never an agent pin. */
export function preferFromContext(ctx: Record<string, any> = {}): { constraints: RouteConstraint[]; affinity: RouteAffinity } {
  const p = ctx.prefer && typeof ctx.prefer === 'object' && !Array.isArray(ctx.prefer) ? ctx.prefer : {};
  const constraints: RouteConstraint[] = [];
  const affinity: RouteAffinity = {};
  if (p.local === true) constraints.push({ kind: 'location', value: 'local' });
  const avoid = Array.isArray(p.avoid) ? p.avoid.filter((a: unknown) => typeof a === 'string' && a.trim()) : [];
  if (avoid.length) constraints.push({ kind: 'exclude', agents: avoid });
  const fam = p.family === 'gpt' ? 'openai' : p.family;
  if (typeof fam === 'string' && PREFER_FAMILIES.includes(fam)) affinity.preferFamily = fam as ModelFamily;
  return { constraints, affinity };
}

/** A legacy pin becomes constraints + affinity, never an agent id:
 *   local agent → location:local (§6 credential tasks stay on this host)
 *   remote agent → location:remote (the remote client still claims via the published rung)
 *   script exec → its special role keeps its own servesOnly agent
 *   always: affinity.preferFamily of the pinned model + continueFromAgent (soft). */
export function requirementsFromLegacyPin(
  reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, ctx: Record<string, any>, pinned: string, persona?: string,
): TaskRequirements {
  const agent = config.orchestration?.agents?.[pinned];
  const base = requirementsForTask(reg, config, { context: { ...ctx, requirements: undefined } }, persona);
  const constraints = [...base.constraints];
  if (agent?.location === 'local' || agent?.location === 'remote') constraints.push({ kind: 'location', value: agent.location });
  const fam = familyOf(reg, pinned, agent);
  return {
    ...base,
    source: 'migrated-pin',
    constraints,
    affinity: { ...(base.affinity || {}), ...(fam !== 'other' ? { preferFamily: fam } : {}), continueFromAgent: pinned },
  };
}

/** Context patch converting a legacy pin (for createTask / updateTask / planFor). */
export function convertLegacyPinContext(
  reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, ctx: Record<string, any>, persona?: string,
): Record<string, any> {
  if (!hasLegacyPin(ctx)) return ctx;
  const pinned = String(ctx.agent).trim();
  const requirements = requirementsFromLegacyPin(reg, config, ctx, pinned, persona);
  const next: Record<string, any> = { ...ctx, requirements, legacyPin: pinned };
  delete next.agent;
  delete next.agentAuto;
  delete next.route;
  return next;
}

// ── Planning ────────────────────────────────────────────────────────────────

export interface PlanHost {
  runnable: (agentId: string) => boolean;
  cooling?: (agentId: string) => boolean;
  quotaUsedPct?: (agentId: string) => number | undefined;
  observed?: ObservedStats;
}

export function planTask(
  reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, task: Pick<Task, 'id' | 'context'>,
  host: PlanHost, persona?: string,
): { requirements: TaskRequirements; decision: RouteDecision } {
  const ar = autoRouteConfig(config);
  const requirements = requirementsForTask(reg, config, task, persona);
  const failed: string[] = Array.isArray(task.context?.failedAgents) ? task.context!.failedAgents : [];
  const req: TaskRequirements = failed.length
    ? { ...requirements, constraints: [...requirements.constraints, { kind: 'exclude', agents: failed }] }
    : requirements;
  const decision = planRoute({
    taskId: task.id, requirements: req, registry: reg,
    agents: config.orchestration?.agents || {}, observed: host.observed,
    host: { runnable: host.runnable, cooling: host.cooling, quotaUsedPct: host.quotaUsedPct },
    maxChain: ar.maxChain, explorePct: ar.explorePct,
    preferAgents: preferAgentsFor(ar, requirements.role),
  });
  return { requirements, decision };
}

/** What is frozen on context.route (trimmed RouteDecision; replayable via registryVersion). */
export function frozenRoute(d: RouteDecision, now: Date = new Date()) {
  return {
    chain: d.chain,
    registryVersion: d.registryVersion,
    decidedAt: now.toISOString(),
    reasons: d.candidates.slice(0, 3).map(c => `${c.agentId} ${c.score.toFixed(3)} (prior ${c.breakdown.prior.toFixed(2)}, cost ${c.breakdown.cost.toFixed(3)})`),
    ...(d.belowBar ? { belowBar: true } : {}),
    ...(d.explored ? { explored: true } : {}),
  };
}

/** Registry-driven persona gate (replaces the ≤70B param-count heuristic in v2). */
export function agentWantsPersona(reg: CapabilityRegistry, agentId: string, agent: AgentConfig | undefined): boolean {
  return !!agent && wantsPersona(reg, agentId, agent);
}

/** Capability an outcome is booked against. */
export function outcomeCapability(reg: CapabilityRegistry, config: Pick<Config, 'orchestration'>, task: Pick<Task, 'context'>, persona?: string): Capability {
  return requirementsForTask(reg, config, task, persona).primary;
}

/**
 * For internal spawners (goal achiever emit / judger / attention …): in v2 (mode on) they
 * describe the task as requirements instead of pinning an agent. Returns undefined when
 * auto-routing is not on (callers keep their legacy pin) or the registry is unreadable.
 */
export function internalRequirements(
  config: Pick<Config, 'orchestration'>, role: string, opts: { reviewOf?: string; budget?: Budget } = {},
  loader: () => CapabilityRegistry = () => loadRegistry({ repoPath: autoRouteConfig(config).registryPath || undefined, livePath: autoRouteConfig(config).registryPath ? '' : undefined }),
): TaskRequirements | undefined {
  if (autoRouteConfig(config).mode !== 'on') return undefined;
  let reg: CapabilityRegistry;
  try { reg = loader(); } catch { return undefined; }
  return requirementsFor(reg, reg.roles[role] ? role : 'generalist', {
    source: 'internal',
    budget: opts.budget ?? ((config.orchestration as any)?.workRoles?.budget as Budget | undefined),
    constraints: reviewConstraint(reg, config, opts.reviewOf),
  });
}
