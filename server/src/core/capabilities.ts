/**
 * Cowork v2.0 — capability registry + pin-free route planner (pure).
 * Designed in cowork tasks b7671475 / 5d93b2b8 (AUTO-ORCHESTRATION-PLAN.md); I/O glue in auto-route.ts.
 *
 * Ownership (one owner per piece of state):
 *   CapabilityRegistry  "what each model/harness is good at"   (data file, curated + versioned)
 *   ObservedStats       "how each agent actually did per capability" (derived from outcomes)
 *   TaskRequirements    "what this task needs"                 (router / spawner writes it ONCE)
 *   planRoute()         "which agents, in what order"          (PURE: no I/O, no clock)
 *   Dispatcher          "run rung N, hand over on failure"     (unchanged machinery)
 *
 * No caller names an agent id. Callers describe the task; planRoute returns the chain.
 */
import type { AgentConfig, AgentEnv } from '../types.js';
import type { ThinkingLevel } from './thinking.js';
import type { Budget } from './work-roles.js';

// ── Vocabulary ──────────────────────────────────────────────────────────────

/** What a model can be good at. The first four are the headline roles the CEO asked for:
 *  pure coding, planning, orchestration, review. */
export const CAPABILITIES = [
  'code', 'plan', 'orchestrate', 'review',
  'research', 'writing', 'mechanical', 'route', 'long-horizon', 'computer-use',
] as const;
export type Capability = typeof CAPABILITIES[number];

/** Same buckets as tiers.ts agentFamily(); the registry becomes the source of truth for it. */
export type ModelFamily = 'claude' | 'gemini' | 'openai' | 'qwen' | 'deepseek' | 'other';
export type AgentExec = NonNullable<AgentConfig['exec']>;
export type CostClass = 'free' | 'low' | 'mid' | 'high';
export type LatencyClass = 'fast' | 'normal' | 'slow';
/** 0..1. */
export type Score = number;

export type ModelStatus = 'active' | 'provisional' | 'deprecated' | 'retired';

export interface CapabilitySource {
  kind: 'vendor' | 'vendor-docs' | 'independent' | 'press' | 'observed' | 'operator' | 'family-rule';
  url?: string;
  note: string;
}

// ── Registry (data file: config/capabilities.json, live copy ~/.cowork/capabilities.json) ──

export interface ModelProfile {
  family: ModelFamily;
  status: ModelStatus;
  /** Prior per capability. A missing capability counts as `registry.defaultScore`. */
  scores: Partial<Record<Capability, Score>>;
  costClass: CostClass;
  latencyClass: LatencyClass;
  /** YYYY-MM-DD the scores were last checked; older than staleAfterDays shows a warning. */
  reviewedAt: string;
  sources: CapabilitySource[];
  retiredOn?: string;
  /** Model key that replaces a retired one; used to migrate agents and old references. */
  replacedBy?: string;
  notes?: string;
  /** Prompt framing this model gets (persona audit, task 5d93b2b8). 'roster' = the dispatcher
   *  picks an agency-agents persona (brief form) at RUN time when this model executes; 'off' (default)
   *  = plain role line, no persona selection, no Stage-2 router call. Measured: qwen3.8-27b content
   *  verify-fail 35% without a persona vs 8% with one; no gain found for frontier models. */
  persona?: PersonaMode;
}

export type PersonaMode = 'roster' | 'off';

export interface HarnessProfile {
  /** What the harness gives the model. `toolless` = can run with NO tools (the Achiever needs it). */
  traits: HarnessTrait[];
  /** Additive adjustment per capability; '*' applies to all. */
  adjust: Partial<Record<Capability | '*', number>>;
  /** Extra adjustment when this harness runs a model of another vendor (agy running claude). */
  familyAdjust?: Partial<Record<ModelFamily, Partial<Record<Capability | '*', number>>>>;
}
export type HarnessTrait = 'tools' | 'mcp' | 'skills' | 'worktree' | 'toolless';

/** Per-agent tweak. Never a routing pin: it can only narrow what an agent serves or nudge its score. */
export interface AgentProfileOverride {
  adjust?: Partial<Record<Capability | '*', number>>;
  /** The agent serves ONLY tasks whose requirements.special is in this list (e.g. eval harness). */
  servesOnly?: string[];
  note?: string;
}

