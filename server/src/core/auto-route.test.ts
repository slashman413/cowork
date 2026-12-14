import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Dispatcher } from './dispatcher.js';
import { planRoute, requirementsFor, wantsPersona, EXPLORE_CAP_PCT, effectiveBudget, type CapabilityRegistry } from './capabilities.js';
import {
  loadRegistry, validateRegistry, pinPolicy, pinSunset, convertLegacyPinContext, internalRequirements,
  requirementsForTask, planTask, autoRouteConfig, personaScope, REPO_REGISTRY_PATH, COWORK_ORCHESTRATION_VERSION,
} from './auto-route.js';
import { cardId, roleCard, isCardId } from './role-cards.js';
import type { AgentConfig, Config, Task } from '../types.js';

/**
 * Cowork v2.0 auto-orchestration: capability routing, budget ceilings, the 5% exploration cap,
 * legacy-pin conversion + 7-day deprecation window, internal spawner requirements, and the
 * qwen3.8-27b-only persona scope (role cards). Fleet fixture = the live 2026-12-11 registry.
 */

const A = (location: 'local' | 'remote', exec: AgentConfig['exec'], model: string, disabled = false) =>
  ({ location, exec, model, description: '', ...(disabled ? { disabled } : {}) }) as AgentConfig;

const FLEET: Record<string, AgentConfig> = {
  'local-cc-opus-5-5': A('local', 'claude', 'claude-opus-5-5'),
  'local-cc-sonnet-5-5': A('local', 'claude', 'claude-sonnet-5-5'),
  'local-cc-haiku-5-5': A('local', 'claude', 'claude-haiku-5-5', true),
  'local-dsh-qwen3-8-27b': A('local', 'dsh' as any, 'qwen3.8-27b'),
  'local-hermes-qwen3.8-27b': A('local', 'hermes', 'qwen3.8-27b'),
  'local-agy-claude-opus-5-5': A('local', 'agy', 'claude-opus-5-5'),
  'local-agy-claude-sonnet-5-5': A('local', 'agy', 'claude-sonnet-5-5'),
  'local-codex-gpt-5-6-terra': A('remote', 'codex', 'gpt-5.6-terra'),
  'local-codex-gpt-6-luna': A('remote', 'codex', 'gpt-6-luna'),
  'local-agy-gemini-4-hydrogen': A('local', 'agy', 'gemini-4-hydrogen'),
  'local-agy-gemini-4-neon': A('local', 'agy', 'gemini-4-neon'),
  'local-agy-gemini-4-carbon': A('local', 'agy', 'gemini-4-carbon'),
  'local-agy-gemini-pro-orchestrator-neon': A('local', 'agy', 'gemini-pro-orchestrator-neon'),
  'local-script-eval-harness': { location: 'local', exec: 'script', model: '', description: '', command: ['x'] } as AgentConfig,
};

const reg: CapabilityRegistry = loadRegistry({ repoPath: REPO_REGISTRY_PATH, livePath: '' });
const host = { runnable: () => true };
const chainOf = (role: string, extra: Record<string, any> = {}, taskId = 'fixed-task') =>
  planRoute({ taskId, registry: reg, agents: FLEET, host, explorePct: 0, requirements: requirementsFor(reg, role, { source: 'template', ...extra }) }).chain;
const cfg = (autoRoute: Record<string, any> = {}, extra: Record<string, any> = {}) =>
  ({ orchestration: { agents: FLEET, autoRoute, ...extra } }) as unknown as Config;

test('v2.0 marker and the shipped registry validate', () => {
  assert.equal(COWORK_ORCHESTRATION_VERSION, '2.0');
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../package.json'), 'utf8'));
  assert.match(pkg.version, /^2\./);
  assert.deepEqual(validateRegistry(reg), []);
  assert.ok(validateRegistry({ ...reg, roles: {} }).length > 0, 'missing generalist fallback is rejected');
});

