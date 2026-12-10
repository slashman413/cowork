/**
 * Which agents can actually run on THIS host — the one place that answers it,
 * so no feature has to hard-code an agent id that only exists on one machine.
 *
 * cowork is deployed on many hosts with different harnesses (claude / agy /
 * codex / hermes / ollama / dsh) and models. A default such as
 * `local-hermes-qwen3.8-27b` or `local-agy-gemini-3.8-flash` is meaningless on a
 * host without that CLI: a chain rung that names it sat the task in the inbox
 * forever (unregistered → skip) or failed every run (ENOENT on spawn). Every
 * built-in default now goes through this module instead:
 *
 *   - {@link agentRunnableHere}: registered, enabled, local, and its CLI is on PATH.
 *   - {@link runnableLocalAgents}: those ids, best-first (claude, codex, agy,
 *     hermes, dsh, ollama), never `exec: script` pipelines.
 *   - {@link preferAvailable}: a configured preference list filtered to what is
 *     usable, falling back to {@link runnableLocalAgents} when nothing survives.
 *   - {@link detectLocalAgents}: agents to seed on a fresh host from the model
 *     CLIs found on PATH (same idea as deploy/remote-agent-client.mjs auto-detect).
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { AgentConfig, Config } from '../types.js';

/** exec → the binary that must be on PATH for a local agent of that exec to run. */
export const EXEC_BINARY: Readonly<Record<string, string>> = {
  claude: 'claude', agy: 'agy', codex: 'codex', hermes: 'hermes', ollama: 'ollama', dsh: 'dsh',
};

/** Special roles that any general LLM agent can serve (auto-filled when empty). */
export const GENERAL_ROLES = ['orchestrator', 'generalist'] as const;

/** Order in which auto-chosen agents are preferred (most capable general agent first). */
const EXEC_PREFERENCE = ['claude', 'codex', 'agy', 'hermes', 'dsh', 'ollama'];

type Probe = (bin: string) => boolean;

