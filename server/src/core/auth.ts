import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * API-key resolution for /api and /mcp.
 *
 * A server bound to a non-loopback address must not run open: anyone who can
 * reach the port could create tasks that agents (full permissions) then claim
 * and run. So when the host is not loopback and no key is configured, a random
 * key is generated once, saved beside the config (mode 0600) and printed once.
 * Running open on a network address needs an explicit opt-out:
 * server.allowUnauthenticated: true or COWORK_ALLOW_NO_AUTH=1.
 *
 * Setting a key AND the opt-out is the migration ("soft") mode: a valid key is
 * accepted, a wrong key is rejected, and a request with no key still passes but
 * is recorded, so an operator can see which clients still need the key before
 * dropping the opt-out.
 */

export const AUTH_COOKIE = 'cowork_key';

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** True when a TCP socket remoteAddress is loopback (127.0.0.0/8, ::1, or ::ffff:127.0.0.0/8). */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (typeof addr !== 'string' || !addr) return false;
  const normalized = addr.trim().toLowerCase().replace(/^::ffff:/, '');
  return normalized === '::1' || IPV4_LOOPBACK_RE.test(normalized);
}

/** True when this connection itself is TLS-encrypted or originates from loopback. */
export function isSecureTransport(socket: { encrypted?: boolean; remoteAddress?: string } | undefined): boolean {
  if (!socket) return false;
  if (socket.encrypted === true) return true;
  return isLoopbackAddress(socket.remoteAddress);
}

/**
 * Decode percent-encoding once (matching express.static / send) and POSIX-normalize
 * dot segments and duplicate slashes. Returns null on malformed percent-encoding,
 * null bytes, or backslashes so security gates fail closed.
 */
export function canonicalizeUrlPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const trailingSlash = decoded.length > 1 && decoded.endsWith('/');
  const normalized = path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
  if (trailingSlash && !normalized.endsWith('/')) return `${normalized}/`;
  return normalized;
}

/** True when a canonical URL path represents an HTML page load (or directory index). */
export function isHtmlPagePath(canonicalPath: string): boolean {
  const lower = canonicalPath.toLowerCase();
  return lower === '/' || lower.endsWith('/') || lower.endsWith('.html') || lower.endsWith('.htm');
}

export interface ResolvedKey {
  key: string | null;
  /** Where the key came from: config/env, the key file, freshly generated, or none. */
  source: 'config' | 'file' | 'generated' | 'none';
  file?: string;
  /** No key on a network address because the operator opted out. */
  openOptOut?: boolean;
  /** Key set but keyless requests still allowed (migration mode). */
  soft?: boolean;
}

export function resolveApiKey(opts: {
  apiKey: string | null;
  host: string;
  allowUnauthenticated?: boolean;
  keyFile: string;
}): ResolvedKey {
  const optOut = !!opts.allowUnauthenticated || process.env.COWORK_ALLOW_NO_AUTH === '1';
  if (opts.apiKey) return { key: opts.apiKey, source: 'config', ...(optOut ? { soft: true } : {}) };
  if (isLoopbackHost(opts.host)) return { key: null, source: 'none' };
  if (optOut) {
    return { key: null, source: 'none', openOptOut: true };
  }
  try {
    const saved = fs.readFileSync(opts.keyFile, 'utf8').trim();
    if (saved) return { key: saved, source: 'file', file: opts.keyFile };
  } catch { /* no key file yet */ }
  const key = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(path.dirname(opts.keyFile), { recursive: true });
  fs.writeFileSync(opts.keyFile, key + '\n', { mode: 0o600 });
  return { key, source: 'generated', file: opts.keyFile };
}

/** Constant-time key check. Hashing first makes both buffers the same length,
 *  so a length mismatch doesn't leak through an early return. */
