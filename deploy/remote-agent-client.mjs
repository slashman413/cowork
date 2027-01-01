#!/usr/bin/env node
// remote-agent-client — a zero-dependency Cowork MCP client that turns a machine
// into one or more "remote agents". It connects to the Cowork MCP server,
// registers (declaring the agents it can run, which the server auto-adds to its
// registry), then polls the shared inbox for tasks addressed to ANY of its
// agents, claims them, runs the matching local model, and reports results back.
//
// Zero-config by default: run `COWORK_URL=https://<host>:6868 node remote-agent-client.mjs`
// (self-signed TLS: also set NODE_EXTRA_CA_CERTS=<copy of the server cert.pem>)
// and the client AUTO-DETECTS the model CLIs installed here (claude/hermes/agy) and
// declares the matching agents in its registration handshake — no agent env needed.
// Override the auto default with any of (first that is set wins):
//
//   Preset — one flag, standard model set for a platform:
//     PRESET=claude  HOST=mybox              # → deploy/presets/claude.json:
//       remote-mybox-cc-opus / -cc-sonnet / -cc-fable (claude's version-free
//       aliases: always the latest model of that family), -cc-default (account default)
//     PRESET=hermes  HOST=box2               # → remote-box2-hermes-default (hermes' configured model)
//     (AGENTS_FILE=/path/to/list.json also works; {HOST} is substituted.)
//
//   Multiple explicit — one client, several models:
//     AGENTS='[{"id":"remote-mybox-cc-opus","model":"claude-opus-4-8"},
//              {"id":"remote-mybox-cc-sonnet","model":"claude-sonnet-5"},
//              {"id":"remote-mybox-cc-fable","model":"claude-fable-5"}]'
//     EXEC=claude            # default exec for agents that don't set their own
//     HOST=mybox             # default host label
//
//   Single (simplest):
//     AGENT_ID=remote-mybox-cc-fable  EXEC=claude  MODEL=claude-fable-5
//
//   COWORK_URL       cowork server base, e.g. https://<cowork-host>:6868   (required)
//   COWORK_API_KEY   bearer token if the server sets server.apiKey       (optional)
//   POLL_MS          inbox poll interval                                 (default 5000)
//   MAX_CONCURRENT   tasks in parallel across all agents                 (default 1)
//   TASK_TIMEOUT_MS  per-task wall clock                                 (default 3000000)
//   RECONNECT_STALL_MS  silence after a 'Reconnecting... n/m' line → kill (default 600000, 0=off)
//   AGENT_NAME       display name in Active Agents                       (default HOST/host)
//
// Node 18+ (global fetch). No npm install. Run: `node remote-agent-client.mjs`.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { createProgressRelay } from './progress-relay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// Operating rules every executing agent must follow, prepended to every prompt so a
// remote agent runs under the same rules as a local one. The server sends its live,
// rendered copy on claim_task (task.conventions). Without it (older server), read the
// repo's CONVENTIONS.md fresh per task: a copy cached at startup went stale and kept
// pinning §6 credential work to an agent the server no longer had (task 641d0fb2).
function conventionsFor(task, file = join(HERE, '..', 'CONVENTIONS.md')) {
  if (typeof task?.conventions === 'string' && task.conventions.trim()) return task.conventions.trim();
  let text = '';
  try { text = readFileSync(file, 'utf8').trim(); } catch { return ''; }
  // No server agent list to hand: drop the line rather than leave the raw placeholder.
  return text.split('\n').filter(l => !l.includes('{{LOCAL_AGENTS}}')).join('\n');
}

const URL_BASE = need('COWORK_URL').replace(/\/$/, '');
const API_KEY = process.env.COWORK_API_KEY || '';
const EXEC_DEFAULT = process.env.EXEC || 'claude';
const HOST = process.env.HOST || os.hostname();
const POLL_MS = +(process.env.POLL_MS || 5000);
const MAX_CONCURRENT = +(process.env.MAX_CONCURRENT || 1);
const TASK_TIMEOUT_MS = +(process.env.TASK_TIMEOUT_MS || 3000000);
// Silence allowed after a "Reconnecting... n/m" line before a run is declared hung (0 = off).
const RECONNECT_STALL_MS = +(process.env.RECONNECT_STALL_MS ?? 600000);
const RECONNECT_LINE_RE = /reconnecting\.*\s*\d+\s*\/\s*\d+/i;

// Resolve the agent list. Precedence:
//   PRESET → AGENTS_FILE → AGENTS → AGENT_ID → AUTO-DETECT (default).
// AUTO-DETECT means you can just run `COWORK_URL=… node remote-agent-client.mjs`:
// the client looks for installed model CLIs (claude / hermes / agy) and declares
// the matching preset for each — so it propagates its own capabilities on connect
// with zero config. Env vars only override the auto default. {HOST} is substituted.
const PRESET_DIR = join(HERE, 'presets');
function loadJsonWithHost(raw) { return JSON.parse(raw.split('{HOST}').join(HOST)); }
function preset(name) { return loadJsonWithHost(readFileSync(join(PRESET_DIR, `${name}.json`), 'utf8')); }
function hasCli(cli) { return spawnSync('sh', ['-c', `command -v ${cli}`], { stdio: 'ignore' }).status === 0; }

// WF-3: auto-detect this host's environment CAPABILITIES so the router can avoid
// landing tasks where they can't run. Facts only, never values — `secrets` holds
// credential file NAMES under ~/.priv/, not their contents. Fast (each probe is a
// cheap sync spawn/stat) and fail-soft: any probe that errors is simply skipped, so
// a partial manifest still ships. Override/extend via ENV_TOOLS / ENV_PATHS.
function detectEnv() {
  const tools = [], paths = [], secrets = [], traits = [];
  const TOOL_LIST = ['git', 'gh', 'node', 'python3', 'ffmpeg', 'xurl', 'docker', 'rsync', 'sops', 'age', 'jq',
    ...(process.env.ENV_TOOLS ? process.env.ENV_TOOLS.split(',').map(s => s.trim()).filter(Boolean) : [])];
  for (const t of TOOL_LIST) { try { if (hasCli(t) && !tools.includes(t)) tools.push(t); } catch { /* skip */ } }

  const PATH_LIST = (process.env.ENV_PATHS || `${os.homedir()}/workspace:${os.homedir()}/.priv`)
    .split(':').map(s => s.trim()).filter(Boolean);
  for (const p of PATH_LIST) {
    try { if (statSync(p).isDirectory()) paths.push(p); } catch { /* absent → skip */ }
  }

  // Credential NAMES only (never contents): the file basenames under ~/.priv/.
  try {
    for (const f of readdirSync(join(os.homedir(), '.priv'))) {
      const name = f.replace(/\.(json|txt|env|key|pem|age)$/i, '');
      if (name && !secrets.includes(name)) secrets.push(name);
    }
  } catch { /* no ~/.priv → no secrets declared */ }

  traits.push(`${os.platform()}-${os.arch()}`);
  return { paths, tools, secrets, traits };
}
const ENV_FACTS = detectEnv();
console.log(`[env] detected ${ENV_FACTS.tools.length} tool(s), ${ENV_FACTS.paths.length} path(s), ${ENV_FACTS.secrets.length} secret-name(s)`);

