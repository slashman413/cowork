export interface PlatformConfig {
  enabled: boolean;
  agentsDir?: string;
  skillsDir?: string;
  color?: string;
}

export interface ServiceConfig {
  url: string;
  /** Optional loopback URL used when the dashboard itself is opened via localhost/127.0.0.1. */
  localUrl?: string;
  /** Monitor this service — when false it is listed but never probed. */
  enabled: boolean;
  /** systemd --user unit backing this service (e.g. "filebrowser.service").
   *  Presence turns on Start/Stop/Restart controls for this card. The unit name
   *  is ALWAYS read from here server-side, never from a request, so a service
   *  mutation can never inject an arbitrary unit. */
  unit?: string;
  /** Also expose boot-autostart Enable/Disable for this unit. Default false. */
  controllable?: boolean;
  // ── Portal card presentation (all optional; see core/portal-config.ts) ──
  label?: string;
  description?: string;
  /** Lucide icon name, e.g. "git-fork". */
  icon?: string;
  /** Section the card is grouped under; ordered by PortalFile.categories. */
  category?: string;
  /** Per-card accent colour (#rgb / #rrggbb); defaults to PortalFile.accent. */
  accent?: string;
  /** Sort position inside its category (lower first; ties sort by label). */
  order?: number;
  /** Health-check URL when it differs from `url`; false = never probe. */
  probe?: string | false;
  /** PEM CA certificate used to validate a self-signed HTTPS health probe. */
  caCert?: string;
  /** Server-side half of a page plugin, mounted at /api/<service key>/. */
  backend?: PortalBackendConfig;
}

/**
 * A Portal entry's API backend (core/portal-backends.ts). The server knows no
 * plugin by name: everything a plugin needs on the server side is declared
 * here, in portal.json. Exactly one of `proxy` / `module`.
 */
export interface PortalBackendConfig {
  /** Reverse-proxy /api/<key>/* to this http(s) base URL (e.g. a local service). */
  proxy?: string;
  /** File holding a bearer token the proxy sends upstream (~ = home). */
  tokenFile?: string;
  /**
   * ES module, relative to the portal-pages dir (e.g. "fail2ban/.server/index.mjs"),
   * exporting `register(router, ctx)`. Keep it under a dot-dir so the page
   * plugin's static serving never exposes it.
   */
  module?: string;
  /** Plugin-specific JSON settings handed to the module as ctx.options. */
  options?: Record<string, unknown>;
}

/** Shape of portal.json — the Portal's fully config-driven launcher catalog. */
export interface PortalFile {
  /** Default card accent colour. */
  accent?: string;
  /** Category display order; categories not listed sort after, alphabetically. */
  categories?: string[];
  services?: Record<string, ServiceConfig>;
}


export interface RoleConfig {
  /** claude/hermes/agy/codex/dsh spawn an LLM CLI; script runs an arbitrary
   *  command (e.g. a media pipeline) with the task passed via COWORK_TASK_* env
   *  vars. dsh (DeepSeek Harness) runs its headless profile against a local
   *  OpenAI-compatible endpoint wired in $DSH_HOME/settings.yaml. */
  exec: 'claude' | 'hermes' | 'agy' | 'script' | 'codex' | 'ollama' | 'dsh';
  model: string;
  /** Thinking level for runs (low|medium|high|xhigh|max, see core/thinking.ts). */
  thinking?: import('./core/thinking.js').ThinkingLevel;
  /** argv for exec:script roles (the command + args to run). */
  command?: string[];
  /** Delegate execution to a named agent (see AgentConfig) instead of the
   *  inline exec/model above. */
  agent?: string;
  /** Role to hand the task to after a failed attempt (see Dispatcher handover). */
  fallback?: string;
}

/**
 * An "agent" is a concrete execution identity — a specific model on a specific
 * platform at a specific location. Aliased (e.g. `local-cc-opus`,
 * `remote-<host>-cc-default`) so the orchestrator can target one directly via
 * a task's `context.agent`. LOCAL agents are spawned by the dispatcher; REMOTE
 * agents are left in the inbox for that remote MCP client to claim itself.
 */
export interface AgentConfig {
  /** Human description shown to the orchestrator so it can choose. */
  description: string;
  location: 'local' | 'remote';
  /** local agents: how to run them. */
  exec?: 'claude' | 'hermes' | 'agy' | 'script' | 'codex' | 'ollama' | 'dsh';
  model?: string;
  /** Thinking level for runs (low|medium|high|xhigh|max, see core/thinking.ts). */
  thinking?: import('./core/thinking.js').ThinkingLevel;
  command?: string[];
  /** remote agents: which machine/client (informational + claim-routing hint). */
  host?: string;
  /** How many tasks this ONE instance may run CONCURRENTLY. An agent backed by a
   *  shared inference server (the local hermes/vLLM agents) or a stateless CLI can
   *  serve several requests at once, so it need not serialise one-task-at-a-time.
   *  The dispatcher never launches more than this many local runs on the agent
   *  simultaneously, and — when the preferred chain rung is saturated — spreads the
   *  overflow to the next local rung with spare capacity (load balancing). Defaults
   *  to orchestration.defaultAgentConcurrency (or 1). Ignored for remote agents
   *  (their own client governs concurrency). */
  maxConcurrent?: number;
  /** Agent alias to hand off to after a failed attempt. */
  fallback?: string;
  /** True when auto-registered by a connecting MCP client (vs configured by
   *  hand). Persisted, and only removed via explicit deregister or the UI —
   *  never on heartbeat timeout. */
  dynamic?: boolean;
  /** Agent id of the client that registered this agent (for explicit deregister). */
  registeredBy?: string;
  /** WF-3: machine-detected environment facts, so the router can know what this
   *  agent's host actually has and stop landing tasks where they cannot run.
   *  Auto-detected by the client at registration (names only — never secret
   *  values). An agent with no `env` is treated permissively (legacy behavior)
   *  except against `path:`/`secret:` task requirements, which fail closed. */
  env?: AgentEnv;
  /** When true the agent is excluded from dispatch, chain resolution, and the
   *  agent picker. It stays in the registry (config persisted) so it can be
   *  re-enabled without re-configuration. Default false (enabled). */
  disabled?: boolean;
  /** The id the owning client declared, when it differs from this (canonical)
   *  registry id because the client still uses a retired alias. The MCP task
   *  views translate context.agent back to it so that client can still find and
   *  claim its tasks. Cleared as soon as the client re-declares the canonical id. */
  clientId?: string;
  /** Persona routing when a task is PINNED to this agent (core/persona-routing.ts).
   *  Unset = automatic: small models (≤70B params, e.g. qwen3.8-27b) get a
   *  router-picked persona, larger ones run the bare brief. 'always' / 'never' override. */
  personaRouting?: 'always' | 'never';
  /** True when seeded by the server from a CLI found on PATH (core/agent-availability.ts). */
  autoDetected?: boolean;
}

/** Environment capability manifest for an agent (WF-3 §B-I). All fields are
 *  detected facts, not values: `secrets` holds credential NAMES only. */
export interface AgentEnv {
  /** Absolute paths present on the host (matched by prefix against `path:` requires). */
  paths?: string[];
  /** CLI tools available (`command -v` hits): git, gh, ffmpeg, python3, … */
  tools?: string[];
  /** Names (never values) of credentials the host holds — matched by `secret:` requires. */
  secrets?: string[];
  /** Reachable network hosts (optional, advisory). */
  net?: string[];
  /** Freeform host traits (e.g. "linux-x86_64", "no-gpu"). */
  traits?: string[];
}

/**
 * One rate-limit window of a metered agent (e.g. Claude's 5-hour session or
 * 7-day cap, Codex's primary/secondary windows). Percent-used plus when it
 * resets — exactly what the Connections cards render.
 */
