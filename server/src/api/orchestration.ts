import { Router } from 'express';
import type { Config } from '../types.js';
import type { Task } from '../types.js';
import {
  autoRouteConfig, pinPolicy, pinSunset, COWORK_ORCHESTRATION_VERSION, personaScope,
  hasLegacyPin, loadRegistry, loadStats, planTask, roleForContext,
  type AutoRouteMode, type LegacyPinPolicy, type PlanHost,
} from '../core/auto-route.js';
import { EXPLORE_CAP_PCT, type CapabilityRegistry } from '../core/capabilities.js';
import { guessWorkRole, resolveWorkRoles } from '../core/work-roles.js';
import { agentRunnableHere } from '../core/agent-availability.js';

/**
 * Cowork v2.0 dashboard-facing orchestration API (V2-UI-UX-RECOMMENDATIONS R3/R4/R9/R10).
 * Every handler is read-only: nothing here creates, edits or routes a task.
 */

const MODES: AutoRouteMode[] = ['off', 'shadow', 'on'];
const PIN_POLICIES: LegacyPinPolicy[] = ['honor', 'convert', 'reject'];

export interface OrchestrationStatus {
  version: string;
  mode: AutoRouteMode;
  /** Effective policy now (a closed 'convert' window reads 'reject'). */
  pinPolicy: LegacyPinPolicy;
  /** Configured policy (what the settings panel edits). */
  legacyPins: LegacyPinPolicy;
  /** ISO Sunset of exact-agent pins, or null before p2ShippedAt is set. */
  sunset: string | null;
  p2ShippedAt: string | null;
  deprecationDays: number;
  /** Effective trial share (config value clamped to the hard cap). */
  explorePct: number;
  exploreCapPct: number;
  personaScope: 'all' | 'roster-models';
}

export function orchestrationStatus(config: Pick<Config, 'orchestration'>, now: number = Date.now()): OrchestrationStatus {
  const ar = autoRouteConfig(config);
  const sunset = pinSunset(ar);
  const raw = typeof ar.explorePct === 'number' && Number.isFinite(ar.explorePct) ? ar.explorePct : EXPLORE_CAP_PCT;
  return {
    version: COWORK_ORCHESTRATION_VERSION,
    mode: ar.mode,
    pinPolicy: pinPolicy(ar, now),
    legacyPins: ar.legacyPins,
    sunset: sunset ? sunset.toISOString() : null,
    p2ShippedAt: ar.p2ShippedAt || null,
    deprecationDays: ar.deprecationDays ?? 7,
    explorePct: Math.max(0, Math.min(EXPLORE_CAP_PCT, raw)),
    exploreCapPct: EXPLORE_CAP_PCT,
    personaScope: personaScope(ar),
  };
}

/**
 * Validate `orchestration.autoRoute` before a config save (R4). The dispatcher treats any
 * mode other than off/shadow as "on" while internal spawners need exactly "on", so a typo
 * like "On" silently splits behaviour; reject it instead. Returns human-readable errors.
 */
export function validateAutoRoute(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['orchestration.autoRoute must be an object'];
  const ar = raw as Record<string, unknown>;
  const errs: string[] = [];
  if (ar.mode !== undefined && !MODES.includes(ar.mode as AutoRouteMode)) {
    errs.push(`orchestration.autoRoute.mode must be one of ${MODES.join(' | ')} (got ${JSON.stringify(ar.mode)})`);
  }
  if (ar.legacyPins !== undefined && !PIN_POLICIES.includes(ar.legacyPins as LegacyPinPolicy)) {
    errs.push(`orchestration.autoRoute.legacyPins must be one of ${PIN_POLICIES.join(' | ')} (got ${JSON.stringify(ar.legacyPins)})`);
  }
  if (ar.p2ShippedAt !== undefined && ar.p2ShippedAt !== null && ar.p2ShippedAt !== ''
    && (typeof ar.p2ShippedAt !== 'string' || !Number.isFinite(Date.parse(ar.p2ShippedAt)))) {
    errs.push('orchestration.autoRoute.p2ShippedAt must be an ISO date');
  }
  if (ar.deprecationDays !== undefined
    && !(typeof ar.deprecationDays === 'number' && Number.isInteger(ar.deprecationDays) && ar.deprecationDays >= 0 && ar.deprecationDays <= 365)) {
    errs.push('orchestration.autoRoute.deprecationDays must be an integer 0-365');
  }
  if (ar.explorePct !== undefined
    && !(typeof ar.explorePct === 'number' && ar.explorePct >= 0 && ar.explorePct <= EXPLORE_CAP_PCT)) {
    errs.push(`orchestration.autoRoute.explorePct must be a number 0-${EXPLORE_CAP_PCT} (hard cap)`);
  }
  if (ar.personaScope !== undefined && !['all', 'roster-models'].includes(ar.personaScope as string)) {
    errs.push('orchestration.autoRoute.personaScope must be all | roster-models');
  }
  return errs;
}

