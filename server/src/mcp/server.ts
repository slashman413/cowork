import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Config } from '../types.js';
import type { Store } from '../core/store.js';
import type { EventBus } from '../core/events.js';
import type { Goals } from '../core/goals.js';
import type { AttentionService } from '../core/attention-service.js';
import { ATTENTION_STATES } from '../core/attention.js';
import { LEGACY_REGISTER_KEY, noteLegacyRegister, withLegacyPin } from '../legacy-wire.js';
import { THINKING_LEVELS } from '../core/thinking.js';
import { registerAgent, removeAgentCascade, clientTaskView } from '../config.js';
import { boundTaskArtifacts, listArtifactFiles } from '../core/artifact-list.js';
import { getObsidianVault } from '../core/obsidian.js';
import { sharedIntegrations, defaultAuditTargets } from '../core/integrations.js';
import { auditPath, mergeReports, formatSummary } from '../core/skill-auditor.js';
import { sharpenInBackground } from '../core/sharpener.js';
import { applyPstackCommand } from '../core/playbooks.js';
import { liveConventions } from '../core/conventions.js';

// Stateless streamable-HTTP pattern: build a fresh McpServer + transport per
// request. Sharing one McpServer across concurrent transports cross-wires
// responses (the SDK binds a server instance to a single transport).
// Sent to every client in the initialize response so a connecting agent LEARNS,
// from the handshake itself, how to declare the models it can run.
const SERVER_INSTRUCTIONS = [
  'Cowork multi-agent hub. To join as a worker and offer your agents (a model on a machine),',
  'call register_agent ONCE and include an `agents` array — this is how you propagate',
  'your capabilities; the server auto-registers them (no config files needed):',
  '',
  '  register_agent({',
  '    platform: "claude" | "hermes" | "antigravity",',
  '    agent_name: "<short name for this machine>",',
  '    capabilities: ["<agent id>", ...],',
  '    agents: [',
  '      { id: "remote-<host>-cc-sonnet-5-5", location: "remote", exec: "claude", model: "claude-sonnet-5-5" },',
  '      { id: "remote-<host>-cc-opus-5-5",   location: "remote", exec: "claude", model: "claude-opus-5-5" },',
  '      { id: "remote-<host>-cc-default",    location: "remote", exec: "claude", model: "" }  // account default',
  '    ]',
  '  })',
  '',
  'exec is one of: claude | hermes | agy | codex | ollama (model = an Ollama chat model) | script.',
  'Thinking level is a run parameter, not part of an id: never end an agent id or model with',
  '-low/-medium/-high. An agent may set `thinking` (low|medium|high|xhigh|max) as its default; a task',
  'sets context.thinking to override it; otherwise a run uses medium. Clients must apply it when they',
  'run a task: claude --effort, codex model_reasoning_effort, agy model slug <model>-<level>.',
  'A response with agent_aliases means you declared a retired id: use the canonical id and register again.',
  'Each agent may also carry an optional `env` manifest — {paths, tools, secrets, net, traits}',
  'of machine-detected FACTS (names only, never secret values) — so the router can avoid sending a',
  'task to a host that lacks the paths/tools/credentials it needs. The ready-made client auto-detects it.',
  '',
  'Then poll list_inbox(status:"pending"), claim_task(task_id, agent_id) any task whose',
  'context.agent is one of your agent ids, run it locally, and complete_task(...). The agent_id in',
  'these calls is your worker registration `id` returned by register_agent, not an id in `agents`. Call',
  'deregister_agent(agent_id) to remove your agents when you leave (they are NOT',
  'auto-removed on disconnect). A ready-made client + presets live in the repo:',
  'deploy/remote-agent-client.mjs and JOIN-AS-AN-AGENT.md.'
].join('\n');

/** Cap a client-declared env manifest to sane bounds before it is persisted:
 *  ≤200 entries per list, each ≤300 chars. A hostile or buggy client cannot
 *  bloat the registry. Returns a plain object with only the known list fields. */