export interface AgentUsageWindow {
  /** Short human label: '5h', '7d', '7d-opus', … */
  label: string;
  /** Percent of the window consumed, 0–100. */
  usedPct: number;
  /** ISO timestamp when this window resets, when known. */
  resetsAt?: string;
  /**
   * Percent of the window REMAINING (0–100), when the source reports remaining
   * rather than used (Antigravity's quota RPC). Carried alongside `usedPct` so
   * the UI can show "X% remaining" without re-deriving it. Absent for
   * used-based execs (claude/codex).
   */
  remainingPct?: number;
  /**
   * The model-group this window belongs to. Antigravity buckets its quota by
   * model family — e.g. "Gemini Models" vs "Claude and GPT Models" — so the
   * same window label ('5h'/'7d') appears once per group. Absent for
   * single-account execs (claude/codex), whose windows are ungrouped.
   */
  group?: string;
  /** Member model display names for `group` ("Models within this group: …"). */
  groupModels?: string[];
  /**
   * Free-text group description when it is NOT a member-model list — e.g. the
   * "Gemini 4 Argon" group's "For paid Pro plans, Argon quota is separate…".
   */
  groupNote?: string;
  /**
   * The source's own display name for this window ("Weekly Limit Remaining",
   * "Gemini 4 Argon Weekly Limit"). The UI prefers it over a name derived
   * from `label`, so non-standard buckets keep their exact wording.
   */
  title?: string;
  /**
   * When set, this window is not currently metered (e.g. the 5-hour limit no
   * longer applies once the weekly cap is hit). The UI shows this note in place
   * of a progress bar.
   */
  disabledNote?: string;
}

/**
 * A point-in-time usage snapshot for one agent. Only agents whose exec has a
 * queryable rate limit (claude, codex, …) ever produce one — hermes/ollama/
 * script agents have no external quota, report nothing, and stay hidden in the
 * UI. Local agents are probed by the server itself; remote agents self-report
 * via the `usage` field of their heartbeat.
 */
export interface AgentUsage {
  exec: string;
  windows: AgentUsageWindow[];
  /** ISO timestamp of the measurement (staleness marker in the UI). */
  at: string;
}

/**
 * The RESULT VERIFIER — inspects each finished attempt so a soft failure (a
 * rate-limit / quota / overloaded notice, an auth error, or an empty answer) that
 * still exited 0 is NOT mistaken for a completed task. A bad verdict makes the
 * dispatcher hand the task to the next agent in the fallback chain.
 */
export interface VerifierConfig {
  /** Master switch. Default on (omit or set true). Set false to trust exit codes only. */
  enabled?: boolean;
  /** Extra case-insensitive substrings that mark a bad result (merged with the built-ins). */
  failPatterns?: string[];
  /** Replace the built-in patterns entirely instead of merging. */
  replacePatterns?: boolean;
  /** A trimmed result shorter than this many chars is treated as empty. Default 1. */
  minLength?: number;
  /** Failure phrases are only matched in results up to this many chars — a longer
   *  result is a real deliverable, not a soft-failure notice. Default 1500. */
  maxPatternScanLength?: number;
  /** Detect a result that ASKS THE USER a question (rather than delivering) and
   *  park the task on `wait-input` instead of marking it done. Default on. */
  detectInput?: boolean;
  /** Extra case-insensitive phrases that also mark a result as an input request. */
  inputPatterns?: string[];
  /** Replace the built-in input-request phrases entirely instead of merging. */
  replaceInputPatterns?: boolean;
  /** Detect a result where the agent is still WAITING on long background work it
   *  launched (a background shell, spawned sub-agent, CI/deploy/render job) and
   *  DEFER the task (re-arm it on `scheduled`) instead of marking it done and
   *  closing the session. Default on. */
  detectBackground?: boolean;
  /** Extra case-insensitive phrases that also mark a result as a background wait. */
  backgroundPatterns?: string[];
  /** Replace the built-in background-wait phrases entirely instead of merging. */
  replaceBackgroundPatterns?: boolean;
  /** How long to wait before re-running a task deferred on a background wait (ms).
   *  Default 120000 (2 min). */
  backgroundPollMs?: number;
  /** Safety cap on how many times one task may be deferred for a background wait
   *  before it is completed with whatever it has (avoids an infinite loop when a
   *  background job never finishes). Default 30. */
  maxBackgroundDeferrals?: number;
  /** Deterministic artifact quality gate (core/artifact-lint.ts, ADR-013) run on the
   *  files a LOCAL agent wrote to its artifacts dir during the attempt.
   *  'enforce' (default): CRITICAL defects (empty deliverable, invalid JSON, lorem
   *  ipsum / unresolved {{template}} tags outside code) reject the attempt and hand
   *  it to the next agent; warnings are recorded on the task. 'warn': record only.
   *  'off': skip. */
  artifactLint?: 'enforce' | 'warn' | 'off';
  /** Optional LLM verifier agent stacked on top of the deterministic check. */
  llm?: {
    enabled: boolean;
    exec?: 'claude' | 'hermes' | 'agy' | 'codex' | 'ollama';
    model?: string;
    /** Wall-clock budget for one verification (ms). Default 300000. */
    timeoutMs?: number;
    /** Only verify tasks of these priorities (default: all). A task's
     *  context.llmVerify = "llm" | "off" overrides this either way. */
    priorities?: Array<'low' | 'normal' | 'high' | 'urgent'>;
  };
  /** Spec-compliance verifier (P1-1): cross-family judge for tasks with acceptance criteria. */
  spec?: SpecVerifierConfig;
  /** PS-2 multi-family review panel. */
  panel?: ReviewPanelConfig;
}

export interface SpecVerifierJudgesConfig {
  claude?: readonly string[] | string[];
  gemini?: readonly string[] | string[];
  qwen?: readonly string[] | string[];
  default?: readonly string[] | string[];
  [family: string]: readonly string[] | string[] | undefined;
}

/** PS-2 review panel switch (`orchestration.verifier.panel`). */
export interface ReviewPanelConfig {
  /** Master switch; false forces every gate back to a single reviewer. Default true. */
  enabled?: boolean;
  /** Panel size used where the panel applies without an explicit size (judgment-tier spec verifier). Default 2. */
  size?: number;
  /** Also run the panel in the dispatcher's spec verifier for `tier: judgment` tasks. Default false. */
  judgmentTier?: boolean;
}

export interface SpecVerifierConfig {
  /** Master switch for the spec-compliance verifier (P1-1). */
  enabled?: boolean;
  /** "shadow" stores context.specVerdict + appends lessons.jsonl kind:"quality-shadow"
   *  without rejecting; "enforce" rejects CHANGES_REQUESTED and hands over to the next
   *  agent with failing criteria appended to the brief. Default "shadow". */
  mode?: 'shadow' | 'enforce';
  /** ISO-8601 timestamp when the shadow review task evaluates and may enable enforce. */
  enforceAfter?: string;
  /** Maximum false-reject rate (0..1) for the shadow review task to enable enforce. Default 0.10. */
  maxFalseRejectRate?: number;
  /** Shadow→enforce volume gate: DECISIVE verdicts (APPROVED + CHANGES_REQUESTED)
   *  needed before the review may flip to enforce. UNVERIFIABLE never counts. Default 10. */
  minDecisiveVerdicts?: number;
  /** Wall-clock budget for one judge run (ms). Default 300000 (5 min). */
  timeoutMs?: number;
  /** Judge agent fallback chains keyed by executor model family. */
  judges?: SpecVerifierJudgesConfig;
}

export interface ClassifierConfig {
  /** When true, the dispatcher uses an LLM to assign a role to any pending
   *  task that has no role/tag/skill match, so free-text tasks never stall. */
  enabled: boolean;
  /** CLI the router runs on. Unset (or its CLI not installed here) = the first
   *  runnable local agent of the orchestrator / default chain. */
  exec?: 'claude' | 'hermes' | 'agy' | 'codex' | 'dsh' | 'ollama';
  model: string;
  /** Role used when the LLM's answer doesn't match a configured role. */
  fallbackRole: string;
  /** Per-classification wall-clock budget (ms). */
  timeoutMs: number;
}

/**
 * An agent is a named worker with a capability + an ORDERED list of agents.
 * agents[0] is tried first; on failure the dispatcher hands the task to
 * agents[1], then agents[2], … (the list is the fallback chain). Editable live
 * from the dashboard's Agents view.
 */