let AGENTS;
if (process.env.PRESET) {
  AGENTS = preset(process.env.PRESET);
} else if (process.env.AGENTS_FILE || process.env.BRAINS_FILE) {
  AGENTS = loadJsonWithHost(readFileSync(process.env.AGENTS_FILE || process.env.BRAINS_FILE, 'utf8'));
} else if (process.env.AGENTS || process.env.BRAINS) {
  AGENTS = loadJsonWithHost(process.env.AGENTS || process.env.BRAINS);
} else if (process.env.AGENT_ID || process.env.BRAIN_ID) {
  AGENTS = [{ id: process.env.AGENT_ID || process.env.BRAIN_ID, exec: EXEC_DEFAULT, model: process.env.MODEL || '' }];
} else {
  // Auto-detect: declare a preset for every model CLI on PATH.
  AGENTS = [];
  for (const [cli, name] of [['claude', 'claude'], ['hermes', 'hermes'], ['agy', 'agy'], ['codex', 'codex']]) {
    if (hasCli(cli)) AGENTS.push(...preset(name));
  }
  // Ollama has no fixed model set — enumerate the pulled CHAT models (skip embedders).
  if (hasCli('ollama')) {
    const out = spawnSync('ollama', ['list'], { encoding: 'utf8' }).stdout || '';
    for (const line of out.split('\n').slice(1)) {
      const name = line.split(/\s+/)[0];
      if (!name || /embed/i.test(name)) continue;   // skip embedding-only models
      AGENTS.push({ id: `remote-{HOST}-ollama-${name.replace(/[:/]/g, '-')}`.split('{HOST}').join(HOST), exec: 'ollama', model: name });
    }
  }
  if (!AGENTS.length) {
    console.error('Auto-detect found no usable model CLI (claude/hermes/agy/codex, or an Ollama chat model) on PATH.\n' +
      'Install one, or declare agents explicitly: PRESET=<name> | AGENTS_FILE=path | AGENTS=<json> | AGENT_ID=<id>.');
    process.exit(2);
  }
  console.log(`[auto-detect] declaring agents for: ${[...new Set(AGENTS.map(b => b.exec))].join(', ')}`);
}
// A thinking level is a run parameter, not part of an id (see THINKING below): a
// config still listing x-high / x-medium / x-low declares one agent x.
const LEVEL_SUFFIX = /-(low|medium|high)$/;
const AGENT = Object.fromEntries(AGENTS.map(b => [b.id.replace(LEVEL_SUFFIX, ''), {
  id: b.id.replace(LEVEL_SUFFIX, ''), exec: b.exec || EXEC_DEFAULT,
  model: (b.exec || EXEC_DEFAULT) === 'agy' ? (b.model || '').replace(LEVEL_SUFFIX, '') : (b.model || ''),
  // Optional codex profile (~/.codex/config.toml) — pins model + custom model_provider
  // so an agent can target a local vLLM endpoint or a non-default cloud provider.
  profile: b.profile || '',
  // Optional default thinking level (low|medium|high|xhigh|max) for this agent.
  thinking: b.thinking || b.effort || '',
  location: b.location || 'remote', host: b.host || HOST
}]));
const MY_IDS = new Set(Object.keys(AGENT));
const AGENT_NAME = process.env.AGENT_NAME || `remote-${HOST}`;
// Registration platform reflects the declared agents (a box may be claude-only,
// hermes-only, or mixed). Derive from the first agent's exec.
const execToPlatform = e => e === 'claude' ? 'claude' : e === 'agy' ? 'antigravity' : e === 'codex' ? 'codex' : e === 'ollama' ? 'ollama' : e === 'dsh' ? 'dsh' : 'hermes';
const PLATFORM = execToPlatform(Object.values(AGENT)[0]?.exec || EXEC_DEFAULT);

function need(k) { const v = process.env[k]; if (!v) { console.error(`Missing required env ${k}`); process.exit(2); } return v; }
const OSC_CSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
// Ollama's CLI redraws wrapped words even to a pipe as `<chars>ESC[<N>DESC[K`;
// that sequence means "delete the previous N chars", so apply it, then drop any
// remaining escape sequences and carriage returns.
function stripAnsi(s) {
  return s.replace(/(.{0,200}?)\x1b\[(\d+)D\x1b\[K/gs, (_m, pre, n) => pre.slice(0, Math.max(0, pre.length - Number(n))))
          .replace(OSC_CSI_RE, '').replace(/\r/g, '');
}

let sessionId = null, rpcId = 0;
const running = new Set();

// ── Rate-limit usage self-report (Connections cards' agent meters) ──────────
// Probes THIS host's metered CLIs and ships the snapshot with every heartbeat
// as usage[agentId] = {exec, windows:[{label, usedPct, resetsAt}], at}. Only
// claude/codex/agy have a queryable quota; hermes/ollama/script agents have
// none by design and report nothing (the dashboard hides them). agy reports
// REMAINING (inverted to used); since agy >= 1.6.x probeAgyUsage asks the CLI
// itself (`agy usage`) first and falls back to the RPC + bearer token — see
// probeAgyUsage. Mirror of the server's TS probes in
// server/src/core/usage-probe.ts — keep in sync.
const USAGE_MS = +(process.env.USAGE_MS || 30000);
let USAGE = {};   // agentId → snapshot; {} until the first successful probe
const clampPct = n => Number.isFinite(+n) ? Math.max(0, Math.min(100, Math.round(+n * 10) / 10)) : null;

async function probeClaudeUsage() {
  let token;
  try { token = JSON.parse(readFileSync(join(os.homedir(), '.claude', '.credentials.json'), 'utf8'))?.claudeAiOauth?.accessToken; }
  catch { return null; }
  if (!token) return null;
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return null;
    const raw = await res.json();
    const label = k => k === 'session' || k === 'five_hour' ? '5h' : k === 'weekly' || k === 'weekly_all' || k === 'seven_day' || k === 'seven_day_weekly_all' ? '7d' : String(k).replace(/^seven_day_/, '7d-');
    // MERGE both sources the payload can carry a window in — the structured
    // limits[] array (authoritative: is_active/severity) AND the per-window
    // objects hanging off the root (five_hour, seven_day, seven_day_opus, …).
    // Which source populates a given window varies by plan: a plan with weekly
    // caps may list only the weekly limit in limits[] while the 5h session lives
    // solely at top-level five_hour, so trusting limits[] alone dropped the 5h
    // meter for those accounts. Dedup by label, first writer (limits[]) wins.
    const byLabel = new Map();
    const add = (lbl, p, resetsAt) => {
      if (p == null || byLabel.has(lbl)) return;
      byLabel.set(lbl, { label: lbl, usedPct: p, ...(resetsAt ? { resetsAt } : {}) });
    };
    for (const l of Array.isArray(raw?.limits) ? raw.limits : []) {
      if (l?.is_active === false) continue;
      add(label(l.kind || l.group || '?'), clampPct(l?.percent), l?.resets_at);
    }
    // Gate on real window keys (five_hour, *_hour, seven_day*) — the payload also
    // carries rotating internal A/B buckets under codename keys (nimbus_quill,
    // tangelo, cinder_cove, …) that sometimes expose a utilization but are NOT
    // user-facing quotas and must never become meter rows.
    const isWindowKey = k => /_hour$/.test(k) || k === 'seven_day' || String(k).startsWith('seven_day_');
    if (raw && typeof raw === 'object') for (const [k, w] of Object.entries(raw)) {
      if (k === 'limits' || k === 'extra_usage' || k === 'spend' || !isWindowKey(k)) continue;
      add(label(k), clampPct(w?.utilization), w?.resets_at);
    }
    const rank = l => (l === '5h' ? 0 : l === '7d' ? 1 : l.startsWith('7d-') ? 2 : 3);
    const windows = [...byLabel.values()].sort((a, b) => rank(a.label) - rank(b.label));
    // Extra-usage credits (monthly overflow spend) as its own row.
    const xp = clampPct(raw?.extra_usage?.utilization);
    if (raw?.extra_usage?.is_enabled && xp != null) {
      windows.push({ label: 'credits', usedPct: xp, ...(raw.extra_usage.resets_at ? { resetsAt: raw.extra_usage.resets_at } : {}) });
    }
    return windows.length ? windows.slice(0, 8) : null;   // heartbeat schema caps at 8
  } catch { return null; }
}

// Locate a Codex rate_limits snapshot anywhere in a parsed rollout event.
// Codex's rollout schema has drifted across versions (payload.rate_limits, the
// event top level, or nested under payload.msg), so we search rather than
// assume one path. Depth-capped. Mirror of findRateLimitsSnapshot in
// server/src/core/usage-probe.ts.
function findRateLimits(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  const rl = obj.rate_limits;
  if (rl && typeof rl === 'object' && (rl.primary || rl.secondary)) return rl;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') { const f = findRateLimits(v, depth + 1); if (f) return f; }
  }
  return null;
}

