/**
 * Rate-limited pending-task auto-reassignment — the PURE decision.
 *
 * A `pending` task pinned to an agent that is cooling down on a rate limit used to
 * sit held until the window reset (or until someone clicked ⇄ Reassign). This
 * module decides whether to move it and where; Dispatcher.reassignRateLimitedPending
 * supplies the host facts and applies the move through Store.reassignTask, which is
 * the single owner of the "move a pending task to another agent" mutation.
 *
 * Kept free of Store/Dispatcher so every guard is unit-testable with plain data.
 * See RateLimitReassignConfig in ../types.ts for the architecture note.
 */
import type { AgentConfig, RateLimitReassignConfig, RateLimitReassignDecision, RateLimitReassignmentRecord } from '../types.js';

export const DEFAULT_REASSIGN_MAX_HOPS = 2;
export const DEFAULT_REASSIGN_MIN_COOLDOWN_SECONDS = 300;

/** Everything the decision needs, as data + predicates (no Store access). */
export interface RateLimitReassignInput {
  /** The task's context (read only). */
  ctx: Record<string, any>;
  /** Canonical id of the pinned agent. */
  from: string;
  /** Store.agentCooldownUntil(from) — undefined when the agent has room. */
  cooldownUntil: string | undefined;
  now: number;
  config: RateLimitReassignConfig | undefined;
  agents: Record<string, Pick<AgentConfig, 'location' | 'exec' | 'disabled'>>;
  /** Agents sharing an orchestration tier with `from` (strongest tier first). */
  tierPeers: string[];
  /** The task's resolved role chain (Dispatcher.chainFor) — the agents configured for its work. */
  roleChain: string[];
  isCooling: (id: string) => boolean;
  /** agentRunnableHere: registered, enabled, local, exec set, CLI installed. */
  isRunnable: (id: string) => boolean;
  /** True when the agent has a free execution slot right now. */
  hasSlack: (id: string) => boolean;
  /** Model family (tiers.agentFamily) — continuity of capability across the move. */
  familyOf: (id: string) => string;
}

/** Agents this task must not be moved to: ones that already failed it or held it. */
export function excludedAgents(ctx: Record<string, any>, from: string): Set<string> {
  const out = new Set<string>([from]);
  for (const f of Array.isArray(ctx.failedAgents) ? ctx.failedAgents : []) {
    if (f && typeof f.agent === 'string') out.add(f.agent);
  }
  for (const r of reassignmentHistory(ctx)) out.add(r.from);
  return out;
}

/** Prior automatic moves recorded on the task (tolerates malformed context). */
export function reassignmentHistory(ctx: Record<string, any>): RateLimitReassignmentRecord[] {
  const list = ctx?.rateLimitReassignments;
  return Array.isArray(list) ? list.filter(r => r && typeof r.from === 'string' && typeof r.to === 'string') : [];
}

/** A pin names an agent on THIS host (local location, or the `local-` machine prefix). */
function isLocalOrigin(id: string, b: Pick<AgentConfig, 'location'> | undefined): boolean {
  return b?.location === 'local' || id.startsWith('local-');
}

export function decideRateLimitReassign(input: RateLimitReassignInput): RateLimitReassignDecision {
  const { ctx, from, cooldownUntil, now, agents } = input;
  const cfg = input.config || {};
  if (cfg.enabled === false) return { action: 'hold', why: 'disabled' };
  if (ctx.autoReassignOnRateLimit === false) return { action: 'hold', why: 'opted-out' };
  const until = cooldownUntil ? Date.parse(cooldownUntil) : NaN;
  if (!cooldownUntil || !Number.isFinite(until) || until <= now) return { action: 'hold', why: 'not-cooling' };
  const minMs = Math.max(0, cfg.minCooldownSeconds ?? DEFAULT_REASSIGN_MIN_COOLDOWN_SECONDS) * 1000;
  if (until - now < minMs) return { action: 'hold', why: 'cooldown-ending' };
  const maxHops = Math.max(0, cfg.maxHops ?? DEFAULT_REASSIGN_MAX_HOPS);
  if (reassignmentHistory(ctx).length >= maxHops) return { action: 'hold', why: 'max-hops' };
  // A task pinned to another machine's agent may need that machine's files: never move it here.
  if (!isLocalOrigin(from, agents[from])) return { action: 'hold', why: 'remote-origin' };

  const excluded = excludedAgents(ctx, from);
  const tierSet = new Set(input.tierPeers);
  const pool: string[] = [];
  for (const id of [...input.tierPeers, ...input.roleChain]) {
    if (pool.includes(id) || excluded.has(id)) continue;
    const b = agents[id];
    if (!b || b.disabled || b.location !== 'local') continue;   // local→local only
    if (!input.isRunnable(id) || input.isCooling(id)) continue;
    pool.push(id);
  }
  if (!pool.length) return { action: 'hold', why: 'no-eligible-agent' };

  const fromFamily = input.familyOf(from);
  const rank = (id: string) => [
    input.familyOf(id) === fromFamily ? 0 : 1,   // same model family first (capability continuity)
    input.hasSlack(id) ? 0 : 1,                   // then an agent that can start now
    pool.indexOf(id),                             // then configured preference order
  ];
  const to = [...pool].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
  })[0];
  const basis: RateLimitReassignmentRecord['basis'] = input.familyOf(to) === fromFamily ? 'same-family'
    : tierSet.has(to) ? 'tier-peer' : 'role-chain';
  return {
    action: 'reassign',
    to,
    record: { at: new Date(now).toISOString(), from, to, cooldownUntil: new Date(until).toISOString(), basis, reason: 'rate-limited' },
  };
}
