/**
 * agy account pool — run each Antigravity (`agy`) process as one of several
 * Google accounts, so a 429 "Individual quota reached" on one account moves work
 * to another instead of cooling the whole agy fleet.
 *
 * Mechanism ("shadow HOME", design: artifacts 400c661f / 472f6b33 / a86c20d9):
 * agy keeps exactly one credential, `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`,
 * reads it at start-up and writes refreshed tokens back to it (the keyring is locked
 * on this headless host, so it is file-only). Each pool account therefore owns a
 * shadow home `<dir>/<id>/home` that symlinks every entry of the real $HOME except
 * that one credential (+ installation_id). Spawning agy with HOME=<shadow> makes it
 * read and refresh only that account's token; everything else (~/.priv, ~/.cowork,
 * ~/workspace, MCP config, skills) still resolves through the symlinks.
 *
 * State ownership:
 *  - an account's token      → <dir>/<id>/home/.gemini/antigravity-cli/antigravity-oauth-token (written only by agy)
 *  - account metadata        → <dir>/<id>/account.json  (written by the agy-pool CLI at enrolment)
 *  - kill switch             → <dir>/<id>/DISABLED       (CLI `disable`, or auth failure)
 *  - per-account cooldowns   → this class, persisted to <dir>/state.json
 *  - the `default` account   → the real $HOME (today's behaviour; env patch is {})
 *
 * With `enabled:false` (the default) the dispatcher never constructs a pool, so
 * spawns are byte-identical to before.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// ── types ───────────────────────────────────────────────────────────────────

export type AgyAccountOrigin = 'live' | 'agy-login' | 'agy-auth';

/** One Google account agy can run as. `default` = the real $HOME. */
export interface AgyAccount {
  id: string;
  /** Masked email ("sl…@gmail.com") or alias — safe for logs / task context. */
  label: string;
  /** Shadow HOME; '' for `default` (= real $HOME, no env patch). */
  home: string;
  tokenFile: string;
  origin: AgyAccountOrigin;
  disabled: boolean;
}

/** Persisted at enrolment: <dir>/<id>/account.json. `email` stays on disk only. */
export interface AgyAccountRecord {
  id: string;
  email?: string;
  origin: AgyAccountOrigin;
  createdAt: string;
}

export interface AgyPoolConfig {
  enabled: boolean;
  /** Pool root. Default ~/.cowork/agy-pool. */
  dir: string;
  /** The real-$HOME account takes part in the pool. Default true. */
  includeDefault: boolean;
  /** Optional cap on concurrent runs per account. */
  maxLeasesPerAccount?: number;
}

/** Coarse agy quota group a model bills against (per account × group). */
export type QuotaGroup = 'gemini' | 'claude-gpt' | 'other';

export type LeaseOutcome =
  | { kind: 'ok' }
  | { kind: 'rate-limited'; resetsAt?: string }
  | { kind: 'auth-failed' }
  | { kind: 'other' };

export interface AgyLeaseEnv {
  HOME?: string;
  DBUS_SESSION_BUS_ADDRESS?: string;
  /** Set for shadow accounts: agy ≥1.5 reads a `-unified` login from the keyring unless it sees
   *  SSH_CONNECTION (headless), in which case it uses the file in $HOME. Measured 2026-12-13, agy 1.5.30. */
  SSH_CONNECTION?: string;
  COWORK_AGY_ACCOUNT: string;
}

/** Value used for SSH_CONNECTION in shadow-account env (loopback; only its presence matters to agy). */
export const AGY_HEADLESS_SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 22';

export interface AgyLease {
  account: AgyAccount;
  group: QuotaGroup;
  /** Merge over process.env at spawn. Only COWORK_AGY_ACCOUNT for `default`. */
  env: AgyLeaseEnv;
  /** Idempotent. */
  release(outcome: LeaseOutcome): void;
}

export type AcquireResult = { ok: true; lease: AgyLease } | { ok: false; coolingUntil: string };