// ── R9: read-only route preview ─────────────────────────────────────────────

export interface RoutePreview {
  /** Always true before creation: the real role comes from the LLM router after the task exists. */
  estimate: boolean;
  role: string;
  /** Where the role came from: the caller's context, or a keyword guess on the title + description. */
  roleSource: 'context' | 'keyword';
  budget: string | null;
  chain: string[];
  belowBar: boolean;
  /** Trial picks are random per task; a preview never takes one, so this is always false. */
  explored: false;
  reasons: string[];
  rejected: Array<{ agentId: string; reason: string }>;
  mode: AutoRouteMode;
}

/**
 * Plan a would-be task without creating, saving or routing anything (V2-UI R9).
 * Same planner + host facts as the dispatcher; exploration is disabled so the answer is stable.
 */
export function routePreview(
  config: Config, reg: CapabilityRegistry, body: { title?: unknown; description?: unknown; context?: unknown }, host: PlanHost,
): RoutePreview {
  const ctxIn = body.context && typeof body.context === 'object' && !Array.isArray(body.context) ? { ...(body.context as Record<string, any>) } : {};
  delete ctxIn.agent; delete ctxIn.agentAuto; delete ctxIn.route;   // a preview is for Auto; pins skip the planner
  const text = `${typeof body.title === 'string' ? body.title : ''}\n${typeof body.description === 'string' ? body.description : ''}`;
  const fromCtx = roleForContext(reg, ctxIn, typeof ctxIn.persona === 'string' ? ctxIn.persona : undefined);
  let roleSource: RoutePreview['roleSource'] = 'context';
  if (fromCtx === 'generalist' && !ctxIn.requirements) {
    const guess = guessWorkRole(text, resolveWorkRoles((config.orchestration as any)?.workRoles));
    if (guess && reg.roles[guess]) { ctxIn.workRole = guess; roleSource = 'keyword'; }
  }
  const cfg = { orchestration: { ...config.orchestration, autoRoute: { ...(config.orchestration as any)?.autoRoute, explorePct: 0 } } } as Pick<Config, 'orchestration'>;
  const { requirements, decision } = planTask(reg, cfg, { id: 'route-preview', context: ctxIn }, host,
    typeof ctxIn.persona === 'string' ? ctxIn.persona : undefined);
  return {
    estimate: true,
    role: requirements.role,
    roleSource,
    budget: requirements.budget || null,
    chain: decision.chain,
    belowBar: decision.belowBar,
    explored: false,
    reasons: decision.candidates.slice(0, 3).map(c => `${c.agentId} ${c.score.toFixed(3)}`),
    rejected: decision.rejected.slice(0, 8),
    mode: autoRouteConfig(config).mode,
  };
}

// ── R10: routing health (Overview card) ─────────────────────────────────────

export interface RoutingHealth {
  windowDays: number;
  since: string;
  /** Tasks created in the window, split by how they were routed. */
  created: number;
  auto: number;
  pinned: number;
  pinnedPct: number | null;
  /** Tasks the v2 planner actually routed (context.route frozen). */
  routed: number;
  trials: { total: number; approved: number; changesRequested: number; failed: number; pending: number };
  belowBar: number;
  /** Per role: the agent that most often led the planned chain, with its count. */
  topAgentByRole: Array<{ role: string; agent: string; count: number; of: number }>;
  /** Recurring tasks and lock-mode recipes that still hold an exact-agent pin. */
  pinsToMigrate: Array<{ kind: 'recurring' | 'recipe'; id: string; name: string; agent: string }>;
}

const isRecurring = (t: Task) => !!(t.recurrence || t.loopIntervalHours);

