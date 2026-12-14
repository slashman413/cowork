import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { EventBus } from './events.js';
import { Store } from './store.js';
import { writeAccountRecord } from './agy-pool.js';
import type { Config } from '../types.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const AGENT = 'local-agy-gemini-4-hydrogen';
const STDERR_429 = 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h0m0s.","error_code":429,"retryable":true}';
const ANSWER = '# Result\\n\\nThe requested work is complete and every step was checked against the real output.\\n\\nSTATUS: DONE\\nEVIDENCE:\\n- fake agy run -> exit 0';

/**
 * End-to-end through Dispatcher.execute() with a fake `agy` on PATH. The fake logs
 * the HOME / COWORK_AGY_ACCOUNT it was spawned with, answers 429 when its env says
 * it is an account listed in $FAKE_AGY_429 (space-separated), else a stream-json result.
 */
function rig(poolEnabled: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-agypool-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(join(home, '.priv'));
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'default@x.com', token: {} }));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const log = join(root, 'agy-calls.log');
  writeFileSync(join(bin, 'agy'), `#!/bin/sh
# only the task run itself (execute() adds --output-format stream-json); other reasoning spawns are not pooled yet
case "$*" in *stream-json*) echo "HOME=$HOME ACCT=\${COWORK_AGY_ACCOUNT:-unset} DBUS=\${DBUS_SESSION_BUS_ADDRESS-unset} SSH=\${SSH_CONNECTION:+set}" >> ${log};; esac
for a in $FAKE_AGY_429; do if [ "$a" = "\${COWORK_AGY_ACCOUNT:-unset}" ]; then echo '${STDERR_429}' >&2; exit 3; fi; done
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
      ...(poolEnabled ? { agyPool: { enabled: true, dir: join(home, '.cowork', 'agy-pool') } } : {})
    }
  } as unknown as Config;
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, FAKE: process.env.FAKE_AGY_429 };
  process.env.HOME = home;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const bus = new EventBus();
  const store = new Store(config, bus);
  const d = new Dispatcher(config, store, bus);
  (d as any).workerId = store.registerWorker({ platform: 'cowork', workerName: 'orchestrator', capabilities: [] } as any).id;
  (d as any).buildPrompt = () => 'prompt';
  (d as any).llmVerdict = async () => ({ ok: true });
  (d as any).qualityGateVerdict = async () => ({ ok: true });
  const plan = { persona: 'x', label: 'agy', platform: 'agy', exec: 'agy', model: 'gemini-4-hydrogen', agentId: AGENT,
    attempt: 0, chainLen: 2, pinned: true, isRoster: false };
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const cleanup = async () => {
    process.env.HOME = saved.HOME; process.env.PATH = saved.PATH;
    if (saved.FAKE === undefined) delete process.env.FAKE_AGY_429; else process.env.FAKE_AGY_429 = saved.FAKE;
    await sleep(100);
    rmSync(root, { recursive: true, force: true });
  };
  return { root, home, store, d, plan, calls, cleanup };
}

test('V2: pool disabled → agy spawns with the real HOME and no account env (today\'s behaviour)', async () => {
  const r = rig(false);
  try {
    process.env.FAKE_AGY_429 = '';
    const task = r.store.createTask({ title: 'pool off', from: { platform: 'p', agent: 'a' } } as any);
    await (r.d as any).execute(r.store.getTask(task.id), r.plan);
    assert.deepEqual(r.calls(), [`HOME=${r.home} ACCT=unset DBUS=${process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unset'} SSH=${process.env.SSH_CONNECTION ? 'set' : ''}`]);
    const t = r.store.getTask(task.id)!;
    assert.equal(t.status, 'done');
    assert.equal(t.context?.agyAccount, undefined);
  } finally { await r.cleanup(); }
});