export interface ShadowSyncReport { linked: number; pruned: number; forked: string[] }

export interface AgyPoolSnapshotRow { account: AgyAccount; leases: number; cooling: Partial<Record<QuotaGroup, string>> }

// ── pure helpers ────────────────────────────────────────────────────────────

export const DEFAULT_ACCOUNT_ID = 'default';
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Real files inside the shadow `.gemini/antigravity-cli` (everything else is a symlink). */
const OWNED_FILES = new Set(['antigravity-oauth-token', 'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session', 'installation_id']);
/** agy ≥1.5 writes `-unified` on a fresh `agy login`; older logins keep the legacy name. */
const TOKEN_NAMES = ['antigravity-oauth-token-unified', 'antigravity-oauth-token'];
const TOKEN_DIR_REL = join('.gemini', 'antigravity-cli');

/** The credential file agy uses under `home` (unified first, then legacy); legacy path if neither exists. */
export function resolveTokenFile(home: string): string {
  for (const n of TOKEN_NAMES) { const f = join(home, TOKEN_DIR_REL, n); if (existsSync(f)) return f; }
  return join(home, TOKEN_DIR_REL, TOKEN_NAMES[1]);
}
/** Fallback cooldown when agy gives no reset time. */
const FALLBACK_COOLDOWN_MS = 15 * 60_000;

export function isValidAccountId(id: string): boolean {
  return ID_RE.test(id) && id !== DEFAULT_ACCOUNT_ID && id !== 'state.json';
}

export function resolveAgyPoolConfig(raw: Partial<AgyPoolConfig> | undefined, home = homedir()): AgyPoolConfig {
  return {
    enabled: raw?.enabled === true,
    dir: raw?.dir || join(home, '.cowork', 'agy-pool'),
    includeDefault: raw?.includeDefault !== false,
    ...(typeof raw?.maxLeasesPerAccount === 'number' && raw.maxLeasesPerAccount > 0 ? { maxLeasesPerAccount: raw.maxLeasesPerAccount } : {})
  };
}

export function maskEmail(email: string | undefined): string {
  if (!email || !email.includes('@')) return email || '?';
  const [user, domain] = email.split('@');
  return `${user.slice(0, 2)}…@${domain}`;
}

/** Map an agy model slug / agent id to the quota group it bills. */
export function agyQuotaGroup(model: string): QuotaGroup {
  const m = (model || '').toLowerCase();
  if (m.includes('claude') || m.includes('gpt')) return 'claude-gpt';
  if (m.includes('gemini') || !m) return 'gemini';   // agy's default model is Gemini
  return 'other';
}

/** "11h9m43s" / "45m" / "30s" / "1h" → ms. Undefined when unparseable. */
export function parseGoDuration(s: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)(h|m(?!s)|s|ms)/g;
  let total = 0; let hit = false; let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    hit = true;
    const n = parseFloat(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
  }
  return hit ? Math.round(total) : undefined;
}

export interface AgyErrorInfo { status?: string; code?: number; retryable?: boolean; resetsInMs?: number; short?: string }

/**
 * Parse agy's structured `AGY_ERROR: {json}` stderr line. Null when absent.
 * e.g. {"short_error":"RESOURCE_EXHAUSTED (code 429) … Resets in 11h9m43s.","error_code":429,"retryable":true}
 */
export function parseAgyError(stderr: string | undefined): AgyErrorInfo | null {
  if (!stderr) return null;
  const line = stderr.split('\n').reverse().find(l => l.includes('AGY_ERROR:'));
  if (!line) return null;
  let j: any;
  try { j = JSON.parse(line.slice(line.indexOf('AGY_ERROR:') + 'AGY_ERROR:'.length).trim()); } catch { return null; }
  const short = typeof j?.short_error === 'string' ? j.short_error : undefined;
  const status = short?.match(/^([A-Z_]{3,})/)?.[1];
  const reset = short?.match(/Resets in ([0-9hms.]+)/i)?.[1];
  return {
    ...(status ? { status } : {}),
    ...(typeof j?.error_code === 'number' ? { code: j.error_code } : {}),
    ...(typeof j?.retryable === 'boolean' ? { retryable: j.retryable } : {}),
    ...(reset && parseGoDuration(reset) !== undefined ? { resetsInMs: parseGoDuration(reset) } : {}),
    ...(short ? { short } : {})
  };
}

