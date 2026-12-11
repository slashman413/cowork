import test from 'node:test';
import assert from 'node:assert/strict';
import { modelParamsB, wantsPersonaRouting } from './persona-routing.js';
import { Dispatcher } from './dispatcher.js';

test('modelParamsB reads the parameter count from a model id', () => {
  assert.equal(modelParamsB('qwen3.8-27b'), 27);
  assert.equal(modelParamsB('gpt-oss-120b'), 120);
  assert.equal(modelParamsB('llama3.1:8b'), 8);
  assert.equal(modelParamsB('qwen3-0.6b'), 0.6);
  // MoE active-param suffixes must not override total param count
  assert.equal(modelParamsB('qwen3-235b-a22b'), 235);
  assert.equal(modelParamsB('deepseek-v3-671b-a37b'), 671);
  assert.equal(modelParamsB('qwen3-30b-a3b'), 30);
  // MoE expert × size notation
  assert.equal(modelParamsB('mixtral-8x22b'), 176);
  assert.equal(modelParamsB('mixtral-8x7b'), 56);
  // Letter-prefixed or leading-zero tags are not parameter counts
  assert.equal(modelParamsB('claude-v2b'), null);
  assert.equal(modelParamsB('gemini-2.0-exp-0205b'), null);
  assert.equal(modelParamsB('claude-opus-5-5'), null);
  assert.equal(modelParamsB('gemini-3.8-flash'), null);
  assert.equal(modelParamsB(''), null);
});

test('wantsPersonaRouting: small models yes, large/unknown/script no, override wins', () => {
  assert.equal(wantsPersonaRouting({ model: 'qwen3.8-27b' }), true);
  assert.equal(wantsPersonaRouting({ model: 'qwen3-30b-a3b' }), true);
  assert.equal(wantsPersonaRouting({ model: 'mixtral-8x7b' }), true);
  assert.equal(wantsPersonaRouting({ model: 'gpt-oss-120b' }), false);
  assert.equal(wantsPersonaRouting({ model: 'qwen3-235b-a22b' }), false);
  assert.equal(wantsPersonaRouting({ model: 'mixtral-8x22b' }), false);
  assert.equal(wantsPersonaRouting({ model: 'claude-sonnet-5-5' }), false);
  assert.equal(wantsPersonaRouting({ model: 'claude-sonnet-5-5', personaRouting: 'always' }), true);
  assert.equal(wantsPersonaRouting({ model: 'qwen3.8-27b', personaRouting: 'never' }), false);
  assert.equal(wantsPersonaRouting({ exec: 'script', model: 'ltx-2b' }), false);
  assert.equal(wantsPersonaRouting({ exec: 'script', model: 'ltx-2b', personaRouting: 'always' }), true);
  assert.equal(wantsPersonaRouting({ exec: 'dsh', model: '' }, 'local-dsh-qwen3-8-27b'), true);
  assert.equal(wantsPersonaRouting(undefined), false);
});

/** planFor only reads config + store lookups, so a bare instance with stubs is enough. */
function planner(agents: Record<string, any>, personas: Record<string, any> = {}, roleChains: Record<string, any> = {}) {
  const d = Object.create(Dispatcher.prototype) as any;
  d.config = { orchestration: { agents, roleChains, defaultChain: [], tiers: {} } };
  const roster = Object.entries(personas).map(([slug, p]) => ({ slug, ...p }));
  d.store = { getPersona: (s: string) => personas[s] || null, getRoster: () => roster };
  return d;
}
const t = (context: Record<string, any>) => ({ id: 'x', title: 't', description: 'd', tags: [], context }) as any;

test('a task pinned to a small model with no persona is routed first', () => {
  const d = planner({ 'local-dsh-qwen3-8-27b': { location: 'local', exec: 'dsh', model: 'qwen3.8-27b' } });
  assert.deepEqual(d.planFor(t({ agent: 'local-dsh-qwen3-8-27b' })), { action: 'route' });
});

test('once routed, the small-model pin runs with the persona', () => {
  const d = planner({ 'local-dsh-qwen3-8-27b': { location: 'local', exec: 'dsh', model: 'qwen3.8-27b' } },
    { 'engineering-backend-architect': { division: 'engineering', name: 'Backend Architect' } });
  const plan = d.planFor(t({ agent: 'local-dsh-qwen3-8-27b', persona: 'engineering-backend-architect' }));
  assert.equal(plan.action, 'execute');
  assert.equal(plan.exec.agentId, 'local-dsh-qwen3-8-27b');
  assert.equal(plan.exec.persona, 'engineering-backend-architect');
  assert.equal(plan.exec.pinned, true);
});

test('pinned small model does not infinite-loop when fallbackRole is absent from roleChains', () => {
  const d = planner({ 'local-dsh-qwen3-8-27b': { location: 'local', exec: 'dsh', model: 'qwen3.8-27b' } });
  // After route() assigns fallback generalist when roleChains is empty
  const plan = d.planFor(t({ agent: 'local-dsh-qwen3-8-27b', persona: 'generalist', personaMatch: 'fallback', routedBy: 'gemini-3.8-flash' }));
  assert.equal(plan.action, 'execute');
  assert.equal(plan.exec.agentId, 'local-dsh-qwen3-8-27b');
  assert.equal(plan.exec.pinned, true);
  // Once user edits task and clears context.persona, routing triggers again
  assert.deepEqual(d.planFor(t({ agent: 'local-dsh-qwen3-8-27b', persona: '', personaMatch: 'fallback' })), { action: 'route' });
});

test('conversational turn pinned to a small model skips specialist routing', () => {
  const d = planner({ 'local-dsh-qwen3-8-27b': { location: 'local', exec: 'dsh', model: 'qwen3.8-27b' } });
  const plan = d.planFor(t({ agent: 'local-dsh-qwen3-8-27b', conversational: true }));
  assert.equal(plan.action, 'execute');
  assert.equal(plan.exec.agentId, 'local-dsh-qwen3-8-27b');
});

test('resolvePersona resolves division-stripped slug and display name aliases', () => {
  const d = planner(
    { 'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5' } },
    { 'engineering-backend-architect': { division: 'engineering', name: 'Backend Architect' } }
  );
  const p1 = d.planFor(t({ agent: 'local-cc-opus-5-5', persona: 'backend-architect' }));
  assert.equal(p1.exec.persona, 'engineering-backend-architect');
  const p2 = d.planFor(t({ agent: 'local-cc-opus-5-5', persona: 'Backend Architect' }));
  assert.equal(p2.exec.persona, 'engineering-backend-architect');
});

test('a task pinned to a frontier model still runs straight away', () => {
  const d = planner({ 'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5' } });
  const plan = d.planFor(t({ agent: 'local-cc-opus-5-5' }));
  assert.equal(plan.action, 'execute');
  assert.equal(plan.exec.persona, '');
});
