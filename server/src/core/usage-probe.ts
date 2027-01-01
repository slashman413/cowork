import fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import path from 'path';
import type { AgentUsage, AgentUsageWindow, AgentConfig } from '../types.js';
import type { Store } from './store.js';

const execFileAsync = promisify(execFile);

/**
 * Rate-limit usage prober for METERED agent execs, feeding the Connections
 * cards ("how much of this agent's quota is burned, and when does it reset").
 *
 * Strategy per exec — everything is best-effort and fails to `null` (no data →
 * the UI simply doesn't render a meter):
 *
 *   claude — Claude Code's own OAuth credential (~/.claude/.credentials.json)
 *            against the official usage endpoint. Returns per-window percent +
 *            resets_at (5h session, 7d caps when the plan has them).
 *   codex  — Codex CLI writes a `rate_limits` snapshot into every session
 *            rollout jsonl; read the newest one. No network call.
 *   agy    — Antigravity (Google's agentic CLI) prints its quota with
 *            `agy usage` (tab-separated rows: group, window title,
 *            remaining%|disabled, reset time) — since agy >= 1.6.x that is
 *            the enforced view, so the probe asks the CLI first
 *            (probeAgyCli). Fallback: the authenticated Code Assist RPC
 *            `cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
 *            (the CLI's own UI renders it as "%.0f%% remaining"). Bearer token,
 *            in order: AGY_ACCESS_TOKEN env; a cached access token from
 *            AGY_TOKEN_FILE / the antigravity-cli token files / Gemini CLI's
 *            ~/.gemini/oauth_creds.json (expiry checked); the GNOME keyring
 *            (agy >= 1.5.9); or one minted from a discovered refresh token
 *            via the standard Google OAuth refresh grant using the agy /
 *            Gemini-CLI installed-app clients from the env or
 *            ~/.cowork/oauth-clients.env (see agyOAuthClients). NOTE: unlike
 *            claude/codex the quota is reported as REMAINING, so we invert to
 *            used = 100 - remaining.
 *   hermes / ollama / script — self-hosted, no external rate limit BY DESIGN;
 *            deliberately absent so those agents never show a meter.
 *
 * The same claude/codex/agy logic exists in plain-JS form in
 * deploy/remote-agent-client.mjs (zero-dep client, can't import this file);
 * keep the two in sync when changing normalization.
 */

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// Antigravity's quota lives behind Code Assist's `retrieveUserQuotaSummary`.
// What it returns depends on the host AND the User-Agent (checked 2026-10-16):
//   - The RPC 403s unless the UA identifies as Antigravity.
//   - Only the `daily-` host, given agy's real UA shape
//     `antigravity/cli/<version> (…)` with a recent version, returns every
//     group `agy /usage` shows: Gemini Models, Claude and GPT models, and the
//     separately metered "Gemini 4 Argon". agy 1.2.0 (or any other UA shape)
//     gets no Argon group, and the plain host never returns it.
// So we ask `daily-` first with the installed agy's version. The plain host is
// a fallback: merged in after, it only adds groups `daily-` didn't report.
const AGY_QUOTA_HOSTS = ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'];
// Used when `agy --version` can't be read (agy not on PATH here). The backend
// gates model quota groups on a minimum CLI version, so keep this current.
const AGY_FALLBACK_VERSION = '1.6.7';

/** The User-Agent agy itself sends for a given agy version (fallback when
 *  unknown). AGY_USER_AGENT overrides it. Exported for tests. */
export function agyUserAgent(version?: string): string {
  const env = process.env.AGY_USER_AGENT?.trim();
  if (env) return env;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  return `antigravity/cli/${version || AGY_FALLBACK_VERSION} (aidev_client; os_type=${process.platform}; arch=${arch})`;
}

let agyUA: Promise<string> | null = null;
type VersionReader = () => Promise<{ stdout: string }>;
const readAgyVersion: VersionReader = () => execFileAsync('agy', ['--version'], { encoding: 'utf8', timeout: 10000 });
/** agyUserAgent() for the installed agy. `agy --version` runs async, so the
 *  first probe doesn't block the server's event loop for up to 10 s. Only a
 *  successful lookup is memoised: a failed or timed-out one would otherwise pin
 *  the fallback version (and Argon's min-CLI gate) until the server restarts,
 *  so the next probe retries. Concurrent callers share one in-flight lookup.
 *  `read` is injectable for tests. */
export function installedAgyUserAgent(read: VersionReader = readAgyVersion): Promise<string> {
  if (agyUA) return agyUA;
  const p = read()
    .then(({ stdout }) => stdout.match(/\d+\.\d+\.\d+/)?.[0], () => undefined /* agy not installed here */)
    .then(ver => {
      if (!ver && agyUA === p) agyUA = null;
      return agyUserAgent(ver);
    });
  agyUA = p;
  return p;
}

