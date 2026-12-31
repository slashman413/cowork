/**
 * Regression tests (2026-12-02): codex agents BLOCKED a run of
 * credential tasks and work kept being redirected to the disabled hermes agent.
 *
 * Root causes covered here:
 *  1. CONVENTIONS.md §6 hard-coded `local-hermes-qwen3.8-27b` as THE credential
 *     agent ("Still pin credential tasks to the local agent above"). Every
 *     executor read it — codex (a `local-*` agent with ~/.priv access) refused
 *     credential work ("task must be rerouted to the pinned Hermes agent") and the
 *     goal Achiever kept emitting hermes pins, even with hermes disabled.
 *  2. The dispatcher's last-resort defaults spawned `hermes` (routerModel,
 *     execForChain, achieverAgents, runSpecJudge) whatever the registry said.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { Dispatcher } from './dispatcher.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const HERMES = 'local-hermes-qwen3.8-27b';

function dispatcherWith(orch: Record<string, any>) {
  const d = Object.create(Dispatcher.prototype) as any;
  d.config = {
    paths: { artifacts: path.join(REPO, 'artifacts') },
    server: { port: 6868 },
    orchestration: { roleChains: {}, defaultChain: [], ...orch }
  };
  d.store = { getPersona: () => null, getRoster: () => [], agentCooldownUntil: () => undefined };
  d.conventionsCache = null;
  return d;
}

const DISABLED_HERMES_ONLY = {
  agents: {
    [HERMES]: { location: 'local', exec: 'hermes', model: 'qwen3.8-27b', disabled: true, description: '' },
    'local-codex-gpt-5-6-terra': { location: 'remote', exec: 'codex', model: 'gpt-5.6-terra', description: '' }
  },
  roleChains: { orchestrator: { description: '', agents: [HERMES] } },
  defaultChain: [HERMES]
};

test('routerModel never falls back to hermes when hermes is disabled (no classifier, no enabled local agent)', () => {
  const d = dispatcherWith(DISABLED_HERMES_ONLY);
  const m = d.routerModel();
  assert.notEqual(m?.exec, 'hermes', `router fell back to hermes: ${JSON.stringify(m)}`);
});

test('routerModel picks an enabled local agent over a disabled hermes', () => {
  const d = dispatcherWith({
    ...DISABLED_HERMES_ONLY,
    agents: { ...DISABLED_HERMES_ONLY.agents, 'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5', description: '' } }
  });
  assert.deepEqual(d.routerModel(), { exec: 'claude', model: 'claude-opus-5-5' });
});

test('execForChain of a chain whose only local rung is a disabled hermes never yields hermes', () => {
  const d = dispatcherWith(DISABLED_HERMES_ONLY);
  const m = d.execForChain([HERMES]);
  assert.notEqual(m?.exec, 'hermes', `execForChain fell back to hermes: ${JSON.stringify(m)}`);
});

test('achieverAgents never lists hermes when hermes is disabled', () => {
  const d = dispatcherWith(DISABLED_HERMES_ONLY);
  for (const chain of [undefined, [HERMES]]) {
    const list = d.achieverAgents(chain);
    assert.ok(list.every((a: any) => a?.exec !== 'hermes'), `achiever agents include hermes: ${JSON.stringify(list)}`);
  }
});

test('runSpecJudge refuses an unknown/disabled judge instead of spawning hermes', async () => {
  const d = dispatcherWith(DISABLED_HERMES_ONLY);
  let spawned: string[] | null = null;
  d.judgeArgv = (cfg: any) => { spawned = [cfg.exec]; return ['/bin/false']; };
  const missing = await d.runSpecJudge('local-no-such-judge', 'p', 1000);
  assert.equal(missing.ok, false);
  const disabled = await d.runSpecJudge(HERMES, 'p', 1000);
  assert.equal(disabled.ok, false);
  assert.equal(spawned, null, `a judge was spawned: ${JSON.stringify(spawned)}`);
});

test('dispatcher-injected operating rules never name a disabled agent as the credential agent', () => {
  const d = dispatcherWith({
    ...DISABLED_HERMES_ONLY,
    defaultChain: [HERMES, 'local-cc-opus-5-5'],
    agents: { ...DISABLED_HERMES_ONLY.agents, 'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5', description: '' } }
  });
  const rules: string = d.conventions();
  assert.ok(rules.includes('MUST run on a local agent'), 'real CONVENTIONS.md was not loaded');
  assert.ok(!rules.includes(HERMES), 'rules still tell agents to pin credential work to the disabled hermes agent');
  assert.ok(!rules.includes('{{'), 'unrendered placeholder left in the rules');
  // §6 lists this server's enabled local agents ({{LOCAL_AGENTS}}, upstream PR #80).
  assert.match(rules, /`local-cc-opus-5-5`/);
});

test('codex client prompt: a local-codex agent is told it may do credential work itself (no hermes redirect)', async () => {
  // Pull clients (local-codex-*) get the server-rendered rules on claim_task
  // (server/src/core/conventions.ts, upstream PR #81), so test that render.
  const { renderConventions } = await import('./conventions.js');
  const raw = fs.readFileSync(path.join(REPO, 'CONVENTIONS.md'), 'utf8');
  const rendered: string = renderConventions(raw, {
    [HERMES]: { exec: 'hermes', disabled: true },
    'local-codex-gpt-5-6-terra': { exec: 'codex' },
  });
  assert.ok(!rendered.includes(HERMES), 'codex prompt still redirects credential work to hermes');
  assert.ok(!rendered.includes('{{'), 'unrendered placeholder left in the codex prompt');
  assert.match(rendered, /local-codex-gpt-5-6-terra/);
  assert.match(rendered, /If your agent id starts with `local-`, you are on the right machine/);
});