// Codex reports rate_limits with primary/secondary = null when its provider sends
// no quota headers (e.g. a custom model_provider / proxy). That is surfaced as an
// explicit `{ unavailable }` state instead of silently reporting nothing.
const CODEX_RL_UNAVAILABLE = 'Codex reports no rate-limit windows for this account/provider (primary and secondary are null)';
const CODEX_RL_NONE_YET = 'No Codex session has recorded a rate-limit snapshot yet';
function probeCodexUsage() {
  // Codex CLI stamps a rate_limits snapshot into its session rollout jsonl;
  // read the newest one (no network, no credentials). Returns windows[], or
  // { unavailable: reason } when the newest snapshot carries no windows.
  const rootDir = join(os.homedir(), '.codex', 'sessions');
  const files = [];
  const walk = (dir, depth) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) { try { files.push({ p, m: statSync(p).mtimeMs }); } catch { /* raced */ } }
    }
  };
  walk(rootDir, 0);
  for (const { p, m } of files.sort((a, b) => b.m - a.m).slice(0, 5)) {
    try {
      const lines = readFileSync(p, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"')) continue;
        const ev = JSON.parse(lines[i]);
        const rl = findRateLimits(ev);
        if (!rl) {
          // The newest snapshot is an empty one → Codex itself has no numbers.
          if (/"rate_limits"\s*:\s*\{/.test(lines[i])) return { unavailable: CODEX_RL_UNAVAILABLE };
          continue;
        }
        const atMs = ev.timestamp ? new Date(ev.timestamp).getTime() : m;
        const windows = [];
        for (const key of ['primary', 'secondary']) {
          const w = rl[key], pctUsed = clampPct(w?.used_percent);
          if (pctUsed == null) continue;
          const mins = +w.window_minutes;
          const lbl = mins === 10080 ? '7d' : mins === 300 ? '5h' : mins > 0 ? (mins >= 1440 ? `${Math.round(mins / 1440)}d` : `${Math.round(mins / 60)}h`) : key;
          let resetsAt;
          const resetSec = w.resets_in_seconds != null ? +w.resets_in_seconds : NaN;
          if (Number.isFinite(resetSec)) {
            resetsAt = new Date(atMs + resetSec * 1000).toISOString();
          } else if (w.resets_at != null) {
            const rawAt = w.resets_at;
            const num = typeof rawAt === 'number' || (typeof rawAt === 'string' && /^\d+(?:\.\d+)?$/.test(rawAt.trim())) ? +rawAt : NaN;
            const ms = Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : (typeof rawAt === 'string' ? Date.parse(rawAt) : NaN);
            if (Number.isFinite(ms)) resetsAt = new Date(ms).toISOString();
          }
          windows.push({ label: lbl, usedPct: pctUsed, ...(resetsAt ? { resetsAt } : {}) });
        }
        if (windows.length) return windows;
      }
    } catch { /* unreadable → next file */ }
  }
  return files.length ? { unavailable: CODEX_RL_NONE_YET } : null;
}

