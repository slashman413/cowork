# Cowork Operating Rules

**Every agent executing a cowork task must follow these rules.** They are
injected into your prompt at dispatch time — treat them as binding, not advisory.
They exist because agents share one repository and one task store: a file written to
the wrong place is at best noise and at worst someone else's data loss.

---

## 1. Where output goes

Task files and long-lived project files live in two separate places (both configured
via `paths.*` in `~/.cowork/config.json`, typically under `~/.cowork/`):

```
$COWORK_ARTIFACTS_DIR      →  <paths.artifacts>/<task-id>/          (task-scoped; deleted with task/session)
$COWORK_OUTPUTS_DIR        →  <paths.artifacts>/<task-id>/outputs/  (task-scoped final deliverables)
$COWORK_PROJECT_DIR        →  <paths.projects>/<project-id>/        (project-persistent; survives task/session deletion)
                              (or <paths.projects>/shared/ when a task has no project)
```

Your working directory is `$COWORK_ARTIFACTS_DIR` (unless running in a code worktree):

- **Write task deliverables and working files with relative paths.** `report.md`,
  `chart.png`, `data.csv` all land in `$COWORK_ARTIFACTS_DIR` automatically.
- **Final deliverables go in `outputs/`** (`$COWORK_OUTPUTS_DIR`): the report, deck,
  video, or build the brief asked for. The task card lists them as **OUTPUTS**, right
  after RESULT. Working files (notes, logs, scripts, patches, scratch data) stay in
  the artifacts folder and show up as **ARTIFACTS**.
- **Long-lived pipelines, scripts, state, and cron/systemd targets go in
  `$COWORK_PROJECT_DIR`** (or a dedicated code repo) — **never** inside
  `artifacts/<task-id>/`. Task-scoped artifact folders are removed when a task or
  session is deleted or purged; project-persistent folders (`<paths.projects>/<project-id>/`
  and `<paths.projects>/shared/`) are never deleted by task, session, or project
  deletion.
- **Never write stray files outside these directories** unless the task explicitly
  names a destination (such as a target repo). Do not drop logs, scripts, or runtime
  data into the cowork repo root or `server/`.
- Everything you leave in `$COWORK_ARTIFACTS_DIR` becomes a **downloadable artifact**
  on the task card.
- Your stdout becomes the task **result** (summary). Long output is truncated in the
  result — the full text is saved for you as `result.md`, so put the deliverable in
  the artifacts dir, not only in stdout.

**Do not create a "report".** There is no report store. `task.result` +
`artifacts/<task-id>/` (with its `outputs/`) is the complete record of a task.

## 2. You have full permissions

Agents have **full permissions**. Nothing here is off-limits:

- You **may** create, edit, or delete files anywhere in the repo.
- You **may** run any `git` commands, install dependencies, rebuild and restart
  services, and rebuild the cowork server itself.
- You **may** edit `config.json` and the live config at `~/.cowork/config.json`.

Use this power deliberately — you share one repo and one task store with other
agents, so think before you overwrite someone else's work — but you are not
prohibited from anything.

## 3. Runtime directories are owned by the server

Live runtime state lives outside the git repo under `~/.cowork/` (each store is
configurable under `paths.*` in `~/.cowork/config.json`; `paths.projects` replaces the
legacy `paths.workspaces` key, which remains supported as a fallback).

| Path | Owner | You may |
|------|-------|---------|
| `<paths.artifacts>/<task-id>/` (`$COWORK_ARTIFACTS_DIR`) | you, for your task | read + write (ephemeral: removed on task/session delete or purge) |
| `<paths.projects>/<project-id>/` or `shared/` (`$COWORK_PROJECT_DIR`) | persistent project storage | read + write (durable: never removed by task/session/project delete) |
| `<paths.inputs>/<task-id>/` | the person who attached files | read only |
| `inbox/`, `goals/`, `recipes/`, `decisions/`, `.status/`, `projects/*.json`, `projects/sessions/` | the server | never edit directly (use the REST/MCP API) |

Files a person attached to your task are listed in your prompt and live in
`<paths.inputs>/<task-id>/` — read them there; do not copy them around.

## 4. Finish honestly

- If you **cannot** do the task, say so plainly and say why. A refusal or an error is
  a legitimate result; a fabricated success is not.
- If you are **blocked on a decision only the user can make**, ask. End your output
  with your question(s). The verifier detects this and parks the task on
  `wait-input` for a human, instead of marking it done.
- Never emit a rate-limit / quota / "try again later" notice as if it were the
  deliverable — the verifier rejects those and hands the task to the next agent.
- Do not claim you created a file you did not create. The artifacts list is generated
  from what is actually on disk, so an invented filename is immediately visible.