test('capability routing: coding / planning / orchestration / review heads', () => {
  assert.equal(chainOf('feature', { budget: 'large' })[0], 'local-cc-opus-5-5');
  assert.ok(chainOf('feature', { budget: 'large' }).includes('local-cc-sonnet-5-5'), 'Sonnet is in the coding chain (was in no tier)');
  assert.equal(chainOf('hardest', { budget: 'large' })[0], 'local-cc-opus-5-5');
  const orch = chainOf('orchestrator', { budget: 'large' });
  assert.ok(orch.includes('local-agy-gemini-pro-orchestrator-neon'), orch.join(','));
  assert.ok(!chainOf('feature').includes('local-script-eval-harness'), 'servesOnly agent never serves other roles');
  assert.deepEqual(chainOf('eval-harness'), ['local-script-eval-harness']);
});

test('budget ceilings (CEO decision 2): research → Sonnet, mechanical → Hydrogen, even at budget large', () => {
  assert.equal(effectiveBudget('large', 'small'), 'small');
  assert.equal(effectiveBudget(undefined, 'small'), 'small');
  assert.equal(effectiveBudget('large', undefined), 'large');
  const research = chainOf('research', { budget: 'large' });
  assert.equal(research[0], 'local-cc-sonnet-5-5', research.join(','));
  assert.ok(research.includes('local-cc-opus-5-5'), 'Opus stays a fallback');
  assert.equal(chainOf('mechanical', { budget: 'large' })[0], 'local-agy-gemini-4-hydrogen');
  assert.equal(requirementsFor(reg, 'research', { source: 'template', budget: 'large' }).budget, 'small');
});

test('cross-family review: a claude executor is never judged by claude', () => {
  const r = requirementsForTask(reg, cfg(), { context: { role: 'goal-attention', reviewOf: 'local-cc-opus-5-5 [claude]' } });
  assert.deepEqual(r.constraints, [{ kind: 'notFamily', value: 'claude' }]);
  const d = planRoute({ taskId: 't', registry: reg, agents: FLEET, host, requirements: r });
  assert.ok(d.chain.length > 0);
  for (const id of d.chain) assert.ok(!/claude/.test(FLEET[id].model || ''), `${id} is claude`);
});

test('5% unproven-model cap (CEO decision 1): config asking 50% still explores ≤ 5%, never for review/judging/hardest', () => {
  const N = 2000;
  let explored = 0;
  for (let i = 0; i < N; i++) {
    const d = planRoute({ taskId: `task-${i}`, registry: reg, agents: FLEET, host, explorePct: 50, requirements: requirementsFor(reg, 'feature', { source: 'template' }) });
    if (d.explored) explored++;
  }
  assert.ok(explored > 0, 'exploration happens at all');
  assert.ok(explored / N <= (EXPLORE_CAP_PCT + 1) / 100, `explored ${explored}/${N}`);
  for (const role of ['spec-judge', 'goal-judger', 'goal-attention', 'hardest']) {
    for (let i = 0; i < 300; i++) {
      const d = planRoute({ taskId: `j-${i}`, registry: reg, agents: FLEET, host, explorePct: 100, requirements: requirementsFor(reg, role, { source: 'template' }) });
      assert.equal(d.explored, false, `${role} explored`);
    }
  }
});

test('pin deprecation window (CEO decision 3): convert for 7 days after P2, then reject', () => {
  const ar = autoRouteConfig(cfg({ mode: 'on', legacyPins: 'convert', p2ShippedAt: '2026-12-11T00:00:00Z' }));
  assert.equal(ar.deprecationDays, 7);
  assert.equal(pinSunset(ar)!.toISOString(), '2026-12-18T00:00:00.000Z');
  assert.equal(pinPolicy(ar, Date.parse('2026-12-17T23:59:59Z')), 'convert');
  assert.equal(pinPolicy(ar, Date.parse('2026-12-18T00:00:00Z')), 'reject');
  assert.equal(pinPolicy({ ...ar, p2ShippedAt: undefined }, Date.parse('2027-06-01')), 'convert', 'window starts only once P2 shipped');
  assert.equal(pinPolicy({ ...ar, legacyPins: 'honor' }), 'honor');
});