// Google installed-app OAuth clients for refreshing Antigravity/Gemini tokens,
// in try order: AGY_CLIENT_* (explicit override), AGY_OAUTH_CLIENT_* (Antigravity
// CLI), GEMINI_OAUTH_CLIENT_* (Gemini CLI). They are the public values those CLIs
// ship with but are deliberately NOT hardcoded (secret scanners flag them) — set
// them in the env or in ~/.cowork/oauth-clients.env (KEY=VALUE; env wins). Same
// logic as agyOAuthClients() in server/src/core/usage-probe.ts.
function agyOAuthClients() {
  const fromFile = {};
  try {
    for (const line of readFileSync(join(os.homedir(), '.cowork', 'oauth-clients.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) fromFile[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no file → env only */ }
  const get = (k) => process.env[k]?.trim() || fromFile[k]?.trim() || '';
  const clients = [];
  for (const prefix of ['AGY_', 'AGY_OAUTH_', 'GEMINI_OAUTH_']) {
    const clientId = get(`${prefix}CLIENT_ID`), clientSecret = get(`${prefix}CLIENT_SECRET`);
    if (clientId && clientSecret && !clients.some(c => c.clientId === clientId)) clients.push({ clientId, clientSecret });
  }
  return clients;
}
let agyMinted = null;   // {token, expMs} — don't re-mint while the last one is live

function discoverAgyRefreshToken() {
  const env = process.env.AGY_REFRESH_TOKEN?.trim();
  if (env) return env;
  const candidates = [
    process.env.AGY_TOKEN_FILE?.trim(),
    join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    join(os.homedir(), '.gemini', 'user_refresh.antigravity'),
    join(os.homedir(), '.gemini', 'oauth_creds.json')
  ].filter(Boolean);
  for (const file of candidates) {
    let raw;
    try { raw = readFileSync(file, 'utf8').trim(); } catch { continue; }
    try {
      const j = JSON.parse(raw);
      // Antigravity CLI nests it under `token`; gemini-cli keeps it top-level.
      const tok = j?.token?.refresh_token || j?.refresh_token;
      if (typeof tok === 'string' && tok) return tok;
    } catch {
      // Not JSON — user_refresh.antigravity is the bare refresh token string.
      if (raw && !raw.includes('{') && !raw.includes('\n')) return raw;
    }
  }
  return null;
}

function readKeyringAgyCreds() {
  if (process.platform !== 'linux' || !process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const py = [
    'import dbus, sys',
    'bus = dbus.SessionBus()',
    "svc = dbus.Interface(bus.get_object('org.freedesktop.secrets', '/org/freedesktop/secrets'), 'org.freedesktop.Secret.Service')",
    "_, sess = svc.OpenSession('plain', dbus.String(''))",
    "unlocked, _ = svc.SearchItems({'service': 'gemini', 'username': 'antigravity'})",
    'if not unlocked: sys.exit(1)',
    "item = dbus.Interface(bus.get_object('org.freedesktop.secrets', unlocked[0]), 'org.freedesktop.Secret.Item')",
    'sys.stdout.write(bytes(item.GetSecret(sess)[2]).decode("utf-8", "replace"))'
  ].join('\n');
  try {
    const r = spawnSync('python3', ['-c', py], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    const raw = (r.stdout || '').trim();
    if (r.status !== 0 || !raw) return null;
    try {
      const j = JSON.parse(raw);
      const nested = j?.token && typeof j.token === 'object' ? j.token : j;
      const accessToken = typeof nested?.access_token === 'string' && nested.access_token ? nested.access_token : null;
      const refreshToken = typeof nested?.refresh_token === 'string' && nested.refresh_token ? nested.refresh_token : null;
      const expMs = nested?.expiry ? Date.parse(nested.expiry) : Number(j?.expiry_date);
      return { accessToken, expMs: Number.isFinite(expMs) ? expMs : null, refreshToken };
    } catch {
      return !raw.includes('{') && !raw.includes('\n') ? { refreshToken: raw } : null;
    }
  } catch { return null; }
}

async function agyAccessToken() {
  // In order: AGY_ACCESS_TOKEN; a non-expired cached access token from
  // AGY_TOKEN_FILE / Gemini CLI's oauth_creds.json; GNOME keyring (agy >= 1.5.9);
  // else mint one from a discovered refresh token via Google OAuth refresh grant.
  const env = process.env.AGY_ACCESS_TOKEN?.trim();
  if (env) return env;
  const cached = (file) => {
    let j; try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    const nested = j?.token && typeof j.token === 'object' ? j.token : null;   // Antigravity CLI shape
    const tok = nested?.access_token || (typeof j?.access_token === 'string' ? j.access_token : null) || (typeof j?.token === 'string' ? j.token : null);
    if (typeof tok !== 'string' || !tok) return null;
    const expMs = nested?.expiry ? Date.parse(nested.expiry) : Number(j?.expiry_date);   // rfc3339 str | epoch-ms
    if (Number.isFinite(expMs) && expMs <= Date.now() + 60000) return null;
    return tok;
  };
  for (const file of [process.env.AGY_TOKEN_FILE?.trim(), join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), join(os.homedir(), '.gemini', 'oauth_creds.json')].filter(Boolean)) {
    const tok = cached(file);
    if (tok) return tok;
  }
  if (agyMinted && agyMinted.expMs > Date.now() + 60000) return agyMinted.token;
  let refresh = discoverAgyRefreshToken();
  if (!refresh) {
    const kr = readKeyringAgyCreds();
    if (kr?.accessToken && (!kr.expMs || kr.expMs > Date.now() + 60000)) {
      agyMinted = { token: kr.accessToken, expMs: kr.expMs || (Date.now() + 300000) };
      return agyMinted.token;
    }
    refresh = kr?.refreshToken || null;
  }
  if (!refresh) return null;

  for (const client of agyOAuthClients()) {
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', refresh_token: refresh,
          client_id: client.clientId,
          client_secret: client.clientSecret
        }).toString(),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) continue;
      const j = await res.json();
      if (typeof j?.access_token !== 'string' || !j.access_token) continue;
      agyMinted = { token: j.access_token, expMs: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
      return agyMinted.token;
    } catch { /* next */ }
  }
  return null;
}

// The User-Agent agy itself sends (AGY_USER_AGENT overrides). The quota
// backend only returns the "Gemini 4 Argon" group to a recent CLI version, so
// fall back to one that works when agy isn't installed here.
let agyUA = null;
function agyUserAgent() {
  const env = process.env.AGY_USER_AGENT?.trim();
  if (env) return env;
  if (agyUA) return agyUA;
  let ver = null;
  try {
    const r = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    ver = (r.stdout || '').match(/\d+\.\d+\.\d+/)?.[0] || null;
  } catch { /* agy not installed */ }
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  agyUA = `antigravity/cli/${ver || '1.6.7'} (aidev_client; os_type=${process.platform}; arch=${arch})`;
  return agyUA;
}

/** Parse the text `agy usage` prints — one tab-separated row per window:
 *  `<group>\t<title>\t<remaining%|disabled>\t<reset ISO>`. Mirror of
 *  parseAgyUsageText() in server/src/core/usage-probe.ts — keep in sync. */
function parseAgyUsageText(text) {
  const windows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3 || !cols[0] || !/limit remaining/i.test(cols[1])) continue;
    const [group, title, value, reset] = cols;
    const label = /week/i.test(title) ? '7d' : /five|5/i.test(title) ? '5h' : title.slice(0, 12);
    const m = value.match(/^(\d+(?:\.\d+)?)\s*%$/);
    const win = { label, usedPct: 100, group, title };
    if (m) {
      const remaining = Math.max(0, Math.min(100, Number(m[1])));
      win.usedPct = Math.round((100 - remaining) * 100) / 100;
      win.remainingPct = remaining;
    } else if (/disabled/i.test(value)) {
      win.disabledNote = 'Disabled — this limit does not currently apply.';
    } else {
      continue;
    }
    if (reset && Number.isFinite(Date.parse(reset))) win.resetsAt = reset;
    windows.push(win);
  }
  return windows;
}

/** `agy usage` stdout, or null when agy is missing, errors, or times out. */
function runAgyUsage(timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child;
    try { child = spawn('agy', ['usage'], { stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return resolve(null); }
    const timer = setTimeout(() => { if (!settled) { settled = true; child.kill('SIGTERM'); resolve(null); } }, timeoutMs);
    child.stdout?.on('data', d => { if (!settled) out += d.toString(); });
    child.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(null); } });
    child.on('close', (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code === 0 ? out : null); } });
  });
}

