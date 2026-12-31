# Multi-Agent Cowork Protocol

> Version 1.0.0 — 2026-07-23

This document defines the conventions and schemas used by the Cowork MCP Server
for multi-platform agent coordination.

> **Executing a task?** The binding operating rules are in **[CONVENTIONS.md](CONVENTIONS.md)** —
> they are injected into every dispatched prompt. Task-scoped output goes to
> `$COWORK_ARTIFACTS_DIR` (`<paths.artifacts>/<task-id>/`, deleted with the task);
> long-lived scripts, pipelines, and state go to `$COWORK_PROJECT_DIR`
> (`<paths.projects>/<project-id>/`, or `<paths.projects>/shared/` without a project),
> which survives task and session deletion. There is no separate report store.

---

## 1. Frontmatter Schema (Universal Agent Format)

Every agent definition file uses YAML frontmatter. This is a superset of
Claude Code's format, extended with Hermes triggers and cowork fields.

```yaml
---
# === Identity (required) ===
name: Code Reviewer                     # Human-readable name
description: Code reviewer giving...    # 1-2 sentence summary

# === Presentation (optional) ===
emoji: 👁️                              # Unicode emoji
color: purple                           # Hex or CSS color name
vibe: Reviews code like a mentor...     # 1-sentence personality tagline

# === Routing (optional, Hermes-compatible) ===
triggers:
  - "review this code"
  - "check this PR"

# === Cowork extensions (optional) ===
platforms: [claude, hermes, agy]        # Which platforms can execute this
tags: [code-review, quality, security]  # Searchable tags
---
```

## 2. Task Schema (Inbox Messages)

Tasks are stored as JSON files in the `inbox/` directory:

```json
{
  "id": "task-20260723-abc123",
  "title": "Review auth middleware refactor",
  "description": "Full description of the task...",
  "from": {
    "platform": "antigravity",
    "agent": "self"
  },
  "to": {
    "platform": "claude",
    "agent": "engineering-code-reviewer"
  },
  "priority": "normal",
  "status": "pending",
  "skill": "code-handoff",
  "context": {
    "repo": "example/saas-starter",
    "branch": "main"
  },
  "tags": ["refactor", "auth"],
  "scheduledAt": "2026-07-23T14:00:00.000Z",
  "createdAt": "2026-07-23T14:10:00.000Z",
  "claimedAt": null,
  "claimedBy": null,
  "completedAt": null,
  "result": null
}
```

### Task Status Lifecycle

```
scheduled ─┐
wait-input ┴→ pending → claimed → in-progress → done
                                               → rejected
(any open status) ⇄ paused
```

`paused` — a person paused the task (dashboard **Pause**, `POST /api/inbox/:id/pause`
or `POST /api/tasks/pause {taskId}`). A running agent is stopped and the task is held
out of scheduling. **Resume** (`/resume`) puts it back to `scheduled`, `wait-input` or
`pending`, whichever it came from, with its context intact.

`wait-input` — a task carrying an unanswered human-in-the-loop `interaction`
packet. It is deliberately held OUT of the `pending` pool, so the orchestrator
never schedules, routes, or reassigns it. Once a person submits their answers
(`POST /api/inbox/:id/interaction`) the task is released to `pending` and enters
normal scheduling. Tasks without an interaction packet start directly at `pending`.

`scheduled` — a task whose `scheduledAt` launch time (ISO 8601) is still in the
future. Like `wait-input` it is held OUT of the `pending` pool — never claimed,
routed, or dispatched. The dispatcher checks every tick and releases each due
task to `pending` (or to `wait-input` if it still carries an unanswered
interaction packet). **Default is "now"**: a task created without `scheduledAt`
(or with a past time) enters `pending` immediately. Set it via MCP
`create_task { scheduled_at }`, REST `POST /api/inbox { scheduledAt }`, or the
dashboard's "＋ New task" → *Run at* field.

#### Recurring tasks (flexible cadences)

A task can recur on completion. Set a `recurrence` object (or the legacy
`loopIntervalHours` shorthand); when the run finishes, a fresh iteration is
spawned at the cadence's next fire time. Supported `type`s:

