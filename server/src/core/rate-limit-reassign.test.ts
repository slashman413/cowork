import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideRateLimitReassign, excludedAgents, type RateLimitReassignInput } from './rate-limit-reassign.js';
import { agentFamily } from './tiers.js';

/**
 * Pure decision for orchestration.reassignRateLimited: should a pending task
 * pinned to a cooling agent move, and to which capable agent? No Store, no timers.
 */
const NOW = Date.parse('2026-12-23T10:00:00Z');
const inAnHour = new Date(NOW + 3600e3).toISOString();

const AGENTS: RateLimitReassignInput['agents'] = {
  'local-cc-opus': { location: 'local', exec: 'claude' },
  'local-agy-claude-opus': { location: 'local', exec: 'agy' },
  'local-agy-gemini-neon': { location: 'local', exec: 'agy' },
  'local-dsh-qwen': { location: 'local', exec: 'dsh' },
  'local-cc-sonnet-off': { location: 'local', exec: 'claude', disabled: true },
  'remote-box-cc-opus': { location: 'remote', exec: 'claude' },
};

function input(over: Partial<RateLimitReassignInput> = {}): RateLimitReassignInput {
  const cooling = new Set(['local-cc-opus']);
  return {
    ctx: { agent: 'local-cc-opus' },
    from: 'local-cc-opus',
    cooldownUntil: inAnHour,
    now: NOW,
    config: undefined,
    agents: AGENTS,
    tierPeers: ['local-agy-gemini-neon', 'local-agy-claude-opus', 'local-cc-sonnet-off'],
    roleChain: ['local-agy-gemini-neon', 'local-cc-opus', 'local-dsh-qwen', 'remote-box-cc-opus'],
    isCooling: id => cooling.has(id),
    isRunnable: id => !!AGENTS[id] && !AGENTS[id].disabled && AGENTS[id].location === 'local',
    hasSlack: () => true,
    familyOf: id => agentFamily(AGENTS[id] as any, id),
    ...over,
  };
}

test('happy path: cooling pin moves to a same-family capable agent, with provenance', () => {
  const d = decideRateLimitReassign(input());
  assert.equal(d.action, 'reassign');
  if (d.action !== 'reassign') return;
  assert.equal(d.to, 'local-agy-claude-opus', 'claude family wins over the earlier gemini tier peer');
  assert.deepEqual(d.record, {
    at: new Date(NOW).toISOString(), from: 'local-cc-opus', to: 'local-agy-claude-opus',
    cooldownUntil: inAnHour, basis: 'same-family', reason: 'rate-limited',
  });
});

test('no same-family peer: first tier peer with a free slot, then role-chain order', () => {
  const cooling = new Set(['local-cc-opus', 'local-agy-claude-opus']);
  const d = decideRateLimitReassign(input({ isCooling: id => cooling.has(id) }));
  assert.equal(d.action === 'reassign' && d.to, 'local-agy-gemini-neon');
  assert.equal(d.action === 'reassign' && d.record.basis, 'tier-peer');

  const busy = decideRateLimitReassign(input({
    isCooling: id => cooling.has(id),
    hasSlack: id => id !== 'local-agy-gemini-neon',
  }));
  assert.equal(busy.action === 'reassign' && busy.to, 'local-dsh-qwen', 'an agent that can start now beats a saturated one');
  assert.equal(busy.action === 'reassign' && busy.record.basis, 'role-chain');
});

test('guard: an agent that is not cooling is never reassigned', () => {
  assert.deepEqual(decideRateLimitReassign(input({ cooldownUntil: undefined })), { action: 'hold', why: 'not-cooling' });
  const past = new Date(NOW - 1000).toISOString();
  assert.deepEqual(decideRateLimitReassign(input({ cooldownUntil: past })), { action: 'hold', why: 'not-cooling' });
});

test('guard: no eligible capable agent → hold (never a disabled, cooling, or remote agent)', () => {
  const all = new Set(Object.keys(AGENTS));   // everything cooling
  assert.deepEqual(decideRateLimitReassign(input({ isCooling: id => all.has(id) })), { action: 'hold', why: 'no-eligible-agent' });
  // Only a disabled tier peer and a remote chain rung are non-cooling: still a hold.
  const d = decideRateLimitReassign(input({
    tierPeers: ['local-cc-sonnet-off'], roleChain: ['remote-box-cc-opus'],
  }));
  assert.deepEqual(d, { action: 'hold', why: 'no-eligible-agent' });
});

test('guard: agents that already failed or held this task are excluded (no ping-pong)', () => {
  const ctx = {
    agent: 'local-agy-claude-opus',
    failedAgents: [{ agent: 'local-agy-gemini-neon', reason: 'x' }],
    rateLimitReassignments: [{ at: '', from: 'local-cc-opus', to: 'local-agy-claude-opus', cooldownUntil: inAnHour, basis: 'same-family', reason: 'rate-limited' }],
  };
  assert.deepEqual([...excludedAgents(ctx, 'local-agy-claude-opus')].sort(), ['local-agy-claude-opus', 'local-agy-gemini-neon', 'local-cc-opus']);
  const d = decideRateLimitReassign(input({ ctx, from: 'local-agy-claude-opus', isCooling: id => id === 'local-agy-claude-opus' }));
  assert.equal(d.action === 'reassign' && d.to, 'local-dsh-qwen', 'never back to local-cc-opus, never to the agent that failed it');
});

test('guard: hop limit, opt-out, master switch, short cooldown, remote origin', () => {
  const hop = { at: '', from: 'a', to: 'b', cooldownUntil: inAnHour, basis: 'role-chain', reason: 'rate-limited' };
  assert.deepEqual(decideRateLimitReassign(input({ ctx: { rateLimitReassignments: [hop, hop] } })), { action: 'hold', why: 'max-hops' });
  assert.equal(decideRateLimitReassign(input({ ctx: { rateLimitReassignments: [hop, hop] }, config: { maxHops: 3 } })).action, 'reassign');
  assert.deepEqual(decideRateLimitReassign(input({ ctx: { autoReassignOnRateLimit: false } })), { action: 'hold', why: 'opted-out' });
  assert.deepEqual(decideRateLimitReassign(input({ config: { enabled: false } })), { action: 'hold', why: 'disabled' });
  const soon = new Date(NOW + 60e3).toISOString();
  assert.deepEqual(decideRateLimitReassign(input({ cooldownUntil: soon })), { action: 'hold', why: 'cooldown-ending' });
  assert.equal(decideRateLimitReassign(input({ cooldownUntil: soon, config: { minCooldownSeconds: 0 } })).action, 'reassign');
  assert.deepEqual(decideRateLimitReassign(input({ from: 'remote-box-cc-opus' })), { action: 'hold', why: 'remote-origin' });
});