/** One agent a worker offers (the register_agent handshake). The schema is closed:
 *  a key must be declared here AND forwarded by the handler, or it is silently dropped. */
const agentDeclarations = z.array(z.object({
  id: z.string(),
  location: z.enum(['local', 'remote']).default('remote'),
  exec: z.enum(['claude', 'hermes', 'agy', 'script', 'codex', 'ollama', 'dsh']).optional(),
  model: z.string().optional(),
  /** Default thinking level for this agent; a task's context.thinking overrides it. */
  thinking: z.enum(THINKING_LEVELS).optional(),
  host: z.string().optional(),
  description: z.string().optional(),
  // WF-3 (RC-1): env capability manifest.
  env: z.object({
    paths: z.array(z.string()).optional(),
    tools: z.array(z.string()).optional(),
    secrets: z.array(z.string()).optional(),
    net: z.array(z.string()).optional(),
    traits: z.array(z.string()).optional()
  }).partial().optional()
}));

function capEnv(env: Record<string, unknown>): import('../types.js').AgentEnv {
  const cap = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200).map(s => s.slice(0, 300)) : [];
  const out: import('../types.js').AgentEnv = {};
  for (const k of ['paths', 'tools', 'secrets', 'net', 'traits'] as const) {
    if (Array.isArray((env as any)[k])) out[k] = cap((env as any)[k]);
  }
  return out;
}

