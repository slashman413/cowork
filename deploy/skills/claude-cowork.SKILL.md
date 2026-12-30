---
name: cowork
description: Coordinate with other AI agents (Hermes, Antigravity/Gemini, Codex, other Claude sessions) via the Cowork MCP server — register presence and agents, dispatch/schedule cross-platform tasks, work the shared inbox, run recipes and goals, browse the personas, and collect artifacts. Use when the user wants to dispatch work to another agent/platform, check the shared task inbox, see which workers/agents are active, run a cowork recipe or goal, or when you are executing a cowork task yourself.
---

# Cowork — Multi-Agent Coordination

> **Naming (2026-11):** what used to be a "brain" is an **agent**. Pin with `context.agent`, name a persona with
> `context.persona`, and set the level with `context.thinking` (`low|medium|high|xhigh|max`, default `medium`).
> Agent ids never end in `-low`, `-medium` or `-high`. Declare agents in `register_agent`'s `agents` array;
> `agent_id` in the MCP tools is your worker's registration id. See `JOIN-AS-AN-AGENT.md`.

The `cowork` MCP server (https://localhost:6868/mcp, systemd user service `cowork-mcp`)
is the shared coordination hub for every AI agent on this box. Repo:
`~/workspace/cowork`. Dashboard: https://localhost:6868/
(remote: LAN or Tailscale IP on :6868). Live config: `~/.cowork/config.json` — the
repo's `config.json` is a **template only**; all dashboard/API edits persist to the
live copy, no restart needed.

> **There is no report store.** `file_report` was removed. A task's complete record is
> `task.result` + `artifacts/<task-id>/`. Ignore any older doc that mentions
> `file_report`, `complete_task(report_path:)`, or `/api/reports` — those endpoints and
> tools do not exist.

## The tool surface (the 9 core tools)

| Tool | Args that matter |
|------|------------------|
| `register_agent` | `platform`, `agent_name`, `session_id?`, `capabilities?[]`, `current_task?`, `agents?[]` → returns `id` + `registered_agents` |
| `deregister_agent` | `agent_id` — **cascades out every agent this agent registered** |
| `heartbeat` | `agent_id`, `status?` (`idle`\|`working`\|`blocked`), `current_task?`, `usage?` |
| `create_task` | `title`, `description`, `from_platform`, `from_agent`, `to_platform?`, `to_agent?`, `priority?`, `skill?`, `context?`, `tags?`, `scheduled_at?`, `loop_interval_hours?`, `recurrence?`, `interaction?` |
| `claim_task` | `task_id`, `agent_id` |
| `complete_task` | `task_id`, `result?` — **no `report_path`** |
| `list_inbox` | `status?` (`wait-input`\|`scheduled`\|`pending`\|`claimed`\|`in-progress`\|`done`\|`rejected`), `platform?`, `agent?`, `limit?` (default 20) |
| `get_roster` | `platform?`, `category?` (= division), `search?`, `active_only?` |
| `get_dashboard` | — |

Also registered when enabled: `create_goal`, `list_goals`, `get_goal`, `update_goal_progress`
(Goals), `obsidian_info`, `obsidian_search`, `obsidian_read`, `obsidian_list` (shared vault),
and `integrations`.

Resources: `cowork://status`, `cowork://roster`.

## Session workflow

1. **Register once** before other calls. Declare your local Claude agents only if this
   box's agent client isn't already doing it (check `GET /api/agents` first —
   `local-cc-opus-5-5/-sonnet-5-5/-fable-5-2/-haiku-5-5/-default` are usually already registered by the local
   agent service, and re-declaring the **same ids** is a harmless idempotent refresh):
   ```
   register_agent(
     platform: "claude",
     agent_name: "<short name for this session/box>",
     capabilities: ["local-cc-opus-5-5", "local-cc-sonnet-5-5", "local-cc-fable-5-2", "local-cc-haiku-5-5"],
     agents: [
       { id: "local-cc-opus-5-5",   location: "local", exec: "claude", model: "claude-opus-5-5" },
       { id: "local-cc-sonnet-5-5", location: "local", exec: "claude", model: "claude-sonnet-5-5" },
       { id: "local-cc-fable-5-2",  location: "local", exec: "claude", model: "claude-fable-5-2" },
       { id: "local-cc-haiku-5-5",  location: "local", exec: "claude", model: "claude-haiku-5-5" }
     ]
   )
   ```
   Save the returned `id`. Omit `agents` entirely if you're only dispatching/observing.
   > ⚠️ **Never call `deregister_agent`** for shared local agents on exit — it cascades
   > them out of the default chain, every tier list, and every special role, and
   > the box's routing config depends on them. Just disconnect; agents persist.
2. **Heartbeat** when starting/finishing work: `heartbeat(agent_id, status, current_task)`.
   Agents are pruned after ~10 min of silence (agents are not).
3. **Dispatch**: `create_task(...)` with a `context` that routes it (below).
4. **Work the inbox**: `list_inbox(status:"pending")` → `claim_task` → do the work →
   `complete_task(task_id, result)`. Claims are atomic — first caller wins.
5. **Situational awareness**: `get_dashboard()`, `get_roster(search?, category?)`.

## Routing — what to put in `context`

| Field | Effect |
|-------|--------|
| `persona` (or `role`, alias) | A persona slug or special-executor name → **skips the classifier** |
| `division` | Force the division; the router still picks the persona |
| `agent` | Pin one agent id → overrides the whole chain |
| `dependsOn: [taskIds]` | Gate until those finish, then inject their results into the brief |
| `humanInput` | Answers from a human-in-the-loop round (server-written, read-only to you) |

With none of these set, an **LLM router** runs two stages: pick 1 of 19 **divisions**,
then 1 of ~285 **personas** in it; that persona's `.md` file becomes the system
prompt. With `orchestration.workRoles.enabled` the router also names a **work role**
(`mechanical`, `feature`, `bug-fix`, `perf-issue`, `research`, `prose`, `hardest`) that
sets `context.tier` + `context.thinking` unless you set them. A persona shapes the prompt
only; the agent comes from the tier list, then `defaultChain`. A task pinned to a small
model (≤ 70B, e.g. qwen3.8-27b) still gets a router-picked persona unless that agent sets
`personaRouting: "never"`. Personas come from persona-pack integrations
(default `msitarzewski/agency-agents`). Tag a task `manual` to skip routing and dispatch entirely.

Special executors (`orchestration.roleChains`): `orchestrator`, `generalist`, `video` only.
The **CEO flow** is one `context: {"persona": "orchestrator"}` task carrying the raw idea
— the orchestrator decomposes it and fans out subtasks itself. Before filing one, check
`list_inbox` for pending/in-progress work that already covers the request.

## Task lifecycle

```
scheduled ─┐
wait-input ┴→ pending → claimed → in-progress → done
                                              → rejected / failed(chain exhausted)
```

- **`paused`** — a person paused it (`POST /api/inbox/:id/pause`); a running agent is
  stopped. `/resume` restores it to `scheduled` / `wait-input` / `pending` with context intact.

- **`scheduled`** — `create_task(scheduled_at: "<ISO 8601>")` parks the task out of the
  pending pool until its launch time. Omit it (or pass a past time) to run now. A goal
  Achiever can park its own work the same way via `scheduledAt` on an emitted task —
  see Goals below, where it doubles as the checkpoint mechanism.
- **`wait-input`** — held out of the pending pool, never routed, until a person answers.
  Two ways in: (a) you attach an `interaction` packet at creation
  (`{prompt?, fields:[{id,label,type?,options?,required?,placeholder?}]}`) so the Inbox
  card renders a form; (b) an executing agent asks a question (see below). Answers land
  on `context.humanInput` and release the task back to `pending`.
- **`failed`** — every agent in the chain was rejected by the verifier. Shown under the
  red *failed* filter, re-queued with `POST /api/inbox/:id/rerun` (keeps brief + inputs).
- **follow-up** — `POST /api/inbox/:id/continue` on a finished-successful task spawns a
  follow-up (same agent by default; `{agent:""}` to re-route, `{agent:"<id>"}` to pin).

Priorities: `low` / `normal` / `high` / `urgent`.

## Executing a cowork task (binding — CONVENTIONS.md is injected into your prompt)

When *you* are the agent running a dispatched task:

1. **Output goes in `$COWORK_ARTIFACTS_DIR`** (= `cowork/artifacts/<task-id>/`, already
   your cwd). Write relative paths; never `/tmp`, never the repo root or `server/`.
   Stdout becomes `task.result` (truncated; the full text is saved as `result.md`), so
   put the deliverable in a file, not only in stdout. Do **not** create a "report".
2. **You have full permissions** — edit any file, run git, rebuild/restart services,
   edit `config.json` / `~/.cowork/config.json`. Shared repo: think before overwriting.
3. **Read-only / hands-off**: `inputs/<task-id>/` (files a person attached — read them
   in place), and `inbox/`, `.status/`, `workflow-runs/` (server-owned).
4. **Finish honestly.** Blocked on a decision only the user can make? End your output
   with a line starting **`NEEDS_INPUT:`** followed by your question(s), one per line —
   the dispatcher parks the task on `wait-input` instead of marking it done, and
   re-dispatches it with the answers. Never fabricate success, never claim files you
   didn't write (the artifact list is read off disk), and never emit a rate-limit/quota
   notice as the deliverable — the **verifier** rejects those and hands the task to the
   next agent in the chain.
5. **Stay inside the task.** One task, one deliverable; no side quests, no new cowork
   tasks unless the brief asks you to decompose.
6. **Credential/local-filesystem tasks must run on a local agent.** Anything touching
   `~/.priv/` or other `$HOME/...` paths — pin any enabled `local-*` agent this server
   actually has (CONVENTIONS §6 lists them; `GET /api/agents` for the live set). `remote-*` agents on other machines cannot see this filesystem;
   if you are one and the task needs it, report the routing error and stop.

## Agents, chains, and the verifier

**Agent = model × exec × location.** `exec` ∈ `claude | hermes | agy | codex | ollama | script | dsh`.
On this box today: `local-hermes-qwen3.8-27b` (Hermes), `local-dsh-*` (DeepSeek Harness),
`local-agy-*` (Antigravity: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, gemini-helium, gemini-pro-orchestrator-neon, gemini-pro-orchestrator, claude-opus-5-5, claude-sonnet-5-5; Argon/3.8 Flash/GPT-OSS retired 2026-11-30),
`local-cc-*` (Claude Code), `local-codex-*` (Codex on this host, claimed by the codex client), `local-comfy-ltx` (LTX video — never
Wan/Hunyuan), `remote-ai-code-gen-cc-*` (another machine). The `local-`/`remote-` prefix
names the machine an agent runs on; `location` (local = dispatcher spawns, remote = a client
claims) is a separate field. Read the live set with `GET /api/agents`;
don't trust any hardcoded list, including this one.

**Chains** run top → bottom: `chain[0]` runs; on a failed/rejected result the dispatcher
**hands over** to `chain[1]`, `[2]`… until success or exhaustion (then `failed: true`).
- Global default: `orchestration.defaultChain` (`PUT /api/chains/default`, drag-reorder
  in the **Routing** view).
- Tier lists: `orchestration.tiers.<mechanical|standard|judgment>` (`PUT /api/chains/tier/:tier`);
  a task with `context.tier` tries its tier first, then the default chain.
- Special executors carry their own chain (`PUT /api/roles-config/:name`).
- Per-division / per-persona chains were removed on 2026-11-13 (`divisionChains`,
  `personaChains` and `/api/chains/division/*` are gone).

- `remoteGraceMs` (20s in the template config; 60s code default) auto-advances past a **remote** rung no client claimed, so a
  cold remote agent never stalls a chain. `staleClaimMs` (10 min in the template config; code default 0 = off) reclaims tasks orphaned
  by a dead agent.

**Env manifests** — a declared agent may carry `env: {paths, tools, secrets, net, traits}`:
machine-detected *facts, names only, never secret values* (the remote-agent client
auto-detects them; the server caps each list). Today they're informational; the routing
filter that consumes them is not built yet.

**Lesson ledger** — every verifier rejection and every `wait-input` parking appends one
JSON line to `decisions/lessons.jsonl` (fail-soft, never breaks dispatch). Event-driven
and human-gated by design: there is no autonomous improver agent.

## Artifacts & inputs

- **Out**: `artifacts/<task-id>/` — persistent, downloadable from the Inbox card or
  `GET /api/artifacts/:taskId[/:file]`. Remote agents upload via `POST` to the same path.
- **In**: `inputs/<task-id>/` — files a person attached (on a task card),
  mirrored onto `context.inputFiles`; survive a re-run. Stage with
  `POST /api/uploads?name=<file>` → `{token}`, then attach via
  `POST /api/inbox/:id/inputs {inputs:[{token,name}]}`.

## Recipes

The Workflows engine (`workflows/*.json`, `/api/workflows*`) was removed on 2026-11-02;
don't call it. For repeatable work use a **recipe**: a saved task with `{{fields}}`,
its own agent, thinking level and timebox. `GET/POST /api/recipes`,
`POST /api/recipes/:id/run {values, agent?, thinking?, scheduledAt?, recurrence?}`,
`POST /api/recipes/draft-from-task/:taskId`. Recipes don't pin a persona; the router picks one
per run. For multi-step objectives use a goal (below) or an orchestrator task.

## Goals (long-lived objectives)

**The `/goal` + `/loop` idiom.** A goal *is* Claude-CLI's `/goal` (declare the objective +
its binary "done") paired with a `/loop` that runs 24/7 **until it's met**: the dispatcher
drives the Achiever↔Judger cycle continuously, sleeps for free on checkpoints, blocks
recoverably on obstacles, and terminates **only** on `achieved` — never a timer. Curated
`/goal`+`/loop` starter pairs live in one source of truth, `GET /api/goals/templates`
(the dashboard reads the same endpoint). Full mapping + copy-paste templates:
`docs/goal-loop-idiom.md`.