export interface RoleChainConfig {
  description: string;
  agents: string[];
}

export interface OrchestrationConfig {
  enabled: boolean;
  /** Global ceiling on locally-spawned concurrent runs across ALL agents. The
   *  per-agent {@link AgentConfig.maxConcurrent} caps are the finer governor; this
   *  is the total the host machine will run at once. */
  maxConcurrent: number;
  /** Thinking level for a run when neither the task nor its agent sets one (default "medium"). */
  defaultThinking?: import('./core/thinking.js').ThinkingLevel;
  /** Fallback per-agent concurrency for any agent without its own maxConcurrent.
   *  Default 1 (one task at a time), preserving the historical behaviour. */
  defaultAgentConcurrency?: number;
  pollIntervalMs: number;
  taskTimeoutMs: number;
  /** Grace between SIGTERM and SIGKILL when an agent's process tree is killed
   *  (task deleted / timed out). Default 5000. */
  killGraceMs?: number;
  /** Silence allowed after an agent prints a "Reconnecting... n/m" retry line
   *  (codex) before the run is declared hung and killed. Default 600000 (10 min);
   *  0 disables. See core/reconnect-stall.ts. */
  reconnectStallMs?: number;
  defaultRole: string;
  /** The global default agent fallback chain (ordered agent ids). Used by any
   *  roster-agent task whose division has no override. Drag-sortable in the UI. */
  defaultChain?: string[];
  /** Per-division overrides of the default chain (division id -> agent ids). */
  divisionChains?: Record<string, string[]>;
  /** Per-roster-agent overrides of the chain (persona slug -> agent ids). Highest
   *  precedence for a persona: an agent with its own chain here ignores its
   *  division override and the global default. Editable live from the Agents view. */
  personaChains?: Record<string, string[]>;
  /** Extra retired-id → canonical-id agent aliases, merged over the built-in
   *  AGENT_ID_ALIASES (config.ts). Lets a renamed agent keep resolving for tasks
   *  and clients that still use the old id. */
  agentAliases?: Record<string, string>;
  /** Fresh-host bootstrap (core/agent-availability.ts seedDetectedAgents): when no
   *  runnable local agent is registered, register one per model CLI on PATH and
   *  fill the empty chains with them. Default true; false = never auto-register. */
  autoDetectAgents?: boolean;
  /** Special (non-roster) executor agents: orchestrator (router/decomposer),
   *  video (LTX pipeline), generalist (fallback). Each has its own agent chain. */
  roleChains: Record<string, RoleChainConfig>;
  /** How a roster persona is injected into LOCAL runs. 'brief' (default) inlines
   *  identity/mission/rules/style/metrics and points to the .md for the rest
   *  (templates, code samples, workflow), saving ~3k tokens per run; 'full' inlines
   *  the whole persona. Remote clients always get the full persona. */
  personaMode?: 'brief' | 'full';
  /** Environment for LOCAL `claude -p` runs. 'lean' (default) skips the owner's
   *  user-level subagents/skills/rules and loads only the MCP servers a task can
   *  use (claudeMcp), saving ~12k prompt tokens per run; 'full' loads the whole
   *  user profile. Tasks that mention skills/subagents, or set
   *  context.claudeProfile='full', always get the full profile. */
  claudeProfile?: 'lean' | 'full';
  /** MCP servers (names from ~/.claude.json) for lean claude task runs:
   *  `always` for every run, `onDemand` name → regex matched against the task's
   *  title + description. Defaults: cowork + firecrawl always; twstock,
   *  notebooklm-mcp, rea on demand. `deny` = tool names hidden from those runs
   *  (`permissions.deny`), e.g. MCP tools that cannot work on this host. */
  claudeMcp?: { always?: string[]; onDemand?: Record<string, string>; deny?: string[] };
  /** Grace period before a task on a REMOTE agent in a chain auto-advances to
   *  the next agent if no client has claimed it (ms; 0 disables). */
  remoteGraceMs?: number;
  /** Legacy role map (pre-agents). Read only if an agent of the same name is
   *  absent; kept so old configs keep working. */
  roles?: Record<string, RoleConfig>;
  /** Named execution identities (model×platform×location) the orchestrator can
   *  target via a task's context.agent. */
  agents?: Record<string, AgentConfig>;
  /** LLM classifier that assigns roles to roleless tasks. */
  classifier?: ClassifierConfig;
  /** Result verifier — rejects soft failures (rate-limit/empty/refusal) that
   *  exited 0, so they trigger a fallback-agent handover instead of "done". */
  verifier?: VerifierConfig;
  /** Reclaim in-progress tasks whose claim has gone dead after this many ms
   *  (0 disables). A claim is dead once older than this AND the claimer has
   *  vanished OR reports itself `idle` (its run finished/crashed without a
   *  complete_task). Rescues work orphaned by a crashed/exited agent OR by a
   *  live-but-idle client that dropped its child. */
  staleClaimMs?: number;
  /** Absolute ceiling (ms) on an in-progress claim regardless of what the
   *  claimer reports: past this, the task is reclaimed even if the claimer still
   *  heartbeats `working` — a backstop for a client wedged on a hung child.
   *  0/undefined disables the ceiling (only staleClaimMs applies). */
  hardClaimMs?: number;
  /** Autonomous human-input handling. When enabled, the orchestrator answers a
   *  task's `wait-input` questions ON THE CEO's BEHALF (via submitInteraction),
   *  so a paused task resumes without a person filling in the Inbox card. Truly
   *  human-only decisions (a browser OAuth re-auth, spending money, an
   *  owner-only toggle, anything irreversible/legal) are ESCALATED honestly and
   *  left parked — never fabricated. See ADR-009. */
  autoAnswer?: AutoAnswerConfig;
  /** Automatic re-run of chain-exhausted RATE-LIMITED failures once the usage
   *  window resets. Default ON: a task that dies on a rate limit overnight is
   *  re-queued at the reset without anyone ticking the card's toggle (which now
   *  only opts a task OUT). Set `enabled: false` to restore the old opt-in. */
  autoRerunRateLimited?: AutoRerunRateLimitedConfig;
  /** Automatic REASSIGNMENT of a `pending` task pinned to an agent that is
   *  cooling down on a rate limit: instead of holding it until the window
   *  resets, move it to another enabled, non-cooling, capable local agent.
   *  Default ON. Complements {@link autoRerunRateLimited} (which handles tasks
   *  that already FAILED on a rate limit). See core/rate-limit-reassign.ts. */
  reassignRateLimited?: RateLimitReassignConfig;
  /** Recurring-task flood guard: stops schedulers from piling duplicate runs
   *  into the queue when agents can't keep up. Both guards default ON. */
  scheduler?: SchedulerConfig;
  /** Role → agent tiers (P1-4): mechanical / standard / judgment agent lists.
   *  A task with context.tier (and no pinned agent / personaChains override) runs
   *  on the tier list followed by its normal chain. `review` is resolved at
   *  runtime to a different model family than the executor (core/tiers.ts). */
  tiers?: Record<string, string[]>;
  /** Work roles (setup-pstack port, core/work-roles.ts): the router also names the
   *  KIND of work, which sets context.tier + context.thinking (capped by budget)
   *  when the task did not set them. */
  workRoles?: import('./core/work-roles.js').WorkRolesConfig;
  /** Cowork v2.0 capability routing (core/auto-route.ts). Default mode 'off' = legacy tiers/pins. */
  autoRoute?: import('./core/auto-route.js').AutoRouteConfig;
  /** Brief sharpener at intake (PS-1): pre-pass on a cheap agent to generate acceptance criteria. */
  sharpener?: SharpenerConfig;
  /** PS-7: at goal phase close, a different-family agent reviews the phase's
   *  decisions.tsv and writes an Attention section into the phase report.
   *  Default ON; `false` turns the review task off (the trail is always kept). */
  goalAttention?: boolean;
  /** Goal-loop token controls. See docs/plans/goals-token-and-ux-plan.md. */
  goals?: {
    /** `toolless` (default): a claude Achiever runs with no tools, no MCP, no
     *  auto-memory, in an empty cwd. `legacy`: the previous prompt and full argv. */
    achieverMode?: 'toolless' | 'legacy';
    /** A/B: half of goal execution tasks run with auto-memory off (context.usageArm). */
    autoMemoryAB?: boolean;
    /** A/B: half of Judgers get an evidence digest and length caps (context.usageArm). */
    judgerDigestAB?: boolean;
    /** Optional ceiling (in hours) on how far in the future an Achiever-emitted
     *  `scheduledAt` checkpoint may sleep a goal. Unset/<=0 means uncapped. */
    maxCheckpointSleepHours?: number;
  };
  /** Per-task method cards from pinned pstack playbooks (PS-4). */
  methods?: MethodsConfig;
  /** PR shepherd (pstack opening-a-pr / babysit / shipping). See core/pr-automation.ts. */
  prAutomation?: PrAutomationConfig;
  /** S1: point tasks with context.verify at the verification-before-completion
   *  skill. Off by default. See core/verification-skill.ts. */
  verificationSkill?: { enabled?: boolean; path?: string };
}

