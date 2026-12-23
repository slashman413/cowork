# Rate-limited pending-task auto-reassignment

**Problem.** A `pending` task pinned to an agent (`context.agent`, no `agentAuto`)
whose agent is cooling down on a rate limit was held until the window reset —
often hours — unless someone clicked ⇄ Reassign. Unpinned chain tasks already
skipped cooling rungs (`selectRung`); pinned ones did not.

**Shape.**

| Piece | Owner | Role |
|---|---|---|
| `RateLimitReassignConfig`, `RateLimitReassignmentRecord`, `RateLimitReassignDecision` | `server/src/types.ts` | config/policy + provenance + decision types |
| `decideRateLimitReassign()` | `core/rate-limit-reassign.ts` | pure decision, no Store access |
| `Dispatcher.reassignRateLimitedPending()` | `core/dispatcher.ts` | tick phase: gathers host facts, applies the decision |
| `Store.reassignTask(id, to, { rateLimitReassignment })` | `core/store.ts` | the single mutation that moves a pending task (same path as manual ⇄ Reassign) |

The phase runs every tick, after `autoRerunRateLimited` and **before** the
concurrency gate and pending scan, so a moved task dispatches on its new agent
on the same tick.

**Capable pool**, in order: the pinned agent's tier peers (`orchestration.tiers`,
task tier first, then judgment → standard → mechanical), then the task's resolved
role chain (`chainFor`). A candidate must be registered, enabled, `location: local`,
runnable here (`agentRunnableHere`), not cooling, and must not have failed this task
(`context.failedAgents`) or held it before (a prior record's `from`). Ranking: same
model family as the pinned agent → has a free slot now → pool order.

**Guards** (result is `hold`, nothing written to the task, so no churn/loop):
`not-cooling`, `opted-out` (`context.autoReassignOnRateLimit === false`),
`disabled` (`reassignRateLimited.enabled === false`), `cooldown-ending`
(less than `minCooldownSeconds`, default 300 s, left), `max-hops` (default 2),
`remote-origin` (a pin to another machine's agent never moves here), and
`no-eligible-agent`. The last two that a person can act on are shown on the
pending card after the usual "Rate-limited — …" text.

**Provenance.** Each move appends
`{ at, from, to, cooldownUntil, basis: 'same-family'|'tier-peer'|'role-chain', reason: 'rate-limited' }`
to `context.rateLimitReassignments`, and the server logs
`Dispatcher: auto-reassigned pending task …`.

**Config** (`orchestration.reassignRateLimited`, all optional):

```json
{ "enabled": true, "maxHops": 2, "minCooldownSeconds": 300 }
```

**Tests.** `core/rate-limit-reassign.test.ts` (pure decision, every guard) and
`core/dispatcher-rate-limit-reassign.test.ts` (tick + real Store: happy path,
available agent untouched, no eligible agent held across ticks, no ping-pong,
master switch off, unpinned tasks untouched).