export function keyMatches(provided: unknown, key: string): boolean {
  if (typeof provided !== 'string' || !provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(key).digest();
  return crypto.timingSafeEqual(a, b);
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

export interface KeylessCaller {
  ip: string;
  userAgent: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  lastPath: string;
}

/** Soft-mode record of requests that arrived without a key, one row per
 *  (ip, user agent). onNew fires the first time a caller is seen. */
export class KeylessLog {
  private callers = new Map<string, KeylessCaller>();
  constructor(private onNew?: (c: KeylessCaller) => void, private max = 500) {}

  record(ip: string, userAgent: string, path: string, now = new Date()): void {
    const id = `${ip}|${userAgent}`;
    const ts = now.toISOString();
    const c = this.callers.get(id);
    if (c) {
      c.count++;
      c.lastSeen = ts;
      c.lastPath = path;
      return;
    }
    if (this.callers.size >= this.max) return;
    const row = { ip, userAgent, count: 1, firstSeen: ts, lastSeen: ts, lastPath: path };
    this.callers.set(id, row);
    this.onNew?.(row);
  }

  list(): KeylessCaller[] {
    return [...this.callers.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }
}

type KeyReq = {
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
};
type KeyRes = { status(code: number): { json(body: unknown): unknown } };

/**
 * Extract the highest-precedence API key presented on a request:
 *   Authorization: Bearer <key>  >  X-API-Key  >  optional ?apiKey=  >  cowork_key cookie.
 * The first credential present wins (a wrong Bearer is never overridden by a valid cookie).
 */
export function extractApiKey(req: KeyReq, opts: { allowQuery?: boolean } = {}): string | undefined {
  const header = req.headers.authorization;
  const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (bearer) return bearer;
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey) return xKey;
  if (opts.allowQuery && typeof req.query?.apiKey === 'string' && req.query.apiKey) return req.query.apiKey;
  const cookie = req.headers.cookie;
  return readCookie(typeof cookie === 'string' ? cookie : undefined, AUTH_COOKIE);
}

/**
 * Require TLS on the actual connection (or a loopback peer socket), rather than
 * trusting config.server.tls or the client's Host header.
 */
export function requireSecureTransport() {
  return (req: { socket?: { encrypted?: boolean; remoteAddress?: string } }, res: KeyRes, next: () => void) => {
    if (!isSecureTransport(req.socket)) {
      res.status(403).json({
        error: 'this action requires TLS or a loopback connection',
        code: 'tls-required',
      });
      return;
    }
    next();
  };
}

export interface StaticAuthGateOptions {
  /** Returns the active API key, or null/undefined when static auth is inactive (loopback / open / soft). */
  getKey: () => string | null | undefined;
  /** Exact paths served without auth (e.g. ['/login', '/login.html']). */
  publicExact?: readonly string[];
  /** Directory prefixes served without auth (e.g. ['/css/', '/js/'] for built-in static assets ONLY). */
  publicPrefixes?: readonly string[];
  /** Prefixes handled by their own auth or sandbox layer (e.g. ['/api', '/mcp', '/hooks/chat', '/plugins']). */
  passthroughPrefixes?: readonly string[];
}

type StaticGateReq = KeyReq & { method: string; path: string };
type StaticGateRes = KeyRes & {
  setHeader(name: string, value: string): unknown;
  redirect(url: string): unknown;
};

function matchesSegmentPrefix(p: string, prefix: string): boolean {
  const lp = p.toLowerCase();
  const pf = prefix.toLowerCase().replace(/\/+$/, '');
  return lp === pf || lp.startsWith(`${pf}/`);
}

function matchesDirPrefix(p: string, prefix: string): boolean {
  const pf = prefix.toLowerCase();
  return p.toLowerCase().startsWith(pf.endsWith('/') ? pf : `${pf}/`);
}

/**
 * Default-deny auth gate for pages, static files, and portal-page plugins.
 * Covers both GET and HEAD (and any other method), canonicalizes percent-encoding
 * and dot segments so paths like /index.htm%6c or /css/../index.html cannot bypass
 * the check, accepts valid cookie / Bearer / X-API-Key, redirects unauthenticated
 * browser HTML page loads to /login, and rejects all other unauthenticated requests
 * (including portal-page relay screenshots, QR codes, logs, and status files) with 401.
 */
export function createStaticAuthGate(opts: StaticAuthGateOptions) {
  const exactSet = new Set((opts.publicExact || []).map((p) => p.toLowerCase()));
  const publicPrefixes = opts.publicPrefixes || [];
  const passthroughPrefixes = opts.passthroughPrefixes || [];

  return (req: StaticGateReq, res: StaticGateRes, next: () => void) => {
    const key = opts.getKey();
    if (!key) return next();

    const canonical = canonicalizeUrlPath(req.path);
    const provided = extractApiKey(req);
    const authenticated = keyMatches(provided, key);

    if (canonical === null) {
      if (authenticated) return next();
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    // Only passthrough/exempt when BOTH raw and canonical paths match, preventing
    // percent-encoded prefix confusion (e.g. /%61pi/...) or traversal (/css/../index.html).
    if (passthroughPrefixes.some((pf) => matchesSegmentPrefix(req.path, pf) && matchesSegmentPrefix(canonical, pf))) {
      return next();
    }
    if (exactSet.size && exactSet.has(req.path.toLowerCase()) && exactSet.has(canonical.toLowerCase())) {
      return next();
    }
    if (publicPrefixes.some((pf) => matchesDirPrefix(req.path, pf) && matchesDirPrefix(canonical, pf))) {
      return next();
    }

    if (authenticated) return next();

    res.setHeader('Cache-Control', 'no-store');
    const explicitApiHeader = typeof req.headers.authorization === 'string' || typeof req.headers['x-api-key'] === 'string';
    if (!explicitApiHeader && (req.method === 'GET' || req.method === 'HEAD') && isHtmlPagePath(canonical)) {
      res.redirect('/login');
      return;
    }
    res.status(401).json({ error: 'unauthorized' });
  };
}

/**
 * Stricter gate for routes that change host state (a plugin backend's
 * mutations: ban an IP, start a job, drive hardware). Unlike the global /api
 * check, this demands a valid key on the request itself even in soft
 * (migration) mode, and refuses outright (403) when the server has no API key
 * at all — so keyless clients can never reach them. `allowKeylessLoopback`
 * lets a keyless, loopback-bound server through (dev box). `allowKeyless`
 * follows the operator's explicit opt-out (server.allowUnauthenticated /
 * COWORK_ALLOW_NO_AUTH): when it returns true, a request carrying NO key
 * passes, but a wrong key is still rejected — the same contract as the global
 * soft-mode check, so a keyless hub doesn't half-work (reads open, actions
 * 401). The ?apiKey= query form is deliberately not accepted here: it ends up
 * in logs and history.
 */
export function requireExplicitKey(getKey: () => string | null | undefined, what = 'this action',
  opts: { allowKeylessLoopback?: () => boolean; allowKeyless?: () => boolean } = {}) {
  return (req: KeyReq, res: KeyRes, next: () => void) => {
    const key = getKey();
    const provided = extractApiKey(req);
    if (!provided && opts.allowKeyless?.()) return next();
    if (!key && opts.allowKeylessLoopback?.()) return next();
    if (!key) return res.status(403).json({ error: `${what} requires server.apiKey to be set`, code: 'forbidden' });
    if (!keyMatches(provided, key)) return res.status(401).json({ error: 'unauthorized' });
    next();
  };
}

/**
 * Per-IP limit on wrong keys at the dashboard login form, so the form can't be
 * used to guess the key: after `max` failures inside `windowMs` that IP is
 * refused until the window has passed. A correct key clears the IP's count.
 */
export class LoginThrottle {
  private fails = new Map<string, { n: number; first: number }>();
  constructor(private max = 10, private windowMs = 15 * 60 * 1000, private now = () => Date.now()) {}

  blocked(ip: string): boolean {
    const f = this.fails.get(ip);
    if (!f) return false;
    if (this.now() - f.first >= this.windowMs) { this.fails.delete(ip); return false; }
    return f.n >= this.max;
  }

  fail(ip: string): void {
    const t = this.now();
    const f = this.fails.get(ip);
    if (!f || t - f.first >= this.windowMs) this.fails.set(ip, { n: 1, first: t });
    else f.n++;
    if (this.fails.size > 1000) {
      for (const [k, v] of this.fails) if (t - v.first >= this.windowMs) this.fails.delete(k);
    }
  }

  reset(ip: string): void { this.fails.delete(ip); }
}
