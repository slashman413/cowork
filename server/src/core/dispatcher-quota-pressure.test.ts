import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { EventBus } from './events.js';
import { Store } from './store.js';
import type { Config } from '../types.js';

// ── Auto routing × quota pressure (task 6aa657c3) ───────────────────────────────────────────────
// The planner's quota pressure comes from the store's usage meter (Dispatcher.quotaUsedPct).
// agy runs on one Google account (the real $HOME login), so its meter is the whole truth.

function autoRig(opts: { preferNeon?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-agyauto-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'default@x.com', token: {} }));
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
  return { d, store, route, NEON, cleanup };
}

test('auto: store meter → quota pressure skips claude `credits`, stale and disabled windows', () => {
  const r = autoRig({});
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

test('auto: the agy usage meter is the truth → hot Neon falls back to Claude', () => {
  const r = autoRig({ preferNeon: true });
  try {
    assert.equal(r.d.quotaUsedPct(r.NEON), 95);
    assert.equal(r.route()[0], 'local-cc-opus-5-5');
  } finally { r.cleanup(); }
});