/** Config for {@link OrchestrationConfig.prAutomation}. */
export interface PrAutomationConfig {
  enabled?: boolean;
  /** shadow: watch + verify + comment only. approve: bot approves on PASS. merge: bot merges. */
  mode?: 'shadow' | 'approve' | 'merge';
  /** owner/repo slugs eligible for automation. */
  repos?: string[];
  /** PR label that opts a PR in. */
  label?: string;
  /** Path substrings that always escalate to a human. */
  escalatePaths?: string[];
  mergeMethod?: 'squash' | 'merge' | 'rebase';
  maxFixRounds?: number;
  watchIntervalMin?: number;
  /** Per-repo mode override (e.g. a sandbox in 'merge' while the rest stays 'shadow'). */
  repoModes?: Record<string, 'shadow' | 'approve' | 'merge'>;
  /** Self-hosted forges (Forgejo/Gitea). Only PR URLs on these hosts are acted on. */
  forges?: ForgeConfig[];
}

/** A Forgejo/Gitea host the PR shepherd may call. The token belongs to the bot
 *  identity that comments/approves/merges; it must differ from the PR author. */
export interface ForgeConfig {
  kind: 'forgejo';
  baseUrl: string;
  /** Path to a file holding the bot's API token (~ expanded). Never inline the token. */
  tokenFile: string;
  botUser: string;
}

/** Config for {@link OrchestrationConfig.methods} (PS-4). */
export interface MethodsConfig {
  /** Master switch for method card injection. Default false. */
  enabled?: boolean;
  /** Per-card injection state: "shadow" (not injected) | "on" (injected into prompt). Default "shadow". */
  cards?: Record<string, 'shadow' | 'on'>;
}

/** Config for {@link OrchestrationConfig.sharpener} (PS-1). */
export interface SharpenerConfig {
  /** Master switch for the brief sharpener. Default true. */
  enabled?: boolean;
  /** 'shadow' | 'enforce'. Default 'shadow'. Sharpened criteria start in shadow. */
  mode?: 'shadow' | 'enforce';
  /** Cheap agent to run sharpening on (default: first enabled mechanical tier agent). */
  agent?: string;
  /** Timeout in ms. Default 60000. */
  timeoutMs?: number;
}

/** Config for {@link OrchestrationConfig.scheduler}: the recurring-task flood guard. */
export interface SchedulerConfig {
  /** Coalesce: a recurring task never has more than ONE run in flight. When a
   *  slot fires while the previous run is still pending/running/waiting, the slot
   *  is skipped (counted on the parent as context.skippedRuns) and duplicates
   *  already queued are closed as SUPERSEDED. Per-task opt-out:
   *  context.allowOverlappingRuns = true. Default true. */
  coalesceRuns?: boolean;
  /** Backlog pressure: when at least this many tasks are already `pending`, due
   *  recurring tasks are HELD (not dropped) and spawn one run as soon as the
   *  queue drains below the limit. 0 disables. Default 30. */
  maxPendingBacklog?: number;
}

/** Config for {@link OrchestrationConfig.autoRerunRateLimited}. */
export interface AutoRerunRateLimitedConfig {
  /** Default-on for every rate-limited failure. Default true. */
  enabled?: boolean;
  /** Max automatic re-runs per task before it is left failed for a person
   *  (stops a permanently-exhausted quota looping forever). Default 6. */
  maxAttempts?: number;
  /** Grace after the reported reset before re-queuing, so the re-run doesn't
   *  race the provider's own clock and burn an attempt. Default 120 s. */
  graceSeconds?: number;
}

/**
 * Config for {@link OrchestrationConfig.reassignRateLimited}.
 *
 * Architecture (core/rate-limit-reassign.ts + Dispatcher.reassignRateLimitedPending):
 *   - Scope: `pending` tasks with an explicit agent pin (`context.agent` without
 *     `agentAuto`) whose pinned agent `Store.agentCooldownUntil` reports cooling.
 *     Unpinned chain tasks are already steered past cooling rungs by selectRung.
 *   - Decision: a PURE function (`decideRateLimitReassign`) picks the target from
 *     the task's capable pool — the original agent's tier peers plus the task's
 *     resolved role chain — keeping only enabled, local, runnable, non-cooling
 *     agents that have not already failed or held this task. Same model family
 *     ranks first, then agents with a free slot, then pool order.
 *   - Mutation: one owner — `Store.reassignTask(id, to, { rateLimitReassignment })`
 *     moves the pin and appends a {@link RateLimitReassignmentRecord} to
 *     `context.rateLimitReassignments` (provenance).
 *   - Guards: per-task opt-out `context.autoReassignOnRateLimit === false`,
 *     `maxHops` bound (no ping-pong), `minCooldownSeconds` (a hold that is about to
 *     end is cheaper than a move), and a local→local-only rule so a task needing
 *     this host's files never moves to another machine.
 */
export interface RateLimitReassignConfig {
  /** Master switch. Default true. */
  enabled?: boolean;
  /** Max automatic reassignments per task (each hop = one record). Default 2. */
  maxHops?: number;
  /** Only reassign when the cooldown has at least this long left. Default 300 s. */
  minCooldownSeconds?: number;
}

/** One automatic rate-limit reassignment, appended to `context.rateLimitReassignments`. */
export interface RateLimitReassignmentRecord {
  /** ISO time of the move. */
  at: string;
  /** Agent the task was pinned to (cooling). */
  from: string;
  /** Agent the task now runs on. */
  to: string;
  /** When `from`'s cooldown ends (ISO), as reported by Store.agentCooldownUntil. */
  cooldownUntil: string;
  /** Why `to` was chosen: which pool it came from and whether its family matched. */
  basis: 'same-family' | 'tier-peer' | 'role-chain';
  /** Fixed tag so dashboards / audits can filter automatic moves from manual ⇄ Reassign. */
  reason: 'rate-limited';
}

/** Outcome of {@link RateLimitReassignConfig} for one task (pure decision). */
export type RateLimitReassignDecision =
  | { action: 'reassign'; to: string; record: RateLimitReassignmentRecord }
  | { action: 'hold'; why: 'not-cooling' | 'opted-out' | 'disabled' | 'max-hops' | 'cooldown-ending' | 'no-eligible-agent' | 'remote-origin' };

/** Config for the orchestrator's autonomous answering of `wait-input` tasks. */
export interface AutoAnswerConfig {
  /** Master switch. Default false (opt-in) — the historical behaviour is that a
   *  paused task waits for a person. */
  enabled?: boolean;
  /** Per-task ceiling on consecutive auto-answers before the task is left for a
   *  real human. A task that keeps re-asking after this many orchestrator
   *  answers is genuinely undecidable by the orchestrator; leaving it parked is
   *  the honest fallback. Default 3. */
  maxAttempts?: number;
  /** Timeout (ms) for the orchestrator's answering turn. Defaults to
   *  classifier.timeoutMs, else 300000. */
  timeoutMs?: number;
  /** Agent chain to answer with (ordered agent ids). Defaults to the
   *  orchestrator agent's own chain. */
  agents?: string[];
}