test('legacy pin → requirements: local pin keeps location:local, no agent id left', () => {
  const next = convertLegacyPinContext(reg, cfg(), { agent: 'local-cc-opus-5-5', agentAuto: false, workRole: 'bug-fix' });
  assert.equal(next.agent, undefined);
  assert.equal(next.agentAuto, undefined);
  assert.equal(next.legacyPin, 'local-cc-opus-5-5');
  assert.equal(next.requirements.role, 'bug-fix');
  assert.equal(next.requirements.source, 'migrated-pin');
  assert.deepEqual(next.requirements.constraints, [{ kind: 'location', value: 'local' }]);
  assert.equal(next.requirements.affinity.preferFamily, 'claude');
  const remote = convertLegacyPinContext(reg, cfg(), { agent: 'local-codex-gpt-5-6-terra' });
  assert.deepEqual(remote.requirements.constraints, [{ kind: 'location', value: 'remote' }]);
  // dispatcher-published rungs are not pins
  const auto = { agent: 'local-codex-gpt-5-6-terra', agentAuto: true };
  assert.equal(convertLegacyPinContext(reg, cfg(), auto), auto);
});

test('internal spawners get requirements only when v2 routing is on', () => {
  assert.equal(internalRequirements(cfg({ mode: 'off' }), 'goal-judger'), undefined);
  assert.equal(internalRequirements(cfg({ mode: 'shadow' }), 'goal-judger'), undefined);
  const j = internalRequirements(cfg({ mode: 'on' }), 'goal-judger', {}, () => reg)!;
  assert.equal(j.primary, 'review');
  assert.equal(j.noExplore, true);
  const a = internalRequirements(cfg({ mode: 'on' }), 'goal-attention', { reviewOf: 'local-agy-gemini-4-neon' }, () => reg)!;
  assert.deepEqual(a.constraints, [{ kind: 'notFamily', value: 'gemini' }]);
});

test('persona scope: roster personas only for qwen3.8-27b; role cards for its weak picks', () => {
  assert.equal(wantsPersona(reg, 'local-dsh-qwen3-8-27b', FLEET['local-dsh-qwen3-8-27b']), true);
  assert.equal(wantsPersona(reg, 'local-hermes-qwen3.8-27b', FLEET['local-hermes-qwen3.8-27b']), true);
  for (const id of ['local-cc-opus-5-5', 'local-cc-sonnet-5-5', 'local-agy-gemini-4-neon', 'local-codex-gpt-5-6-terra', 'local-agy-gemini-4-hydrogen']) {
    assert.equal(wantsPersona(reg, id, FLEET[id]), false, id);
  }
  assert.equal(personaScope(autoRouteConfig(cfg({ mode: 'on' }))), 'roster-models');
  assert.equal(personaScope(autoRouteConfig(cfg({ mode: 'off' }))), 'all');
  assert.equal(cardId('bug-fix'), 'card:bug-fix');
  assert.equal(cardId('nope'), 'card:generalist');
  assert.ok(isCardId('card:feature'));
  for (const r of ['bug-fix', 'feature', 'research', 'prose', 'mechanical', 'hardest', 'generalist', 'perf-issue']) {
    assert.ok(roleCard(r).length <= 900, `${r} card ≤ 900 chars`);
    assert.match(roleCard(r), /STATUS/);
  }
});

// ── Dispatcher integration ───────────────────────────────────────────────────

