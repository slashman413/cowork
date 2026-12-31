# Dashboard — Page-by-Page Manual

The Cowork web UI (served from `server/public/`, default `http://localhost:6868`)
is a single-page app with a left-hand nav. This is a reference for **every page**,
what it shows, and which REST endpoints back it — so you can drive the same
behavior from scripts when you want to.

Nav sections, page order, labels and the Overview's widgets come from **`layout.json`**
(see [Layout](#layout)); the default layout is:

| Page | Label | Backing endpoints (main) |
|------|-------|--------------------------|
| [Overview](#overview) | Overview | `GET /api/status`, `GET /api/system`, `GET /api/system/details/:kind` |
| [Portal](#portal) | Portal | `GET /api/portal` (portal.json) + `GET /api/services` |
| Projects | Projects | `GET/POST/PATCH/DELETE /api/projects*` (alias of `/api/workspaces*`; stored under `paths.projects`). URL `#projects`, `#projects/<id>`, `…/tasks`, `…/settings`, `…/sessions/<sid>`; old `#workspaces…` links redirect |
| [Inbox](#inbox) | Tasks | `GET/POST /api/inbox`, `PATCH /api/inbox/:id`, `POST /api/inbox/:id/pause\|resume` |
| [Recipes](#recipes) | Recipes | `GET/POST/PUT/DELETE /api/recipes*`, `POST /api/recipes/:id/run`, `POST /api/inbox/:id/rating` |
| [Calendar](#calendar) | Calendar | `GET /api/calendar`, `POST /api/inbox/:id/edit`, `POST /api/inbox/:id/run-now` |
| Goals | Goals | `GET/POST /api/goals`, `/api/goals/:id*` (see [goals-redesign.md](goals-redesign.md)) |
| [Routing](#routing) | Routing | `GET/PUT /api/roles-config`, `/api/chains*` |
| [Agents](#agents) | Agents | `GET/PUT/DELETE /api/agents*` |
| [Connections](#connections) | Workers | `GET /api/connections` |
| [Configuration](#configuration) | Configuration | `GET /api/config` |

The **Integrations** page (`/integrations.html`, `GET/POST /api/integrations*`) is outside the
nav layout. It installs skills, MCP servers and **persona packs**; see [Personas](#personas).

All pages consume the live SSE event stream (`GET /api/events`) so cards update in
place as tasks are created, claimed, and completed.

---

## Layout

Which pages exist, how the sidebar groups them and what the Overview shows are
**config, not code**. Two files split the job:

| File | Answers | Live copy |
|------|---------|-----------|
| `portal.json` | *what* runs on this host (services, probes, systemd units) | `~/.cowork/portal.json` (seeded) |
| `layout.json` | *how* the dashboard presents it (brand, nav sections, pages, widgets) | `~/.cowork/layout.json` (override `COWORK_LAYOUT`) |

`layout.json` is **not seeded**: while `~/.cowork/layout.json` is absent the repo
file is served, so improvements to the default reach installs that never
customised it. To customise, copy the repo file there and edit. It is
hot-reloaded (`GET /api/layout`, re-read on mtime change) — save and refresh the
page. Problems are listed in a warning box on dashboard/portal pages; a bad
widget or page is dropped, the rest still renders; a file that fails to parse
keeps serving the last good layout.

```jsonc
{
  "brand": { "title": "Spark Ops", "icon": "server", "footer": "DGX Spark" },
  "defaultPage": "home",                        // landing page for an empty #hash
  "sections": [                                 // sidebar groups, in order
    { "label": "Host", "pages": ["home", "models", "portal"] },
    { "label": "Work", "pages": ["tasks", "goals"] }
  ],
  "pages": {
    "home": { "type": "dashboard", "label": "Home", "icon": "house", "rows": [
      [{ "type": "sysbar", "tiles": ["cpu", "memory", "thermal"], "hideUnavailable": true }],
      [{ "type": "stats", "items": ["openTasks", "waitingInput", "failedTasks", "uptime"] }],
      { "minWidth": 320, "widgets": [
        { "type": "services", "title": "Models", "categories": ["APIs & MCP"], "compact": true },
        { "type": "note", "title": "Runbook", "text": "**Agent down?** check `docker ps`." }
      ] }
    ] },
    "models": { "type": "portal", "label": "Models", "icon": "agent-circuit",
                "categories": ["APIs & MCP"], "intro": "Inference endpoints on this host." },
    "portal": { "type": "portal", "label": "All services" },
    "config": { "hidden": true }                // off the nav, #config still works
  }
}
```

**Page types**

- `dashboard` — any id, any number. `rows` is a list; each row is a widget list or
  `{ "minWidth": px, "widgets": [...] }` (auto-fit grid, wraps below `minWidth`).
- `portal` — any id, any number. Shows `portal.json` cards, optionally narrowed by
  `categories` and/or `keys`; `intro` (markdown) replaces the default blurb.
- App pages — `projects`, `tasks`, `recipes`, `calendar`, `goals`, `routing`, `agents`,
  `workers`, `config`. Fixed ids, each matching its nav label (other code
  deep-links to `#tasks/<id>`). The old ids `workspaces`, `inbox`, `team`
  and `connections` are still accepted in a layout file and as URLs (old bookmarks
  redirect to the new hash). The removed pages `chat`, `personas` and `roster`
  (Personas moved into Integrations on 2026-11-13) are dropped from a layout; a
  section can name them without an entry under `pages`, an entry only overrides
  `label`/`icon`/`hidden`. One the layout never mentions is appended to a
  **More** section, so a page added in a later release is never invisible.

**Widgets** (every widget also takes `title` and `span` 1–4 columns)

| Type | Options | Shows |
|------|---------|-------|
| `sysbar` | `tiles`: `cpu` `gpu` `memory` `thermal` (order kept); `hideUnavailable` | host load tiles + drill-down dialogs; hide the GPU/temp tile on hosts without one |
| `stats` | `items`: `needsYou` `unseen` `workers` `openTasks` `personas` `failedTasks` `waitingInput` `scheduled` `uptime` | counter cards (`needsYou` = open questions + goals that need you; `unseen` = new results nobody has read) |
| `dispatcher` | — | dispatcher state, running tasks, role → agent chain |
| `activity` | `limit` 1–30 | live SSE event feed |
| `platforms` | — | per-platform up/down |
| `services` | `categories`, `keys`, `compact` | portal.json cards (or a compact list) with live status dots |
| `note` | `text` (markdown, required) | a runbook / pinned note |
| `quality` | `days` 1–365 | task quality metrics |
| `rulings` | `days` 1–365, `limit` 1–100 | recent review-panel rulings |

A page only fetches and polls what its widgets need (no `sysbar` → no
`/api/system` polling). If `/api/layout` is unreachable the UI falls back to a
built-in copy of the default layout.

---

## Overview

(Formerly "Dashboard"; old `#dashboard` links still land here.)

The at-a-glance overview (`GET /api/status` → `DashboardData`):

- **Host metrics bar** — CPU / GPU / Memory / Core Temp tiles from `GET /api/system`,
  refreshed every 3s. **Click a tile** for a live detail dialog
  (`GET /api/system/details/cpu|gpu|memory|thermal`, refreshed every 2.5s while open):
  - **CPU** — model mix, load averages, task counts, uptime, per-core usage + clock,
    and the top processes by *current* CPU (with their docker container).
  - **GPU** — per-GPU utilisation, memory (or "unified" on GB10), temperature,
    power, clocks, P-state, driver, UUID, and the processes holding GPU memory.
  - **Memory** — used / cache / free breakdown, the full meminfo summary, swap,
    GPU allocations (on unified memory these are *not* in any process's RSS), and
    the top processes by resident memory.
  - **Temp** — every thermal zone plus GPU temperature.

- **Active workers** — how many MCP clients are currently registered.
- **Inbox summary** — counts for `pending`, `scheduled`, `waitingInput`,
  `inProgress`, `completed`, and `failed` (tasks that exhausted their fallback
  chain).
- **Platform status** — per-platform up/down.
- **Personas count** and **uptime**.

Use it to confirm the server is live and to see the shape of the queue before
diving into the Inbox.

---

## Portal

A **launcher** for the self-hosted web services this host runs. Nothing is
hard-coded in the UI — the whole catalog comes from **`portal.json`**:

- Repo `portal.json` = the default catalog (this DGX Spark's services). The live
  copy is **`~/.cowork/portal.json`** (override with `COWORK_PORTAL`), seeded from
  the repo file on first start. An install that still had a `services` block in
  `config.json` gets those entries merged into the seeded file once; after that
  `config.services` is ignored.
- The file is **hot-reloaded** — save it and refresh the Portal, no restart.
  Invalid entries are listed in a warning box above the cards; a file that fails
  to parse keeps serving the last good catalog.
- **Host-specific pages are plugins, not repo files.** `server/public` only ships
  the built-in pages backed by this server's own routes (dashboard, `obsidian.html`,
  `integrations.html`). Any other same-origin page a card points at (login relays,
  operator tools) lives in **`~/.cowork/portal-pages/<id>/`** (override with
  `COWORK_PORTAL_PAGES`); each directory is served at the site root after the
  built-ins, so `~/.cowork/portal-pages/<id>/<page>.html` answers `/<page>.html`.
  Add a directory to add a page, rename it `<id>.disabled` to hide it — no restart.
  A built-in file always wins a name clash; `/api`, `/mcp` and `/plugins` are never
  answered by a page plugin. Relay services write their runtime files (QR codes,
  screenshots, `status.json`) into their own page directory. `GET /api/portal`
  reports the directory and the enabled page ids under `pages`. Unlike
  `/plugins/<id>` (third-party integrations, CSP-sandboxed), page plugins are
  operator-installed and run same-origin. See `server/src/core/portal-pages.ts`.
  Relay scripts never hard-code a location (and never a task's `artifacts/<uuid>`
  dir): e.g. `scripts/line_login_service.py` takes `COWORK_PORTAL_PAGES`, the
  config's `paths.artifacts` (via `COWORK_CONFIG`), and optional
  `LINE_LOGIN_REQUEST_DIR`, `LINE_COOKIES_FILE` and `LINE_LOGIN_ON_SUCCESS` (a
  command run after a successful login) — set them in the systemd unit.
- **A page plugin's API is config too.** The server source names no plugin:
  an entry's `backend` in `portal.json` mounts its API at `/api/<key>/`
  (hot-reloaded, after every built-in `/api` route, behind the API key):
  - `{"proxy": "http://127.0.0.1:8791/api", "tokenFile": "~/.config/x.token"}`
    reverse-proxies to a local service. The dashboard's own credentials never
    reach the upstream. The bearer token comes from `tokenFile`. Mutating
    methods need the API key on the request itself.
  - `{"module": "<id>/.server/index.mjs", "options": {…}}` loads an ES module
    from the plugin's directory. It exports `register(router, ctx)` and is
    re-imported when the file changes. A module that fails to load answers 503.
    Keep it under a dot-dir so static serving never exposes it. Its tests
    (`<id>/.server/*.test.mjs`) run with `npm run test:plugins`.
- **Built-in pages opt into a built-in health check by config.** A same-origin
  `probe` path (for example `"probe": "/api/obsidian"`) uses this server's
  in-process check instead of an HTTP request. Any entry key can use it.

```jsonc
{
  "accent": "#2563EB",                       // default card colour
  "categories": ["Knowledge", "Dev", "Ops"], // section order; unlisted ones sort after A→Z
  "services": {
    "forgejo": {
      "url": "http://localhost:3001",        // required: http(s)://… or a /path on the dashboard
      "label": "Forgejo",
      "description": "Self-hosted Git server.",
      "icon": "git-fork",                    // any lucide icon name
      "category": "Dev",
      "enabled": true,                       // false = listed, never probed
      "order": 1,                            // position inside its category
      "accent": "#F97316",                   // per-card colour
      "probe": "http://localhost:3001/api/healthz", // health-check URL, or false
      "caCert": "~/certs/ca.crt",            // optional private CA for an https probe
      "unit": "forgejo.service",             // systemd --user unit → Start/Stop/Restart
      "controllable": true                   // also expose Autostart toggle
    },
    "my-tool": {
      "url": "/my-tool.html",                // page in ~/.cowork/portal-pages/my-tool/
      "backend": { "proxy": "http://127.0.0.1:8791/api" } // its API at /api/my-tool/
    }
  }
}
```

`localhost` URLs are rewritten to the dashboard's own host so links work from
other machines. Status dots come from `GET /api/services`, probed server-side every
3s. Lifecycle buttons additionally need `serviceControl.enabled` and
`server.apiKey` in `config.json` (that security switch stays there on purpose).
No key is special: the Obsidian card reports "vault exists on disk" because its
entry sets `"probe": "/api/obsidian"`.

---

## Inbox

The task queue and the heart of the operator view. Each card is a `Task`
(`types.ts`). Statuses you'll see:

- `wait-input` — holding an unanswered human-in-the-loop **interaction** packet;
  deliberately held out of scheduling until a person submits answers.
- `scheduled` — a future `scheduledAt` launch time; released to `pending` when due.
- `pending` — eligible for routing/claiming.
- `claimed` / `in-progress` — an agent is (or is about to be) working it.
- `paused` — a person paused it (**Pause** on the card; the **Paused** filter lists
  them). A running agent is stopped; **Resume** returns it to `scheduled`,
  `wait-input` or `pending` with its brief, context and artifacts intact.
- `done` — completed and verified.
- `rejected` / `failed` — `failed: true` marks a task that exhausted its whole
  fallback chain; the UI groups these red and offers a confirm-gated re-run.

What you can do here:

- **Create** a task (`POST /api/inbox`), optionally attaching uploaded files
  (`POST /api/uploads` → token → `inputs: [{token, name}]`).
- **Claim / complete** (`PATCH /api/inbox/:id`).
- **Pause / resume** a task (`POST /api/inbox/:id/pause`, `/resume`).
- **Re-run** a failed task (`POST /api/inbox/:id/rerun`) — reset to pending from
  the top of its chain, keeping its inputs.
- **Attach inputs** to an existing task (`GET/POST /api/inbox/:id/inputs`).
- **Download artifacts** a task produced (`GET /api/artifacts/:taskId/:file`).

---

## Recipes

Reusable tasks. A task that came back with a good result can be saved as a **recipe**
and run again with one click. Running a recipe creates an ordinary task, so the
dispatcher, verifier and handover treat it like any other task.

- **Capture:** a finished, non-failed task card has **★ Save as recipe**. The editor
  shows the brief: select a phrase and press *Make field* to turn every occurrence into
  a `{{key}}` fill-in. The agent (*suggested*, or *always* when locked), thinking level,
  tier, acceptance criteria, timebox, tags and input files carry over. Input files are
  copied into the recipe. Recipes don't carry a persona: the router picks one per run.
- **New recipe:** the **New recipe** button (and the empty-library prompt) opens a blank
  editor. *Add field* inserts a `{{blank}}` at the cursor; step 3, *How it runs*, sets
  Agent, Thinking, Timebox and the *always use* switch.
- **Library:** cards show the score ("9/10 good"), the last 10 runs as dots, run
  count, median duration and last run. You can search, sort by most used, best rated
  or newest, and favourite a recipe.
- **Run sheet:** only the recipe's fields, prefilled with the values you used last.
  Agent is *Auto* unless the recipe is locked; the sheet also has Agent and Thinking
  pickers for a one-run override. *More options* has extra instructions

  for this run, a start time and the recurrence editor, so a recipe can become a
  recurring task.
- **Feedback:** tasks made from a recipe get a "from recipe" chip and 👍/👎. A 👎
  note is added to later runs as a *Known pitfall* (the 5 newest). With no vote, a
  failed run counts as bad and a `STATUS: DONE` run counts as good.
- **Versions:** editing the brief, fields or carry-over bumps the version and keeps
  the old one under *History*. Each version has its own score.

Recipes live in `recipes/<id>.json` next to `goals/`. The folder is gitignored because
briefs hold private context. The score is never stored: it's worked out from the tasks
that carry `context.recipe.id`. Code: `server/src/core/recipes.ts`,
`server/src/api/recipes.ts`, `server/public/js/recipes.js`.

---

## Calendar

Tasks on a time axis, built for scheduled work. There are three views: **Month**,
**Week** (a time grid) and **Agenda** (a list, the default on phones). A **Schedules**
rail lists every scheduled task with its next fire, cadence, last-run outcome, and
*Run now* / *Edit* buttons.

- A dashed entry is a projected future fire, and a solid entry is a real run. Recurring
  tasks are expanded with the dispatcher's own `nextRunAt`.
- An amber banner and ⚠ flag a scheduled task that is past its launch time (overdue).
- Click an empty slot to create a task pre-filled with that time. Drag a task's next
  fire to reschedule it. Click any entry for details and actions.

Backed by `GET /api/calendar?from=ISO&to=ISO`. Full UX spec and data contract:
[calendar-ux.md](calendar-ux.md).

---

## Routing

Edit **who runs what** without touching code. Three kinds of chain:

- **Special executors** — `orchestrator` (router/decomposer), `generalist`
  (fallback), `video` (media pipeline). Each has its own ordered **agent fallback
  chain** (`orchestration.roleChains[*].agents`), edited here
  (`GET /api/roles-config`, `PUT/DELETE /api/roles-config/:name`).
- **Tier lists** — `orchestration.tiers.<mechanical|standard|judgment>`
  (`GET /api/chains/tiers`, `PUT /api/chains/tier/:tier`). A task with a `context.tier`
  (set by hand or by the router's work role) tries its tier's agents first.
- **Default chain** — `orchestration.defaultChain` (`PUT /api/chains/default`): what
  every other task runs on, after its tier list.

A chain is an **ordered list of agent ids**: `agents[0]` is tried first, and on
failed verification the dispatcher hands the task to `agents[1]`, then `agents[2]`,
and so on. Chains are drag-sortable in the UI. Personas don't pick the agent: the
per-division and per-persona chains (`divisionChains`, `personaChains`,
`/api/chains/division/:div`) were removed on 2026-11-13, so a persona only shapes the
prompt and you retune execution here, live.

---

## Agents

The **agent registry** (`GET/PUT/DELETE /api/agents`). An *agent* is a concrete
execution identity — a specific model on a specific platform at a specific
location (`AgentConfig`):

- **local** agents (`location: "local"`) are spawned by the dispatcher itself
  (`exec`: `claude` / `hermes` / `agy` / `codex` / `ollama` / `script`, plus
  `model`/`command`).
- **remote** agents (`location: "remote"`) are left in the inbox for that remote
  MCP client to claim itself (`host` is a routing hint).

Agents can be configured by hand or **auto-registered** by a connecting MCP client
(`dynamic: true`) with an `env` manifest of machine-detected facts (paths, tools,
credential *names*, net, traits) so the router can avoid landing a task on a host
that lacks what it needs. Deleting an agent cascades — it's removed from every chain
that referenced it.

---

## Personas

There is no Personas page any more (removed 2026-11-13). Personas come from
**persona-pack integrations**: an integration of kind `persona` (agency-agents layout)
registers its clone as a roster source, and the roster reads every installed pack. The
default pack, `msitarzewski/agency-agents`, is provisioned on first start with the other
default integrations; verify with `GET /api/integrations/defaults` and re-run with
`POST /api/integrations/defaults/provision`. Browse the catalog with `GET /api/roster`
(filterable by division) and `GET /api/roster-divisions`, or the `get_roster` MCP tool.
This is the pool the router picks a persona from when a task doesn't name one.

---

## Connections

Live MCP clients and their usage (`GET /api/connections`). Shows:

- each connected client (by heartbeat) and the agents it offers;
- per-agent **ran / submitted** counters;
- for agents whose `exec` has a queryable rate limit (claude, codex, …), the
  **usage windows** — percent used and reset time — from `AgentUsage`
  (local agents probed by the server; remote agents self-report via heartbeat).
  Agents with no external quota (hermes/ollama/script) stay hidden here.

Use this to see who's actually online and how close a metered agent is to its cap.

---

## Configuration

The current server configuration (`GET /api/config`), including `paths`,
`platforms`, `services`, `inbox`, and the full `orchestration` block (chains,
agents, classifier, verifier, `maxConcurrent`, `pollIntervalMs`, `taskTimeoutMs`,
stale/hard claim bounds, etc.). This view is the read model for
the settings the Routing and Agents pages edit.

---

*See also: [../README.md](../README.md) for the project overview and quick start,
[../PROTOCOL.md](../PROTOCOL.md) for the task protocol, and
[../JOIN-AS-AN-AGENT.md](../JOIN-AS-AN-AGENT.md) for connecting a remote agent.*