export interface Config {
  server: {
    port: number;
    host: string;
    name: string;
    version: string;
    apiKey: string | null;
    /** Opt out of the generated key when host is not loopback and apiKey is
     *  null: serve /api and /mcp open on the network. Default false. */
    allowUnauthenticated?: boolean;
    /** Client denylist enforced regardless of the API key (core/client-guard.ts):
     *  source IPs, and case-insensitive name substrings matched against the
     *  caller's declared identity (User-Agent, MCP clientInfo, persona/agent ids). */
    blockedClients?: { ips?: string[]; names?: string[] };
    corsOrigin: string;
    /** Optional TLS. When both files exist the server binds https:// instead of
     *  http://. Browsers only grant clipboard (and other secure-context) access
     *  on a "secure context" — https:// or localhost — so a LAN/Tailscale IP
     *  served over plain http:// misses those. Point these at a cert (self-signed
     *  is fine) to unlock them. */
    tls?: { certFile: string; keyFile: string } | null;
  };
  paths: {
    /** @deprecated Personas now come from installed persona-pack integrations
     *  (Integrations page, kind "persona"). Still read as an extra persona dir
     *  when set and present on disk, for hosts that kept a local checkout. */
    agencyAgents?: string;
    inbox: string;
    /** Per-task output files, downloadable from the Inbox. */
    artifacts: string;
    /** Files a person attaches to a task for the agent to read. */
    inputs: string;
    status: string;
    decisions: string;
    /** Dir of Goal aggregates (goals/*.json) — long-lived, phase-tracked
     *  objectives. See core/goals.ts. */
    goals: string;
    /** The project store: project records (`<id>.json`), `sessions/`, and each project's
     *  persistent files (`<id>/`, or `shared/` for tasks without a project), which no
     *  task, session or project deletion touches. See core/project-files.ts. */
    projects: string;
    /** @deprecated Old name of `projects`; read only when `projects` is absent. */
    workspaces?: string;
    /** Dir the Integrations page fetches (clones) repos into. Mirrored into
     *  integrations.root at load. Default /data/cowork/integrations. */
    integrations?: string;
  };
  platforms: Record<string, PlatformConfig>;
  services: Record<string, ServiceConfig>;
  /** Opt-in master switch for Portal service control (systemctl --user
   *  start/stop/restart/enable/disable). Default off: with no config change the
   *  Portal stays a read-only launcher. Mutations additionally require
   *  server.apiKey to be set. */
  serviceControl?: { enabled?: boolean };
  /** Shared Obsidian Vault — a knowledge base every agent can query. Local
   *  agents (same host as the server) can read `vaultPath` off disk directly;
   *  remote agents reach it through the /api/obsidian endpoints and the
   *  obsidian_* MCP tools, which the server serves from this same path. */
  obsidian?: ObsidianConfig;
  /** GitHub / open-source repo integrations (/integrations.html, core/integrations.ts).
   *  All fields optional. */
  integrations?: IntegrationsConfig;
  inbox: {
    autoArchiveDays: number;
    maxRetries: number;
    /** Auto-delete `done` runs spawned by scheduled (recurring) tasks after this
     *  many days, artifacts included (keep/important/pinned tags and live goals
     *  exempt). 0 disables. Default 3. */
    purgeScheduledRunsAfterDays?: number;
    /** Auto-delete a project session after this many days without activity (no new
     *  turn started or finished), together with its finished child tasks and their
     *  artifacts. Pinned sessions and sessions with an open turn never expire;
     *  unfinished / keep-tagged / live-goal tasks are unlinked, not deleted.
     *  0 disables. Default 7. */
    sessionExpiryDays?: number;
    /** Copy an expiring session (session file, its tasks' records, artifacts and
     *  inputs) to `<archive dir>/<session-id>/` before deleting it.
     *  'first-run' (default): only the first sweep that expires anything archives,
     *  later sweeps delete outright. 'always' / 'off' as named. A session whose
     *  archive copy fails is left in place. */
    sessionExpiryArchive?: 'first-run' | 'always' | 'off';
    /** Archive root. Default: `.archive` next to paths.status (~/.cowork/.archive). */
    sessionExpiryArchiveDir?: string;
  };
  orchestration: OrchestrationConfig;
}

export interface IntegrationsConfig {
  /** Master switch for the API/page/MCP tool. Default on. */
  enabled?: boolean;
  /** Where repos are cloned. Normally set via `paths.integrations` (Configuration → Paths);
   *  loadConfig mirrors that here. Default /data/cowork/integrations. */
  root?: string;
  /** Registry file (default ~/.cowork/integrations.json). */
  registry?: string;
  /** Shared skills home that installed skills are copied into (default ~/.agents/skills). */
  skillsHome?: string;
  /** Client skill dirs to symlink installed skills into (only existing ones are used).
   *  Default ~/.claude/skills, ~/.codex/skills, ~/.gemini/config/skills, ~/.hermes/skills. */
  clientSkillDirs?: string[];
  /** Git hosts a repo may be fetched from (default github.com, gitlab.com, codeberg.org, bitbucket.org). */
  allowHosts?: string[];
  /** Skill-audit allow list: "ruleId" or "ruleId@relative/path" (false-positive suppression). */
  auditAllow?: string[];
  /** Refuse clones bigger than this (default 3072 MB / 3 GB). */
  maxRepoMB?: number;
  /** Agent pre-selected for "wrap with an agent" tasks (must be a LOCAL agent — Rule 6). */
  wrapAgent?: string;
  /** Repos provisioned on first run (owner/repo or URL). Absent = DEFAULT_INTEGRATIONS;
   *  [] disables first-run provisioning. */
  defaults?: string[];
  /** Run first-run provisioning at boot (default true). */
  provisionDefaults?: boolean;
  /** Install-advisor agents in fallback order (local agents only). Unset = every
   *  runnable local agent on this host (core/agent-availability.ts). */
  adviseChain?: string[];
  /** Thinking level for the advisor run (default high). */
  adviseThinking?: string;
}

export interface ObsidianConfig {
  /** Absolute (or ~) path to the vault root, e.g. "~/Documents/Obsidian Vault". */
  vaultPath: string;
  /** When false the vault is not served: API returns 404, MCP tools report
   *  unavailable, and the Portal card is hidden. */
  enabled: boolean;
}

export interface PersonaCard {
  slug: string;
  name: string;
  description: string;
  emoji?: string;
  color?: string;
  vibe?: string;
  division?: string;
  divisionLabel?: string;
  divisionIcon?: string;
  sourcePath: string;
  platforms?: string[];
}

export interface ActiveWorker {
  id: string;
  platform: string;
  workerName: string;
  sessionId?: string;
  capabilities?: string[];
  currentTask?: string;
  status: 'idle' | 'working' | 'blocked';
  registeredAt: string;
  lastHeartbeat: string;
}

/**
 * One human-in-the-loop input control on a task card: a question the requester
 * wants a person to answer, or a checklist item to tick, BEFORE (or while) the
 * task is worked. The collected `value` is the person's answer.
 */
export interface InteractionField {
  /** Stable id, unique within the task's interaction (used to key responses). */
  id: string;
  /** Human-facing label / question text. */
  label: string;
  /** Control kind. `checkbox` = a single yes/no (checklist item); `select`
   *  needs `options`; `text`/`textarea` are free-form. Default `text`. */
  type?: 'text' | 'textarea' | 'checkbox' | 'select';
  /** Options for a `select` field. */
  options?: string[];
  /** Block submission until this field is answered. */
  required?: boolean;
  /** Placeholder / helper hint for text fields. */
  placeholder?: string;
  /** The submitted answer (string for text/select, boolean for checkbox). */
  value?: string | boolean;
}

/**
 * A task's human-interaction packet: a set of questions / checklist items a
 * person fills in from the Inbox card so the executing agent has the extra
 * information it needs "in advance". Once submitted, the answers are mirrored
 * into `context.humanInput` so they reach the executor's prompt.
 */
export interface TaskInteraction {
  /** Optional instructions shown above the fields. */
  prompt?: string;
  /** The questions / checklist items to collect. */
  fields: InteractionField[];
  /** `pending` until a person submits, then `submitted`. */
  status?: 'pending' | 'submitted';
  submittedAt?: string;
  /** Free-form label of who provided the input (e.g. a name or agent id). */
  submittedBy?: string;
}