test('V3 (fake agy): 429 on default rotates the SAME agent to the next account without using an attempt', async () => {
  const r = rig(true);
  try {
    const dir = join(r.home, '.cowork', 'agy-pool');
    writeAccountRecord(dir, { id: 'acct2', email: 'second@x.com', origin: 'agy-login', createdAt: 'x' });
    mkdirSync(join(dir, 'acct2', 'home', '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(dir, 'acct2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'second@x.com', token: {} }));
    process.env.FAKE_AGY_429 = 'default';

    const task = r.store.createTask({ title: 'pool on', from: { platform: 'p', agent: 'a' } } as any);
    await (r.d as any).execute(r.store.getTask(task.id), r.plan);
    let t = r.store.getTask(task.id)!;
    assert.equal(t.status, 'pending', 'rotated, not failed');
    assert.equal(t.context?.attempts ?? 0, 0, 'rotation does not consume a fallback attempt');
    assert.equal(t.context?.agyRotations, 1);
    assert.equal(t.context?.agyAccount, 'default');
    assert.match(String(t.result), /retrying local-agy-gemini-4-hydrogen on another account/);
    assert.equal(r.store.agentCooldownUntil(AGENT), undefined, 'agent not cooling: acct2 still has quota');

    await (r.d as any).execute(r.store.getTask(task.id), r.plan);
    t = r.store.getTask(task.id)!;
    assert.equal(t.status, 'done');
    assert.equal(t.context?.agyAccount, 'acct2');
    const c = r.calls();
    assert.equal(c.length, 2);
    assert.equal(c[0], `HOME=${r.home} ACCT=default DBUS=${process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unset'} SSH=${process.env.SSH_CONNECTION ? 'set' : ''}`);
    assert.equal(c[1], `HOME=${join(dir, 'acct2', 'home')} ACCT=acct2 DBUS= SSH=set`);
    // progress.log is an async WriteStream: poll until it has flushed (slow under the full suite).
    let progress = '';
    for (let i = 0; i < 40 && !/agy account:/.test(progress); i++) {
      await sleep(50);
      try { progress = readFileSync(join(r.root, 'artifacts', task.id, 'progress.log'), 'utf8'); } catch { /* not yet */ }
    }
    assert.match(progress, /agy account: se…@x\.com \(acct2\)/);

    // Both accounts exhausted → the agent itself cools until the EARLIEST reset (~2h, not the 15-min guess).
    process.env.FAKE_AGY_429 = 'default acct2';
    const t2 = r.store.createTask({ title: 'pool on 2', from: { platform: 'p', agent: 'a' } } as any);
    await (r.d as any).execute(r.store.getTask(t2.id), r.plan);       // lands on acct2 (default cooling) → 429
    const until = r.store.agentCooldownUntil(AGENT);
    assert.ok(until, 'every account cooling → agent cooling');
    const ms = Date.parse(until!) - Date.now();
    assert.ok(ms > 110 * 60_000 && ms <= 120 * 60_000, `cooldown ≈ 2h from agy's reset, got ${Math.round(ms / 60000)} min`);
    assert.notEqual(r.store.getTask(t2.id)!.context?.agyRotations, 1, 'no rotation when no account is free');
  } finally { await r.cleanup(); }
});

// ── Auto routing × agy pool capacity (task 6aa657c3) ────────────────────────────────────────────
// The agy usage meter reads ONE Google account (the default login). With the pool on, a run can
// lease any non-cooling account, so a hot default meter must not push Auto off Gemini Neon.

