import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { EventBus } from './events.js';
import { Store } from './store.js';
import type { Config } from '../types.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// End-to-end repro through Dispatcher.execute() — the path that spawns codex.
// The agent prints codex's exact stderr from failed task f1ccda3f (stdin notice +
// "Reconnecting... 1/5", "2/5") and then hangs. Before the fix only the
// wall-clock taskTimeoutMs (50 min in prod, 60 s here) could end it; now the run
// must be ended in ~reconnectStallMs and fail with a STALLED reason.
test('Dispatcher.execute ends a codex run hung after "Reconnecting... 2/5" long before taskTimeoutMs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-stall-'));
  let store: Store | null = null; let taskId = '';
  try {
    const paths: Record<string, string> = {};
    for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'goals', 'agencyAgents']) {
      paths[k] = join(root, k);
      mkdirSync(paths[k], { recursive: true });
    }
    const config = {
      paths, server: { port: 0 }, inbox: { maxRetries: 1 },
      orchestration: { taskTimeoutMs: 60_000, reconnectStallMs: 300, killGraceMs: 200, agents: {} }
    } as unknown as Config;
    const bus = new EventBus();
    store = new Store(config, bus);
    const d = new Dispatcher(config, store, bus);
    (d as any).workerId = store.registerWorker({ platform: 'cowork', workerName: 'orchestrator', capabilities: [] } as any).id;
    (d as any).buildPrompt = () => 'prompt';
    (d as any).llmVerdict = async () => ({ ok: true });
    const task = store.createTask({ title: 'KL730 Leipzig SDK Daily Commits Review', from: { platform: 'p', agent: 'a' } } as any);
    taskId = task.id;
    const hungCodex = 'printf "Reading additional input from stdin...\\nOpenAI Codex v0.174.0\\nERROR: Reconnecting... 1/5\\nERROR: Reconnecting... 2/5\\n" >&2; exec sleep 300';
    const plan = { persona: 'x', label: 'codex-like', platform: 'codex', exec: 'script', model: 'gpt-6.1-sol',
      agentId: 'local-codex-gpt-6.1-sol', command: ['sh', '-c', hungCodex], attempt: 0, chainLen: 1, pinned: true, isRoster: false };

    const started = Date.now();
    const run = (d as any).execute(store.getTask(task.id), plan) as Promise<void>;
    const finished = await Promise.race([run.then(() => true), sleep(8_000).then(() => false)]);
    const elapsed = Date.now() - started;
    assert.ok(finished, `hung codex run must end well before taskTimeoutMs (60s); still running after ${elapsed}ms`);

    const after = store.getTask(task.id)!;
    assert.equal(after.failed, true, 'a hung run fails (not a deliverable)');
    assert.match(String(after.result), /FAILED .*Last output: STALLED: no output for 0s after "ERROR: Reconnecting\.\.\. 2\/5"/s);
    const progress = readFileSync(join(paths.artifacts, task.id, 'progress.log'), 'utf8');
    assert.match(progress, /STALLED: no output for 0s after "ERROR: Reconnecting\.\.\. 2\/5"/);
  } finally {
    if (store && taskId) { try { store.deleteTask(taskId); } catch { /* ignore */ } }
    await sleep(300);
    rmSync(root, { recursive: true, force: true });
  }
});