/** Isolated git worktree a code task's agent ran in (see core/worktree.ts). */
export interface TaskWorktree {
  path: string;
  branch: string;
  /** Commit the worktree branched from. */
  base: string;
  merged?: boolean;
  discarded?: boolean;
  /** Worktree dir removed by the 7-day auto-prune (branch kept). */
  pruned?: boolean;
}

/**
 * Brief contract (P0-3). Every field is optional. On a TASK these live on
 * `task.context` (context.acceptance / .verify / .timeboxMin / .scope) — set
 * them there on POST /api/inbox and MCP create_task. On a WORKFLOW STEP they
 * are step-level fields that expansion copies into the task's context. The
 * dispatcher renders them as dedicated prompt sections. See core/brief.ts.
 */
export interface TaskBrief {
  /** Checkable "done means" criteria (artifact names, commands, URLs). */
  acceptance?: string[];
  /** Commands / checks that prove the acceptance criteria. */
  verify?: string[];
  /** Minutes to spend before returning partial results. */
  timeboxMin?: number;
  /** Paths/systems the worker may write to, and ones it must not touch. */
  scope?: { write?: string[]; forbid?: string[] };
  /** Origin of acceptance criteria: 'human' or 'sharpened' (PS-1). */
  acceptanceSource?: 'human' | 'sharpened';
  /** Exactly one outside check that the result is right (PS-1). */
  outsideCheck?: string;
  /** Expected deliverable filenames or shape (PS-1). */
  deliverable?: string;
  /** Method / playbook key (PS-1 / PS-4). */
  playbook?: string;
  /** Unresolved choices that belong to the user (PS-1). */
  openChoices?: string[];
  /** Opt-out flag for scheduled recurring ops jobs or user opt-out (PS-1). */
  sharpen?: boolean;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  from: {
    platform: string;
    agent: string;
  };
  to: {
    platform?: string;
    agent?: string;
  };
  priority: 'low' | 'normal' | 'high' | 'urgent';
  /** `wait-input` = a task holding an unanswered human-in-the-loop interaction
   *  packet. It is deliberately NOT `pending`, so the dispatcher never schedules,
   *  routes, or hands it off to a fallback agent. It flips to `pending` (entering
   *  normal scheduling) only once a person submits their answers.
   *  `scheduled` = a task whose `scheduledAt` launch time is still in the future.
   *  Like `wait-input` it is held OUT of the pending pool (never claimed, routed,
   *  or dispatched); the dispatcher releases it to `pending` when its time comes. */
  status: 'wait-input' | 'scheduled' | 'pending' | 'claimed' | 'in-progress' | 'paused' | 'done' | 'rejected';
  /** Optional owning workspace id (dsh-web-style workspace scoping). */
  workspaceId?: string;
  /** Optional owning continuous workspace session id. */
  sessionId?: string;
  skill?: string;
  /** Free-form; carries the brief contract (acceptance/verify/timeboxMin/scope — {@link TaskBrief}). */
  context?: Record<string, any>;
  tags?: string[];
  /** Human-in-the-loop questions/checklist a person answers from the Inbox card
   *  to supply information in advance. */
  interaction?: TaskInteraction;
  /** ISO 8601 launch time. Default is "now": absent (or already past at creation)
   *  means the task enters the pending pool immediately. A FUTURE time parks the
   *  task on the `scheduled` status until the dispatcher releases it (see
   *  Store.releaseDueScheduled). Normalized to UTC ISO form at creation. */
  scheduledAt?: string;
  /** Legacy periodic cadence: recur every N hours. Superseded by `recurrence`
   *  (which subsumes it as `{type:'hours', interval:N}`) but still honoured for
   *  back-compatibility with tasks/clients that only set this field. */
  loopIntervalHours?: number;
  /** Flexible periodic cadence (ADR: recurrence). When set, the task is a
   *  persistent SCHEDULER: it parks on `scheduled` and, each time its `scheduledAt`
   *  comes due, spawns a one-shot run-child (which becomes that cycle's `done`
   *  record, linked back via context.scheduledParentId) and re-arms itself to the
   *  next fire time — computed FIXED-RATE from the intended `scheduledAt`, so a fast
   *  run never delays the next one. The parent runs its own body only on the FINAL
   *  slot (cadence exhausted). See {@link TaskRecurrence} in core/recurrence.ts. */
  recurrence?: import('./core/recurrence.js').TaskRecurrence;
  createdAt: string;
  claimedAt?: string;
  claimedBy?: string;
  completedAt?: string;
  result?: string;
  /** Filenames collected from the task's artifacts dir (downloadable when done). */
  artifacts?: string[];
  /** Set when `artifacts` was capped (TASK_ARTIFACT_LIST_MAX): the real file count on disk. */
  artifactsTotal?: number;
  /** Final deliverable filenames the task placed in artifacts/<id>/outputs/
   *  ($COWORK_OUTPUTS_DIR) — listed in their own OUTPUTS section, apart from the
   *  working ARTIFACTS. */
  outputs?: string[];
  /** Set when the task ran in its own git worktree (code tasks). */
  worktree?: TaskWorktree;
  /**
   * True when the task FINISHED by exhausting its whole fallback chain — every
   * agent failed verification (result is a "FAILED after N attempt(s) (chain
   * exhausted)…" summary). Set centrally by {@link Store.completeTask}. The UI
   * groups these into a red "failed" category and offers a confirm-gated re-run
   * (POST /api/inbox/:id/rerun) instead of silently listing them as "done".
   * Input files a person attached to the task live under `inputs/<taskId>/` and
   * are mirrored onto `context.inputFiles` (filenames) so the agent can read them.
   */
  failed?: boolean;
}

export interface DashboardData {
  activeWorkers: number;
  inboxSummary: {
    pending: number;
    /** Tasks parked on `scheduled` — waiting for their launch time. */
    scheduled: number;
    /** Tasks parked on `wait-input` — blocked awaiting a person's answers. */
    waitingInput: number;
    inProgress: number;
    /** Tasks a person paused (held out of scheduling until resumed). */
    paused?: number;
    completed: number;
    /** Finished tasks that exhausted their fallback chain (task.failed === true). */
    failed: number;
    /** Attention Hub: open questions + goals that need a person (GET /api/attention counts.needsYou). */
    needsYou?: number;
    /** Attention Hub: notable results not yet seen. */
    unseen?: number;
  };
  platformStatus: Record<string, boolean>;
  rosterCount: number;
  uptime: number;
}

export interface CoworkEventPayloads {
  workerRegistered: { worker: ActiveWorker };
  taskCreated: { task: Task };
  taskClaimed: { task: Task; workerId: string };
  taskCompleted: { task: Task };
  goalUpdated: { goalId: string };
  workspaceUpdated: { workspaceId: string };
  sessionUpdated: { workspaceId: string; sessionId: string };
  heartbeat: { workerId: string; status: string; currentTask?: string };
  agentExecuted: { agentId: string; exec: string; taskId: string };
  taskDeleted: { taskId: string; status?: string; reason?: TaskRemovalReason };
  taskPaused: { task: Task; from: string };
  taskResumed: { task: Task };
  /** A task changed IN PLACE (parked on wait-input, deferred for background work,
   *  released, handed over, reassigned, edited, paused/resumed, answered…).
   *  `from` is the status before the change (equal to task.status when only other
   *  fields changed). taskCreated keeps meaning "a new task exists". */
  taskUpdated: { task: Task; from: Task['status'] };
  /** Derived (core/attention-service.ts): a subject's attention (state, revision,
   *  unseen) changed. Emitted only by AttentionService; the dashboard patches the
   *  Needs-you panel and badges from it without refetching. */
  attentionChanged: {
    subject: string;
    state: import('./core/attention.js').AttentionState;
    revision: string;
    unseen: boolean;
    workspaceId?: string;
    sessionId?: string;
  };
}

export type SessionStatus = 'idle' | 'working' | 'wait-input' | 'paused' | 'error' | 'archived';