/** Requirement template per role (work roles + internal roles + special roles). */
export interface RoleRequirementTemplate {
  primary: Capability;
  secondary?: Capability[];
  minScore?: Score;
  constraints?: RouteConstraint[];
  /** Never place an exploratory (provisional / low-sample) agent first for this role. */
  noExplore?: boolean;
  special?: string;
  /** Budget CEILING for this role (CEO decision 2026-12-11): the effective budget is the smaller of
   *  this and the requested/global budget, so mechanical + research run cost-weighted even when the
   *  fleet budget is `large`. Absent = no ceiling. */
  budget?: Budget;
}

export interface FamilyRule {
  /** Case-insensitive regex tested against `${model} ${agentId}`. */
  match: string;
  family: ModelFamily;
  /** Model key whose scores seed an unknown model (status → 'provisional'). */
  seed?: string;
}

export interface CapabilityRegistry {
  schemaVersion: 1;
  /** `YYYY-MM-DD.N`, bumped on every edit; stamped on every RouteDecision for replay. */
  version: string;
  updatedAt: string;
  staleAfterDays: number;
  observed: { priorWeight: number; halfLifeDays: number; minSamples: number };
  defaultScore?: Score;
  models: Record<string, ModelProfile>;
  harnesses: Partial<Record<AgentExec, HarnessProfile>>;
  agents?: Record<string, AgentProfileOverride>;
  familyRules: FamilyRule[];
  roles: Record<string, RoleRequirementTemplate>;
  /** Documentation of the CEO-set policy knobs (2026-12-11). The planner enforces them in code
   *  (EXPLORE_CAP_PCT, COST_WEIGHT, RoleRequirementTemplate.budget); these mirror them for the card/UI. */
  exploration?: { maxPct: number; neverFor: string[]; _decided?: string };
  budgetPolicy?: { roleCeilings: Record<string, Budget>; costWeight: Record<Budget, number>; _decided?: string };
  legacyPins?: { deprecationDays: number; _decided?: string };
}

// ── Observed outcomes (derived; persisted at ~/.cowork/capability-stats.json) ──

/** Beta(alpha, beta) posterior of "a run on this agent for this capability passed",
 *  decayed by halfLifeDays so last month's model behaviour fades out. */
export interface ObservedStat {
  agentId: string;
  capability: Capability;
  alpha: number;
  beta: number;
  /** Effective (decayed) sample count = alpha + beta - 2. */
  n: number;
  lastAt: string;
}
export type ObservedStats = Record<string /* agentId */, Partial<Record<Capability, ObservedStat>>>;

/** One outcome fed to the stats. Rate-limit / quota / cancelled runs are NOT outcomes. */
export interface RouteOutcome {
  taskId: string;
  agentId: string;
  capability: Capability;
  /** pass = verifier accepted (and spec verdict not CHANGES_REQUESTED); fail = verify-fail /
   *  handover-away / spec CHANGES_REQUESTED. */
  result: 'pass' | 'fail';
  /** Spec-judge verdicts can weigh more than a bare exit-0 pass. */
  weight?: number;
  at: string;
}

// ── Task side ───────────────────────────────────────────────────────────────

/** HARD filters. They describe the TASK's needs, never a specific agent. */
export type RouteConstraint =
  | { kind: 'location'; value: 'local' | 'remote' }      // §6 credential/home-dir tasks → local
  | { kind: 'exec'; value: AgentExec[] }                  // e.g. needs a harness with a CLI flag
  | { kind: 'trait'; value: HarnessTrait }                // e.g. 'skills' (video-shotcraft), 'toolless'
  | { kind: 'env'; value: string }                        // 'path:/home/wayne/x' | 'secret:NAME' | 'tool:ffmpeg' | 'skill:video-shotcraft'
  | { kind: 'notFamily'; value: ModelFamily }             // cross-family review
  | { kind: 'exclude'; agents: string[] };                // "not this one" (operator Re-route, failed rungs)

/** SOFT preferences: change order, never eligibility. */
export interface RouteAffinity {
  /** Prefer the agent that ran this task (continuations, workspace turns): session/cache continuity. */
  continueFromAgent?: string;
  preferFamily?: ModelFamily;
  avoidFamily?: ModelFamily;
}

