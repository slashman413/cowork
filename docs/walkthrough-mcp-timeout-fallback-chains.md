---
title: "Bypassing the 60s MCP -32001 timeout with O(1) async task-ID resumption and zero-DB rate-limit fallback chains"
published: false
description: "How Cowork MCP v1.0.5 decouples long-running multi-agent work from 60-second Streamable HTTP tool timeouts using O(1) task-ID lookups and file-backed rate-limit fallback chains."
tags: mcp, aiagents, opensource, architecture
canonical_url: https://github.com/slashman413/cowork
---

# Bypassing the 60s MCP -32001 timeout with O(1) async task-ID resumption and zero-DB rate-limit fallback chains

If you wire an AI coding client—Claude Code, Cursor, Cline, or Claude Desktop—to an MCP server that runs real engineering tasks, you eventually hit the exact same wall:

```text
MCP error -32001: Request timed out
```

It is not a fluke. In `@modelcontextprotocol/sdk`, `DEFAULT_REQUEST_TIMEOUT_MSEC` is hardcoded to `60000` (60 seconds), and `ErrorCode.RequestTimeout` is `-32001`. Whenever an MCP client invokes a tool that shells out to a test suite, runs a multi-file refactor, or waits on a coding agent, the client SDK cancels the request at 60 seconds. Worse, if the user hits reload in VS Code or restarts Claude Desktop, the session drops—and naive implementations either kill the in-flight job or lose the handle completely, tempting the client to re-submit duplicate work.

And even when you solve the transport timeout, you hit the second failure mode of multi-agent workflows: **mid-sprint quota exhaustion** (`429`, session limit, or weekly cap) on your primary coding CLI.