function buildServer(config: Config, store: Store, eventBus: EventBus, goals?: Goals, attention?: AttentionService): McpServer {
  const server = new McpServer({
    name: config.server.name || 'Multi-Agent Cowork Server',
    version: config.server.version || '1.0.0'
  }, { instructions: SERVER_INSTRUCTIONS });

  // 1. register_agent — a connecting client may also DECLARE the agents it can
  //    run (clients-capability protocol). Each declared agent is auto-added to
  //    the registry, owned by this agent, and removed only via deregister_agent
  //    or the UI (never on heartbeat timeout).
  server.tool(
    'register_agent',
    'Register this client as a worker and OPTIONALLY declare the models it can run ' +
    'via `agents` (the clients-capability handshake). Each agent {id, location, exec, ' +
    'model, host} is auto-added to the server registry so the orchestrator can send it ' +
    'tasks; agents persist until deregister_agent. Returns the agent id (save it for ' +
    'heartbeat/claim) and registered_agents.',
    {
      platform: z.string(),
      agent_name: z.string(),
      session_id: z.string().optional(),
      capabilities: z.array(z.string()).optional(),
      current_task: z.string().optional(),
      agents: agentDeclarations.optional(),
      // Clients on the old contract send the same array under its retired name.
      [LEGACY_REGISTER_KEY]: agentDeclarations.optional()
    },
    async (args) => {
      try {
        const worker = store.registerWorker({
          platform: args.platform,
          workerName: args.agent_name,
          sessionId: args.session_id,
          capabilities: args.capabilities,
          currentTask: args.current_task
        });
        store.resetCounters(args.agent_name);   // fresh client → fresh counters
        const registered: string[] = [];
        const aliased: Record<string, string> = {};
        const legacyDeclared = (args as any)[LEGACY_REGISTER_KEY] as typeof args.agents;
        if (legacyDeclared) noteLegacyRegister();
        for (const b of args.agents || legacyDeclared || []) {
          const canon = registerAgent(config, b.id, {
            description: b.description || `${b.id} (auto-registered by ${args.agent_name})`,
            location: b.location,
            ...(b.exec ? { exec: b.exec } : {}),
            ...(b.model !== undefined ? { model: b.model } : {}),
            ...(b.thinking ? { thinking: b.thinking } : {}),
            ...(b.host ? { host: b.host } : {}),
            // WF-3: forward the (capped) env manifest so the router can use it.
            ...(b.env ? { env: capEnv(b.env) } : {}),
            dynamic: true,
            registeredBy: worker.id
          });
          registered.push(canon);
          if (canon !== b.id) aliased[b.id] = canon;
        }
        // agent_aliases: declared retired id → canonical registry id, so a client
        // can update its own config (tasks still reach it under the declared id).
        return { content: [{ type: 'text', text: JSON.stringify({
          ...worker, agent_name: worker.workerName, registered_agents: registered,
          ...(Object.keys(aliased).length ? { agent_aliases: aliased } : {})
        }) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );
  // 1b. deregister_agent — remove the agent AND every agent it registered,
  //     scrubbing those agents from all role chains.
  server.tool(
    'deregister_agent',
    'Remove this worker and every agent it registered (cascading them out of all ' +
    'role chains). Call on clean shutdown; agents are NOT auto-removed on disconnect.',
    { agent_id: z.string() },
    async (args) => {
      try {
        const agents = config.orchestration.agents || {};
        const owned = Object.keys(agents).filter(id => agents[id].registeredBy === args.agent_id);
        let scrubbed = 0;
        for (const id of owned) scrubbed += removeAgentCascade(config, id);
        const removed = store.removeWorker(args.agent_id);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, agent_removed: removed, agents_removed: owned, agents_scrubbed: scrubbed }) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 2. heartbeat — may carry a `usage` payload: the client's self-measured
  //    rate-limit snapshot per agent id ({exec, windows:[{label, usedPct,
  //    resetsAt}], at}). Only accepted for agents the agent itself declared
  //    (its capabilities), so one client can never overwrite another's meters.
  server.tool(
    'heartbeat',
    {
      agent_id: z.string(),
      current_task: z.string().optional(),
      status: z.enum(['idle', 'working', 'blocked']).optional(),
      usage: z.record(z.string(), z.object({
        exec: z.string(),
        at: z.string().optional(),
        windows: z.array(z.object({
          label: z.string(),
          usedPct: z.number(),
          resetsAt: z.string().optional(),
          remainingPct: z.number().optional(),
          group: z.string().optional(),
          groupModels: z.array(z.string()).optional(),
          groupNote: z.string().optional(),
          title: z.string().optional(),
          disabledNote: z.string().optional()
        })).max(12),
        // Explicit "rate limits unavailable" reason (e.g. codex behind a provider
        // that sends no quota headers) — shown instead of meters, never faked.
        unavailable: z.string().optional()
      })).optional()
    },
    async (args) => {
      try {
        const worker = store.updateHeartbeat({
          workerId: args.agent_id,
          currentTask: args.current_task,
          status: args.status
        });
        if (!worker) throw new Error('Worker not found');
        if (args.usage) {
          const mine = new Set(worker.capabilities || []);
          for (const [agentId, u] of Object.entries(args.usage)) {
            if (!mine.has(agentId)) continue;
            store.setAgentUsage(agentId, {
              exec: u.exec,
              at: u.at || new Date().toISOString(),
              windows: u.windows.map(w => ({
                label: w.label.slice(0, 16),
                usedPct: Math.max(0, Math.min(100, w.usedPct)),
                resetsAt: w.resetsAt,
                ...(w.remainingPct != null ? { remainingPct: Math.max(0, Math.min(100, w.remainingPct)) } : {}),
                ...(w.group ? { group: w.group.slice(0, 48) } : {}),
                ...(w.groupModels?.length ? { groupModels: w.groupModels.slice(0, 12).map(m => m.slice(0, 48)) } : {}),
                ...(w.groupNote ? { groupNote: w.groupNote.slice(0, 300) } : {}),
                ...(w.title ? { title: w.title.slice(0, 64) } : {}),
                ...(w.disabledNote ? { disabledNote: w.disabledNote.slice(0, 200) } : {})
              })),
              ...(u.unavailable ? { unavailable: u.unavailable.slice(0, 200) } : {})
            });
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(worker) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 3. get_roster
  server.tool(
    'get_roster',
    {
      platform: z.string().optional(),
      category: z.string().optional(),
      search: z.string().optional(),
      active_only: z.boolean().optional()
    },
    async (args) => {
      try {
        let personas = store.getRoster({ search: args.search, division: args.category });
        if (args.platform) {
          personas = personas.filter(a => a.platforms?.includes(args.platform!));
        }
        return { content: [{ type: 'text', text: JSON.stringify(personas) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 4. create_task
  server.tool(
    'create_task',
    'Create a cross-platform task. Launches now by default; pass scheduled_at ' +
    '(an ISO 8601 date-time, e.g. "2026-08-08T09:00:00+08:00") to schedule it for ' +
    'later — the task parks in the "scheduled" inbox category and the dispatcher ' +
    'launches it when its time arrives. Pass loop_interval_hours (simple hourly) ' +
    'or a `recurrence` object for a flexible cadence — minutes/hours/daily/weekly/' +
    'monthly/cron. The next run is FIXED-RATE (phased on the intended launch time), ' +
    'so a fast run never delays the following one. Brief contract: put ' +
    'context.acceptance (string[] of checkable "done means" criteria), ' +
    'context.verify (string[] of commands/checks), context.timeboxMin (minutes) ' +
    'and context.scope ({write?: string[], forbid?: string[]}) in `context` — ' +
    'the executing agent sees them as dedicated prompt sections.',
    {
      title: z.string(),
      description: z.string(),
      from_platform: z.string(),
      from_agent: z.string(),
      to_platform: z.string().optional(),
      to_agent: z.string().optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
      skill: z.string().optional(),
      context: z.record(z.string(), z.any()).optional(),
      tags: z.array(z.string()).optional(),
      // Scheduled launch: ISO 8601 date-time. Default is "now" (omit = run
      // immediately). A future time parks the task on the `scheduled` status
      // until the dispatcher releases it at launch time.
      scheduled_at: z.string().optional(),
      // Recurring loop interval in hours (legacy shorthand for
      // recurrence:{type:'hours', interval}). If set, the task becomes a persistent
      // scheduler that spawns a one-shot run-child at each fixed-rate slot.
      loop_interval_hours: z.number().optional(),
      // Flexible recurrence. When set, the task parks on `scheduled` and, at each
      // fire time (fixed-rate, phased on the intended launch time), spawns a
      // one-shot run-child that becomes that cycle's `done` record while the task
      // re-arms itself. Wall-clock fields are the server's local time.
      recurrence: z.object({
        type: z.enum(['minutes', 'hours', 'daily', 'weekly', 'monthly', 'cron']),
        interval: z.number().int().positive().optional(),
        weekdays: z.array(z.number().int().min(0).max(6)).optional(),
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        atTime: z.string().optional(),
        expr: z.string().optional(),
        until: z.string().optional(),
      }).optional(),
      // Human-in-the-loop: request questions/checklist a person answers from the
      // Inbox card before/while the task runs. Their answers reach the executor
      // via context.humanInput.
      interaction: z.object({
        prompt: z.string().optional(),
        fields: z.array(z.object({
          id: z.string(),
          label: z.string(),
          type: z.enum(['text', 'textarea', 'checkbox', 'select']).optional(),
          options: z.array(z.string()).optional(),
          required: z.boolean().optional(),
          placeholder: z.string().optional()
        }))
      }).optional()
    },
    async (args) => {
      try {
        const ps = applyPstackCommand({ title: args.title, description: args.description, context: args.context });
        const task = store.createTask({
          title: ps.title,
          description: ps.description,
          from: { platform: args.from_platform, agent: args.from_agent },
          to: { platform: args.to_platform, agent: args.to_agent },
          priority: args.priority as any,
          skill: args.skill,
          context: ps.context,
          tags: args.tags,
          interaction: args.interaction as any,
          scheduledAt: args.scheduled_at,
          loopIntervalHours: args.loop_interval_hours,
          recurrence: args.recurrence as any
        });
        void sharpenInBackground(store, task.id, { config, decisionsDir: config.paths?.decisions });
        return { content: [{ type: 'text', text: JSON.stringify(store.getTask(task.id) || task) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 5. claim_task
  server.tool(
    'claim_task',
    {
      task_id: z.string(),
      agent_id: z.string()
    },
    async (args) => {
      try {
        const task = store.claimTask({ taskId: args.task_id, workerId: args.agent_id });
        if (!task) throw new Error('Task not found');
        // The server's current operating rules, rendered for its live agents.
        // Pull clients prepend this instead of a CONVENTIONS.md copy they read
        // at startup, which went stale and pinned work to an absent agent.
        const conventions = liveConventions(config);
        return { content: [{ type: 'text', text: JSON.stringify({ ...withLegacyPin(clientTaskView(config, task)), ...(conventions ? { conventions } : {}) }) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 6. complete_task
  server.tool(
    'complete_task',
    {
      task_id: z.string(),
      result: z.string().optional()
    },
    async (args) => {
      try {
        const task = await store.completeTask({ taskId: args.task_id, result: args.result });
        if (!task) throw new Error('Task not found');
        return { content: [{ type: 'text', text: JSON.stringify(task) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 7. list_inbox
  server.tool(
    'list_inbox',
    {
      status: z.enum(['wait-input', 'scheduled', 'pending', 'claimed', 'in-progress', 'done', 'rejected']).optional(),
      platform: z.string().optional(),
      agent: z.string().optional(),
      limit: z.number().default(20)
    },
    async (args) => {
      try {
        const tasks = store.listTasks({
          status: args.status,
          platform: args.platform,
          agent: args.agent,
          limit: args.limit
        });
        return { content: [{ type: 'text', text: JSON.stringify(tasks.map(t => withLegacyPin(clientTaskView(config, t)))) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // 7b. list_attention — the Attention Hub's "what needs me" (same as GET /api/attention).
  if (attention) {
    server.tool(
      'list_attention',
      'What needs a person, across every workspace: open questions (needs-you), failed ' +
      'and done-with-concerns results, and new results nobody has read yet — each with a ' +
      'one-line reason and a dashboard link. Sorted by urgency. Same data as GET /api/attention.',
      {
        workspace_id: z.string().optional().describe('Only this workspace'),
        states: z.array(z.enum(ATTENTION_STATES as unknown as [string, ...string[]])).optional().describe('Keep only these states'),
        include_seen: z.boolean().default(false).describe('Also list results that were already read'),
        limit: z.number().int().positive().max(500).default(20)
      },
      async (args) => {
        try {
          const snap = attention.snapshot({
            ...(args.workspace_id ? { workspaceId: args.workspace_id } : {}),
            ...(args.states?.length ? { states: args.states as any } : {}),
            includeSeen: args.include_seen,
            limit: args.limit
          });
          return { content: [{ type: 'text', text: JSON.stringify(snap) }] };
        } catch (e: any) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    );
  }

  // 8. get_task — direct O(1) single-task lookup by taskId (or task_id alias)
  //    without scanning the full inbox. Returns full task status, result,
  //    attempts, bounded artifacts/outputs, and live progress logs.
  server.tool(
    'get_task',
    'Fetch a single task by ID in O(1) without scanning list_inbox. Accepts `taskId` ' +
    '(or `task_id` alias — full UUID or unambiguous 8-char prefix) and returns ' +
    'detailed task status, result, attempts, bounded artifacts/outputs lists, and ' +
    'live progress logs.',
    {
      taskId: z.string().optional().describe('Task UUID (or unambiguous short prefix) returned by create_task'),
      task_id: z.string().optional().describe('Snake-case alias for taskId'),
      include_logs: z.boolean().default(true).describe('Include the tail of artifacts/<taskId>/progress.log (default: true)'),
      max_log_bytes: z.number().int().positive().max(256000).default(16000).describe('Max bytes to tail from progress.log (default: 16000)')
    },
    async (args) => {
      try {
        const rawId = (args.taskId ?? args.task_id ?? '').trim();
        if (!rawId) {
          throw new Error('Missing required taskId (or task_id) — pass the UUID returned by create_task.');
        }
        const task = store.getTask(rawId);
        if (!task) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                error: 'Task not found',
                taskId: rawId,
                hint: 'Verify the taskId returned by create_task, or call list_inbox to inspect recent tasks.'
              })
            }],
            isError: true
          };
        }

        const view = boundTaskArtifacts(withLegacyPin(clientTaskView(config, task)));
        const artDir = store.artifactsPath(task.id);
        let artifacts = Array.isArray((view as any).artifacts) ? [...(view as any).artifacts] : [];
        let artifactsTotal = typeof (view as any).artifactsTotal === 'number' ? (view as any).artifactsTotal : undefined;
        let outputs = Array.isArray((view as any).outputs) ? [...(view as any).outputs] : [];
        if (artDir) {
          if (!artifacts.length) {
            const artScan = listArtifactFiles(artDir, { skipTop: 'outputs' });
            artifacts = artScan.files;
            if (artScan.total > artifacts.length) artifactsTotal = artScan.total;
          }
          if (!outputs.length) {
            const outScan = listArtifactFiles(path.join(artDir, 'outputs'));
            outputs = outScan.files;
          }
        }

        const progress = args.include_logs ? store.readProgressLog(task.id, args.max_log_bytes) : undefined;
        const payload: Record<string, unknown> = {
          ...view,
          artifacts,
          ...(artifactsTotal !== undefined ? { artifactsTotal } : {}),
          outputs,
          ...(progress ? { logs: progress.log, progress } : {})
        };

        return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );



  // 10. get_dashboard
  server.tool(
    'get_dashboard',
    {},
    async () => {
      try {
        const dashboard = store.getDashboard();
        return { content: [{ type: 'text', text: JSON.stringify(dashboard) }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
  );

  // ── Goals: long-lived, phase-tracked objectives (scriptable from any agent) ──
  if (goals) {
    // create_goal — the goal counterpart of create_task. Authors a DRAFT; a
    // separate activate step (dashboard or PATCH/activate) starts autonomous work.
    server.tool(
      'create_goal',
      'Create a long-lived Goal — an objective driven toward a BINARY (Yes/No) ' +
      'success criterion through named phases, auditing its own progress until the ' +
      'criterion flips. Created as a draft; activate it to begin autonomous work.',
      {
        title: z.string(),
        description: z.string().optional(),
        success_criteria: z.string(),
        report_brief: z.string().optional(),
        phases: z.array(z.object({ key: z.string(), title: z.string() })).optional(),
        achiever_agent_chain: z.array(z.string()).optional(),
        judger_agent_chain: z.array(z.string()).optional(),
        worker_agent_chain: z.array(z.string()).optional()
          .describe('Agent the goal\'s generated tasks run on (head pins every task). Omit to route by tier.'),
        step_budget: z.number().optional()
      },
      async (args) => {
        try {
          const g = goals.create({
            title: args.title,
            description: args.description,
            successCriteria: args.success_criteria,
            reportBrief: args.report_brief,
            phases: args.phases,
            achieverAgentChain: args.achiever_agent_chain,
            judgerAgentChain: args.judger_agent_chain,
            workerAgentChain: args.worker_agent_chain,
            stepBudget: args.step_budget
          });
          return { content: [{ type: 'text', text: JSON.stringify(g) }] };
        } catch (e: any) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    );

    server.tool(
      'list_goals',
      'List Goals as compact summaries sorted by what needs attention (state, next event, budget). Pass view:"full" only if you need every record; use get_goal for one.',
      { view: z.enum(['summary', 'full']).optional() },
      async (args) => {
        try { return { content: [{ type: 'text', text: JSON.stringify(args?.view === 'full' ? goals.list() : goals.summaries()) }] }; }
        catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
    );

    server.tool(
      'get_goal',
      'Fetch one Goal by id (phases, decision history, meeting-minutes pointers).',
      { goal_id: z.string() },
      async (args) => {
        try {
          const g = goals.detail(args.goal_id);
          if (!g) throw new Error('goal not found');
          return { content: [{ type: 'text', text: JSON.stringify(g) }] };
        } catch (e: any) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    );

    // update_goal_progress — the MCP counterpart of applyAchieverDecision, so a
    // remote/CLI Achiever agent can advance a goal exactly as the in-process
    // driver does: one evaluate | plan | emit move per call.
    server.tool(
      'update_goal_progress',
      'Submit ONE Achiever move for a Goal: evaluate the binary success criterion ' +
      '(kind:"evaluate", met:true|false), plan the next phase (kind:"plan", phase), ' +
      'emit a phase\'s worth of real tasks (kind:"emit", tasks[]), or block the goal ' +
      'on an obstacle you cannot clear (kind:"block", reason, unblockCriteria). A ' +
      'blocked goal is HELD recoverably and SELF-HEALING — the system auto-resumes ' +
      'it on a backoff, so it recovers on its own once the obstacle clears; never ' +
      'abandoned.',
      {
        goal_id: z.string(),
        kind: z.enum(['evaluate', 'plan', 'emit', 'block']),
        met: z.boolean().optional(),
        reason: z.string().optional(),
        unblockCriteria: z.string().optional(),
        phase: z.object({ key: z.string(), title: z.string() }).optional(),
        tasks: z.array(z.object({
          title: z.string(),
          description: z.string().optional(),
          agent: z.string().optional(),
          scheduledAt: z.string().optional(),
          tier: z.string().optional(),
          acceptance: z.array(z.string()).optional(),
          verify: z.array(z.string()).optional()
        })).optional(),
        unblockCheck: z.object({ type: z.enum(['agent-available', 'file-exists', 'http-200', 'after-time']), value: z.string() }).optional()
      },
      async (args) => {
        try {
          const applied = goals.applyAchieverDecision(args.goal_id, {
            kind: args.kind,
            met: args.met,
            reason: args.reason,
            unblockCriteria: args.unblockCriteria,
            unblockCheck: args.unblockCheck,
            phase: args.phase,
            tasks: args.tasks
          });
          return { content: [{ type: 'text', text: JSON.stringify({ applied, status: goals.get(args.goal_id)?.status }) }] };
        } catch (e: any) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    );
  }

  // ── Obsidian Vault: shared knowledge base every agent can consult ──────────
  // Backed by config.obsidian. These tools give REMOTE agents the same read
  // access a LOCAL agent gets from the filesystem; obsidian_info reports the
  // on-disk `vaultPath` so a local agent can also grep it directly.
  {
    const vaultUnavailable = () => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ available: false, note: 'Obsidian vault is not configured or is disabled (config.obsidian).' }) }]
    });

    server.tool(
      'obsidian_info',
      'Report the shared Obsidian knowledge base: whether it is available, its ' +
      'on-disk vaultPath (local agents may read/grep it directly), and the note count.',
      {},
      async () => {
        try {
          const vault = getObsidianVault(config.obsidian);
          if (!vault) return vaultUnavailable();
          return { content: [{ type: 'text', text: JSON.stringify(vault.info()) }] };
        } catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
    );

    server.tool(
      'obsidian_search',
      'Full-text search the shared Obsidian vault. Returns the top matching notes ' +
      'with a snippet and their vault-relative path; pass a path to obsidian_read ' +
      'to fetch the whole note.',
      { query: z.string(), limit: z.number().default(20) },
      async (args) => {
        try {
          const vault = getObsidianVault(config.obsidian);
          if (!vault) return vaultUnavailable();
          return { content: [{ type: 'text', text: JSON.stringify(vault.search(args.query, args.limit)) }] };
        } catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
    );

    server.tool(
      'obsidian_read',
      'Read one note from the shared Obsidian vault by its vault-relative path ' +
      '(the .md extension is optional). Path-guarded to the vault root.',
      { path: z.string() },
      async (args) => {
        try {
          const vault = getObsidianVault(config.obsidian);
          if (!vault) return vaultUnavailable();
          const note = vault.read(args.path);
          if (!note) return { content: [{ type: 'text', text: JSON.stringify({ error: 'note not found', path: args.path }) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(note) }] };
        } catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
    );

    server.tool(
      'obsidian_list',
      'List notes in the shared Obsidian vault (title, vault-relative path, size, ' +
      'mtime), optionally restricted to a folder prefix.',
      { folder: z.string().optional() },
      async (args) => {
        try {
          const vault = getObsidianVault(config.obsidian);
          if (!vault) return vaultUnavailable();
          return { content: [{ type: 'text', text: JSON.stringify(vault.list(args.folder)) }] };
        } catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
    );
  }

  server.resource(
    'status',
    'cowork://status',
    async (uri) => {
      return {
        contents: [{
          uri: uri.href,
          text: JSON.stringify(store.getDashboard())
        }]
      };
    }
  );

  // integrations — GitHub/open-source repo → cowork skill / portal web plugin
  // (ADR-014). Agents can fetch, audit, rescan and install, but NEVER force-install
  // a quarantined repo: overriding a CRITICAL audit finding is a human decision
  // made on the dashboard (/integrations.html).
  if (config.integrations?.enabled !== false) {
    server.tool(
      'integrations',
      'Integrate a GitHub / open-source repository into cowork. Actions: ' +
      '"list"; "add" (repo = owner/repo or URL, optional install) — shallow-clones without running code, ' +
      'detects skill/web/mcp/cli/library, runs the static security audit; "install" (skills → shared ' +
      'skills home + every client skills dir; static web apps → sandboxed portal plugin); "rescan" ' +
      '(re-detect + re-audit, e.g. after writing a wrapper SKILL.md); "update" (pull + re-audit); ' +
      '"uninstall"; "audit" (audit every installed skill dir). Quarantined repos cannot be installed here.',
      {
        action: z.enum(['list', 'add', 'install', 'rescan', 'update', 'uninstall', 'audit']),
        repo: z.string().optional(),
        id: z.string().optional(),
        install: z.boolean().optional(),
        skills: z.array(z.string()).optional().describe('install: only these detected skill names (default: all)'),
      },
      async (args) => {
        try {
          const int = sharedIntegrations(config.integrations);
          const need = () => { if (!args.id) throw new Error(`action "${args.action}" needs id`); return args.id; };
          let out: unknown;
          switch (args.action) {
            case 'list': out = int.list().map(i => ({ id: i.id, source: i.source, status: i.status, kinds: i.detected.kinds, audit: i.audit.verdict, skills: i.installed.skills.map(s => s.name), web: i.installed.web?.url })); break;
            case 'add': out = await int.add(args.repo || '', { install: args.install === true }); break;
            case 'install': out = int.install(need(), { skills: args.skills }); break;
            case 'rescan': out = int.rescan(need()); break;
            case 'update': out = await int.update(need()); break;
            case 'uninstall': out = int.uninstall(need()); break;
            case 'audit': {
              const targets = defaultAuditTargets(config.integrations || {});
              const r = mergeReports(targets.map(t => auditPath(t, { allow: config.integrations?.auditAllow })), 'default targets');
              out = { summary: formatSummary(r), targets, findings: r.findings.filter(f => f.severity !== 'medium').slice(0, 100) };
              break;
            }
          }
          return { content: [{ type: 'text', text: JSON.stringify(out) }] };
        } catch (e: any) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    );
  }

  server.resource(
    'roster',
    'cowork://roster',
    async (uri) => {
      return {
        contents: [{
          uri: uri.href,
          text: JSON.stringify(store.getRoster())
        }]
      };
    }
  );

  return server;
}

export function createMcpServer(config: Config, store: Store, eventBus: EventBus, goals?: Goals, attention?: AttentionService) {
  const handleRequest = async (req: any, res: any) => {
    const server = buildServer(config, store, eventBus, goals, attention);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };

  const handleSSE = async (req: any, res: any) => {
    await handleRequest(req, res);
  };

  return { handleRequest, handleSSE };
}