/** Written ONCE per task (by the router, a spawner, or migration) at context.requirements. */
export interface TaskRequirements {
  /** Role id the template came from (work role, internal role, or special role). */
  role: string;
  primary: Capability;
  secondary?: Capability[];
  minScore?: Score;
  thinking?: ThinkingLevel;
  budget?: Budget;
  constraints: RouteConstraint[];
  affinity?: RouteAffinity;
  special?: string;
  noExplore?: boolean;
  /** Who wrote it: provenance for the card + audits. */
  source: 'router' | 'keyword' | 'internal' | 'migrated-pin' | 'template';
}

// ── Planner I/O ─────────────────────────────────────────────────────────────

export interface RoutePlannerInput {
  taskId: string;
  requirements: TaskRequirements;
  registry: CapabilityRegistry;
  agents: Record<string, AgentConfig>;
  observed?: ObservedStats;
  /** Host facts injected by the dispatcher (keeps planRoute pure and testable). */
  host: {
    /** Registered + enabled + CLI present (agentRunnableHere / agentBinaryPresent). */
    runnable: (agentId: string) => boolean;
    /** Rate-limit cooldown (Store.agentCooldownUntil): demoted, not removed. */
    cooling?: (agentId: string) => boolean;
    /** env constraint check for agents without an AgentEnv manifest (local host probe). */
    hostHas?: (req: string) => boolean;
    /** Highest usedPct (0..100) across the agent's metered windows (usage-probe.ts AgentUsage).
     *  Spreads load off a metered agent BEFORE it hits its 5h/7d cap. */
    quotaUsedPct?: (agentId: string) => number | undefined;
  };
  maxChain?: number;
  /** 0..100, deterministic per taskId. Default 5; clamped to EXPLORE_CAP_PCT (5). */
  explorePct?: number;
  /** Operator preference (orchestration.autoRoute.preferAgents): agent id → additive score bonus,
   *  clamped to ±PREFER_MAX. SOFT: changes order only, never eligibility or the minScore bar, and
   *  is dropped while the agent is cooling so a preferred-but-exhausted agent falls back normally. */
  preferAgents?: Record<string, number>;
}

export interface ScoreBreakdown {
  prior: number;
  observed: number | null;
  blended: number;
  cost: number;
  affinity: number;
  cooling: number;
  total: number;
}

export interface RouteCandidate {
  agentId: string;
  modelKey: string;
  family: ModelFamily;
  status: ModelStatus;
  score: number;
  breakdown: ScoreBreakdown;
}