function pathProbe(bin: string): boolean {
  if (bin.includes('/')) {
    try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch { return false; }
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

/**
 * Under `node --test` the default probe reports every CLI as present, so unit
 * tests that build configs with agy/hermes/dsh agents keep their meaning on a CI
 * box without those CLIs. Tests of this module install their own probe.
 */
let probe: Probe = process.env.NODE_TEST_CONTEXT ? () => true : pathProbe;
/** False while the permissive test probe is in force: auto-registration stays off then. */
let probeIsReal = !process.env.NODE_TEST_CONTEXT;
const cache = new Map<string, { ok: boolean; at: number }>();
const CACHE_MS = 60_000;

/** Replace the PATH probe (tests). Pass undefined to restore the real one. */
export function setExecProbe(p?: Probe): void { probe = p || pathProbe; probeIsReal = true; cache.clear(); }

/** True when `bin` resolves on PATH (or is an executable path). Cached for a minute. */
export function binaryAvailable(bin: string): boolean {
  if (!bin) return false;
  const hit = cache.get(bin);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ok;
  const ok = probe(bin);
  cache.set(bin, { ok, at: Date.now() });
  return ok;
}

/** True when an exec kind can be spawned here (its CLI is installed). */
export function execAvailable(exec: string | undefined): boolean {
  if (!exec) return false;
  const bin = EXEC_BINARY[exec];
  return bin ? binaryAvailable(bin) : exec === 'script';
}

/** True when a LOCAL agent's command can be spawned on this host. Remote agents → true
 *  (their own client decides). A script agent's command[0] is checked when absolute. */
export function agentBinaryPresent(b: Pick<AgentConfig, 'location' | 'exec' | 'command'> | undefined): boolean {
  if (!b) return false;
  if (b.location !== 'local') return true;
  if (!b.exec && !b.command?.length) return true;   // nothing to probe (not runnable either; callers check exec)
  if (b.command?.length) {
    const bin = b.command[0];
    if (b.exec === 'script' && !path.isAbsolute(bin)) return true;   // repo-relative pipeline
    return binaryAvailable(bin);
  }
  return execAvailable(b.exec);
}

/** Registered, enabled, local, has an exec, and its CLI is installed. */
export function agentRunnableHere(config: Config, id: string): boolean {
  const b = config.orchestration?.agents?.[id];
  return !!b && !b.disabled && b.location === 'local' && !!b.exec && agentBinaryPresent(b);
}

/** Registered and enabled (local agents must also be runnable here). */
export function agentUsable(config: Config, id: string): boolean {
  const b = config.orchestration?.agents?.[id];
  if (!b || b.disabled) return false;
  return b.location === 'local' ? !!b.exec && agentBinaryPresent(b) : true;
}

function execRank(exec?: string): number {
  const i = EXEC_PREFERENCE.indexOf(exec || '');
  return i < 0 ? EXEC_PREFERENCE.length : i;
}

/**
 * Every runnable local agent, best-first: by exec preference, then (claude only)
 * account default before named models, then id. `exec: script` agents are fixed
 * pipelines (eval harness, video render) and are never auto-chosen.
 */
export function runnableLocalAgents(config: Config, opts: { exec?: string[] } = {}): string[] {
  const agents = config.orchestration?.agents || {};
  return Object.keys(agents)
    .filter(id => agents[id].exec !== 'script' && agentRunnableHere(config, id))
    .filter(id => !opts.exec || opts.exec.includes(agents[id].exec || ''))
    .sort((a, b) => execRank(agents[a].exec) - execRank(agents[b].exec) || a.localeCompare(b));
}

/**
 * A preference list resolved against what this host can actually run: the
 * preferred ids that are usable (local ones runnable here; remote ones only
 * with `allowRemote`), in order, de-duplicated; when none survive, every
 * runnable local agent (best-first). Never returns an id that is not registered.
 */
export function preferAvailable(config: Config, preferred: readonly string[] | undefined, opts: { allowRemote?: boolean; fallback?: boolean } = {}): string[] {
  const agents = config.orchestration?.agents || {};
  const out: string[] = [];
  for (const id of preferred || []) {
    if (!id || out.includes(id)) continue;
    const b = agents[id];
    if (!b || b.disabled) continue;
    if (b.location === 'local' ? agentRunnableHere(config, id) : opts.allowRemote) out.push(id);
  }
  if (out.length || opts.fallback === false) return out;
  return runnableLocalAgents(config);
}

/**
 * Agents to seed on a fresh host, from the model CLIs on PATH. Ids follow the
 * `local-<harness>-<model>` convention with version-free models so the seed
 * keeps working as models roll: claude uses its own `opus` / `sonnet` aliases
 * and `""` (the account default); the other harnesses use their configured
 * default model. Ollama enumerates its pulled chat models.
 */
export function detectLocalAgents(): Record<string, AgentConfig> {
  const out: Record<string, AgentConfig> = {};
  const add = (id: string, exec: AgentConfig['exec'], model: string, description: string) => {
    out[id] = { description, location: 'local', exec, model, autoDetected: true };
  };
  if (binaryAvailable('claude')) {
    add('local-cc-default', 'claude', '', 'Local Claude Code on the account default model (auto-detected)');
    add('local-cc-opus', 'claude', 'opus', 'Local Claude Code on the latest Opus (auto-detected)');
    add('local-cc-sonnet', 'claude', 'sonnet', 'Local Claude Code on the latest Sonnet (auto-detected)');
  }
  if (binaryAvailable('codex')) add('local-codex-default', 'codex', '', 'Local Codex CLI on its default model (auto-detected)');
  if (binaryAvailable('agy')) add('local-agy-default', 'agy', '', 'Local Antigravity CLI on its default model (auto-detected)');
  if (binaryAvailable('hermes')) add('local-hermes-default', 'hermes', '', 'Local Hermes agent on its configured model (auto-detected)');
  if (binaryAvailable('ollama')) {
    try {
      const list = spawnSync('ollama', ['list'], { encoding: 'utf8', timeout: 10_000 }).stdout || '';
      for (const line of list.split('\n').slice(1)) {
        const name = line.split(/\s+/)[0];
        if (!name || /embed/i.test(name)) continue;
        add(`local-ollama-${name.replace(/[:/]/g, '-')}`, 'ollama', name, `Local Ollama model ${name} (auto-detected)`);
      }
    } catch { /* ollama not answering → no ollama agents */ }
  }
  return out;
}

/**
 * Fresh-host bootstrap. When the registry has NO runnable local LLM agent (a
 * new install, or a config copied from a host with other CLIs), register the
 * agents {@link detectLocalAgents} finds and point every EMPTY chain at them
 * (defaultChain, roleChains.*.agents). Chains the operator filled are left
 * alone, as are existing registry entries. Opt out with
 * `orchestration.autoDetectAgents: false`. Returns the ids added.
 */
export function seedDetectedAgents(config: Config): string[] {
  const orch = config.orchestration;
  if (orch.autoDetectAgents === false || !probeIsReal) return [];
  if (runnableLocalAgents(config).length) return [];
  const found = detectLocalAgents();
  orch.agents = orch.agents || {};
  const added: string[] = [];
  for (const [id, b] of Object.entries(found)) {
    if (orch.agents[id]) continue;
    orch.agents[id] = b;
    added.push(id);
  }
  if (!added.length) return [];
  const chain = runnableLocalAgents(config).slice(0, 3);
  const live = (ids?: string[]) => (ids || []).filter(id => agentUsable(config, id));
  if (!live(orch.defaultChain).length) orch.defaultChain = chain;
  // Only the general-purpose roles: a specialised one (e.g. `video` → a ComfyUI
  // script agent) must not silently become "any LLM".
  for (const name of GENERAL_ROLES) {
    const role = orch.roleChains?.[name];
    if (role && !live(role.agents).length) role.agents = chain;
  }
  return added;
}

/**
 * The agent picker of a studio page (Video Studio, Shotcraft, Audio Overview):
 * the configured agents that can run here, else every runnable local agent; the
 * configured default when offered, else the first. Nothing runnable → empty.
 */
export function offeredAgents(config: Config, configured: readonly string[] | undefined, defaultAgent: string | undefined): { agents: string[]; defaultAgent: string } {
  const agents = preferAvailable(config, configured);
  return { agents, defaultAgent: defaultAgent && agents.includes(defaultAgent) ? defaultAgent : agents[0] || '' };
}

/** A studio's agent choice: a live provider when wired (index.ts), else its static config. */
export type AgentOffer = () => { agents: string[]; defaultAgent: string };

/** Local agents whose CLI is missing on this host — logged at boot so the operator sees why they never run. */
export function unrunnableLocalAgents(config: Config): string[] {
  const agents = config.orchestration?.agents || {};
  return Object.keys(agents).filter(id => {
    const b = agents[id];
    return b.location === 'local' && !b.disabled && !agentBinaryPresent(b);
  });
}