function harness(autoRoute: Record<string, any>) {
  const tasks = new Map<string, Task>();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ar-'));
  const store = {
    getTask: (id: string) => tasks.get(id) || null,
    saveTask: (t: Task) => { tasks.set(t.id, t); },
    getPersona: (slug: string) => slug === 'engineering-backend-architect'
      ? { slug, name: 'Backend Architect', division: 'engineering', persona: '# Backend Architect\nROSTER-PERSONA-TEXT', sourcePath: '' } : null,
    agentCooldownUntil: () => undefined,
    divisionIds: () => [], getDivisions: () => ({}), personasInDivision: () => [],
  };
  const config = {
    server: { port: 6868 },
    paths: { status: dir, artifacts: path.join(dir, 'artifacts') },
    inbox: { maxRetries: 3 },
    orchestration: {
      agents: FLEET, roleChains: { generalist: { description: 'g', agents: [] } }, defaultChain: ['local-agy-gemini-4-neon'],
      classifier: { enabled: false }, autoRoute: { registryPath: REPO_REGISTRY_PATH, explorePct: 0, ...autoRoute },
    },
  } as unknown as Config;
  const d = new Dispatcher(config, store as any, {} as any);
  (d as any).planHost = () => ({ runnable: () => true, cooling: () => false });
  const put = (context: Record<string, any>): Task => {
    const t = { id: `t-${tasks.size}-abcdef`, title: 'Fix the login bug', description: 'do it', status: 'pending', context, from: { platform: 'x', agent: 'y' }, to: {} } as unknown as Task;
    tasks.set(t.id, t);
    return t;
  };
  return { d, put, tasks };
}

test('dispatcher (mode on): legacy pin converted, chain planned + frozen on context.route', () => {
  const { d, put } = harness({ mode: 'on', legacyPins: 'convert', p2ShippedAt: new Date().toISOString() });
  const t = put({ agent: 'local-cc-opus-5-5', agentAuto: false, persona: 'engineering-backend-architect', workRole: 'research' });
  const out: Task = (d as any).applyAutoRoute(t);
  assert.equal(out.context.agent, undefined);
  assert.equal(out.context.legacyPin, 'local-cc-opus-5-5');
  assert.equal(out.context.requirements.role, 'research');
  assert.deepEqual(out.context.requirements.constraints, [{ kind: 'location', value: 'local' }]);
  assert.ok(out.context.route.chain.length > 0);
  for (const id of out.context.route.chain) assert.equal(FLEET[id].location, 'local', `${id} must be local`);
  // chainFor now serves the frozen chain
  assert.deepEqual((d as any).chainFor('engineering-backend-architect', 'engineering', out.context), out.context.route.chain);
});

test('dispatcher (mode on, honor): pins untouched; (mode off): nothing written', () => {
  const h1 = harness({ mode: 'on', legacyPins: 'honor' });
  const t1 = h1.put({ agent: 'local-cc-opus-5-5', agentAuto: false });
  assert.equal((h1.d as any).applyAutoRoute(t1).context.agent, 'local-cc-opus-5-5');
  const h2 = harness({ mode: 'off' });
  const t2 = h2.put({ persona: 'engineering-backend-architect', workRole: 'feature' });
  assert.deepEqual((h2.d as any).applyAutoRoute(t2).context, { persona: 'engineering-backend-architect', workRole: 'feature' });
});

test('dispatcher (mode shadow): records routeShadow, does not change routing', () => {
  const { d, put } = harness({ mode: 'shadow' });
  const t = put({ persona: 'engineering-backend-architect', workRole: 'mechanical' });
  const out: Task = (d as any).applyAutoRoute(t);
  assert.equal(out.context.route, undefined);
  assert.equal(out.context.routeShadow.chain[0], 'local-agy-gemini-4-hydrogen');
  assert.equal(typeof out.context.routeShadow.agrees, 'boolean');
});

