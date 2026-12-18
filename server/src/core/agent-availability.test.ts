import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  setExecProbe, agentRunnableHere, runnableLocalAgents, preferAvailable, seedDetectedAgents,
  unrunnableLocalAgents, offeredAgents, detectLocalAgents,
} from './agent-availability.js';
import { Dispatcher } from './dispatcher.js';
import { selectSharpenerAgent } from './sharpener.js';
import type { Config } from '../types.js';

/** A host that has only these CLIs on PATH. */
const onPath = (...bins: string[]) => setExecProbe(b => bins.includes(b));
afterEach(() => setExecProbe(() => true));

function cfg(agents: Record<string, any>, orch: Record<string, any> = {}): Config {
  return { inbox: { maxRetries: 3 }, orchestration: { roleChains: {}, agents, ...orch } } as unknown as Config;
}

// A config written on another host: hermes + agy agents, none installed here.
const FOREIGN = {
  'local-hermes-qwen3.8-27b': { location: 'local', exec: 'hermes', model: 'qwen3.8-27b' },
  'local-agy-gemini-3.8-flash': { location: 'local', exec: 'agy', model: 'gemini-3.8-flash' },
  'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5' },
  'local-script-eval-harness': { location: 'local', exec: 'script', command: ['node', 'dist/eval-cli.js', 'step'] },
  'remote-box-cc-default': { location: 'remote', exec: 'claude', model: '' },
};

test('agentRunnableHere: registered + enabled + local + CLI on PATH', () => {
  onPath('claude');
  const c = cfg({ ...FOREIGN, 'local-cc-off': { location: 'local', exec: 'claude', disabled: true } });
  assert.equal(agentRunnableHere(c, 'local-cc-opus-5-5'), true);
  assert.equal(agentRunnableHere(c, 'local-hermes-qwen3.8-27b'), false, 'hermes not installed');
  assert.equal(agentRunnableHere(c, 'local-cc-off'), false, 'disabled');
  assert.equal(agentRunnableHere(c, 'remote-box-cc-default'), false, 'remote is not runnable HERE');
  assert.equal(agentRunnableHere(c, 'local-nope'), false, 'unregistered');
});

test('runnableLocalAgents: best-first, never script pipelines', () => {
  onPath('claude', 'codex', 'hermes');
  const c = cfg({
    'local-hermes-default': { location: 'local', exec: 'hermes' },
    'local-codex-default': { location: 'local', exec: 'codex' },
    'local-cc-sonnet': { location: 'local', exec: 'claude', model: 'sonnet' },
    'local-script-eval-harness': FOREIGN['local-script-eval-harness'],
  });
  assert.deepEqual(runnableLocalAgents(c), ['local-cc-sonnet', 'local-codex-default', 'local-hermes-default']);
});

test('preferAvailable: keeps usable preferences in order, else falls back to runnable local agents', () => {
  onPath('claude');
  const c = cfg(FOREIGN);
  assert.deepEqual(preferAvailable(c, ['local-agy-gemini-3.8-flash', 'local-cc-opus-5-5']), ['local-cc-opus-5-5']);
  assert.deepEqual(preferAvailable(c, ['local-hermes-qwen3.8-27b', 'local-missing']), ['local-cc-opus-5-5'], 'fallback');
  assert.deepEqual(preferAvailable(c, ['remote-box-cc-default']), ['local-cc-opus-5-5'], 'remote excluded by default');
  assert.deepEqual(preferAvailable(c, ['remote-box-cc-default'], { allowRemote: true }), ['remote-box-cc-default']);
  assert.deepEqual(preferAvailable(c, ['local-hermes-qwen3.8-27b'], { fallback: false }), []);
});

test('unrunnableLocalAgents names local agents whose CLI is missing', () => {
  onPath('claude', 'node');
  assert.deepEqual(unrunnableLocalAgents(cfg(FOREIGN)).sort(), ['local-agy-gemini-3.8-flash', 'local-hermes-qwen3.8-27b']);
});

test('detectLocalAgents: version-free ids from the CLIs on PATH', () => {
  onPath('claude', 'codex');
  const found = detectLocalAgents();
  assert.deepEqual(Object.keys(found).sort(), ['local-cc-default', 'local-cc-opus', 'local-cc-sonnet', 'local-codex-default']);
  assert.equal(found['local-cc-default'].model, '', 'account default');
  assert.equal(found['local-cc-opus'].model, 'opus', 'claude alias, not a pinned version');
  assert.ok(Object.values(found).every(b => b.location === 'local' && b.autoDetected));
});

test('seedDetectedAgents: fresh host gets agents + chains; operator chains untouched', () => {
  onPath('claude');
  const c = cfg({}, {
    defaultChain: [],
    roleChains: {
      orchestrator: { description: '', agents: [] },
      generalist: { description: '', agents: ['local-hermes-qwen3.8-27b'] },   // copied from another host
      video: { description: '', agents: [] },
    },
  });
  const added = seedDetectedAgents(c);
  assert.deepEqual(added.sort(), ['local-cc-default', 'local-cc-opus', 'local-cc-sonnet']);
  assert.deepEqual(c.orchestration.defaultChain, ['local-cc-default', 'local-cc-opus', 'local-cc-sonnet']);
  assert.deepEqual(c.orchestration.roleChains.orchestrator.agents, c.orchestration.defaultChain);
  assert.deepEqual(c.orchestration.roleChains.generalist.agents, c.orchestration.defaultChain, 'unusable chain replaced');
  assert.deepEqual(c.orchestration.roleChains.video.agents, [], 'specialised role not turned into "any LLM"');
});

