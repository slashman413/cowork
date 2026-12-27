import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dispatcher, childApiKeyEnv } from './dispatcher.js';
import type { Config, Task } from '../types.js';

/**
 * Regression guard: dispatched agents must be able to call back into the hub
 * once the API key is enforced. An uncommitted edit once removed both halves
 * (the curl header in the orchestrator prompt and COWORK_API_KEY in the child
 * env), so orchestrator subtask calls got 401 without any test failing.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const KEY = 'test-hub-key-do-not-leak';

function makeDispatcher(apiKey: string | null) {
  const store = { getTask: () => null, getPersona: () => null, inputsPath: () => '/tmp/inputs', getActiveWorkers: () => [] };
  const config = {
    server: { port: 6868, corsOrigin: '*', apiKey },
    paths: {
      agencyAgents: '', inbox: '/tmp/inbox', artifacts: path.join(repoRoot, 'artifacts'), inputs: '/tmp/inputs',
      status: '/tmp/status', decisions: '/tmp/decisions', workflows: path.join(repoRoot, 'workflows')
    },
    orchestration: {
      enabled: true, maxConcurrent: 1, pollIntervalMs: 1000, taskTimeoutMs: 300000, defaultRole: 'generalist',
      agents: { 'local-test-agent': { location: 'local', description: 'test', exec: 'hermes' } }
    }
  } as unknown as Config;
  return new Dispatcher(config, store as any, {} as any);
}

const task = { id: 'key-test-1', title: 'Plan a launch', description: 'Split into subtasks', status: 'pending', context: {} } as unknown as Task;
const orchestratorPrompt = (d: Dispatcher) =>
  (d as any).buildPrompt(task, { persona: 'orchestrator', isRoster: false, agentId: 'local-test-agent' }) as string;

test('with an API key, orchestrator curls send the key by env reference, never the key itself', () => {
  const prompt = orchestratorPrompt(makeDispatcher(KEY));
  const curls = prompt.split('\n').filter(l => l.includes('curl ') && l.includes('/api/inbox'));
  assert.ok(curls.length >= 2, 'orchestrator prompt has subtask curls');
  for (const line of curls) assert.match(line, /-H "Authorization: Bearer \$COWORK_API_KEY"/);
  assert.ok(!prompt.includes(KEY), 'raw key must not appear in the prompt');
});

test('without an API key, orchestrator curls carry no auth header', () => {
  const prompt = orchestratorPrompt(makeDispatcher(null));
  assert.doesNotMatch(prompt, /Authorization: Bearer/);
});

test('child env gets COWORK_API_KEY only when the server has a key', () => {
  assert.deepEqual(childApiKeyEnv({ server: { apiKey: KEY } } as any), { COWORK_API_KEY: KEY });
  assert.deepEqual(childApiKeyEnv({ server: { apiKey: null } } as any), {});
});