const AUTH_FAIL_RE = /not signed in|run 'agy login'|please sign in|invalid_grant|token has been (expired|revoked)/i;

/** Classify a finished agy run for lease release. */
export function agyLeaseOutcome(run: { ok: boolean; text?: string; stderr?: string }, now = Date.now()): LeaseOutcome {
  if (run.ok) return { kind: 'ok' };
  const e = parseAgyError(run.stderr) || parseAgyError(run.text);
  if (e && (e.code === 429 || e.status === 'RESOURCE_EXHAUSTED')) {
    return { kind: 'rate-limited', ...(e.resetsInMs !== undefined ? { resetsAt: new Date(now + e.resetsInMs).toISOString() } : {}) };
  }
  if (AUTH_FAIL_RE.test(`${run.stderr || ''}\n${(run.text || '').slice(0, 2000)}`)) return { kind: 'auth-failed' };
  return { kind: 'other' };
}

// ── shadow home ─────────────────────────────────────────────────────────────

function isSymlink(p: string): boolean { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }
function exists(p: string): boolean { try { lstatSync(p); return true; } catch { return false; } }

/** Link every entry of `realDir` into `shadowDir` except `skip`; prune dangling links. */
function linkLevel(realDir: string, shadowDir: string, skip: Set<string>, rep: ShadowSyncReport, relPrefix: string): void {
  mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
  let real: string[] = [];
  try { real = readdirSync(realDir); } catch { real = []; }
  const realSet = new Set(real);
  for (const e of real) {
    if (skip.has(e)) continue;
    const sp = join(shadowDir, e);
    const target = join(realDir, e);
    if (!exists(sp)) { symlinkSync(target, sp); rep.linked++; continue; }
    if (isSymlink(sp)) {
      if (readlinkSync(sp) !== target) { unlinkSync(sp); symlinkSync(target, sp); rep.linked++; }
    } else {
      rep.forked.push(join(relPrefix, e));   // a tool replaced the link with a real file (atomic rename)
    }
  }
  for (const e of readdirSync(shadowDir)) {
    if (skip.has(e)) continue;
    const sp = join(shadowDir, e);
    if (isSymlink(sp) && !realSet.has(e)) { unlinkSync(sp); rep.pruned++; }
  }
}

/**
 * Bring a shadow home in line with the real $HOME: new entries linked, removed
 * ones pruned, real (forked) files reported but never deleted. Idempotent.
 * Creates the account-owned installation_id on first sync.
 */
export function syncShadowHome(realHome: string, shadowHome: string): ShadowSyncReport {
  const rep: ShadowSyncReport = { linked: 0, pruned: 0, forked: [] };
  linkLevel(realHome, shadowHome, new Set(['.gemini']), rep, '');
  linkLevel(join(realHome, '.gemini'), join(shadowHome, '.gemini'), new Set(['antigravity-cli']), rep, '.gemini');
  const cli = join(shadowHome, '.gemini', 'antigravity-cli');
  linkLevel(join(realHome, '.gemini', 'antigravity-cli'), cli, OWNED_FILES, rep, '.gemini/antigravity-cli');
  const inst = join(cli, 'installation_id');
  if (!existsSync(inst)) writeFileSync(inst, randomUUID(), { mode: 0o644 });
  return rep;
}

// ── the pool ────────────────────────────────────────────────────────────────

export interface AgyPoolDeps {
  now?(): number;
  realHome?: string;
  log?(msg: string): void;
}

type CoolingState = Record<string, Partial<Record<QuotaGroup, number>>>;