test('seedDetectedAgents: no-op when a local agent already runs, or when opted out', () => {
  onPath('claude', 'hermes');
  const c = cfg({ 'local-hermes-x': { location: 'local', exec: 'hermes' } }, { defaultChain: ['local-hermes-x'] });
  assert.deepEqual(seedDetectedAgents(c), []);
  onPath('claude');
  const off = cfg({}, { autoDetectAgents: false });
  assert.deepEqual(seedDetectedAgents(off), []);
  assert.deepEqual(Object.keys(off.orchestration.agents), []);
});

test('offeredAgents: studio picker shows only agents that can run here', () => {
  onPath('claude');
  const c = cfg(FOREIGN);
  assert.deepEqual(offeredAgents(c, ['local-cc-sonnet-5-5', 'local-cc-opus-5-5'], 'local-cc-sonnet-5-5'),
    { agents: ['local-cc-opus-5-5'], defaultAgent: 'local-cc-opus-5-5' });
  assert.deepEqual(offeredAgents(c, undefined, undefined), { agents: ['local-cc-opus-5-5'], defaultAgent: 'local-cc-opus-5-5' });
  onPath();
  assert.deepEqual(offeredAgents(c, undefined, 'x'), { agents: [], defaultAgent: '' });
});

test('selectSharpenerAgent: skips a configured agent that cannot run here', () => {
  onPath('claude');
  const c = cfg(FOREIGN, { sharpener: { agent: 'local-agy-gemini-3.8-flash' }, tiers: { mechanical: ['local-hermes-qwen3.8-27b'] } });
  assert.equal(selectSharpenerAgent(c)?.agentId, 'local-cc-opus-5-5');
  onPath();
  assert.equal(selectSharpenerAgent(c), null);
});

function dispatcherFor(c: Config): Dispatcher {
  const store = { getPersona: () => null, agentCooldownUntil: () => undefined };
  return new Dispatcher(c, store as any, {} as any);
}

test('chainFor: drops unregistered rungs and local rungs whose CLI is missing', () => {
  onPath('claude');
  const c = cfg(FOREIGN, {
    defaultChain: ['local-hermes-qwen3.8-27b', 'local-not-here', 'remote-box-cc-default', 'local-cc-opus-5-5'],
    roleChains: { generalist: { description: '', agents: ['local-hermes-qwen3.8-27b'] }, video: { description: '', agents: ['local-comfy-ltx'] } },
  });
  const d = dispatcherFor(c) as any;
  assert.deepEqual(d.chainFor('some-persona'), ['remote-box-cc-default', 'local-cc-opus-5-5']);
  assert.deepEqual(d.chainFor('generalist'), ['local-cc-opus-5-5'], 'general role falls back to runnable local agents');
  assert.deepEqual(d.chainFor('video'), [], 'specialised role does not fall back');
});

test('routerModel: ignores a classifier exec that is not installed; empty when nothing runs', () => {
  onPath('claude');
  const c = cfg(FOREIGN, { classifier: { enabled: true, exec: 'hermes', model: 'qwen3.8-27b' }, defaultChain: ['local-hermes-qwen3.8-27b'] });
  assert.deepEqual((dispatcherFor(c) as any).routerModel(), { exec: 'claude', model: 'claude-opus-5-5' });
  onPath();
  assert.deepEqual((dispatcherFor(c) as any).routerModel(), { exec: '', model: '' });
});

test('buildArgv: claude with an empty model (account default) passes no --model flag', () => {
  const d = dispatcherFor(cfg({}, { claudeProfile: 'full' })) as any;
  const argv: string[] = d.buildArgv({ exec: 'claude', model: '' }, 'hi');
  assert.ok(!argv.includes('--model'), argv.join(' '));
  assert.ok(d.buildArgv({ exec: 'claude', model: 'opus' }, 'hi').join(' ').includes('--model opus'));
});

test('planFor: a pin to a local agent whose CLI is missing runs on the chain instead', () => {
  onPath('claude');
  const c = cfg(FOREIGN, { defaultChain: ['local-cc-opus-5-5'], roleChains: { generalist: { description: '', agents: [] } } });
  const d = dispatcherFor(c) as any;
  const plan = d.planFor({ id: 't', title: 'x', description: '', status: 'pending', context: { agent: 'local-hermes-qwen3.8-27b', persona: 'generalist' } });
  assert.equal(plan.action, 'execute');
  assert.equal(plan.exec.agentId, 'local-cc-opus-5-5');
  assert.equal(plan.exec.pinned, false);
});

test('buildArgv: dsh inherits the real SGLANG_API_KEY instead of overriding it with a dummy', () => {
  // SGLang :8001 enforces --api-key (2026-12-14); a hardcoded env(1) override made
  // every local-dsh run fail with `AUTH: 401 "Unauthorized"`.
  const prev = process.env.SGLANG_API_KEY;
  try {
    const d = dispatcherFor(cfg({}, {})) as any;
    d.ensureDshPatch = () => null; // patch overlay needs config.paths; not under test
    process.env.SGLANG_API_KEY = 'sk-real';
    const withKey: string[] = d.buildArgv({ exec: 'dsh', model: '' }, 'hi');
    assert.ok(!withKey.some((a) => a.startsWith('SGLANG_API_KEY=')), withKey.join(' '));
    delete process.env.SGLANG_API_KEY;
    const noKey: string[] = d.buildArgv({ exec: 'dsh', model: '' }, 'hi');
    assert.ok(noKey.includes('SGLANG_API_KEY=dummy'), noKey.join(' '));
  } finally {
    if (prev === undefined) delete process.env.SGLANG_API_KEY; else process.env.SGLANG_API_KEY = prev;
  }
});