export interface SessionTurn {
  id: string;
  index: number;
  prompt: string;
  taskId?: string;
  status: 'pending' | 'running' | 'wait-input' | 'paused' | 'done' | 'failed';
  agent?: string;
  thinking?: string;
  /** Vendored pstack skills automatically resolved (and/or pinned/explicit) for this turn. */
  pstackSkills: string[];
  /** Human-readable rationale per resolved pstack skill. */
  pstackReasons?: Record<string, string>;
  response?: string;
  artifacts?: string[];
  outputs?: string[];
  /** Files the person attached to this turn (stored names under inputs/<taskId>/). */
  inputs?: string[];
  createdAt: string;
  completedAt?: string;
  /** Set when the turn's task no longer exists in the store (purged or deleted).
   *  The turn keeps its recorded response; its task record and files are gone.
   *  `reason: 'unknown'` = the task vanished with no tombstone (removed before
   *  tombstones existed, or outside the Store). */
  taskRemoved?: { reason: TaskRemovalReason | 'unknown'; at?: string };
}

/** Why a task left the store: bulk `purgeTasks` (incl. scheduled-run auto-purge), an
 *  explicit delete, or its project session expired (inbox.sessionExpiryDays). */
export type TaskRemovalReason = 'purged' | 'deleted' | 'session-expired';

/** Durable record that a task existed and was removed (Store task-tombstones.jsonl). */
export interface TaskTombstone {
  /** Full UUID, or an 8-char short id for entries backfilled from old logs. */
  id: string;
  title?: string;
  status?: string;
  reason: TaskRemovalReason;
  at: string;
}

/** A delivery stage. Ordered verify < commit < pr < merge < deploy (see core/delivery.ts). */
export type DeliveryStage = 'verify' | 'commit' | 'pr' | 'merge' | 'deploy';

/** Standing "carry every code change through <through>" policy (core/delivery.ts). */
export interface DeliveryPolicy {
  /** The last stage every code-changing turn is carried through; earlier stages are implied. */
  through: DeliveryStage;
  /** Command that proves the change works (default: the repo's documented build + tests). */
  verifyCommand?: string;
  /** Branch PRs target and the local checkout is synced to (default `main`). */
  targetBranch?: string;
  /** Command that makes the merged code live. Required when `through` is `deploy`. */
  deployCommand?: string;
  /** How to prove the deploy is live (a URL or a command). */
  liveCheck?: string;
}

/** Session override: absent = inherit the workspace policy, 'off' = no delivery. */
export type SessionDelivery = DeliveryPolicy | 'off';

export interface WorkspaceSession {
  id: string;
  workspaceId: string;
  title: string;
  status: SessionStatus;
  pinned?: boolean;
  archived?: boolean;
  agent?: string;
  thinking?: string;
  /** Automatically resolve and inject vendored pstack skills on each turn (default true). */
  autoPstackSkills: boolean;
  /** Extra vendored pstack skills always injected into every turn of this session. */
  pinnedSkills?: string[];
  /** Delivery override for this session (absent = inherit the workspace's). */
  delivery?: SessionDelivery;
  turns: SessionTurn[];
  activeTaskId?: string | null;
  lastTaskId?: string | null;
  forkedFromSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Workspace {
  id: string;
  /** Primary display name (kept in sync with `title` for dsh-web parity). */
  name: string;
  title: string;
  /** Optional canonical host directory path associated with this workspace. */
  path?: string;
  description?: string;
  defaultAgent?: string;
  defaultThinking?: string;
  /** Automatically resolve & inject vendored pstack skills in workspace sessions (default true). */
  pstackAutoSkills: boolean;
  /** Optional workspace-level pinned vendored pstack skills. */
  pinnedSkills?: string[];
  /** Standing delivery policy applied to every session turn (absent = none). */
  delivery?: DeliveryPolicy;
  /** Ordered session IDs belonging to this workspace (manual order, newest prepended). */
  sessionIds: string[];
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
}


export type CoworkEventType = keyof CoworkEventPayloads;

export interface CoworkEvent<T extends CoworkEventType> {
  type: T;
  payload: CoworkEventPayloads[T];
  timestamp: string;
}

// ── Goals ─────────────────────────────────────────────────────────────────
// A Goal is a long-lived, phase-tracked objective that drives toward a BINARY
// success criterion, generating and auditing its own work until the criterion
// flips (→ achieved) or it hits an obstacle it cannot clear on its own
// (→ blocked, RECOVERABLE — never a terminal "give up"). Unlike a workflow run —
// which ends — a goal PERSISTS. It composes the existing task/agent/dispatcher
// primitives rather than adding a second execution engine. See core/goals.ts and
// the design in goals-architecture.md (ADR-001) / goals-redesign.md (ADR-007).

/** One waypoint of a goal (Research → Implementation → Review). Seeded at
 *  creation and appended by the Achiever during dynamic planning. The unit of
 *  Judger auditing and reporting. */
/**
 * A curated goal starter — the "/goal" half of the goal+loop idiom (ADR-010).
 * A template pre-fills the whole authoring form (binary criterion + a phase loop
 * + a horizon-sized budget) AND carries its paired "/loop" driver contract, so a
 * user goes from an empty page to a self-driving 24/7 objective in one click.
 *
 * This is CURATED SOURCE (shipped with the server, one library for the UI, the
 * API, and CLI/agents), NOT per-server runtime state — hence it lives in
 * `core/goal-templates.ts`, never in the gitignored `goals/` runtime dir.
 */
export interface GoalTemplate {
  /** Stable, kebab-case handle, unique across the library. */
  key: string;
  /** Short button label (may carry a leading emoji). */
  label: string;
  /** How the goal fails, and therefore how it must be shaped:
   *  - `shipping`  — DELIVERABLE-bound; the criterion flips true the moment a
   *    concrete artifact EXISTS. Terminates on its own; default budget is fine.
   *  - `outcome`   — METRIC-open (revenue, traffic, customers). The Achiever can't
   *    force a market number, so it MUST carry an evidence-bound criterion, a
   *    measure→ship→wait→review phase loop, scheduled checkpoints, and a
   *    horizon-sized budget. */
  family: 'shipping' | 'outcome';
  title: string;
  description: string;
  /** The binary Yes/No question that terminates the goal. */
  successCriteria: string;
  /** What the Judger reports after each phase. */
  reportBrief: string;
  /** Horizon-sized execution-task cap. Omitted → the server default (24). */
  budget?: number;
  /** Phase waypoints, plain titles (the kebab key is derived). */
  phases: string[];
  /** The paired "/loop" driver — how this goal is kept running 24/7 until its
   *  criterion flips, expressed in the Claude-CLI /goal+/loop idiom. In cowork the
   *  loop is the dispatcher's autonomous Achiever↔Judger drive; this field makes
   *  that contract explicit and copy-pasteable. */
  loop: {
    /** When the Achiever takes its next turn (event-driven, or a checkpoint). */
    cadence: string;
    /** Copy-paste driver prompt — the "/loop" half of the idiom. */
    prompt: string;
    /** The exact condition that ENDS the loop (never a timer; only the criterion). */
    stopWhen: string;
  };
}

export interface GoalPhase {
  /** Stable, kebab-case, unique within the goal. Stamped on every task the
   *  phase generates as context.phaseKey. */
  key: string;
  title: string;
  /** planned → active (work generated) → completing (terminal task done, Judger
   *  woken) → audited (Judger reviewed). `done` is a transient alias used before
   *  the Judger fires. */
  status: 'planned' | 'active' | 'completing' | 'done' | 'audited';
  /** Ids of the tasks this phase generated (top-down lineage). */
  taskIds: string[];
  /** The Judger task auditing this phase, once emitted. */
  judgerTaskId?: string;
  /** Pointer into the Judger task's artifacts dir, "<taskId>/report-<key>.md". */
  reportArtifact?: string;
  /** PS-7: the cross-family Attention review of this phase's decision trail. */
  attentionTaskId?: string;
  /** "<taskId>/attention-<key>.md" once the review finished. */
  attentionArtifact?: string;
  /** Legacy inline copy of the "## Attention" section. New records keep only the
   *  artifact pointer and the flag count; old records may still carry this. */
  attention?: string;
  /** How many flags the Attention review raised. */
  attentionFlags?: number;
}

/** One row of a goal's audit trail — every autonomous move is recorded so the
 *  loop is fully traceable (the audit trail IS the feature, not an add-on). */
export interface GoalDecision {
  kind: 'evaluate' | 'plan' | 'emit' | 'judge' | 'finish' | 'block' | 'resume' | 'answer';
  phaseKey?: string;
  /** For 'emit'/'judge': the task the decision created. */
  taskId?: string;
  /** For 'evaluate': did the binary success criterion flip true? */
  met?: boolean;
  reason?: string;
  /** For 'block': the specific, checkable condition that would let the goal
   *  resume (the WOOP-style if-then unblock plan). */
  unblockCriteria?: string;
  /** For 'block': machine-readable cause; display text is rendered from it. */
  code?: GoalBlockCode;
  /** Coalesced block rows: how many same-cause cycles this row stands for. */
  count?: number;
  firstAt?: string;
  lastAt?: string;
  at: string;
}

/** Why a goal is blocked. Drives the page's display state and action. */
export type GoalBlockCode = 'rate_limit' | 'achiever_no_progress' | 'budget_exhausted' | 'token_budget' | 'achiever_declared' | 'operator';

/** A check the server runs itself before spending an LLM turn on a blocked goal.
 *  Closed set on purpose: this text comes from an LLM, so no free-form commands. */
export interface GoalUnblockCheck {
  type: 'agent-available' | 'file-exists' | 'http-200' | 'after-time';
  value: string;
}

/** Normalised token usage of one agent run. */
export interface RunUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  turns?: number;
  costUsd?: number;
}