| `type` | Fields | Example |
|--------|--------|---------|
| `minutes` / `hours` | `interval` | `{ "type": "hours", "interval": 6 }` |
| `daily` | `interval`, `atTime` | `{ "type": "daily", "interval": 1, "atTime": "09:00" }` |
| `weekly` | `interval`, `weekdays` (0=Sun..6=Sat), `atTime` | `{ "type": "weekly", "weekdays": [1,3,5], "atTime": "09:00" }` |
| `monthly` | `interval`, `dayOfMonth` (clamped to short months), `atTime` | `{ "type": "monthly", "dayOfMonth": 15, "atTime": "08:00" }` |
| `cron` | `expr` (5-field, server local time) | `{ "type": "cron", "expr": "0 9 * * 1-5" }` |

An optional `until` (ISO 8601) ends the series once the next slot would fall at or
after it. Wall-clock fields (`atTime`, cron) are the server's local timezone.

**Fixed-rate, not fixed-delay.** The next run is phased on the run's *intended*
launch time (`scheduledAt`), not on when it finished — so a run that executes
faster than its interval does **not** delay the next one. If a run overruns its
interval (or the host was down), the scheduler skips whole intervals forward to
the first future slot, preserving phase without emitting a burst of catch-up runs.

Set it via MCP `create_task { recurrence }`, REST `POST /api/inbox { recurrence }`
(and `/inbox/:id/edit`), or the dashboard's *Repeat* control. `loopIntervalHours`
is still honoured as `{ type: "hours", interval: N }`.

### Brief contract (acceptance / verify / timebox / scope)

A task can say how it will be judged. All four fields are optional and live
**inside `context`** (REST `POST /api/inbox` and MCP `create_task` alike):

```json
"context": {
  "acceptance": ["report.md lists every failing test", "npm test exits 0"],
  "verify": ["cd server && npm test", "curl -s localhost:6868/api/status"],
  "timeboxMin": 30,
  "scope": { "write": ["server/src/core/"], "forbid": ["~/.cowork/config.json"] }
}
```

The dispatcher renders them as `# Acceptance criteria`, `# How to verify`,
`# Timebox` and `# Scope` prompt sections (not in the context JSON). A wrong
shape returns 400. Orchestrator subtasks are
expected to carry `acceptance` + `verify`; a missing `acceptance` is logged and
counted in `decisions/lessons.jsonl` as `kind: "brief-missing-acceptance"`
(warning only, not rejected yet).

### Agent tier (`context.tier`)

`context.tier` is one of `mechanical`, `standard`, `judgment` or `review`. It is
set by hand or, with `orchestration.workRoles.enabled`, by the router's work role
(e.g. `bug-fix` → `standard`, `hardest` → `judgment`). When the task has no pinned
`context.agent`, it runs on `orchestration.tiers[<tier>]` first, then the default
chain (duplicates dropped, disabled agents stripped). `review` picks agents of a different model
family than `context.reviewOf`: Gemini judges Claude, and opus-class judges
Gemini and qwen. Without `reviewOf` it uses the judgment list. An unknown tier
returns 400. A task with no tier keeps its chain unchanged. Measured by
`GET /api/metrics/quality?days=7` (`tiers.mechanicalOpusShare`).

### Priority Levels

| Priority | Use When |
|----------|----------|
| `low` | Nice-to-have, no deadline |
| `normal` | Standard work item |
| `high` | Time-sensitive, blocks other work |
| `urgent` | Drop everything, handle immediately |

## 3. MCP Tools Reference

The Cowork MCP Server exposes these tools via Streamable HTTP at `/mcp`:

| Tool | Purpose |
|------|---------|
| `register_agent` | Register an agent session; optionally DECLARE runnable `agents` |
| `deregister_agent` | Remove the agent and cascade-remove every agent it registered |
| `heartbeat` | Update agent status; may carry `usage` — the client's self-measured rate-limit snapshot per agent (`{ exec, windows: [{ label, usedPct, resetsAt }], at }`), shown as meters on the Connections cards. Only metered execs (claude/codex) report; hermes/ollama/script have no quota and send nothing |
| `get_roster` | Query the personas of the installed persona packs (~285 across 19 divisions) |
| `create_task` | Create a cross-platform task; optional `scheduled_at` (ISO 8601) parks it as `scheduled` until launch time (default: run now); optional `recurrence` (or legacy `loop_interval_hours`) makes it repeat on a flexible cadence (minutes/hours/daily/weekly/monthly/cron) |
| `claim_task` | Claim a pending task |
| `complete_task` | Mark task as done |
| `list_inbox` | List tasks with filters |
| `get_dashboard` | Get aggregated dashboard data |
| `create_goal`, `list_goals`, `get_goal`, `update_goal_progress` | Goals (registered when goals are enabled) |
| `obsidian_info`, `obsidian_search`, `obsidian_read`, `obsidian_list` | Read access to the Obsidian vault (when configured) |
| `integrations` | Fetch, audit, rescan and install external integrations (unless `config.integrations.enabled` is false) |

