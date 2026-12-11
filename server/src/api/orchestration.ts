import { Router } from 'express';
import type { Config } from '../types.js';
import {
  autoRouteConfig, pinPolicy, pinSunset, COWORK_ORCHESTRATION_VERSION, personaScope,
  type AutoRouteMode, type LegacyPinPolicy,
} from '../core/auto-route.js';
import { EXPLORE_CAP_PCT } from '../core/capabilities.js';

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

export function createOrchestrationRouter(getConfig: () => Config): Router {
  const router = Router();
  router.get('/orchestration/status', (_req, res) => {
    res.json(orchestrationStatus(getConfig()));
  });
  return router;
}