/** The Goal aggregate root, persisted as goals/<goalId>.json (ADR-006),
 *  reusing the same file-based inspection/backup as the other aggregates. */
export interface GoalRecord {
  goalId: string;
  title: string;
  description: string;
  /** The Yes/No question the Achiever must answer to declare victory. Enforced
   *  non-empty at activation (ADR-003) so the loop can terminate. */
  successCriteria: string;
  /** What the Judger should report after each phase ("financial breakdown", …). */
  reportBrief?: string;
  /** Lifecycle. Only `achieved` is terminal — a goal is never silently thrown
   *  away. `blocked` is a RECOVERABLE hold: the goal hit an obstacle it could not
   *  clear itself, recorded why (`blockReason`) and exactly what would let it
   *  continue (`unblockCriteria`). `blocked` is SELF-HEALING: the drive loop
   *  auto-resumes it on an exponential backoff (ADR-008), so it recovers the
   *  moment the obstacle clears without waiting on a human. A human who genuinely
   *  wants a goal gone DELETEs it. */
  status: 'draft' | 'active' | 'paused' | 'achieved' | 'blocked';
  phases: GoalPhase[];
  /** Ordered agent-id chain the Achiever reasons on (execution role). */
  achieverAgentChain?: string[];
  /** Ordered agent-id chain the Judger runs on (audit role). */
  judgerAgentChain?: string[];
  /** Agent the goal's generated execution tasks run on. When set, its head pins every
   *  emitted task (over the Achiever's tier or agent choice); unset = route by tier. */
  workerAgentChain?: string[];
  /** Coalesced tail of the audit trail (at most 20 rows). The complete, append-only
   *  record is goals/<id>/history.jsonl once `historyInJsonl` is set. */
  history: GoalDecision[];
  historyInJsonl?: boolean;
  /** Meeting-minutes pointers, one per audited phase. */
  minutes: { phaseKey: string; artifact: string; at: string }[];
  /** Hard cap on generated EXECUTION tasks — the primary runaway guard. */
  stepBudget?: number;
  /** Optional cap on metered tokens (all kinds, including cache reads) across the
   *  goal's tasks. Going over blocks the goal with code `token_budget`. */
  tokenBudget?: number;
  /** The obstacle a resumed goal was held on, shown in the next prompt until a move
   *  makes progress: a tool-free Achiever has no other way to know what to re-check. */
  lastBlock?: { reason: string; unblockCriteria?: string; at: string };
  /** A person's answers to the goal's block questions, newest last (at most 5).
   *  Kept across moves: they are standing decisions, shown in every Achiever prompt. */
  operatorAnswers?: { question?: string; answer: string; at: string }[];
  /** Why the last Achiever move was rejected, shown in the next prompt. */
  lastRejected?: { reason: string; at: string };
  /** Every Achiever agent is rate limited: no turn before this time. No failure is
   *  counted and the goal stays active. */
  achieverRetryAt?: string;
  /** Honest reason the goal reached `achieved`. */
  closedReason?: string;
  /** Set while `blocked`: what obstacle stopped forward progress. Cleared on
   *  resume. */
  blockReason?: string;
  /** Set while `blocked`: the specific, checkable condition(s) that must hold for
   *  the goal to make progress again — the "resume when …" contract shown to the
   *  operator (WOOP obstacle→plan). Cleared on resume. */
  unblockCriteria?: string;
  /** Self-healing circuit-breaker backoff (ADR-008). A blocked goal is NOT inert:
   *  the drive loop AUTOMATICALLY resumes it for one HALF-OPEN probe once
   *  `nextRetryAt` passes, so recovery never depends on a human being present —
   *  which is what made the old `blocked` (human-only resume) as good as dead on an
   *  unattended system. `blockCount` is the consecutive auto-block cycles that grow
   *  the exponential backoff (transient faults recover in minutes; a genuinely
   *  stuck goal settles into a cheap, capped heartbeat that still re-checks the
   *  world). `blockedAt` is when the current hold began. All three clear on real
   *  forward progress or a manual (operator) resume; a manual resume also resets
   *  `blockCount` — the human asserts the obstacle is fixed, so the breaker starts
   *  fresh. */
  blockedAt?: string;
  blockCount?: number;
  nextRetryAt?: string;
  blockCode?: GoalBlockCode;
  /** Zero-token probe: when set, the retry fires an LLM turn only if this passes. */
  unblockCheck?: GoalUnblockCheck;
  createdAt: string;
  updatedAt: string;
}

/** The Achiever's one structured move per turn (ADR-002): evaluate the success
 *  gate, plan the next phase, or emit a phase's worth of real work. Parsed from
 *  a fenced JSON block in the executor's reply, or submitted via the
 *  update_goal_progress MCP tool. */
export interface AchieverDecision {
  kind: 'evaluate' | 'plan' | 'emit' | 'block';
  /** evaluate: strict Yes/No — is the success criterion met? */
  met?: boolean;
  reason?: string;
  /** block: the specific, checkable condition that would let the goal resume.
   *  Required for a well-formed block — a blocker with no stated way out is just a
   *  disguised "abandon", which this design does not allow. The Achiever declares
   *  this itself when it hits a real obstacle (a missing credential, a decision
   *  only a human can make, an external dependency), so the goal HOLDS with an
   *  honest recovery contract instead of spinning turns until it is killed. */
  unblockCriteria?: string;
  unblockCheck?: GoalUnblockCheck;
  /** plan: the phase to append. */
  phase?: { key: string; title: string };
  /** emit: the tasks to generate for the current phase (chained in order; the
   *  last is flagged completesPhase so the Judger wakes when real work ends).
   *
   *  `scheduledAt` (ISO 8601, future) parks a task on `scheduled` — the CHECKPOINT
   *  mechanism for long-horizon goals. Because `scheduled` counts as an OPEN
   *  status, an outstanding checkpoint keeps the goal non-quiescent, so the
   *  Achiever takes no turns and burns no step budget until the checkpoint fires.
   *  That is what lets a goal wait out real-world time (a month of revenue, a
   *  cohort of traffic) instead of spinning evaluations until it blocks. */
  tasks?: { title: string; description?: string; agent?: string; scheduledAt?: string;
    /** Agent class; a tiered task is not pinned to the Achiever's agent. */
    tier?: string;
    /** With both present the task skips the intake sharpener. */
    acceptance?: string[];
    verify?: string[];
  }[];
}