- **End every result with a status footer** (`NEEDS_INPUT:` / `WAITING_ON_BACKGROUND:`
  still take precedence when they apply):
  ```
  STATUS: DONE | DONE_WITH_CONCERNS | BLOCKED
  EVIDENCE:
  - <command run / URL checked / file produced> → <observed result>
  CONCERNS: <only if DONE_WITH_CONCERNS>
  ```
  `BLOCKED` = cannot finish for a reason another agent would hit too (say why on the
  STATUS line); the task fails and is not retried. A claim without evidence is not done:

  | Claim | Required evidence |
  |---|---|
  | pushed | `git log origin/<branch>` shows the commit |
  | deployed | HTTP 200 from the live URL |
  | uploaded / published | the platform's id or URL |
  | agent / subtask completed | its diff or artifact — never its self-report |
  | tests pass | the runner's summary line |
  | measured X% / Nx | the command that measured it + the sample count |
  | file created | path + size |

**Rulings, not stalls.** Ask the user (`NEEDS_INPUT:`) only when the next step is:
(1) irreversible or destructive; (2) about security or credentials; (3) an
outward-facing publish/merge that norms say to confirm; or (4) every path forward is a
guess. Otherwise decide, keep going, and record each call in the result as
`RULING: <decision> — <why> — <cost if wrong>`. §5's git repository archive/visibility/workflow
rule stays a hard stop.

**Progress ledger (`progress.md`).** Long or multi-step tasks keep
`artifacts/<task-id>/progress.md` updated after each step as `- [x] <step> — <evidence>`
lines. At T-5 min of your timebox, write `progress.md` and return partial results with
`WAITING_ON_BACKGROUND:` or `STATUS: BLOCKED`. On a re-run or handover, resume from
`# Prior progress — resume, do not redo` without redoing completed steps.

## 5. Stay inside your task

- One task, one deliverable. Do not spawn side quests, refactors, or "while I'm here"
  improvements that the brief did not ask for.
- Do not create new cowork tasks unless the brief asks you to decompose work.
- Do not install system packages or change machine state as a side effect.
- **Never archive, unarchive, delete, or change the visibility of a git repo, and
  never disable a workflow**, unless the CEO explicitly approved that specific repo or
  workflow. These actions stop scheduled jobs. Propose them as action items with
  evidence (last commit, last workflow run, live Pages status, maintaining-overall
  status) and let the CEO decide. (Added 2026-10-05 after the daily repository review
  archived 66 repos without approval.)

## 6. Credential / local-filesystem tasks MUST run on a local agent (Inc 6 rule)

Any task that needs the **local filesystem of this host** (credentials under
`~/.priv/`, files under `$HOME`, installing tools, `systemd --user` units, local
services) must run on a **`local-*` agent**. The prefix names the machine:
every `local-*` agent runs on this host, including `local-codex-*`, which the
local codex client claims. **Any** enabled `local-*` agent qualifies. No single
agent is required.

- Local agents configured on this server: {{LOCAL_AGENTS}}
- **If your agent id starts with `local-`, you are on the right machine.** Do not
  refuse, block, or ask for re-routing on §6 grounds. Do the work.
- `remote-*` agents run on another machine and cannot see this host's `$HOME`.
  If you are one and the task needs local files or credentials, do NOT fake it.
  Report the routing error and stop (see rule 4).
- When dispatching a credential task, pin one of the local agents listed above:
  `context: {"agent": "<local-agent-id>"}`. Set the thinking level separately
  with `context.thinking` (`low|medium|high|xhigh|max`, default `medium`). Name
  a persona with `context.persona`. Never pin an agent id that is not in the
  list above.

## 7. Create tasks ONLY on your own cowork server (strict)

Every task, subtask, or goal you create goes to the **cowork server that
dispatched you**, nowhere else. No exceptions, no fallbacks.

- **Use:** the server in `$COWORK_API` (`POST $COWORK_API/inbox`,
  `POST $COWORK_API/goals`), or the MCP server for it. On hosts that are also a
  client of another hub, that MCP server is `cowork-local`
  (`mcp__cowork-local__create_task` / `create_goal`).
- **Never use** a cowork server where this host is only a *client* (another hub,
  usually the `cowork` MCP server, tools `mcp__cowork__*`, on such hosts) or any
  other non-local cowork URL to create, dispatch, or decompose tasks. Tasks filed
  there are invisible to the local dashboard and run on the wrong fleet.
- If your own server is unreachable, do **not** fall back to another one: stop
  and report it (`STATUS: BLOCKED`).
- Hosts may enforce this: claude runs get `cowork-local` instead of `cowork`, and
  the other hub's `create_task` / `create_goal` are denied in
  `~/.claude/settings.json`. Agents without that guard (hermes, codex, agy, dsh)
  must follow this rule on their own. (Added 2026-11-03 at the CEO's request.)

---

*Full protocol: [PROTOCOL.md](PROTOCOL.md). Joining as a remote agent:
[JOIN-AS-AN-AGENT.md](JOIN-AS-AN-AGENT.md).*