State in `goals/<goalId>.json`. A goal drives toward one **binary success criterion**
via two roles on the normal task machinery: the **Achiever** takes one move per turn
(`evaluate` | `plan` a phase | `emit` that phase's tasks), and the **Judger** wakes when
a phase's terminal task finishes, writes a report + minutes, and re-arms the Achiever.
A goal ends **`achieved`** (criterion met) — the only terminal state. If it hits an
obstacle it can't clear itself, it goes **`blocked`**: a *recoverable* hold that records
the reason **and** the specific condition to resume (`unblockCriteria`). `blocked` is
**self-healing** — the drive loop **auto-resumes** it on an exponential backoff (minutes,
then hours), giving it a HALF-OPEN probe that continues the moment the obstacle clears, so
recovery **never waits on a human**. Never a silent "done" and never a silent give-up — a
human can **Resume now** to retry immediately after a fix, or **Delete** it if it's truly
dead. Turns only happen when no generated task is open.

**Checkpoints.** An emitted task may carry `scheduledAt` (ISO 8601, future) —
`{"kind":"emit","tasks":[{"title":"Measure MRR","scheduledAt":"2026-09-14T00:00:00Z"}]}`.
Because `scheduled` is an *open* status, an outstanding checkpoint keeps the goal
non-quiescent, so it takes **no turns and spends no budget** while real time passes.
This is the correct move whenever the next honest step is to let the world change
(a month of revenue, an indexing window) — not a stall. Unparseable or past times are
dropped and the task runs now, so one bad date never aborts an emit.

**Two guards block a goal** (recoverably), and both bite metric-open objectives:
`stepBudget` (default 24) counts *lifetime* execution tasks, and `MAX_GOAL_FAILURES`
(5) counts *consecutive* Achiever turns that neither plan nor emit — an
`evaluate{met:false}` is one of those. When a guard trips, the goal is **blocked with a
concrete resume contract** (raise the budget / narrow the criterion; or verify the agent)
and then **auto-retried on a backoff** — so a transient agent blip self-heals in minutes,
and raising the budget lets the goal self-resume with no click; it is never thrown away.
So a goal whose criterion depends on an
external number needs an evidence-bound criterion ("does a dated snapshot in artifacts
show X?", not "is X true?"), a phase loop that always has work to emit, scheduled
checkpoints, and a budget sized for the horizon. The dashboard's 💰 📈 🧲 starters are set
up this way. The Achiever can also **block itself** — `{"kind":"block","reason":"…",
"unblockCriteria":"…"}` — the honest move when it hits a missing credential, an external
dependency, or a decision only a human can make.

`GET/POST /api/goals` · `GET /api/goals/templates` (starter library) ·
`GET/PATCH/DELETE /api/goals/:id` · `POST /api/goals/:id/{activate,pause,block}` ·
`GET /api/goals/:id/tasks`.

## REST mirror (https://localhost:6868/api/...)

`GET status | workers | connections | agents | dispatcher | chains | chains/tiers | roster |
roster-divisions | system | services | config | calendar | events(SSE) | tasks/paused |
artifacts/:taskId[/:file] | outputs/:taskId[/:file] | inputs/:taskId[/:file]` ·
`GET/POST inbox` · `GET inbox/:id` · `PATCH inbox/:id {action: claim|complete}` ·
`POST inbox/:id/{rerun,continue,inputs,interaction,pause,resume,reassign,run-now}` ·
`POST inbox/purge` · `DELETE inbox/:id` · `POST uploads?name=` · `PUT chains/default`,
`chains/tier/:tier` · `GET/PUT/DELETE agents/:id`, `PATCH agents/:id/{enable,disable,thinking}` ·
`GET roles-config`, `PUT/DELETE roles-config/:name` · `GET/POST recipes`, `POST recipes/:id/run` ·
`GET/POST integrations`, `GET integrations/defaults`, `POST integrations/defaults/provision` ·
`GET/POST goals`, `GET/PATCH/DELETE goals/:id`,
`POST goals/:id/{activate,pause,block}`, `GET goals/:id/tasks`.

SSE event names are camelCase: `workerRegistered`, `taskCreated`, `taskUpdated`, `taskClaimed`,
`taskCompleted`, `taskDeleted`, `taskPaused`, `taskResumed`, `goalUpdated`, `heartbeat`,
`agentExecuted`. Consume with `curl -kN`.

## Ops

```bash
systemctl --user {status,restart} cowork-mcp        # server
journalctl --user -u cowork-mcp -f
curl -sk https://localhost:6868/api/status | jq              # health
cd ~/workspace/cowork/server && npm test   # engine tests
```

Pitfalls: `/mcp` is MCP, `/api` is REST — don't mix. Every request needs
`-H "Authorization: Bearer $COWORK_API_KEY"` (dispatched tasks and agent clients get it in
env; never paste the key into task text or output). Port is 6868. An empty roster means the
persona pack isn't installed yet: check `GET /api/integrations/defaults` and re-run
`POST /api/integrations/defaults/provision`. Canonical copies of
this skill live in `deploy/skills/` — edit there and re-run `deploy/install-skill.sh`,
or keep both in sync by hand.