export class AgyAccountPool {
  private readonly now: () => number;
  private readonly realHome: string;
  private readonly log: (m: string) => void;
  private readonly leases = new Map<string, number>();
  private cooling: CoolingState;
  private readonly stateFile: string;

  constructor(private readonly cfg: AgyPoolConfig, deps: AgyPoolDeps = {}) {
    this.now = deps.now || Date.now;
    this.realHome = deps.realHome || homedir();
    this.log = deps.log || ((m) => console.log(m));
    this.stateFile = join(cfg.dir, 'state.json');
    this.cooling = this.loadState();
  }

  /** Enrolled accounts (rescans the pool dir; cheap). `default` first when included. */
  accounts(): AgyAccount[] {
    const out: AgyAccount[] = [];
    if (this.cfg.includeDefault) {
      const tokenFile = resolveTokenFile(this.realHome);
      const email = tokenEmail(tokenFile);
      out.push({ id: DEFAULT_ACCOUNT_ID, label: email ? maskEmail(email) : 'default', home: '', tokenFile, origin: 'live',
        disabled: existsSync(join(this.cfg.dir, DEFAULT_ACCOUNT_ID, 'DISABLED')) });
    }
    let ids: string[] = [];
    try { ids = readdirSync(this.cfg.dir).filter(isValidAccountId).sort(); } catch { ids = []; }
    for (const id of ids) {
      const rec = readAccountRecord(this.cfg.dir, id);
      if (!rec) continue;
      const home = join(this.cfg.dir, id, 'home');
      const tokenFile = resolveTokenFile(home);
      out.push({ id, label: rec.email ? maskEmail(rec.email) : id, home, tokenFile, origin: rec.origin,
        disabled: existsSync(join(this.cfg.dir, id, 'DISABLED')) || !existsSync(tokenFile) });
    }
    return out;
  }

  private coolingFor(id: string, group: QuotaGroup): number | undefined {
    const at = this.cooling[id]?.[group];
    return at !== undefined && at > this.now() ? at : undefined;
  }

  /** Pick the usable account with the fewest live leases (ties → pool order). */
  acquire(model: string): AcquireResult {
    const group = agyQuotaGroup(model);
    const accts = this.accounts().filter(a => !a.disabled);
    const free = accts.filter(a => this.coolingFor(a.id, group) === undefined
      && (this.cfg.maxLeasesPerAccount === undefined || (this.leases.get(a.id) || 0) < this.cfg.maxLeasesPerAccount));
    if (!free.length) {
      const until = this.coolingUntil(model) || new Date(this.now() + 60_000).toISOString();
      return { ok: false, coolingUntil: until };
    }
    let pick = free[0];
    for (const a of free) if ((this.leases.get(a.id) || 0) < (this.leases.get(pick.id) || 0)) pick = a;
    if (pick.home) {
      const rep = syncShadowHome(this.realHome, pick.home);
      if (rep.forked.length) this.log(`agy-pool: ${pick.id} shadow home has forked files: ${rep.forked.join(', ')}`);
    }
    this.leases.set(pick.id, (this.leases.get(pick.id) || 0) + 1);
    let released = false;
    const lease: AgyLease = {
      account: pick,
      group,
      env: pick.home
        ? { HOME: pick.home, DBUS_SESSION_BUS_ADDRESS: '', SSH_CONNECTION: AGY_HEADLESS_SSH_CONNECTION, COWORK_AGY_ACCOUNT: pick.id }
        : { COWORK_AGY_ACCOUNT: pick.id },
      release: (outcome) => {
        if (released) return;
        released = true;
        this.leases.set(pick.id, Math.max(0, (this.leases.get(pick.id) || 1) - 1));
        this.applyOutcome(pick.id, group, outcome);
      }
    };
    return { ok: true, lease };
  }