In **[Cowork MCP v1.0.5](https://github.com/slashman413/cowork)** (an MIT-licensed, zero-database multi-agent task queue and MCP control plane), we solved both problems without introducing Postgres, Redis, or sticky session state. Here is how the architecture works in code.

---

## 1. Why synchronous MCP tool execution breaks past 60 seconds

In `server/node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js`, client requests default to a 60-second timer (`DEFAULT_REQUEST_TIMEOUT_MSEC = 60000`). On timeout, the client fires `McpError` with code `-32001` (`ErrorCode.RequestTimeout`).

If your MCP server holds the HTTP connection open while executing an agent run:

1. **At `t = 60s`**, the client aborts with `-32001`.
2. **On VS Code reload or `npx mcp-remote` restart**, the transport closes.
3. **If your server keeps state in memory or ties execution to an MCP session ID**, that work vanishes or orphans.

Cowork breaks this coupling in two places: **stateless Streamable HTTP transport** and **disk-persisted task creation**.

### Stateless transport per request (`createMcpServer`)

In `server/src/mcp/server.ts`, `createMcpServer(config, store, eventBus, goals)` constructs a fresh `McpServer` and `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })` for each incoming `/mcp` request:

```ts
export function createMcpServer(config: Config, store: Store, eventBus: EventBus, goals?: Goals) {
  const handleRequest = async (req: any, res: any) => {
    const server = buildServer(config, store, eventBus, goals);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  return { handleRequest, handleSSE: handleRequest };
}
```

When a client times out or disconnects, `res.on('close')` tears down only that ephemeral transport and `McpServer` wrapper. **No worker process or task record is tied to the HTTP socket.**

### Fire-and-forget persistence on `create_task`

When an MCP client calls `create_task` (or `POST /api/inbox`), the handler in `server/src/mcp/server.ts`:

1. Calls `store.createTask(...)`, which synchronously persists `inbox/<task-id>.json` to disk and emits the task into the `pending` pool.
2. Triggers `void sharpenInBackground(store, task.id, ...)` non-blocking.
3. Returns the persisted task JSON—including its UUID `id`—in milliseconds, well inside the 60s budget.

The golden rule documented in `docs/mcp-setup.md` for Cline and Claude Desktop clients is simple: **persist `task.id` immediately after `create_task` returns, and never re-call `create_task` just because a poll timed out or the IDE restarted.**

---

## 2. O(1) async task-ID resumption with `get_task` (v1.0.5)

Before `v1.0.5`, reconnecting clients that wanted to inspect a task over MCP had to call `list_inbox` and scan the queue window (`limit: 20`). If dozens or hundreds of tasks had been created since—or if the inbox held hundreds of completed tasks—scanning `list_inbox` was both `O(N)` and prone to missing older tasks beyond `limit`.

Cowork `v1.0.5` ships a dedicated **`get_task`** MCP tool in `server/src/mcp/server.ts` backed by `Store.getTask(id)` in `server/src/core/store.ts`:

```ts
public getTask(id: string): Task | null {
  if (!id) return null;
  // Fast path: exact filename match (full UUID, the canonical stored form).
  const direct = this.readTaskFile(`${id}.json`);
  if (direct) return direct;
  // Slow path: resolve an unambiguous 8-char short prefix via resolveTaskFile(id).
  const shortId = this.resolveTaskFile(id);
  if (shortId) return this.readTaskFile(shortId);
  return null;
}
```

### How `get_task` works

- **Inputs:** Accepts `taskId` (or snake-case alias `task_id` — full UUID or unambiguous 8-character short prefix), `include_logs` (boolean, default `true`), and `max_log_bytes` (integer, default `16000`, max `256000`).
- **O(1) disk lookup:** `Store.getTask` reads `inbox/<taskId>.json` directly via `readTaskFile` (cached in `taskCache` keyed by `mtime + size`) without calling `listTasks()`. In fact, `server/src/mcp/server.test.ts` explicitly instruments `store.listTasks` and asserts `listTasksCalled === 0` during `get_task` full-UUID calls.
- **Bounded artifacts & live log tailing:**
  - `Store.readProgressLog(task.id, args.max_log_bytes)` tails `artifacts/<taskId>/progress.log` from disk (`fs.openSync` / `fs.readSync` from `st.size - maxBytes`), trimming partial leading lines cleanly and returning `{ running, status, log, updatedAt }` even if no log exists yet.
  - `boundTaskArtifacts` + `listArtifactFiles` return bounded lists for intermediate working files (`artifacts`) and final deliverables (`outputs`, read from `artifacts/<taskId>/outputs/`), preventing large cloned trees from freezing clients.

### REST & SSE resumption counterparts

For scripts, CI runners, and the Web Dashboard (`http://localhost:6868`), Cowork exposes matching HTTP endpoints in `server/src/api/router.ts` and `server/src/index.ts`:

| Operation | Endpoint | Behavior |
|---|---|---|
| Fetch single task | `GET /api/inbox/:id` | Full task JSON, attempt history, `artifacts`, and `outputs` |
| Tail live output | `GET /api/inbox/:id/progress` | Tails `artifacts/<id>/progress.log` (always HTTP `200`) |
| Push updates | `GET /api/events` | SSE stream (`retry: 3000`, 30s keepalive pings); reconcile once via `get_task` / `GET /api/inbox/:id` on reconnect |
| Pause / resume | `POST /api/inbox/:id/pause` · `/resume` | Explicit lifecycle control (`disconnect ≠ cancel`) |
| Re-run / continue | `POST /api/inbox/:id/rerun` · `/continue` | Reset to `pending` from chain top, or spawn follow-up seeded with prior `outputs/` |
| Answer `wait-input` | `POST /api/inbox/:id/interaction` | Submit `{ "responses": { ... } }` to resume a parked task |

*(Note: On non-loopback `0.0.0.0` binds such as `ghcr.io/slashman413/cowork:1.0.5`, `/api` and `/mcp` require `Authorization: Bearer <COWORK_API_KEY>`, auto-generated on first boot into `/data/api-key` if unset, while `server.blockedClients` / `ClientGuard` can also reject blocked callers with JSON-RPC `-32001` / HTTP `403`.)*

---

## 3. Zero-DB rate-limit fallback chains

Surviving transport timeouts solves only half the problem. When `claude-code` hits a `429` or `"You've hit your session limit"` mid-run, you want the task to **hand over automatically** to the next available agent—local Hermes, Codex, Gemini CLI, or Ollama—without losing the brief, attempt trail, or partial progress.

Cowork implements this entirely on plain JSON + Markdown files in `inbox/`, `artifacts/`, and `~/.cowork/config.json`:

### 1. Ordered chains & capacity-aware rung selection (`Dispatcher.chainFor` & `selectRung`)

In `server/src/core/dispatcher.ts`:

- `Dispatcher.chainFor(persona, division, ctx)` resolves the ordered fallback chain from `roleChains[persona].agents` (for special roles like `orchestrator` or `generalist`) or merges the task's work-role tier (`orchestration.tiers[tier]`) with `orchestration.defaultChain`, canonicalizing IDs via `canonicalAgentId` and stripping any disabled agents.
- `Dispatcher.selectRung(chain, attempt, agents)` checks whether the preferred rung `chain[attempt]` has capacity (`agentLoad < agentCap`) and is **not cooling down** (`!this.store.agentCooldownUntil(id)`). If the preferred local rung is saturated or cooling on a rate limit, `selectRung` scans forward (`i = attempt .. chain.length - 1`) and routes to the least-loaded non-cooling local rung.

### 2. Failure classification & atomic handover (`classifyCliFailure` + `recordFailedAgent`)

When an attempt fails (non-zero exit, deterministic failure gate, or rate-limit message):

1. `classifyCliFailure` and `isRateLimitFailure` / `isCliRateLimitSignal` inspect output and `stderr` tails (`RATE_LIMIT_STDERR_TAIL_LINES = 5`) for quota/rate-limit patterns.
2. `Dispatcher.recordFailedAgent` appends `{ agent, persona, attempt, reason, at }` to `task.context.failedAgents`. If `rateLimited` is true from CLI signals, it calls `store.noteAgentRateLimited(agentId)`, putting that agent into an in-memory cooldown until its exhausted usage window resets (`usedPct >= 80`, or a 15-minute fallback hold if unmetered)—while clearing stale holds automatically once live usage meters report `< 80%` used (`Store.agentCooldownUntil`).
3. If `nextAttempt < bound`, the dispatcher does **not** mark the task failed. It preserves partial files and `artifacts/<taskId>/progress.md` (capped to `PROGRESS_LEDGER_MAX_BYTES`), increments `context.attempts = nextAttempt`, clears `claimedBy` / `claimedAt`, sets `status = 'pending'`, and saves `inbox/<taskId>.json` so the next rung in the chain picks it up cleanly on the next tick.

### 3. Chain-exhausted auto-rerun on window reset (`classifyRateLimit` + `autoRerunRateLimited`)

What if **every** agent in the fallback chain hits a rate limit overnight?

- `Store.completeTask` marks `task.failed = true` and runs `Store.classifyRateLimit(task)`.
- If `isRateLimitFailure` matches `context.failedAgents` or `task.result`, it sets `context.rateLimited = true`, queries the failed agents' usage meters via `Store.earliestFutureReset` (preferring exhausted windows with `usedPct >= 80`), stores `context.rateLimitResetsAt`, and arms `context.autoRerunOnReset = true` (default-on unless explicitly opted out).
- On subsequent dispatcher ticks, `Dispatcher.autoRerunRateLimited()` checks `failed` rate-limited tasks. Once `now >= rateLimitResetsAt + graceSeconds` (default `120s`, or a `1h` fallback when no meter reset timestamp was known), and provided the task isn't a superseded recurring run (`isSupersededScheduledRun`), it calls `store.rerunTask(t.id, undefined, { auto: true })` (capped by `maxAttempts`, default `6`)—resetting the task back to `pending` from the top of its chain automatically.

Zero Postgres migrations. Zero Redis brokers. Every state transition is an inspectable JSON file in `inbox/<task-id>.json` and Markdown/log files in `artifacts/<task-id>/`.

---

## Try Cowork MCP v1.0.5 in 30 seconds

Spin up the containerized MCP hub + dark Web Dashboard with a single command:

```bash
docker run -d --name cowork -p 6868:6868 -e COWORK_API_KEY=change-me -v cowork-data:/data ghcr.io/slashman413/cowork:1.0.5
```

Or clone the repo to run locally with systemd and auto-wire Claude Code, Hermes, and Antigravity:

```bash
git clone https://github.com/slashman413/cowork && cd cowork
deploy/install-server.sh
deploy/install-skill.sh
```

**If this solves MCP timeouts or rate-limit stalls in your own coding-agent setup, please star the repo and open an issue or PR:**

👉 **[https://github.com/slashman413/cowork](https://github.com/slashman413/cowork)**