test('buildPrompt (mode on): qwen keeps roster persona, frontier gets the role line, qwen fallback gets a card', () => {
  const { d, put } = harness({ mode: 'on' });
  const plan = (agentId: string, persona = 'engineering-backend-architect') =>
    ({ persona, division: 'engineering', isRoster: persona !== 'generalist', exec: FLEET[agentId].exec, agentId });
  const routed = put({ persona: 'engineering-backend-architect', personaMatch: 'router', workRole: 'bug-fix' });
  assert.match((d as any).buildPrompt(routed, plan('local-dsh-qwen3-8-27b')), /ROSTER-PERSONA-TEXT/);
  const opus = (d as any).buildPrompt(routed, plan('local-cc-opus-5-5'));
  assert.doesNotMatch(opus, /ROSTER-PERSONA-TEXT/);
  assert.match(opus, /You are the "engineering-backend-architect" agent/);
  const fallback = put({ persona: 'generalist', personaMatch: 'fallback', workRole: 'bug-fix' });
  const qwenCard = (d as any).buildPrompt(fallback, plan('local-dsh-qwen3-8-27b', 'generalist'));
  assert.ok(qwenCard.includes(roleCard('bug-fix')), 'qwen gets the bug-fix card');
  const opusFallback = (d as any).buildPrompt(fallback, plan('local-cc-opus-5-5', 'generalist'));
  assert.ok(!opusFallback.includes(roleCard('bug-fix')), 'no card overhead for frontier models');
  const kw = put({ persona: 'engineering-backend-architect', personaMatch: 'keyword', workRole: 'feature' });
  assert.ok((d as any).buildPrompt(kw, plan('local-dsh-qwen3-8-27b')).includes(roleCard('feature')), 'keyword guess → card for qwen');
});

test('router retry (QWEN O2): an empty reply is retried once in mode on, never in mode off', async () => {
  for (const [mode, expectCalls] of [['on', 2], ['off', 1]] as const) {
    const { d } = harness({ mode });
    let calls = 0;
    (d as any).askRouterOnce = async () => { calls++; return calls === 1 ? '' : 'engineering'; };
    const out = await (d as any).askRouter('p', 1000);
    assert.equal(calls, expectCalls, mode);
    assert.equal(out, mode === 'on' ? 'engineering' : '');
  }
});

test('planTask excludes agents that already failed this task', () => {
  const t = { id: 'x', context: { workRole: 'mechanical', failedAgents: ['local-agy-gemini-4-hydrogen'] } };
  const { decision } = planTask(reg, cfg({ mode: 'on' }), t, { runnable: () => true });
  assert.ok(!decision.chain.includes('local-agy-gemini-4-hydrogen'));
});

// ── Operator preference: Auto picks Gemini Neon ahead of Opus (task 6aa657c3) ──────────────────
// The CEO's Auto tasks went to Opus because the registry priors rank it ~0.05 above Neon on every
// coding role and nothing else in the score could close that gap. preferAgents is the soft knob.

const NEON = 'local-agy-gemini-4-neon';
const ORCH_NEON = 'local-agy-gemini-pro-orchestrator-neon';
const OPUS = 'local-cc-opus-5-5';
const PREFER = { [NEON]: 0.08, [ORCH_NEON]: 0.08 };
const planHead = (ctx: Record<string, any>, ar: Record<string, any> = {}, h: Record<string, any> = {}) =>
  planTask(reg, cfg({ explorePct: 0, ...ar }), { id: 'fixed-task', context: ctx }, { runnable: () => true, ...h }).decision;

test('auto preference: without preferAgents Opus still heads coding (default unchanged)', () => {
  for (const workRole of ['bug-fix', 'feature']) assert.equal(planHead({ workRole }).chain[0], OPUS, workRole);
});

test('auto preference: preferAgents puts Gemini Neon ahead of Opus for eligible Auto roles; Opus stays as fallback', () => {
  for (const workRole of ['bug-fix', 'feature', 'perf-issue', 'research', 'prose']) {
    const d = planHead({ workRole }, { preferAgents: PREFER });
    assert.equal(d.chain[0], NEON, `${workRole}: ${d.chain.join(' > ')}`);
    assert.ok(d.chain.some(id => !id.startsWith('local-agy-gemini')), `${workRole}: a non-gemini fallback stays in the chain`);
  }
  // generalist (no work role) as well
  assert.equal(planHead({ tier: 'standard' }, { preferAgents: PREFER }).chain[0], NEON);
  // orchestration → the orchestrator-tuned Neon
  assert.equal(planHead({ workRole: 'orchestrator' }, { preferAgents: PREFER }).chain[0], ORCH_NEON);
  // the bonus never lowers the minScore bar: it is not part of breakdown.blended
  const c = planHead({ workRole: 'bug-fix' }, { preferAgents: PREFER }).candidates.find(x => x.agentId === NEON)!;
  assert.ok(Math.abs(c.breakdown.total - (c.breakdown.blended + c.breakdown.cost + c.breakdown.affinity + c.breakdown.cooling)) < 1e-9);
});