/** Persisted (trimmed) at context.route; the chain is FROZEN so handover is deterministic. */
export interface RouteDecision {
  chain: string[];
  candidates: RouteCandidate[];
  rejected: Array<{ agentId: string; reason: string }>;
  registryVersion: string;
  /** True when nobody cleared minScore and the best below-bar agents were used. */
  belowBar: boolean;
  explored: boolean;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

const COST_INDEX: Record<CostClass, number> = { free: 0, low: 0.33, mid: 0.66, high: 1 };
/** How much cost matters per budget (pstack budget labels, work-roles.ts BUDGETS).
 *  small was 0.15 in the turn-1 design; at 0.15 research stayed Opus-first (0.742 vs Sonnet 0.730,
 *  weight-sweep.ts). 0.25 is the lowest round value where Sonnet leads research while Hydrogen still
 *  leads mechanical ahead of the free-but-slow qwen (0.818 vs 0.800). */
const COST_WEIGHT: Record<Budget, number> = { small: 0.25, medium: 0.10, large: 0.05, unlimited: 0 };
const BUDGET_RANK: Record<Budget, number> = { small: 0, medium: 1, large: 2, unlimited: 3 };

/** Largest operator preference bonus (|preferAgents[id]|). Big enough to reorder close peers
 *  (Neon vs Opus on coding is ~0.05), too small to beat a cooldown (−0.5) or a full quota (−0.3). */
export const PREFER_MAX = 0.15;

export function preferBonus(prefer: Record<string, number> | undefined, agentId: string): number {
  const v = prefer?.[agentId];
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(-PREFER_MAX, Math.min(PREFER_MAX, v)) : 0;
}

/** Exploration hard cap (CEO decision 2026-12-11): at most 5% of tasks may lead with an unproven agent. */
export const EXPLORE_CAP_PCT = 5;

/** Effective budget = the smaller of the requested budget and the role ceiling. */
export function effectiveBudget(requested: Budget | undefined, ceiling: Budget | undefined): Budget | undefined {
  if (!ceiling) return requested;
  if (!requested) return ceiling;
  return BUDGET_RANK[ceiling] < BUDGET_RANK[requested] ? ceiling : requested;
}

/** Review/judging and the hardest tasks never explore, whatever the template says. */
export const NO_EXPLORE_ROLES = ['hardest', 'spec-judge', 'goal-judger', 'goal-attention'] as const;
export function exploreAllowed(r: TaskRequirements): boolean {
  return !r.noExplore && r.primary !== 'review' && !(NO_EXPLORE_ROLES as readonly string[]).includes(r.role);
}

export function resolveModel(reg: CapabilityRegistry, agentId: string, agent: AgentConfig): { key: string; profile: ModelProfile } {
  const model = agent.model || '';
  const direct = reg.models[model];
  if (direct) {
    if (direct.status === 'retired' && direct.replacedBy && reg.models[direct.replacedBy]) {
      return { key: direct.replacedBy, profile: { ...reg.models[direct.replacedBy], status: 'deprecated' } };
    }
    return { key: model, profile: direct };
  }
  const hay = `${model} ${agentId}`.toLowerCase();
  for (const r of reg.familyRules) {
    if (!new RegExp(r.match, 'i').test(hay)) continue;
    const seed = r.seed ? reg.models[r.seed] : undefined;
    return {
      key: model || agentId,
      profile: {
        family: r.family, status: 'provisional', scores: seed ? { ...seed.scores } : {},
        costClass: seed?.costClass || 'mid', latencyClass: seed?.latencyClass || 'normal',
        persona: seed?.persona,
        reviewedAt: '', sources: [{ kind: 'family-rule', note: `seeded from ${r.seed || 'defaults'} by /${r.match}/` }],
      },
    };
  }
  return {
    key: model || agentId,
    profile: { family: 'other', status: 'provisional', scores: {}, costClass: 'mid', latencyClass: 'normal', reviewedAt: '', sources: [] },
  };
}

function adj(map: Partial<Record<Capability | '*', number>> | undefined, cap: Capability): number {
  return (map?.['*'] || 0) + (map?.[cap] || 0);
}

/** Prior for one capability: model score + harness + harness×family + agent override, clamped. */
export function priorScore(reg: CapabilityRegistry, agentId: string, agent: AgentConfig, cap: Capability): number {
  const { profile } = resolveModel(reg, agentId, agent);
  const h = agent.exec ? reg.harnesses[agent.exec] : undefined;
  const base = profile.scores[cap] ?? reg.defaultScore ?? 0.5;
  const v = base + adj(h?.adjust, cap) + adj(h?.familyAdjust?.[profile.family], cap) + adj(reg.agents?.[agentId]?.adjust, cap);
  return Math.max(0, Math.min(1, v));
}

/** Posterior mean blended with the prior: (k·prior + n·obs) / (k + n). */
export function blend(prior: number, stat: ObservedStat | undefined, k: number): { observed: number | null; blended: number } {
  if (!stat || stat.n <= 0) return { observed: null, blended: prior };
  const obs = stat.alpha / (stat.alpha + stat.beta);
  return { observed: obs, blended: (k * prior + stat.n * obs) / (k + stat.n) };
}

function envOk(req: string, env: AgentEnv | undefined, agent: AgentConfig, hostHas?: (r: string) => boolean): boolean {
  const [kind, ...rest] = req.split(':');
  const val = rest.join(':');
  if (!env) {
    // Local agents run on THIS host: probe it. Remote agents without a manifest: permissive,
    // except path:/secret:, which fail closed (the AgentEnv contract in types.ts).
    if (agent.location === 'local' && hostHas) return hostHas(req);
    return kind !== 'path' && kind !== 'secret';
  }
  switch (kind) {
    case 'path': return (env.paths || []).some(p => val.startsWith(p));
    case 'secret': return (env.secrets || []).includes(val);
    case 'tool': return (env.tools || []).includes(val);
    case 'skill': return (env.traits || []).includes(`skill:${val}`);
    default: return (env.traits || []).includes(req);
  }
}

/** First failing hard constraint, or null when the agent is eligible. */
export function rejectReason(
  agentId: string, agent: AgentConfig, family: ModelFamily, status: ModelStatus,
  reqs: TaskRequirements, reg: CapabilityRegistry, hostHas?: (r: string) => boolean,
): string | null {
  if (status === 'retired') return 'model retired';
  const serves = reg.agents?.[agentId]?.servesOnly;
  if (serves && !(reqs.special && serves.includes(reqs.special))) return `serves only ${serves.join(', ')}`;
  if (reqs.special && !serves) return `task needs special "${reqs.special}"`;
  const traits = agent.exec ? reg.harnesses[agent.exec]?.traits || [] : [];
  for (const c of reqs.constraints) {
    switch (c.kind) {
      case 'location': if (agent.location !== c.value) return `needs ${c.value} agent`; break;
      case 'exec': if (!agent.exec || !c.value.includes(agent.exec)) return `needs exec ${c.value.join('|')}`; break;
      case 'trait': if (!traits.includes(c.value)) return `harness lacks ${c.value}`; break;
      case 'env': if (!envOk(c.value, agent.env, agent, hostHas)) return `env lacks ${c.value}`; break;
      case 'notFamily': if (family === c.value) return `same family as ${c.value} (cross-family review)`; break;
      case 'exclude': if (c.agents.includes(agentId)) return 'excluded'; break;
    }
  }
  return null;
}

/** FNV-1a: deterministic per-task exploration (reproducible tests and replays). */
function hashPct(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % 100;
}

/**
 * The whole routing decision. PURE: same input, same output.
 *   1. hard filter (runnable, status, servesOnly, constraints)
 *   2. score = blended(primary)·0.7 + mean(blended(secondary))·0.3
 *              − costWeight(budget)·costIndex + affinity (+ operator preferAgents) − cooling demotion − quota pressure
 *   3. minScore bar (fallback: best two below-bar, flagged)
 *   4. top maxChain, then guarantee a second family in the chain (provider-outage resilience)
 *   5. deterministic exploration: swap a provisional / low-sample agent into rung 0 for explorePct% of tasks
 *      (capped at EXPLORE_CAP_PCT = 5; never for review-primary roles or `hardest`)
 */
export function planRoute(input: RoutePlannerInput): RouteDecision {
  const { requirements: r, registry: reg, agents, observed, host } = input;
  const maxChain = input.maxChain ?? 4;
  const k = reg.observed.priorWeight;
  const rejected: RouteDecision['rejected'] = [];
  const cands: RouteCandidate[] = [];

  for (const [agentId, agent] of Object.entries(agents)) {
    if (agent.disabled) { rejected.push({ agentId, reason: 'disabled' }); continue; }
    if (!host.runnable(agentId)) { rejected.push({ agentId, reason: 'not runnable on this host' }); continue; }
    const { key, profile } = resolveModel(reg, agentId, agent);
    const why = rejectReason(agentId, agent, profile.family, profile.status, r, reg, host.hostHas);
    if (why) { rejected.push({ agentId, reason: why }); continue; }

    const score1 = (cap: Capability) => {
      const p = priorScore(reg, agentId, agent, cap);
      return { p, ...blend(p, observed?.[agentId]?.[cap], k) };
    };
    const prim = score1(r.primary);
    const sec = (r.secondary || []).map(c => score1(c).blended);
    const quality = sec.length ? prim.blended * 0.7 + (sec.reduce((a, b) => a + b, 0) / sec.length) * 0.3 : prim.blended;
    const cost = -(COST_WEIGHT[r.budget || 'large'] * COST_INDEX[profile.costClass]);
    let affinity = 0;
    if (r.affinity?.continueFromAgent === agentId) affinity += 0.08;
    if (r.affinity?.preferFamily === profile.family) affinity += 0.03;
    if (r.affinity?.avoidFamily === profile.family) affinity -= 0.10;
    const isCooling = !!host.cooling?.(agentId);
    if (!isCooling) affinity += preferBonus(input.preferAgents, agentId);
    // Quota pressure: free above 50% used, then up to −0.3 at 100% (cooldown handles the hard stop).
    const used = host.quotaUsedPct?.(agentId) ?? 0;
    const quota = -Math.max(0, used - 50) / 50 * 0.3;
    const cooling = (isCooling ? -0.5 : 0) + quota;
    const total = quality + cost + affinity + cooling;
    cands.push({
      agentId, modelKey: key, family: profile.family, status: profile.status, score: total,
      breakdown: { prior: prim.p, observed: prim.observed, blended: quality, cost, affinity, cooling, total },
    });
  }

  cands.sort((a, b) => b.score - a.score || a.agentId.localeCompare(b.agentId));
  const bar = r.minScore ?? 0;
  let pool = cands.filter(c => c.breakdown.blended >= bar);
  const belowBar = pool.length === 0 && cands.length > 0;
  if (belowBar) pool = cands.slice(0, 2);

  const chain = pool.slice(0, maxChain).map(c => c.agentId);
  // Resilience: one provider/quota outage must not exhaust the whole chain.
  const fams = new Set(pool.slice(0, maxChain).map(c => c.family));
  if (fams.size === 1) {
    const other = cands.find(c => !fams.has(c.family) && !chain.includes(c.agentId));
    if (other) chain.push(other.agentId);
  }

  let explored = false;
  const explorePct = Math.min(Math.max(input.explorePct ?? EXPLORE_CAP_PCT, 0), EXPLORE_CAP_PCT);
  if (exploreAllowed(r) && chain.length > 1 && hashPct(input.taskId) < explorePct) {
    const minN = reg.observed.minSamples;
    const probe = pool.find(c => c.agentId !== chain[0] && (c.status === 'provisional' || (observed?.[c.agentId]?.[r.primary]?.n ?? 0) < minN));
    if (probe) {
      const i = chain.indexOf(probe.agentId);
      if (i >= 0) chain.splice(i, 1);
      chain.unshift(probe.agentId);
      explored = true;
    }
  }

  return { chain, candidates: cands, rejected, registryVersion: reg.version, belowBar, explored };
}

/**
 * Whether the agent that is about to RUN a task should get a roster persona. Decided per run, not
 * per task, because handover can move a task from a frontier rung to a small model: the persona is
 * picked lazily (keyword match first, Stage-2 router only if that misses) only for 'roster' models.
 * Per-agent `AgentConfig.personaRouting` stays as the operator override ('always' | 'never').
 */
export function wantsPersona(reg: CapabilityRegistry, agentId: string, agent: AgentConfig): boolean {
  if (agent.exec === 'script') return false;
  if (agent.personaRouting === 'always') return true;
  if (agent.personaRouting === 'never') return false;
  return resolveModel(reg, agentId, agent).profile.persona === 'roster';
}

/** Requirements for a role from the registry template, merged with task-specific bits. */
export function requirementsFor(
  reg: CapabilityRegistry, role: string,
  extra: Partial<Omit<TaskRequirements, 'role' | 'primary'>> & { source: TaskRequirements['source'] },
): TaskRequirements {
  const t = reg.roles[role] || reg.roles['generalist'];
  return {
    role, primary: t.primary, secondary: t.secondary, minScore: t.minScore,
    special: t.special, noExplore: t.noExplore,
    ...extra,
    budget: effectiveBudget(extra.budget, t.budget),
    constraints: [...(t.constraints || []), ...(extra.constraints || [])],
  };
}

/** Cross-family panel (arena runners, multi-judge review): best agent per distinct family. */
export function planPanel(input: RoutePlannerInput, size: number): string[] {
  const d = planRoute({ ...input, maxChain: Object.keys(input.agents).length, explorePct: 0 });
  const out: string[] = [];
  const seen = new Set<ModelFamily>();
  for (const c of d.candidates) {
    if (!d.chain.includes(c.agentId) || seen.has(c.family)) continue;
    seen.add(c.family); out.push(c.agentId);
    if (out.length >= size) break;
  }
  return out;
}

/** Fold one outcome into the stats (decay all of that agent×capability first). */
export function recordOutcome(stats: ObservedStats, o: RouteOutcome, halfLifeDays: number): ObservedStats {
  const prev = stats[o.agentId]?.[o.capability];
  const days = prev ? Math.max(0, (Date.parse(o.at) - Date.parse(prev.lastAt)) / 86_400_000) : 0;
  const decay = prev ? Math.pow(0.5, days / halfLifeDays) : 1;
  const a0 = prev ? 1 + (prev.alpha - 1) * decay : 1;
  const b0 = prev ? 1 + (prev.beta - 1) * decay : 1;
  const w = o.weight ?? 1;
  const alpha = a0 + (o.result === 'pass' ? w : 0);
  const beta = b0 + (o.result === 'fail' ? w : 0);
  const next: ObservedStat = { agentId: o.agentId, capability: o.capability, alpha, beta, n: alpha + beta - 2, lastAt: o.at };
  return { ...stats, [o.agentId]: { ...(stats[o.agentId] || {}), [o.capability]: next } };
}
