import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { EventBus } from './events.js';
import { Store } from './store.js';
import type { Config } from '../types.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const AGENT = 'local-agy-gemini-4-hydrogen';
const ANSWER = '# Result\\n\\nThe requested work is complete and every step was checked against the real output.\\n\\nSTATUS: DONE\\nEVIDENCE:\\n- fake agy run -> exit 0';

/**
 * agy runs on ONE Google account: the real $HOME login. The multi-account pool (shadow HOMEs,
 * per-account leases) was removed, so a task run must inherit HOME unchanged and carry no
 * account env — even when a stale `orchestration.agyPool` block is still in the live config.
 */
test('agy task run inherits the real HOME and no account env (stale agyPool config ignored)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-agy1-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  const bin = join(root, 'bin'); mkdirSync(bin);
  const log = join(root, 'agy-calls.log');
  writeFileSync(join(bin, 'agy'), `#!/bin/sh
case "$*" in *stream-json*) echo "HOME=$HOME ACCT=\${COWORK_AGY_ACCOUNT:-unset}" >> ${log};; esac
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"${ANSWER}","duration_seconds":1}}'
`);
  chmodSync(join(bin, 'agy'), 0o755);
  const paths: Record<string, string> = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'goals', 'agencyAgents']) {
    paths[k] = join(root, k); mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    paths, server: { port: 0 }, inbox: { maxRetries: 3 },
    orchestration: {
      taskTimeoutMs: 30_000, killGraceMs: 200,
      verifier: { enabled: false },
      agents: { [AGENT]: { exec: 'agy', model: 'gemini-4-hydrogen', location: 'local' } },
      agyPool: { enabled: true, dir: join(home, '.cowork', 'agy-pool') }
    }
  } as unknown as Config;
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  try {
    const bus = new EventBus();
    const store = new Store(config, bus);
    const d = new Dispatcher(config, store, bus);
    (d as any).workerId = store.registerWorker({ platform: 'cowork', workerName: 'orchestrator', capabilities: [] } as any).id;
    (d as any).buildPrompt = () => 'prompt';
    (d as any).llmVerdict = async () => ({ ok: true });
    (d as any).qualityGateVerdict = async () => ({ ok: true });
    const plan = { persona: 'x', label: 'agy', platform: 'agy', exec: 'agy', model: 'gemini-4-hydrogen', agentId: AGENT,
      attempt: 0, chainLen: 2, pinned: true, isRoster: false };
    const task = store.createTask({ title: 'single account', from: { platform: 'p', agent: 'a' } } as any);
    await (d as any).execute(store.getTask(task.id), plan);
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    assert.deepEqual(calls, [`HOME=${home} ACCT=unset`]);
    const t = store.getTask(task.id)!;
    assert.equal(t.status, 'done');
    assert.equal(t.context?.agyAccount, undefined);
    assert.equal(existsSync(join(home, '.cowork', 'agy-pool')), false, 'no pool dir is created');
  } finally {
    process.env.HOME = saved.HOME; process.env.PATH = saved.PATH;
    await sleep(100);
    rmSync(root, { recursive: true, force: true });
  }
});
