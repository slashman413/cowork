// Regression for task 641d0fb2: local-codex-gpt-6.1-sol is run by the pull client
// (deploy/remote-agent-client.mjs), which read CONVENTIONS.md once at startup. The
// server-side §6 fix (PR #80) never reached it, so the agent was still told that
// credential work must go to local-hermes-qwen3.8-27b, an agent this server lacks,
// and it returned STATUS: BLOCKED. claim_task now hands the client the live rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { Store } from '../core/store.js';
import { EventBus } from '../core/events.js';
import { createMcpServer } from './server.js';
import type { Config } from '../types.js';

const STALE_S6 = '## 6. Credential tasks\nMust run on `local-hermes-qwen3.8-27b`.\n## 7. Next';
const LIVE_S6 = '## 6. Credential tasks\n- Local agents configured on this server: {{LOCAL_AGENTS}}\n## 7. Next';

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-claim-conv-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  // The copy a long-running client would have cached at startup.
  fs.writeFileSync(path.join(root, 'CONVENTIONS.md'), STALE_S6);
  const config = {
    server: { name: 'Cowork Test MCP', version: '1.0.0' },
    paths,
    platforms: {},
    orchestration: { agents: {
      'local-cc-opus-5-5': { exec: 'claude' },
      'local-codex-gpt-6.1-sol': { exec: 'codex', location: 'remote' },
    } }
  } as unknown as Config;
  const store = new Store(config, new EventBus());
  const app = express();
  app.use(express.json());
  app.post('/mcp', createMcpServer(config, store, new EventBus()).handleRequest);
  const server = app.listen(0);
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  async function call(name: string, args: Record<string, unknown>) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    });
    const text = await res.text();
    const data = text.includes('data:')
      ? JSON.parse(text.split('\n').filter(l => l.startsWith('data:')).pop()!.slice(5))
      : JSON.parse(text);
    return JSON.parse(data.result.content[0].text);
  }
  return { root, store, call, cleanup: () => { server.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('claim_task hands the client the live §6 rules, never a stale hermes pin', async () => {
  const { root, store, call, cleanup } = await fixture();
  try {
    // CONVENTIONS.md is fixed after the server (and any client) started.
    fs.writeFileSync(path.join(root, 'CONVENTIONS.md'), LIVE_S6);
    const task = store.createTask({
      title: 'KL730 daily review', description: 'needs GitLab credentials',
      from: { platform: 'dashboard', agent: 'operator' }, to: {}, priority: 'normal',
      context: { agent: 'local-codex-gpt-6.1-sol' }
    } as any);
    const worker = store.registerWorker({ platform: 'codex', workerName: 'local-codex-box1' });
    const claimed = await call('claim_task', { task_id: task.id, agent_id: worker.id });
    assert.equal(claimed.status, 'in-progress');
    assert.equal(typeof claimed.conventions, 'string', 'claim_task must carry the rendered conventions');
    assert.ok(!/hermes/.test(claimed.conventions), claimed.conventions);
    assert.ok(!claimed.conventions.includes('{{LOCAL_AGENTS}}'));
    assert.match(claimed.conventions, /`local-cc-opus-5-5`, `local-codex-gpt-6.1-sol`/);
  } finally { cleanup(); }
});

test('the pull client prefers task.conventions and reads CONVENTIONS.md per task, not at startup', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'deploy', 'remote-agent-client.mjs'), 'utf-8');
  // No module-level cache of the rules file.
  assert.ok(!/^let CONVENTIONS\b/m.test(src) && !/^const CONVENTIONS\b/m.test(src), 'client must not cache CONVENTIONS.md at startup');
  assert.match(src, /task\?\.conventions/);
  const build = src.slice(src.indexOf('function buildPrompt('), src.indexOf('function buildPrompt(') + 400);
  assert.match(build, /conventionsFor\(task\)/);
});