async function probeAgyUsage() {
  // Prefer the CLI's own view — it is what the backend enforces (agy >= 1.6.x:
  // the raw RPC below can return per-model "All Models" buckets that read 100%
  // remaining while the account refuses work). Same order as probeAgy() in
  // server/src/core/usage-probe.ts.
  const cliOut = await runAgyUsage();
  if (cliOut) {
    const cliWindows = parseAgyUsageText(cliOut);
    if (cliWindows.length) return cliWindows;
  }
  // Antigravity has NO local quota file. Its quota lives behind the Code Assist
  // RPC cloudcode-pa/v1internal:retrieveUserQuotaSummary and the CLI renders it
  // as "% remaining" — so we INVERT to used = 100 - remaining.
  const token = await agyAccessToken();
  if (!token) return null;
  const num = (...vs) => { for (const v of vs) { if (v == null) continue; const n = +v; if (Number.isFinite(n)) return n; } return null; };
  const dur = (v) => { if (v == null) return null; if (typeof v === 'number') return Number.isFinite(v) ? v : null; const m = String(v).match(/^(\d+(?:\.\d+)?)s?$/); return m ? +m[1] : null; };
  const agyLabel = (b, g) => {
    const winStr = String(b?.window ?? g?.window ?? '').toLowerCase().trim();   // Antigravity: "weekly"/"5h"
    if (winStr === 'weekly' || winStr === '7d') return '7d';
    if (winStr === '5h' || winStr === 'five_hour' || winStr === 'fivehour') return '5h';
    const mins = num(b?.windowMinutes, b?.minutesPerBucket, g?.windowMinutes, g?.minutesPerBucket);
    const secs = num(b?.windowSeconds, b?.windowDurationSeconds, dur(b?.movingWindowSize ?? b?.slidingWindow ?? b?.window), dur(g?.movingWindowSize ?? g?.slidingWindow), g?.windowSeconds);
    const m = mins ?? (secs != null ? secs / 60 : null);
    if (m != null && m > 0) return m === 10080 ? '7d' : m === 300 ? '5h' : (m >= 1440 ? `${Math.round(m / 1440)}d` : `${Math.round(m / 60)}h`);
    const name = String(b?.displayName || b?.bucketName || b?.quotaId || b?.name || g?.displayName || g?.quotaId || '').trim();
    return name ? name.slice(0, 12) : 'quota';
  };
  const groupInfo = (g) => {
    const name = String(g?.groupName || g?.groupDescription || g?.displayName || g?.tierDisplayName || g?.quotaId || '').trim() || null;
    const raw = g?.modelDisplayNames || g?.models || g?.modelNames || g?.modelIds || g?.allowedModels || [];
    const models = (Array.isArray(raw) ? raw : [])
      .map((m) => typeof m === 'string' ? m : String(m?.displayName || m?.modelDisplayName || m?.name || m?.modelId || '').trim())
      .filter((s) => s.length > 0);
    // Antigravity names members inline in the group description, not a field.
    if (!models.length && typeof g?.description === 'string') {
      const mm = g.description.match(/Models within this group:\s*(.+)$/i);
      if (mm) models.push(...mm[1].split(',').map((s) => s.trim()).filter(Boolean));
    }
    // Prose instead of a model list (the "Gemini 4 Argon" group) → a note.
    const desc = typeof g?.description === 'string' ? g.description.trim() : '';
    const note = desc && !/Models within this group:/i.test(desc) ? desc : null;
    return { name, models, note };
  };
  // The RPC 403s without an Antigravity User-Agent, and only the `daily-` host
  // given agy's real UA (`antigravity/cli/<recent version> (…)`) returns every
  // `agy /usage` group, incl. the separately metered "Gemini 4 Argon". Ask
  // `daily-` first; the plain host only fills in groups it didn't report.
  // Same logic as agyUserAgent()/AGY_QUOTA_HOSTS in server/src/core/usage-probe.ts.
  const hosts = ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'];
  const ua = agyUserAgent();
  const windows = [];
  const seen = new Set();
  for (const host of hosts) {
   try {
    const res = await fetch(`https://${host}/v1internal:retrieveUserQuotaSummary`, {
      method: 'POST', body: '{}',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': ua },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) continue;
    const raw = await res.json();
    const arr = (v, s) => Array.isArray(v) ? v : (s != null ? [s] : []);
    const pairs = [];
    for (const g of arr(raw?.quotaSummaryGroups || raw?.groups, raw?.quotaSummaryGroup))
      for (const b of arr(g?.quotaSummaryBuckets || g?.buckets, g?.quotaSummaryBucket)) pairs.push([b, g]);
    for (const b of arr(raw?.quotaSummaryBuckets || raw?.buckets, null)) pairs.push([b, raw, true]);
    for (const [b, g, flat] of pairs) {
      const frac = num(b?.remainingFraction, b?.bucketInfo?.remainingFraction, b?.quotaInfo?.remainingFraction);
      const rawPct = num(b?.remaining, b?.remainingPercent, b?.percentRemaining, b?.bucketInfo?.remaining, b?.quotaInfo?.remaining);
      const remaining = frac != null ? clampPct(frac * 100) : (rawPct != null ? clampPct(rawPct) : null);
      const disabled = b?.disabled === true || b?.enabled === false || b?.isEnabled === false;
      const disabledNote = disabled ? String(b?.disabledReason || b?.disabledMessage || b?.message || b?.description || 'Disabled — this limit does not currently apply.') : null;
      if (remaining == null && !disabledNote) continue;
      const resetsAt = b?.resetTime || b?.resetsAt || b?.bucketInfo?.resetTime || g?.resetTime || null;
      const { name, models, note } = groupInfo(g);
      const title = String(b?.displayName || '').trim();
      const label = agyLabel(b, g);
      // First host to report a group+window wins (see usage-probe mergeAgyWindows).
      const key = `${name ?? ''}\u0000${label}\u0000${title}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      windows.push({
        label,
        usedPct: remaining != null ? clampPct(100 - remaining) : 100,
        ...(resetsAt ? { resetsAt } : {}),
        // A disabled bucket may still report 100% remaining — show the note, not a bar.
        // remainingPct keeps 2 decimals — the agy UI prints "97.58%".
        ...(remaining != null && !disabled ? { remainingPct: frac != null ? Math.round(Math.max(0, Math.min(1, frac)) * 10000) / 100 : remaining } : {}),
        ...(disabledNote ? { disabledNote } : {}),
        ...(name ? { group: name } : {}),
        ...(models.length ? { groupModels: models } : {}),
        ...(note && !flat ? { groupNote: note } : {}),
        ...(title ? { title } : {})
      });
    }
   } catch { /* network/timeout → try the next host */ }
  }
  return windows.length ? windows : null;
}

function agyWindowMatchesModel(modelOrAgentId, w) {
  if (!w?.group) return true;
  const target = (modelOrAgentId || '').toLowerCase();
  const group = (w.group || '').toLowerCase();
  const title = (w.title || '').toLowerCase();
  const note = (w.groupNote || '').toLowerCase();
  const groupModels = Array.isArray(w.groupModels) ? w.groupModels.map(gm => String(gm).toLowerCase()) : [];

  const isArgonModel = target.includes('argon');
  const isArgonWindow = group.includes('argon') || title.includes('argon') || note.includes('argon');
  if (isArgonWindow) return isArgonModel;
  if (isArgonModel) return groupModels.some(gm => gm.includes('argon'));

  const isNeonWindow = group.includes('neon') || title.includes('neon');
  if (isNeonWindow) return target.includes('neon');
  const isCarbonWindow = group.includes('carbon') || title.includes('carbon');
  if (isCarbonWindow) return target.includes('carbon');
  const isHydrogenWindow = group.includes('hydrogen') || title.includes('hydrogen');
  if (isHydrogenWindow) return target.includes('hydrogen');
  const isHeliumWindow = group.includes('helium') || title.includes('helium');
  if (isHeliumWindow) return target.includes('helium');

  if (target.includes('gemini') || target.includes('neon') || target.includes('carbon') || target.includes('hydrogen') || target.includes('helium') || target.includes('flash')) return group.includes('gemini');
  if (target.includes('claude') || target.includes('opus') || target.includes('sonnet') || target.includes('haiku')) return group.includes('claude');
  if (target.includes('gpt')) return group.includes('gpt');

  if (groupModels.length > 0) {
    for (const gm of groupModels) {
      const words = gm.split(/\s+/).filter(Boolean);
      if (words.length > 0 && words.every(word => target.includes(word))) return true;
    }
  }

  return group.includes(target) || target.includes(group);
}

async function refreshUsage() {
  const byExec = {};
  for (const b of Object.values(AGENT)) (byExec[b.exec] ||= []).push(b.id);
  const next = {};
  for (const [exec, ids] of Object.entries(byExec)) {
    let windows = null;
    try { windows = exec === 'claude' ? await probeClaudeUsage() : exec === 'codex' ? probeCodexUsage() : exec === 'agy' ? await probeAgyUsage() : null; }
    catch { /* fail-soft */ }
    if (!windows) continue;
    const now = new Date().toISOString();
    if (!Array.isArray(windows)) {
      // Explicit "rate limits unavailable" state (codex without quota headers).
      if (typeof windows.unavailable === 'string') for (const id of ids) next[id] = { exec, windows: [], unavailable: windows.unavailable, at: now };
      continue;
    }
    for (const id of ids) {
      const b = AGENT[id];
      const model = b?.model ? `${b.model} ${id}` : id;
      const agentWindows = exec === 'agy'
        ? windows.filter(w => agyWindowMatchesModel(model, w))
        : windows;
      next[id] = {
        exec,
        windows: agentWindows.length || windows.every(w => !!w?.group) ? agentWindows : windows,
        at: now
      };
    }
  }
  // Keep the last good snapshot if this round failed entirely (transient net).
  if (Object.keys(next).length || !Object.keys(USAGE).length) USAGE = next;
}

// ── Minimal MCP client over the streamable-HTTP transport ────────────────────
async function rpc(method, params) {
  const headers = {
    'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
    ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
  };
  const res = await fetch(`${URL_BASE}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const sid = res.headers.get('mcp-session-id'); if (sid) sessionId = sid;
  const text = await res.text();
  if (method === 'notifications/initialized') return null;
  const line = text.split('\n').find(l => l.startsWith('data:')) || text;
  const payload = JSON.parse(line.replace(/^data:\s*/, ''));
  if (payload.error) throw new Error(`${method}: ${JSON.stringify(payload.error)}`);
  return payload.result;
}
async function tool(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const t = r?.content?.[0]?.text; if (t == null) return r;
  try { return JSON.parse(t); } catch { return t; }
}
async function connect() {
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: `remote-agent:${AGENT_NAME}`, version: '1.0' } });
  await rpc('notifications/initialized');
}

// ── Task execution ───────────────────────────────────────────────────────────
function buildPrompt(task, artDir, inputInfo) {
  const ctx = task.context || {};
  const persona = ctx.personaPrompt;   // the persona's full .md (stamped by the dispatcher)
  const role = ctx.persona || ctx.role || 'agent';
  const CONVENTIONS = conventionsFor(task);
  const lines = persona
    ? [...(CONVENTIONS ? [CONVENTIONS, ``, `---`, ``] : []), persona, ``, `---`, ``, `You have been assigned the following task. Work autonomously and produce your final deliverable as plain text (markdown allowed).`, ``,
       `# Task: ${task.title}`, ``, task.description, ``]
    : [...(CONVENTIONS ? [CONVENTIONS, ``, `---`, ``] : []), `You are the "${role}" agent (agent: ${ctx.agent}) in a multi-agent company. Work autonomously and produce your final deliverable as plain-text output.`,
       ``, `# Task: ${task.title}`, ``, task.description, ``];
  // Surface user-supplied context, minus the persona + dispatcher bookkeeping (avoid noise/dupes).
  // inputFiles is rendered as its own section with local paths (below).
  const shown = { ...ctx };
  // The delivery checklist (stamped by the dispatcher) is rendered as its own section.
  if (typeof ctx.deliveryPrompt === 'string' && ctx.deliveryPrompt.trim()) lines.push(ctx.deliveryPrompt.trim(), '');
  for (const k of ['personaPrompt', 'agentAuto', 'remoteWaitSince', 'dispatched', 'attempts', 'personaName', 'ranPersona', 'ranDivision', 'ranAgent', 'isRoster', 'inputFiles', 'delivery', 'deliveryPrompt']) delete shown[k];
  if (Object.keys(shown).length) lines.push('# Context', '```json', JSON.stringify(shown, null, 2), '```', '');
  if (inputInfo && inputInfo.files.length) {
    const maxListed = 50;
    const listed = inputInfo.files.slice(0, maxListed).map(f => `- ${join(inputInfo.dir, f)}`);
    if (inputInfo.files.length > maxListed) {
      listed.push(`- ... and ${inputInfo.files.length - maxListed} more files in directory: ${inputInfo.dir} (see inputs directory for complete list)`);
    }
    lines.push('# Attached input files',
      `The requester attached these files for you to read (downloaded to your machine, ${inputInfo.files.length} files total in ${inputInfo.dir}):`,
      ...listed, '');
  }
  lines.push(
    `If you generate any files (reports, media, data), save them to the directory: ${artDir} (also in $COWORK_ARTIFACTS_DIR) — they are uploaded to the dashboard as downloadable artifacts when the task completes.`,
    `Put the FINAL deliverable files the user asked for in its outputs/ subfolder: ${join(artDir, 'outputs')} (also $COWORK_OUTPUTS_DIR) — the dashboard lists them as OUTPUTS, apart from working files (notes, logs, scripts) that stay in the artifacts folder.`,
    'Your final stdout becomes the task result shown on the dashboard.');
  const prompt = lines.join('\n');
  const MAX_PROMPT_CHARS = 100_000;
  if (prompt.length > MAX_PROMPT_CHARS) {
    return prompt.slice(0, MAX_PROMPT_CHARS - 1000) + '\n\n[... Remaining prompt truncated to stay within system command-line argument limits ...]\n';
  }
  return prompt;
}
function ensureDshPatch() {
  try {
    const pluginPath = join(HERE, 'dsh', 'dsh-progress-plugin.mjs');
    if (!existsSync(pluginPath)) return null;
    const patchPath = join(HERE, 'dsh', 'dsh-progress-patch.yml');
    const expected = `# Cowork dsh live progress and context compaction plugin overlay\n- insert:\n    - id: dsh-cowork-progress\n      name: '${pluginPath}'\n`;
    let current = '';
    try { current = readFileSync(patchPath, 'utf8'); } catch {}
    if (current !== expected) {
      writeFileSync(patchPath, expected, 'utf8');
    }
    return patchPath;
  } catch {
    return null;
  }
}

// Thinking level precedence: task context.thinking → agent default → medium.
const THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const askedThinking = (agent, ctx) => [ctx?.thinking, agent.thinking].find(l => THINKING_LEVELS.includes(l));
// agy's catalog slugs end in low|medium|high (see `agy models`); exceptions mirror
// server/src/core/thinking.ts agyModelSlug: gpt-oss-* ships only -medium, the
// gemini-pro-orchestrator / gemini-pro-orchestrator-* models have no level suffix,
// and gemini-4-neon/hydrogen and gemini-helium also offer -xhigh.
const agySlug = (model, level) => {
  if (!model) return '';
  if (/^gemini-pro-orchestrator(-|$)/.test(model)) return model;
  if (/^gpt-oss-/.test(model)) return `${model}-medium`;
  if (level === 'xhigh' || level === 'max') return `${model}-${/^gemini-(4-(neon|hydrogen)|helium)$/.test(model) ? 'xhigh' : 'high'}`;
  return `${model}-${level}`;
};

function runModel(agent, prompt, artDir, ctx, onOutput = () => {}) {
  // Hermes fronts a local model whose own config decides reasoning, so it only gets a flag when a level was asked for.
  const asked = askedThinking(agent, ctx);
  const thinking = asked || 'medium';
  const dshPatch = agent.exec === 'dsh' ? ensureDshPatch() : null;
  const argv = agent.exec === 'claude' ? ['claude', '-p', prompt, ...(agent.model ? ['--model', agent.model] : []), '--effort', thinking, '--dangerously-skip-permissions']
    : agent.exec === 'hermes' ? ['hermes', 'chat', ...(agent.model ? ['-m', agent.model] : []), ...(asked ? ['--reasoning', thinking === 'xhigh' || thinking === 'max' ? 'high' : thinking] : []), '-Q', '--yolo', '--accept-hooks', '-q', prompt]
    : agent.exec === 'agy' ? ['agy', '-p', prompt, ...(agent.model ? ['--model', agySlug(agent.model, thinking)] : []), '--dangerously-skip-permissions']
    : agent.exec === 'codex' ? ['codex', 'exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', ...(agent.profile ? ['--profile', agent.profile] : []), ...(agent.model ? ['-m', agent.model] : []), '-c', `model_reasoning_effort="${thinking === 'max' ? 'xhigh' : thinking}"`, prompt]
    : agent.exec === 'ollama' ? (agent.model ? ['ollama', 'run', agent.model, prompt] : null)
    // dsh (DeepSeek Harness) headless profile: answer one task, print it, exit.
    // Talks to a local OpenAI-compatible endpoint via the provider in
    // $DSH_HOME/settings.yaml; DSH_HOME + the provider apiKeyEnv are pinned so the
    // agent is self-contained regardless of spawn cwd. The real SGLANG_API_KEY is
    // inherited from the env when the engine enforces --api-key; 'dummy' is only a fallback.
    : agent.exec === 'dsh' ? ['env', `DSH_HOME=${process.env.HOME}/.dsh`, ...(process.env.SGLANG_API_KEY ? [] : ['SGLANG_API_KEY=dummy']), 'DSH_PERMISSION_MODE=danger-full-access', 'dsh', '--profile', 'headless', ...(dshPatch ? ['--patch', dshPatch] : []), prompt]
    : null;
  if (!argv) return Promise.resolve({ ok: false, text: `unknown/misconfigured exec ${agent.exec}` });
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, COWORK_ARTIFACTS_DIR: artDir, COWORK_OUTPUTS_DIR: join(artDir, 'outputs') } });
    let out = '', err = '';
    let stallTimer = null;
    const timer = setTimeout(() => { clearTimeout(stallTimer); child.kill('SIGTERM'); resolve({ ok: false, text: `TIMEOUT\n${out}\n${err}` }); }, TASK_TIMEOUT_MS);
    // Reconnect-stall watchdog (mirrors server/src/core/reconnect-stall.ts): codex
    // printed "ERROR: Reconnecting... 2/5" and then hung silently until the 50-min
    // TIMEOUT. Silence after a reconnect line = hung retry → end the run early.
    const watch = (s) => {
      const lines = String(s).split(/\r?\n/).filter(l => l.trim());
      if (!lines.length) return;
      clearTimeout(stallTimer); stallTimer = null;
      const last = lines[lines.length - 1];
      if (RECONNECT_STALL_MS <= 0 || !RECONNECT_LINE_RE.test(last)) return;
      stallTimer = setTimeout(() => {
        clearTimeout(timer); child.kill('SIGTERM');
        resolve({ ok: false, text: `STALLED: no output for ${Math.round(RECONNECT_STALL_MS / 1000)}s after "${last.trim()}" — the agent's model connection hung mid-retry\n${out}\n${err}` });
      }, RECONNECT_STALL_MS);
    };
    // Every chunk also goes to onOutput (the live progress relay): codex exec prints
    // its activity only on stderr and its answer on stdout at exit, so without this
    // the dashboard saw nothing until the run ended.
    child.stdout.on('data', d => { out += d; onOutput(d); watch(d); }); child.stderr.on('data', d => { err += d; onOutput(d); watch(stripAnsi(String(d))); });
    child.on('error', e => { clearTimeout(timer); clearTimeout(stallTimer); resolve({ ok: false, text: `SPAWN ERROR: ${e.message}` }); });
    child.on('close', code => {
      clearTimeout(timer); clearTimeout(stallTimer);
      const clean = stripAnsi(out).trim();
      resolve({ ok: code === 0 && !!clean, text: clean || stripAnsi(err).trim() || `exit ${code}` });
    });
  });
}
// Upload every file the model dropped in artDir to the server's per-task
// artifacts dir (raw binary POST), so the web UI can serve them for download.
// route 'outputs' pushes artDir/outputs/ (the final deliverables) instead.
async function uploadArtifacts(taskId, artDir, route = 'artifacts') {
  let files = [];
  try { files = readdirSync(artDir).filter(f => { try { return statSync(join(artDir, f)).isFile(); } catch { return false; } }); }
  catch { return 0; }
  let n = 0;
  for (const f of files) {
    try {
      const res = await fetch(`${URL_BASE}/api/${route}/${encodeURIComponent(taskId)}/${encodeURIComponent(f)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) },
        body: readFileSync(join(artDir, f))
      });
      if (res.ok) { n++; } else { console.error(`[${AGENT_NAME}] artifact ${f} upload → HTTP ${res.status}`); }
    } catch (e) { console.error(`[${AGENT_NAME}] artifact ${f} upload failed:`, e.message); }
  }
  return n;
}
// Download the task's attached input files (files a person uploaded for the agent
// to read) into a dedicated dir — kept OUT of artDir so they aren't re-uploaded as
// output artifacts. Returns { dir, files } for buildPrompt to point the model at.
async function downloadInputs(taskId) {
  const dir = join(os.tmpdir(), 'cowork-inputs', taskId);
  let names = [];
  try {
    const res = await fetch(`${URL_BASE}/api/inputs/${encodeURIComponent(taskId)}`, {
      headers: { ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) }
    });
    if (res.ok) names = await res.json();
  } catch { return { dir, files: [] }; }
  if (!Array.isArray(names) || !names.length) return { dir, files: [] };
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const f of names) {
    try {
      const r = await fetch(`${URL_BASE}/api/inputs/${encodeURIComponent(taskId)}/${encodeURIComponent(f)}`, {
        headers: { ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) }
      });
      if (!r.ok) { console.error(`[${AGENT_NAME}] input ${f} download → HTTP ${r.status}`); continue; }
      writeFileSync(join(dir, f), Buffer.from(await r.arrayBuffer()));
      files.push(f);
    } catch (e) { console.error(`[${AGENT_NAME}] input ${f} download failed:`, e.message); }
  }
  return { dir, files };
}
async function handle(task, workerId) {
  const agent = AGENT[task.context.agent];
  running.add(task.id);
  const artDir = join(os.tmpdir(), 'cowork-artifacts', task.id);
  const inputDir = join(os.tmpdir(), 'cowork-inputs', task.id);
  mkdirSync(join(artDir, 'outputs'), { recursive: true });
  console.log(`[${AGENT_NAME}] claimed ${task.id} on ${agent.id} — ${task.title}`);
  try {
    await tool('heartbeat', { agent_id: workerId, status: 'working', current_task: task.title });
    const inputInfo = await downloadInputs(task.id);
    if (inputInfo.files.length) console.log(`[${AGENT_NAME}] downloaded ${inputInfo.files.length} input file(s) for ${task.id}`);
    // Live progress: mirror the run's output into the server's artifacts/<id>/progress.log
    // (what GET /api/inbox/:id/progress tails), like the local dispatcher does.
    const relay = createProgressRelay({
      file: join(artDir, 'progress.log'),
      header: `[${new Date().toISOString()}] ▶ ${agent.id} (${agent.exec}:${agent.model || 'default'}) started\n   task: ${task.title}\n\n`,
      upload: async (buf) => {
        const res = await fetch(`${URL_BASE}/api/artifacts/${encodeURIComponent(task.id)}/progress.log`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) },
          body: buf
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
    });
    let ok, text;
    try { ({ ok, text } = await runModel(agent, buildPrompt(task, artDir, inputInfo), artDir, task.context, d => relay.write(d))); }
    finally { await relay.stop(); }
    // Persist the FULL transcript as result.md so it survives as a downloadable
    // artifact — the task result itself is truncated to a summary. (The local
    // dispatcher does the same; without this a long remote answer would be lost.)
    try { writeFileSync(join(artDir, 'result.md'), `# ${task.title}\n\n${text}\n`); } catch { /* ignore */ }
    const uploaded = await uploadArtifacts(task.id, artDir);
    if (uploaded) console.log(`[${AGENT_NAME}] uploaded ${uploaded} artifact(s) for ${task.id}`);
    const outputs = await uploadArtifacts(task.id, join(artDir, 'outputs'), 'outputs');
    if (outputs) console.log(`[${AGENT_NAME}] uploaded ${outputs} output(s) for ${task.id}`);
    const result = ok
      ? (text.length > 2000 ? text.slice(0, 2000) + `\n…(full output in artifacts/${task.id}/result.md)` : text)
      : `FAILED on ${agent.id}: ${text.slice(0, 1000)}`;
    await tool('complete_task', { task_id: task.id, result });
    console.log(`[${AGENT_NAME}] ${ok ? 'completed' : 'FAILED'} ${task.id}`);
  } catch (e) {
    console.error(`[${AGENT_NAME}] error on ${task.id}:`, e.message);
  } finally {
    running.delete(task.id);
    try { rmSync(artDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    try { rmSync(inputDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    await refreshUsage().catch(() => {});
    await tool('heartbeat', {
      agent_id: workerId,
      status: running.size ? 'working' : 'idle',
      ...(Object.keys(USAGE).length ? { usage: USAGE } : {})
    }).catch(() => {});
  }
}

// ── Main loop ────────────────────────────────────────────────────────────────
async function main() {
  await connect();
  const me = await tool('register_agent', {
    platform: PLATFORM, agent_name: AGENT_NAME, capabilities: [...MY_IDS],
    agents: Object.values(AGENT).map(b => ({ id: b.id, location: b.location, exec: b.exec, model: b.model, ...(b.thinking ? { thinking: b.thinking } : {}), host: b.host, env: ENV_FACTS }))
  });
  const workerId = me.id;
  console.log(`[${AGENT_NAME}] registered as ${workerId} → ${URL_BASE}; serving agents: ${[...MY_IDS].join(', ')} (concurrency ${MAX_CONCURRENT})`);

  // Measure quota usage now and on a slow timer; each heartbeat carries the
  // cached snapshot (probing is too heavy to run per-heartbeat).
  await refreshUsage().catch(() => {});
  setInterval(() => refreshUsage().catch(() => {}), USAGE_MS).unref?.();

  for (;;) {
    try {
      await tool('heartbeat', {
        agent_id: workerId, status: running.size ? 'working' : 'idle',
        ...(Object.keys(USAGE).length ? { usage: USAGE } : {})
      });
      if (running.size < MAX_CONCURRENT) {
        const inbox = await tool('list_inbox', { status: 'pending', limit: 50 });
        const mine = (Array.isArray(inbox) ? inbox : []).filter(t => MY_IDS.has(t?.context?.agent) && !running.has(t.id));
        for (const task of mine.reverse()) {
          if (running.size >= MAX_CONCURRENT) break;
          const claimed = await tool('claim_task', { task_id: task.id, agent_id: workerId }).catch(() => null);
          if (claimed && claimed.status === 'in-progress' && claimed.claimedBy === workerId) handle(claimed, workerId);
        }
      }
    } catch (e) {
      console.error(`[${AGENT_NAME}] loop error:`, e.message);
      sessionId = null; try { await connect(); } catch { /* retry next tick */ }
    }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
main().catch(e => { console.error('fatal:', e); process.exit(1); });