  private applyOutcome(id: string, group: QuotaGroup, outcome: LeaseOutcome): void {
    if (outcome.kind === 'rate-limited') {
      const at = outcome.resetsAt ? Date.parse(outcome.resetsAt) : NaN;
      this.noteRateLimited(id, group, Number.isFinite(at) && at > this.now() ? new Date(at).toISOString() : new Date(this.now() + FALLBACK_COOLDOWN_MS).toISOString());
    } else if (outcome.kind === 'ok') {
      if (this.cooling[id]?.[group] !== undefined) { delete this.cooling[id][group]; this.saveState(); }
    } else if (outcome.kind === 'auth-failed' && id !== DEFAULT_ACCOUNT_ID) {
      try {
        mkdirSync(join(this.cfg.dir, id), { recursive: true });
        writeFileSync(join(this.cfg.dir, id, 'DISABLED'), `auth failed ${new Date(this.now()).toISOString()} — re-run: agy-pool login ${id}\n`);
      } catch { /* best-effort */ }
      this.log(`agy-pool: account ${id} DISABLED after an auth failure — re-enrol with \`agy-pool login ${id}\``);
    }
  }

  noteRateLimited(id: string, group: QuotaGroup, until: string): void {
    const at = Date.parse(until);
    if (!Number.isFinite(at)) return;
    (this.cooling[id] ||= {})[group] = at;
    this.saveState();
  }

  /**
   * Set only when EVERY usable account is cooling for the model's group; the value
   * is the EARLIEST reset among them (that is when agy work can resume).
   */
  coolingUntil(model: string): string | undefined {
    const group = agyQuotaGroup(model);
    const accts = this.accounts().filter(a => !a.disabled);
    if (!accts.length) return undefined;   // nothing enrolled/usable: let agy fail on its own
    let earliest = Infinity;
    for (const a of accts) {
      const at = this.coolingFor(a.id, group);
      if (at === undefined) return undefined;
      earliest = Math.min(earliest, at);
    }
    return new Date(earliest).toISOString();
  }

  /** Enrolled, enabled accounts NOT cooling for the model's quota group (what a run could lease now). */
  usableAccounts(model: string): AgyAccount[] {
    const group = agyQuotaGroup(model);
    return this.accounts().filter(a => !a.disabled && this.coolingFor(a.id, group) === undefined);
  }

  snapshot(): AgyPoolSnapshotRow[] {
    return this.accounts().map(account => {
      const cooling: Partial<Record<QuotaGroup, string>> = {};
      for (const g of ['gemini', 'claude-gpt', 'other'] as QuotaGroup[]) {
        const at = this.coolingFor(account.id, g);
        if (at !== undefined) cooling[g] = new Date(at).toISOString();
      }
      return { account, leases: this.leases.get(account.id) || 0, cooling };
    });
  }

  private loadState(): CoolingState {
    try { const j = JSON.parse(readFileSync(this.stateFile, 'utf8')); return j && typeof j.cooling === 'object' ? j.cooling : {}; } catch { return {}; }
  }

  private saveState(): void {
    try {
      mkdirSync(this.cfg.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ cooling: this.cooling }, null, 2));
      renameSync(tmp, this.stateFile);
    } catch { /* best-effort: cooldowns still hold in memory */ }
  }
}

// ── enrolment helpers (used by the agy-pool CLI) ────────────────────────────

export function readAccountRecord(dir: string, id: string): AgyAccountRecord | null {
  try { const j = JSON.parse(readFileSync(join(dir, id, 'account.json'), 'utf8')); return j && j.id === id ? j : null; } catch { return null; }
}

export function writeAccountRecord(dir: string, rec: AgyAccountRecord): void {
  mkdirSync(join(dir, rec.id), { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, rec.id, 'account.json'), JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
}

/** Read `id_token_email` from an agy token file (no secret leaves this function). */
export function tokenEmail(tokenFile: string): string | undefined {
  try { const j = JSON.parse(readFileSync(tokenFile, 'utf8')); return typeof j?.id_token_email === 'string' ? j.id_token_email : undefined; } catch { return undefined; }
}