test('auto preference: hardest is exempt by default; preferExemptRoles: [] opts it in', () => {
  assert.equal(planHead({ workRole: 'hardest' }, { preferAgents: PREFER }).chain[0], OPUS);
  assert.equal(planHead({ workRole: 'hardest' }, { preferAgents: PREFER, preferExemptRoles: [] }).chain[0], NEON);
});

test('auto preference honours hard constraints (location / exclude / notFamily)', () => {
  const ar = { preferAgents: PREFER };
  const excl = planHead({ workRole: 'bug-fix', prefer: { avoid: [NEON] } }, ar);
  assert.ok(!excl.chain.includes(NEON));
  assert.equal(excl.rejected.find(r => r.agentId === NEON)?.reason, 'excluded');
  const remote = planHead({ workRole: 'bug-fix', requirements: { ...requirementsFor(reg, 'bug-fix', { source: 'template' }), constraints: [{ kind: 'location', value: 'remote' }] } }, ar);
  assert.ok(!remote.chain.includes(NEON) && remote.chain.length > 0);
  // a review of a gemini executor must not be judged by gemini
  const rev = planHead({ role: 'spec-judge', reviewOf: NEON }, ar);
  assert.ok(rev.chain.length > 0 && rev.chain.every(id => !id.includes('gemini')), rev.chain.join(' > '));
  // failed rungs are excluded even when preferred
  const failed = planTask(reg, cfg({ explorePct: 0, preferAgents: PREFER }),
    { id: 'fixed-task', context: { workRole: 'bug-fix', failedAgents: [NEON] } }, { runnable: () => true }).decision;
  assert.ok(!failed.chain.includes(NEON));
});

test('auto preference: a cooling (all pool accounts exhausted) Neon loses the bonus and Opus leads; bonus clamped', () => {
  // every pool account out of gemini quota → every agy gemini agent cools together (one quota group)
  const geminiCooling = (id: string) => id.startsWith('local-agy-gemini');
  const d = planHead({ workRole: 'bug-fix' }, { preferAgents: PREFER }, { cooling: geminiCooling });
  assert.equal(d.chain[0], OPUS);
  assert.equal(d.candidates.find(c => c.agentId === NEON)!.breakdown.affinity, 0);
  // an absurd value is clamped to PREFER_MAX (0.15): still cannot beat a cooldown
  const huge = planHead({ workRole: 'bug-fix' }, { preferAgents: { [NEON]: 9 } }, { cooling: geminiCooling });
  assert.notEqual(huge.chain[0], NEON);
  assert.equal(planHead({ workRole: 'bug-fix' }, { preferAgents: { [NEON]: 9 } }).candidates.find(c => c.agentId === NEON)!.breakdown.affinity, 0.15);
});

test('auto quota pressure: Claude meter at 65% (live 2026-12-14) demotes Opus below an unmetered Neon', () => {
  // live meters: claude 5h 65%, codex 30d 100%, agy gemini 32%
  const quotaUsedPct = (id: string) => (id.startsWith('local-cc-') ? 65 : id.startsWith('local-codex-') ? 100 : id.includes('gemini') ? 32 : undefined);
  assert.equal(planHead({ workRole: 'bug-fix' }, {}, { quotaUsedPct }).chain[0], NEON);
  // the gemini meter at its cap demotes Neon (and its quota-group siblings) again (pool off: the meter is the truth)
  assert.equal(planHead({ workRole: 'bug-fix' }, { preferAgents: PREFER }, { quotaUsedPct: (id: string) => (id.includes('gemini') ? 100 : 0) }).chain[0], OPUS);
});