export function routingHealth(
  tasks: Task[], recipes: Array<{ id: string; name?: string; archived?: boolean; carry?: { agent?: string; agentMode?: string } }>,
  now: number = Date.now(), windowDays = 7,
): RoutingHealth {
  const since = now - windowDays * 86_400_000;
  const recent = tasks.filter(t => Date.parse(t.createdAt) >= since);
  let auto = 0, pinned = 0, routed = 0, belowBar = 0;
  const trials = { total: 0, approved: 0, changesRequested: 0, failed: 0, pending: 0 };
  const lead: Record<string, Record<string, number>> = {};
  for (const t of recent) {
    const c: Record<string, any> = t.context || {};
    if (hasLegacyPin(c) || typeof c.legacyPin === 'string') pinned++; else auto++;
    const chain = Array.isArray(c.route?.chain) ? c.route.chain : [];
    if (!chain.length) continue;
    routed++;
    if (c.route.belowBar) belowBar++;
    if (c.route.explored) {
      trials.total++;
      const v = c.specVerdict?.verdict;
      if (v === 'APPROVED') trials.approved++;
      else if (v === 'CHANGES_REQUESTED') trials.changesRequested++;
      else if (t.status === 'rejected') trials.failed++;
      else trials.pending++;
    }
    const role = typeof c.requirements?.role === 'string' ? c.requirements.role : (typeof c.workRole === 'string' ? c.workRole : 'unknown');
    const head = String(chain[0]);
    (lead[role] ||= {})[head] = (lead[role][head] || 0) + 1;
  }
  const topAgentByRole = Object.entries(lead).map(([role, m]) => {
    const [agent, count] = Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    return { role, agent, count, of: Object.values(m).reduce((a, b) => a + b, 0) };
  }).sort((a, b) => b.of - a.of || a.role.localeCompare(b.role));
  const pinsToMigrate: RoutingHealth['pinsToMigrate'] = [];
  for (const t of tasks) {
    if (isRecurring(t) && t.status === 'scheduled' && hasLegacyPin(t.context)) {
      pinsToMigrate.push({ kind: 'recurring', id: t.id, name: t.title, agent: String(t.context!.agent) });
    }
  }
  for (const r of recipes) {
    if (!r.archived && r.carry?.agentMode === 'lock' && r.carry.agent) pinsToMigrate.push({ kind: 'recipe', id: r.id, name: r.name || r.id, agent: r.carry.agent });
  }
  const created = recent.length;
  return {
    windowDays, since: new Date(since).toISOString(), created, auto, pinned,
    pinnedPct: created ? Math.round((pinned / created) * 1000) / 10 : null,
    routed, trials, belowBar, topAgentByRole, pinsToMigrate,
  };
}

export interface OrchestrationDeps {
  listTasks?: () => Task[];
  listRecipes?: () => Array<{ id: string; name?: string; archived?: boolean; carry?: { agent?: string; agentMode?: string } }>;
  cooling?: (agentId: string) => boolean;
  /** Same quota-pressure signal the dispatcher plans with (Dispatcher.quotaUsedPct). */
  quotaUsedPct?: (agentId: string) => number | undefined;
  /** Test seam: defaults to the dispatcher's registry (repo default + live overlay). */
  registry?: () => CapabilityRegistry;
}

export function createOrchestrationRouter(getConfig: () => Config, deps: OrchestrationDeps = {}): Router {
  const router = Router();
  router.get('/orchestration/status', (_req, res) => {
    res.json(orchestrationStatus(getConfig()));
  });

  // R9: read-only preview of the route Auto would plan. Creates and changes nothing.
  router.post('/route/preview', (req, res) => {
    const config = getConfig();
    let reg: CapabilityRegistry;
    try {
      const ar = autoRouteConfig(config);
      reg = deps.registry ? deps.registry() : loadRegistry({ repoPath: ar.registryPath || undefined, livePath: ar.registryPath ? '' : undefined });
    } catch (e: any) {
      return res.status(503).json({ error: `capability registry unavailable: ${e?.message || e}` });
    }
    try {
      const host: PlanHost = {
        runnable: (id) => agentRunnableHere(config, id),
        cooling: deps.cooling,
        quotaUsedPct: deps.quotaUsedPct,
        observed: deps.registry ? undefined : loadStats(),
      };
      res.json(routePreview(config, reg, req.body || {}, host));
    } catch (e: any) {
      res.status(400).json({ error: e?.message || String(e) });
    }
  });

  // R10: routing health for the Overview card (Auto vs pinned share, trials, below-bar, top agents).
  router.get('/orchestration/health', (req, res) => {
    const days = Math.max(1, Math.min(90, parseInt(String(req.query.days || '7'), 10) || 7));
    res.json(routingHealth(deps.listTasks ? deps.listTasks() : [], deps.listRecipes ? deps.listRecipes() : [], Date.now(), days));
  });
  return router;
}