**Routing context** — the dispatcher reads these `task.context` fields:
`persona` (a persona slug or special-executor name → skip the classifier),
`agent` (pin one agent id; the dispatcher also *publishes* the target remote agent
here so its client can claim the task), and `division` (override the routed
division). With none set, the two-stage router picks division → persona (plus a
work role, which sets `tier` and `thinking`), and the task runs on its tier list and
then `orchestration.defaultChain`. A pinned agent on a small model (≤ 70B) still
gets a router-picked persona unless the agent sets `personaRouting: "never"`.

**Code tasks / worktrees** — if `context.repo` (aliases `repoPath`, `workdir`, `cwd`) names a
directory inside a git repo, the agent runs in its own worktree `<repo>/.worktrees/<task-id>`
on branch `cowork/<task-id>` (artifacts/outputs dirs unchanged). `context.worktree: false`
opts out; `true` forces. On finish `artifacts/<id>/worktree.diff` is written and
`task.worktree = {path, branch, base}` recorded. `POST /api/inbox/:id/worktree/merge`
(409 on conflicts / dirty main checkout) and `/worktree/discard` act on it; unmerged
worktrees of tasks finished >7 days ago are pruned (branch kept).

## 4. SSE Events

The server pushes real-time events via Server-Sent Events at `/api/events`. Event
type names are **camelCase** and each frame is `{ type, payload, timestamp }`
(`CoworkEventPayloads` in `server/src/types.ts` is the authority):

| Event | Payload |
|-------|---------|
| `workerRegistered` | `{ worker }` |
| `heartbeat` | `{ workerId, status, currentTask? }` |
| `taskCreated` | `{ task }` — a NEW task exists (create, continue) |
| `taskUpdated` | `{ task, from }` — a task changed in place: parked on `wait-input`, answered, deferred for background work, released from `scheduled` (now runnable), handed over, re-run, reassigned, edited, paused/resumed. `from` is the prior status. Clients that wake on new runnable work should also wake on this. |
| `taskClaimed` | `{ task, workerId }` |
| `taskCompleted` | `{ task }` |
| `taskDeleted` | `{ taskId, status? }` |
| `taskPaused` | `{ task, from }` |
| `taskResumed` | `{ task }` |
| `goalUpdated` | `{ goalId }` |
| `attentionChanged` | `{ subject, state, revision, unseen, workspaceId?, sessionId? }` — derived: a task's or goal's attention state or seen mark changed (see `GET /api/attention`) |
| `workspaceUpdated` / `sessionUpdated` | `{ workspaceId }` / `{ workspaceId, sessionId }` |
| `agentExecuted` | `{ agentId, exec, taskId }` |

Subscribe with `curl -N http://localhost:6868/api/events` (no buffering). There is
no `agent_disconnected` event — a client that stops heartbeating is pruned silently
— and no `report_filed` event: the report store was removed, so a task's record is
`task.result` + `artifacts/<task-id>/`.

## 5. REST API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/status` | Dashboard overview |
| GET | `/api/workers` | Active workers |
| GET | `/api/inbox` | Task list (query: status, platform, agent, tag, limit) |
| GET | `/api/tasks` | Same list and filters as `/api/inbox`, wrapped as `{tasks}` |
| POST | `/api/inbox` | Create task |
| PATCH | `/api/inbox/:id` | Claim or complete task |
| POST | `/api/inbox/:id/pause`, `/api/inbox/:id/resume` | Pause / resume a task |
| GET | `/api/roster` | Personas (query: division, search) |
| GET | `/api/roster/divisions` | Division metadata |

| GET | `/api/projects` | List projects (alias of `/api/workspaces`; all `/api/projects/*` routes alias `/api/workspaces/*`) |
| GET | `/api/config` | Current configuration |
| GET | `/api/events` | SSE event stream |