function autoRig(opts: { pool: boolean; shadowAccounts?: string[]; preferNeon?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-agyauto-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'default@x.com', token: {} }));
  const poolDir = join(home, '.cowork', 'agy-pool');
  for (const id of opts.shadowAccounts || []) {
    writeAccountRecord(poolDir, { id, email: `${id}@x.com`, origin: 'agy-login', createdAt: '2026-12-14T00:00:00Z' });
    const cli = join(poolDir, id, 'home', '.gemini', 'antigravity-cli');
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `${id}@x.com`, token: {} }));
  }
  const bin = join(root, 'bin'); mkdirSync(bin);
  for (const b of ['agy', 'claude']) { writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, b), 0o755); }
  const paths: Record<string, string> = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'goals', 'agencyAgents']) {
    paths[k] = join(root, k); mkdirSync(paths[k], { recursive: true });
  }
  const NEON = 'local-agy-gemini-4-neon';
  const config = {
    paths, server: { port: 0 }, inbox: { maxRetries: 3 },
    orchestration: {
      verifier: { enabled: false }, classifier: { enabled: false },
      agents: {
        'local-cc-opus-5-5': { exec: 'claude', model: 'claude-opus-5-5', location: 'local' },
        'local-cc-sonnet-5-5': { exec: 'claude', model: 'claude-sonnet-5-5', location: 'local' },
        [NEON]: { exec: 'agy', model: 'gemini-4-neon', location: 'local' },
      },
      autoRoute: { mode: 'on', explorePct: 0, ...(opts.preferNeon ? { preferAgents: { [NEON]: 0.08 } } : {}) },
      ...(opts.pool ? { agyPool: { enabled: true, dir: poolDir } } : {}),
    }
  } as unknown as Config;
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const bus = new EventBus();
  const store = new Store(config, bus);
  const d = new Dispatcher(config, store, bus);
  const at = new Date().toISOString();
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  // live-shaped meters: the default agy login is nearly out of gemini quota; claude at 30%
  store.setAgentUsage(NEON, { exec: 'agy', at, windows: [{ label: '5h', group: 'Gemini Models', usedPct: 95, resetsAt }] } as any);
  for (const id of ['local-cc-opus-5-5', 'local-cc-sonnet-5-5']) {
    store.setAgentUsage(id, { exec: 'claude', at, windows: [{ label: '5h', usedPct: 30, resetsAt }, { label: 'credits', usedPct: 100 }] } as any);
  }
  const route = (workRole = 'bug-fix') => {
    const t = store.createTask({ title: 'fix a bug', description: 'auto', from: { platform: 'p', agent: 'a' }, context: { workRole } } as any);
    return ((d as any).applyAutoRoute(store.getTask(t.id)) as any).context.route.chain as string[];
  };
  const cleanup = () => { process.env.HOME = saved.HOME; process.env.PATH = saved.PATH; rmSync(root, { recursive: true, force: true }); };
  return { d, store, route, poolDir, NEON, cleanup };
}

test('auto × pool: store meter → quota pressure skips claude `credits`, stale and disabled windows', () => {
  const r = autoRig({ pool: false });
  try {
    assert.equal(r.store.agentQuotaUsedPct('local-cc-opus-5-5'), 30, 'credits (pay-as-you-go) window is not a cap');
    assert.equal(r.store.agentQuotaUsedPct(r.NEON), 95);
    assert.equal(r.store.agentQuotaUsedPct('nobody'), undefined);
    r.store.setAgentUsage('x', { exec: 'claude', at: new Date().toISOString(), windows: [
      { label: '5h', usedPct: 99, resetsAt: new Date(Date.now() - 1000).toISOString() },
      { label: '7d', usedPct: 99, disabledNote: 'off' }, { label: '7d-opus', usedPct: 12 }] } as any);
    assert.equal(r.store.agentQuotaUsedPct('x'), 12);
  } finally { r.cleanup(); }
});

test('auto × pool OFF (regression): the default-account meter is the truth → hot Neon falls back to Claude', () => {
  const r = autoRig({ pool: false, preferNeon: true });
  try {
    assert.equal(r.d.quotaUsedPct(r.NEON), 95);
    assert.equal(r.route()[0], 'local-cc-opus-5-5');
  } finally { r.cleanup(); }
});

test('auto × pool ON with 3 accounts: hot default meter ignored while a shadow account has gemini quota → Neon leads', () => {
  const r = autoRig({ pool: true, shadowAccounts: ['acct2', 'acct3'], preferNeon: true });
  try {
    assert.equal(r.d.quotaUsedPct(r.NEON), undefined, 'another account can take the run');
    assert.equal(r.d.quotaUsedPct('local-cc-opus-5-5'), 30, 'non-agy agents keep their meter');
    const chain = r.route();
    assert.equal(chain[0], r.NEON, chain.join(' > '));
    assert.ok(chain.includes('local-cc-opus-5-5'), 'Opus remains a fallback rung');
    // one shadow account rate-limited: still capacity → still Neon
    const pool = (r.d as any).agyPool();
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    pool.noteRateLimited('acct2', 'gemini', soon);
    assert.equal(r.d.quotaUsedPct(r.NEON), undefined);
    assert.equal(r.route()[0], r.NEON);
    // only the metered default left → the meter applies again (95% → demoted)
    pool.noteRateLimited('acct3', 'gemini', soon);
    assert.equal(r.d.quotaUsedPct(r.NEON), 95);
    assert.equal(r.route()[0], 'local-cc-opus-5-5');
    // every account out → the agent cools (store override) and Claude leads
    pool.noteRateLimited('default', 'gemini', soon);
    assert.ok(r.store.agentCooldownUntil(r.NEON));
    assert.equal(r.route()[0], 'local-cc-opus-5-5');
  } finally { r.cleanup(); }
});