/** Test hook. */
export function _resetAgyUserAgent(): void { agyUA = null; }

/** Clamp + round a percent into 0–100 with one decimal. */
function pct(n: unknown): number | null {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

/**
 * Normalize the Anthropic OAuth usage payload into windows. The payload can
 * carry a given window in TWO places, and which one is populated varies by
 * plan: the structured `limits[]` array ({kind, percent, resets_at, is_active})
 * AND the per-window objects hanging off the payload root ({utilization,
 * resets_at} under five_hour / seven_day / seven_day_opus / …). A plan with
 * weekly caps, for instance, may list only the weekly limit in `limits[]` while
 * the 5h session lives solely at the top-level `five_hour` — so trusting
 * `limits[]` alone (the old behaviour) silently dropped the 5h meter for those
 * accounts. We therefore MERGE both sources, deduping by label with `limits[]`
 * authoritative (it carries is_active/severity), so the 5h AND weekly meters
 * both surface whenever the account exposes them anywhere. The weekly cap is
 * reported under several synonymous kinds (weekly, weekly_all, seven_day) — all
 * collapse to the one `7d` label so the same window never shows twice. Window keys are not
 * hard-coded — ANY `*_hour`/`seven_day*` style key with a utilization is picked
 * up, because the payload keeps growing variants (seven_day_opus,
 * seven_day_oauth_apps, …). Also appends the extra-usage credit spend (monthly
 * overflow credits) as a `credits` window when enabled. Windows are ordered
 * 5h → 7d → other weekly variants → the rest, credits last. Capped at 8 windows
 * — the heartbeat schema's limit. Exported for tests.
 */
/** True for payload-root keys that name a real rate-limit window (five_hour,
 *  any *_hour, seven_day, seven_day_*). The usage payload ALSO carries a rotating
 *  set of internal/experimental A/B buckets under codename keys (nimbus_quill,
 *  tangelo, cinder_cove, iguana_necktie, omelette_promotional, …) that sometimes
 *  expose a `utilization` — those are NOT user-facing quotas and must never
 *  become meter rows, so the top-level fallback is gated on this. */
function isWindowKey(key: string): boolean {
  return /_hour$/.test(key) || key === 'seven_day' || key.startsWith('seven_day_');
}

export function normalizeClaudeUsage(raw: any): AgentUsageWindow[] {
  const label = (kind: string) =>
    kind === 'session' || kind === 'five_hour' ? '5h'
      : kind === 'weekly' || kind === 'weekly_all' || kind === 'seven_day' || kind === 'seven_day_weekly_all' ? '7d'
      : kind.replace(/^seven_day_/, '7d-');
  const byLabel = new Map<string, AgentUsageWindow>();  // first writer wins → limits[] authoritative
  const add = (lbl: string, p: number | null, resetsAt: unknown) => {
    if (p == null || byLabel.has(lbl)) return;
    byLabel.set(lbl, { label: lbl, usedPct: p, resetsAt: (resetsAt as string) || undefined });
  };
  if (Array.isArray(raw?.limits)) {
    for (const l of raw.limits) {
      if (l?.is_active === false) continue;
      add(label(String(l.kind || l.group || '?')), pct(l?.percent), l?.resets_at);
    }
  }
  if (raw && typeof raw === 'object') {
    for (const [key, w] of Object.entries<any>(raw)) {
      if (key === 'limits' || key === 'extra_usage' || key === 'spend') continue;  // handled elsewhere
      if (!isWindowKey(key)) continue;  // ignore Anthropic's internal A/B buckets (nimbus_quill, tangelo, …)
      add(label(key), pct(w?.utilization), w?.resets_at);
    }
  }
  const rank = (l: string) => (l === '5h' ? 0 : l === '7d' ? 1 : l.startsWith('7d-') ? 2 : 3);
  const windows = [...byLabel.values()].sort((a, b) => rank(a.label) - rank(b.label));
  const extra = raw?.extra_usage;
  const extraPct = pct(extra?.utilization);
  if (extra?.is_enabled && extraPct != null) {
    windows.push({ label: 'credits', usedPct: extraPct, resetsAt: extra.resets_at || undefined });
  }
  return windows.slice(0, 8);
}

/** Read Claude Code's OAuth token from the standard credentials file. */
function claudeToken(): string | null {
  try {
    const cred = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
    return cred?.claudeAiOauth?.accessToken || null;
  } catch { return null; }
}

async function probeClaude(): Promise<AgentUsageWindow[] | null> {
  const token = claudeToken();
  if (!token) return null;
  try {
    const res = await fetch(CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return null;
    const windows = normalizeClaudeUsage(await res.json());
    return windows.length ? windows : null;
  } catch { return null; }
}

/**
 * Normalize one Codex `rate_limits` snapshot ({primary, secondary} with
 * used_percent / window_minutes / resets_in_seconds or resets_at) into windows.
 * `atMs` is when the snapshot was recorded (resets_in_seconds is relative to it;
 * resets_at is an absolute Unix epoch in seconds/ms or ISO string). Exported for tests.
 */
export function normalizeCodexRateLimits(rl: any, atMs: number): AgentUsageWindow[] {
  const windows: AgentUsageWindow[] = [];
  for (const key of ['primary', 'secondary']) {
    const w = rl?.[key];
    const p = pct(w?.used_percent);
    if (p == null) continue;
    const mins = Number(w.window_minutes);
    const label = mins === 10080 ? '7d' : mins === 300 ? '5h'
      : Number.isFinite(mins) && mins > 0 ? (mins >= 1440 ? `${Math.round(mins / 1440)}d` : `${Math.round(mins / 60)}h`)
      : key;
    const resetSec = w.resets_in_seconds != null ? Number(w.resets_in_seconds) : NaN;
    let resetsAt: string | undefined;
    if (Number.isFinite(resetSec)) {
      resetsAt = new Date(atMs + resetSec * 1000).toISOString();
    } else if (w.resets_at != null) {
      const rawAt = w.resets_at;
      const num = typeof rawAt === 'number' || typeof rawAt === 'string' && /^\d+(?:\.\d+)?$/.test(rawAt.trim()) ? Number(rawAt) : NaN;
      const ms = Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : (typeof rawAt === 'string' ? Date.parse(rawAt) : NaN);
      if (Number.isFinite(ms)) resetsAt = new Date(ms).toISOString();
    }
    windows.push({ label, usedPct: p, resetsAt });
  }
  return windows;
}

/**
 * Locate a Codex `rate_limits` snapshot anywhere within a parsed rollout event.
 * Codex's rollout schema has drifted across CLI versions — the snapshot has
 * lived at `payload.rate_limits`, at the event top level, and nested under
 * `payload.msg` (the older `Event { id, msg }` wrapper). Rather than hard-code
 * one path (and silently show no meter when it changes) we search for the first
 * `rate_limits`-keyed object that actually carries a primary/secondary window.
 * Depth-capped so a pathological line can't blow the stack. Exported for tests.
 */
export function findRateLimitsSnapshot(obj: any, depth = 0): any {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  const rl = obj.rate_limits;
  if (rl && typeof rl === 'object' && (rl.primary || rl.secondary)) return rl;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findRateLimitsSnapshot(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Newest-first list of Codex session rollout files (sessions/YYYY/MM/DD/*.jsonl). */
function codexSessionFiles(root = path.join(os.homedir(), '.codex', 'sessions')): string[] {
  const out: { file: string; mtime: number }[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { out.push({ file: p, mtime: fs.statSync(p).mtimeMs }); } catch { /* raced away */ }
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime).map(o => o.file);
}

/** Last rate_limits snapshot from the newest Codex session logs (checks a few
 *  recent files in case the newest session hasn't emitted a token_count yet). */
function probeCodex(): AgentUsageWindow[] | null {
  for (const file of codexSessionFiles().slice(0, 5)) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"')) continue;
        const ev = JSON.parse(lines[i]);
        const rl = findRateLimitsSnapshot(ev);
        if (!rl) continue;
        const atMs = ev.timestamp ? new Date(ev.timestamp).getTime() : fs.statSync(file).mtimeMs;
        const windows = normalizeCodexRateLimits(rl, atMs);
        if (windows.length) return windows;
      }
    } catch { /* unreadable file → try the next one */ }
  }
  return null;
}

/** First finite number among the candidates, else null. */
function firstNum(...vals: unknown[]): number | null {
  for (const v of vals) {
    if (v == null) continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** Short label for an Antigravity quota bucket — prefer a window duration,
 *  else a compact slug of the bucket's display name / id, else 'quota'. The
 *  duration is reported under several proto names across CLI versions
 *  (windowMinutes, minutesPerBucket, movingWindowSize/slidingWindow as a
 *  duration string like "604800s", or an explicit *Seconds field). */
function agyLabel(bucket: any, group: any): string {
  // Antigravity reports the window as a plain string ("weekly" / "5h") rather
  // than a duration; that field is authoritative when present.
  const winStr = String(bucket?.window ?? group?.window ?? '').toLowerCase().trim();
  if (winStr === 'weekly' || winStr === '7d') return '7d';
  if (winStr === '5h' || winStr === 'five_hour' || winStr === 'fivehour') return '5h';
  const mins = firstNum(
    bucket?.windowMinutes, bucket?.minutesPerBucket,
    group?.windowMinutes, group?.minutesPerBucket
  );
  const secs = firstNum(
    bucket?.windowSeconds, bucket?.windowDurationSeconds,
    durationToSeconds(bucket?.movingWindowSize ?? bucket?.slidingWindow ?? bucket?.window),
    durationToSeconds(group?.movingWindowSize ?? group?.slidingWindow),
    group?.windowSeconds
  );
  const m = mins ?? (secs != null ? secs / 60 : null);
  if (m != null && m > 0) {
    if (m === 10080) return '7d';
    if (m === 300) return '5h';
    return m >= 1440 ? `${Math.round(m / 1440)}d` : `${Math.round(m / 60)}h`;
  }
  const name = String(bucket?.displayName || bucket?.bucketName || bucket?.quotaId || bucket?.name
    || group?.displayName || group?.quotaId || '').trim();
  return name ? name.slice(0, 12) : 'quota';
}

/** Google protobuf durations serialize to JSON as a "<seconds>s" string (or a
 *  bare number of seconds). Parse either into seconds, else null. */
function durationToSeconds(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = String(v).match(/^(\d+(?:\.\d+)?)s?$/);
  return m ? Number(m[1]) : null;
}

/** Group display name + member model names for the "Models within this group"
 *  line. Antigravity names the group under groupName/groupDescription/
 *  displayName and lists its models under one of a few repeated fields, each
 *  entry either a bare string or an object with a display name. */
function agyGroupInfo(group: any): { name?: string; models: string[]; note?: string } {
  const name = String(
    group?.groupName || group?.groupDescription || group?.displayName
    || group?.tierDisplayName || group?.quotaId || ''
  ).trim() || undefined;
  const rawModels =
    group?.modelDisplayNames || group?.models || group?.modelNames
    || group?.modelIds || group?.allowedModels || [];
  const models = (Array.isArray(rawModels) ? rawModels : [])
    .map((m: any) => typeof m === 'string'
      ? m
      : String(m?.displayName || m?.modelDisplayName || m?.name || m?.modelId || '').trim())
    .filter((s: string) => s.length > 0);
  // Antigravity doesn't expose a structured model list — the members are named
  // inline in the group description ("Models within this group: A, B").
  if (!models.length && typeof group?.description === 'string') {
    const m = group.description.match(/Models within this group:\s*(.+)$/i);
    if (m) models.push(...m[1].split(',').map((s: string) => s.trim()).filter(Boolean));
  }
  // Some groups carry prose instead of a model list ("Gemini 4 Argon": "For
  // paid Pro plans, Argon quota is separate…") — keep it as a note.
  const desc = typeof group?.description === 'string' ? group.description.trim() : '';
  const note = desc && !/Models within this group:/i.test(desc) ? desc : undefined;
  return { name, models, note };
}

/**
 * Normalize an Antigravity `retrieveUserQuotaSummary` response into windows.
 * Antigravity's schema nests `QuotaSummaryBucket`s under one or more
 * `QuotaSummaryGroup`s (grouped by model family); we also accept a flat
 * `buckets[]`. Each bucket reports how much of the window is LEFT — most often
 * as `remainingFraction` (0–1), sometimes as an already-scaled percent
 * (`remaining`/`remainingPercent`/`percentRemaining`, 0–100). We keep BOTH the
 * remaining percent (what the Antigravity UI shows: "74% remaining") and the
 * inverted `usedPct = 100 - remaining` (so the shared meter colouring keeps
 * working). A bucket with no remaining value is kept only if it is explicitly
 * disabled (weekly cap hit → 5-hour window stops applying), carrying a
 * `disabledNote` instead of a bar. Each window is tagged with its group name +
 * member models so the UI can render the grouped Antigravity layout.
 * Best-effort and tolerant of field-name variants. Exported for tests.
 */
export function normalizeAgyQuota(raw: any): AgentUsageWindow[] {
  const asArray = (v: any, single: any) =>
    Array.isArray(v) ? v : (single != null ? [single] : []);
  const groups = asArray(
    raw?.quotaSummaryGroups || raw?.groups,
    raw?.quotaSummaryGroup
  );
  const pairs: { b: any; g: any; flat?: boolean }[] = [];
  for (const g of groups) {
    for (const b of asArray(g?.quotaSummaryBuckets || g?.buckets, g?.quotaSummaryBucket)) {
      pairs.push({ b, g });
    }
  }
  for (const b of asArray(raw?.quotaSummaryBuckets || raw?.buckets, null)) {
    pairs.push({ b, g: raw, flat: true });
  }
  const windows: AgentUsageWindow[] = [];
  for (const { b, g, flat } of pairs) {
    // A fraction (0–1) and an already-scaled percent (0–100) are reported under
    // different names; scale the fraction, trust the percent as-is.
    const frac = firstNum(b?.remainingFraction, b?.bucketInfo?.remainingFraction, b?.quotaInfo?.remainingFraction);
    const rawPct = firstNum(
      b?.remaining, b?.remainingPercent, b?.percentRemaining,
      b?.bucketInfo?.remaining, b?.quotaInfo?.remaining
    );
    const remaining = frac != null ? pct(frac * 100) : (rawPct != null ? pct(rawPct) : null);

    const disabled = b?.disabled === true || b?.enabled === false || b?.isEnabled === false;
    const disabledNote = disabled
      ? String(b?.disabledReason || b?.disabledMessage || b?.message || b?.description
          || 'Disabled — this limit does not currently apply.')
      : undefined;

    // Skip buckets that carry neither a usable remaining value nor a disabled note.
    if (remaining == null && !disabledNote) continue;

    const { name, models, note } = agyGroupInfo(g);
    const title = String(b?.displayName || '').trim();
    const win: AgentUsageWindow = {
      label: agyLabel(b, g),
      usedPct: remaining != null ? pct(100 - remaining)! : 100,
      resetsAt: b?.resetTime || b?.resetsAt || b?.bucketInfo?.resetTime || g?.resetTime || undefined
    };
    // A disabled bucket (e.g. the 5-hour window once the weekly cap is hit) may
    // still report remainingFraction:1 — showing a green "100%" bar would be
    // misleading, so we render the disabled note instead of a bar for it.
    // remainingPct keeps 2 decimals — the agy UI prints "97.58%".
    if (remaining != null && !disabled) {
      win.remainingPct = frac != null ? Math.round(Math.max(0, Math.min(1, frac)) * 10000) / 100 : remaining;
    }
    if (disabledNote) win.disabledNote = disabledNote;
    if (name) win.group = name;
    if (models.length) win.groupModels = models;
    // The response-level description is generic prose about all groups — only
    // a real group's own description is a group note.
    if (note && !flat) win.groupNote = note;
    if (title) win.title = title;
    windows.push(win);
  }
  return windows;
}

/**
 * Check whether an Antigravity quota window belongs to a given model slug or agent ID.
 * Antigravity partitions quota by model family (Gemini Models, Claude and GPT models,
 * and on older/Pro plans a separate Gemini 4 Argon group); an agent must only track
 * the windows for its own model group so an exhausted Claude/Argon limit does not
 * falsely cool down or mis-state resets for Gemini.
 */
export function agyWindowMatchesModel(modelOrAgentId: string, w: AgentUsageWindow): boolean {
  if (!w?.group) return true;
  const target = (modelOrAgentId || '').toLowerCase();
  const group = (w.group || '').toLowerCase();
  const title = (w.title || '').toLowerCase();
  const note = (w.groupNote || '').toLowerCase();
  const groupModels = Array.isArray(w.groupModels) ? w.groupModels.map(gm => String(gm).toLowerCase()) : [];

  // 1. Argon models and windows: on plans with a separate "Gemini 4 Argon" group,
  // only Argon models match that window; since agy 1.5.16, Argon is also listed inside
  // "Gemini Models" (`groupModels` contains "Gemini 4 Argon"), so match it there too.
  const isArgonModel = target.includes('argon');
  const isArgonWindow = group.includes('argon') || title.includes('argon') || note.includes('argon');
  // The Orchestrator (Argon) agent model (gemini-pro-orchestrator-argon) stays in
  // `agy models` after standalone Argon left it (agy 1.5.27, 2026-12-09) and bills the
  // shared "Gemini Models" group, whose groupModels no longer name Argon — so it only
  // takes the Argon-in-groupModels path below when it isn't an orchestrator.
  const isOrchestrator = target.includes('orchestrator');
  if (isArgonWindow) return isArgonModel;
  if (isArgonModel && !isOrchestrator) return groupModels.some(gm => gm.includes('argon'));

  // 1b. Dedicated Neon / Carbon / Hydrogen / Helium window (if partitioned separately by group/title)
  const isNeonWindow = group.includes('neon') || title.includes('neon');
  if (isNeonWindow) return target.includes('neon');
  const isCarbonWindow = group.includes('carbon') || title.includes('carbon');
  if (isCarbonWindow) return target.includes('carbon');
  const isHydrogenWindow = group.includes('hydrogen') || title.includes('hydrogen');
  if (isHydrogenWindow) return target.includes('hydrogen');
  const isHeliumWindow = group.includes('helium') || title.includes('helium');
  if (isHeliumWindow) return target.includes('helium');

  // 2. Standard Gemini models (Gemini Neon, Carbon, Hydrogen, Helium, 3.8 Flash, Pro, Orchestrators)
  if (target.includes('gemini') || target.includes('neon') || target.includes('carbon') || target.includes('hydrogen') || target.includes('helium') || target.includes('flash')) {
    return group.includes('gemini');
  }

  // 3. Claude models
  if (target.includes('claude') || target.includes('opus') || target.includes('sonnet') || target.includes('haiku')) {
    return group.includes('claude');
  }

  // 4. GPT models
  if (target.includes('gpt')) {
    return group.includes('gpt');
  }

  // 5. Check if any model in w.groupModels matches target words
  if (groupModels.length > 0) {
    for (const gm of groupModels) {
      const words = gm.split(/\s+/).filter(Boolean);
      if (words.length > 0 && words.every(word => target.includes(word))) return true;
    }
  }

  return group.includes(target) || target.includes(group);
}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface OAuthClientCreds {
  clientId: string;
  clientSecret: string;
}

/** Where the OAuth client values live when they aren't in the process env:
 *  a KEY=VALUE file outside the repo (never committed). */
export const AGY_OAUTH_ENV_FILE = path.join(os.homedir(), '.cowork', 'oauth-clients.env');

/** Parse a KEY=VALUE env file (blank lines and `#` comments skipped, optional
 *  surrounding quotes stripped). Missing/unreadable file → {}. */
function readEnvFile(file: string): Record<string, string> {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/**
 * Google installed-app OAuth clients used to refresh Antigravity/Gemini tokens,
 * in try order. The values are the public clients the agy and Gemini CLIs ship
 * with, but they are NOT hardcoded here (secret scanners flag them) — set them
 * in the env or in ~/.cowork/oauth-clients.env (see .env.example):
 *   AGY_CLIENT_ID / AGY_CLIENT_SECRET               explicit override, tried first
 *   AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET   Antigravity CLI's client
 *   GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET  Gemini CLI's Code Assist client
 * Tokens issued to either CLI then refresh smoothly. Process env wins over the
 * file; incomplete pairs and duplicates are skipped. Exported for tests.
 */
export function agyOAuthClients(env: NodeJS.ProcessEnv = process.env, file = AGY_OAUTH_ENV_FILE): OAuthClientCreds[] {
  const fromFile = readEnvFile(file);
  const get = (k: string) => (env[k]?.trim() || fromFile[k]?.trim() || '');
  const clients: OAuthClientCreds[] = [];
  for (const prefix of ['AGY_', 'AGY_OAUTH_', 'GEMINI_OAUTH_']) {
    const clientId = get(`${prefix}CLIENT_ID`), clientSecret = get(`${prefix}CLIENT_SECRET`);
    if (clientId && clientSecret && !clients.some(c => c.clientId === clientId)) clients.push({ clientId, clientSecret });
  }
  return clients;
}

/** Find a Google OAuth refresh token for Antigravity/Gemini on this host:
 *  AGY_REFRESH_TOKEN, the AGY_TOKEN_FILE json, Antigravity's own
 *  `user_refresh.antigravity` (raw token or json), Gemini CLI's
 *  `oauth_creds.json`, or the antigravity-cli unified token file that agy
 *  >= 1.6.7 writes (`antigravity-oauth-token-unified`, replacing the old
 *  `antigravity-oauth-token`). Exported for tests (home is injectable). */
export function discoverAgyRefreshToken(home = os.homedir()): string | null {
  const env = process.env.AGY_REFRESH_TOKEN?.trim();
  if (env) return env;
  const candidates = [
    process.env.AGY_TOKEN_FILE?.trim(),
    path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    path.join(home, '.gemini', 'user_refresh.antigravity'),
    path.join(home, '.gemini', 'oauth_creds.json')
  ].filter((f): f is string => !!f);
  for (const file of candidates) {
    let raw: string;
    try { raw = fs.readFileSync(file, 'utf8').trim(); } catch { continue; }
    try {
      const j = JSON.parse(raw);
      // The Antigravity CLI nests it under `token`; gemini-cli keeps it top-level.
      const tok = j?.token?.refresh_token || j?.refresh_token;
      if (typeof tok === 'string' && tok) return tok;
    } catch {
      // Not JSON — user_refresh.antigravity is the bare refresh token string.
      if (raw && !raw.includes('{') && !raw.includes('\n')) return raw;
    }
  }
  return null;
}

// Minted access token cache — refresh grants are rate-limited, don't re-mint
// while the last token is still live.
let agyMinted: { token: string; expMs: number } | null = null;

/** Read a cached Antigravity/Gemini access token from a creds file, honouring
 *  its expiry. Handles the Antigravity CLI shape (`{token:{access_token,
 *  expiry:"<rfc3339>"}}`) and the Gemini-CLI shape (`{access_token/token,
 *  expiry_date:<epoch-ms>}`). Returns the token only when it has no expiry or is
 *  still valid (>1min of life). Exported for tests. */
export function readCachedAgyToken(file: string): string | null {
  let j: any;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const nested = j?.token && typeof j.token === 'object' ? j.token : null;
  const tok = nested?.access_token
    || (typeof j?.access_token === 'string' ? j.access_token : null)
    || (typeof j?.token === 'string' ? j.token : null);
  if (typeof tok !== 'string' || !tok) return null;
  // Antigravity stamps an RFC3339 expiry string; gemini-cli an epoch-ms number.
  const expMs = nested?.expiry ? Date.parse(nested.expiry) : Number(j?.expiry_date);
  if (Number.isFinite(expMs) && expMs <= Date.now() + 60000) return null;  // expired / near-expiry
  return tok;
}

/** Read Antigravity's OAuth credentials from the Linux GNOME keyring
 *  (org.freedesktop.secrets, service=gemini, username=antigravity) where agy >= 1.5.9
 *  stores them instead of on disk. Best-effort and fail-soft (returns null when not on
 *  Linux, without D-Bus, or if python3/dbus is absent). */
async function readKeyringAgyCreds(): Promise<{ accessToken?: string; expMs?: number; refreshToken?: string } | null> {
  if (process.platform !== 'linux' || !process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const py = [
    'import dbus, json, sys',
    'bus = dbus.SessionBus()',
    "svc = dbus.Interface(bus.get_object('org.freedesktop.secrets', '/org/freedesktop/secrets'), 'org.freedesktop.Secret.Service')",
    "_, sess = svc.OpenSession('plain', dbus.String(''))",
    "unlocked, _ = svc.SearchItems({'service': 'gemini', 'username': 'antigravity'})",
    'if not unlocked: sys.exit(1)',
    "item = dbus.Interface(bus.get_object('org.freedesktop.secrets', unlocked[0]), 'org.freedesktop.Secret.Item')",
    'sys.stdout.write(bytes(item.GetSecret(sess)[2]).decode("utf-8", "replace"))'
  ].join('\n');
  try {
    const { stdout } = await execFileAsync('python3', ['-c', py], { encoding: 'utf8', timeout: 3000 });
    const raw = (stdout || '').trim();
    if (!raw) return null;
    try {
      const j = JSON.parse(raw);
      const nested = j?.token && typeof j.token === 'object' ? j.token : j;
      const accessToken = typeof nested?.access_token === 'string' && nested.access_token ? nested.access_token : undefined;
      const refreshToken = typeof nested?.refresh_token === 'string' && nested.refresh_token ? nested.refresh_token : undefined;
      const expMs = nested?.expiry ? Date.parse(nested.expiry) : Number(j?.expiry_date);
      return { accessToken, expMs: Number.isFinite(expMs) ? expMs : undefined, refreshToken };
    } catch {
      return !raw.includes('{') && !raw.includes('\n') ? { refreshToken: raw } : null;
    }
  } catch {
    return null;
  }
}

/** A ready-to-use Antigravity bearer access token: AGY_ACCESS_TOKEN, an
 *  AGY_TOKEN_FILE / Antigravity-CLI / Gemini-CLI cached access token that hasn't
 *  expired, the GNOME keyring token (agy >= 1.5.9), or one minted from a
 *  discovered refresh token. */
async function agyAccessToken(): Promise<string | null> {
  const env = process.env.AGY_ACCESS_TOKEN?.trim();
  if (env) return env;
  const files = [
    process.env.AGY_TOKEN_FILE?.trim(),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    path.join(os.homedir(), '.gemini', 'oauth_creds.json')
  ].filter((f): f is string => !!f);
  for (const file of files) {
    const tok = readCachedAgyToken(file);
    if (tok) return tok;
  }
  if (agyMinted && agyMinted.expMs > Date.now() + 60000) return agyMinted.token;
  let refresh = discoverAgyRefreshToken();
  if (!refresh) {
    const kr = await readKeyringAgyCreds();
    if (kr?.accessToken && (!kr.expMs || kr.expMs > Date.now() + 60000)) {
      agyMinted = { token: kr.accessToken, expMs: kr.expMs || (Date.now() + 300000) };
      return agyMinted.token;
    }
    refresh = kr?.refreshToken || null;
  }
  if (!refresh) return null;

  for (const client of agyOAuthClients()) {
    try {
      const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refresh,
          client_id: client.clientId,
          client_secret: client.clientSecret
        }).toString(),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) continue;
      const j: any = await res.json();
      if (typeof j?.access_token !== 'string' || !j.access_token) continue;
      agyMinted = { token: j.access_token, expMs: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
      return agyMinted.token;
    } catch { /* network/timeout → try next client */ }
  }
  return null;
}

/**
 * Parse the text `agy usage` prints — one tab-separated row per window:
 *   `<group>\t<title>\t<remaining%|disabled>\t<reset ISO>`
 * e.g. `Gemini Models\tWeekly Limit Remaining\t0%\t2027-01-03T03:05:46Z`.
 * This is the same number the Antigravity UI shows and the one the backend enforces
 * (agy >= 1.6.x: `retrieveUserQuotaSummary` returns per-model "All Models" buckets that
 * read 100% remaining while the account is refusing work with "Individual quota reached").
 * Exported for tests.
 */
export function parseAgyUsageText(text: string): AgentUsageWindow[] {
  const windows: AgentUsageWindow[] = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3 || !cols[0] || !/limit remaining/i.test(cols[1])) continue;
    const [group, title, value, reset] = cols;
    const label = /week/i.test(title) ? '7d' : /five|5/i.test(title) ? '5h' : title.slice(0, 12);
    const m = value.match(/^(\d+(?:\.\d+)?)\s*%$/);
    const win: AgentUsageWindow = { label, usedPct: 100, group, title };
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

/** `agy usage` for the installed CLI (null when agy is missing, signed out or prints nothing parseable). */
async function probeAgyCli(): Promise<AgentUsageWindow[] | null> {
  try {
    const { stdout } = await execFileAsync('agy', ['usage'], { encoding: 'utf8', timeout: 20000 });
    const windows = parseAgyUsageText(stdout);
    return windows.length ? windows : null;
  } catch {
    return null;
  }
}

async function probeAgy(): Promise<AgentUsageWindow[] | null> {
  // Prefer the CLI's own view — it is what the backend enforces — and fall back to the raw RPC.
  const cli = await probeAgyCli();
  if (cli) return cli;
  const token = await agyAccessToken();
  if (!token) return null;
  const userAgent = await installedAgyUserAgent();
  const merged: AgentUsageWindow[] = [];
  for (const host of AGY_QUOTA_HOSTS) {
    try {
      const res = await fetch(`https://${host}/v1internal:retrieveUserQuotaSummary`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': userAgent   // gates the RPC and the Argon group — see AGY_QUOTA_HOSTS
        },
        body: '{}',
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) continue;  // 403 on the wrong host/tier → try the next
      merged.push(...normalizeAgyQuota(await res.json()));
    } catch { /* network/timeout → try the next host */ }
  }
  const windows = mergeAgyWindows(merged);
  return windows.length ? windows : null;
}

/** Combine the windows from several quota hosts: the hosts can report
 *  DIFFERENT subsets of groups (only `daily-` has "Gemini 4 Argon"; with an old
 *  UA it also omits "Gemini Models"), so the merge keeps whatever either one
 *  reports. The first host to report a given
 *  group+window wins; host order therefore sets the group order. Exported for
 *  tests. */
export function mergeAgyWindows(windows: AgentUsageWindow[]): AgentUsageWindow[] {
  const seen = new Set<string>();
  return windows.filter(w => {
    const key = `${w.group ?? ''}\u0000${w.label}\u0000${w.title ?? ''}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Execs we know how to meter on THIS host. */
const PROBES: Record<string, () => Promise<AgentUsageWindow[] | null> | AgentUsageWindow[] | null> = {
  claude: probeClaude,
  codex: probeCodex,
  agy: probeAgy
};

export function isMeteredExec(exec?: string): boolean { return !!exec && exec in PROBES; }

/**
 * Background poller: measures usage once per metered exec (all local claude
 * agents share one account → one HTTP call) and stamps the result onto every
 * LOCAL agent with that exec. Remote agents are NOT touched here — their own
 * client self-reports via heartbeat.
 */
export class UsagePoller {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Map<string, Promise<void>>();

  constructor(
    private store: Store,
    private agents: () => Record<string, AgentConfig>,
    private intervalMs = +(process.env.USAGE_POLL_MS || 30000)
  ) {}

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async refreshExec(targetExec: string): Promise<void> {
    if (!isMeteredExec(targetExec)) return;
    const existing = this.inFlight.get(targetExec);
    if (existing) return existing;

    const p = (async () => {
      const ids: string[] = [];
      for (const [id, b] of Object.entries(this.agents())) {
        if (b.location === 'local' && b.exec === targetExec) ids.push(id);
      }
      if (!ids.length) return;
      let windows: AgentUsageWindow[] | null = null;
      try { windows = await PROBES[targetExec](); } catch { /* fail-soft: keep last snapshot */ }
      if (!windows) return;
      const at = new Date().toISOString();
      for (const id of ids) {
        const agent = this.agents()[id];
        const model = agent?.model ? `${agent.model} ${id}` : id;
        const agentWindows = targetExec === 'agy'
          ? windows.filter(w => agyWindowMatchesModel(model, w))
          : windows;
        this.store.setAgentUsage(id, {
          exec: targetExec,
          windows: agentWindows.length || windows.every(w => !!w?.group) ? agentWindows : windows,
          at
        });
      }
    })().finally(() => {
      this.inFlight.delete(targetExec);
    });

    this.inFlight.set(targetExec, p);
    return p;
  }

  async refresh(): Promise<void> {
    const execs = new Set<string>();
    for (const b of Object.values(this.agents())) {
      if (b.location === 'local' && isMeteredExec(b.exec)) {
        execs.add(b.exec!);
      }
    }
    await Promise.allSettled([...execs].map(exec => this.refreshExec(exec)));
  }
}
