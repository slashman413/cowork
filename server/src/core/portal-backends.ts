import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pathToFileURL } from 'url';
import express from 'express';
import type { PortalBackendConfig, ServiceConfig } from '../types.js';

/**
 * Portal plugin backends — the server half of a page plugin, declared in
 * portal.json and mounted at /api/<service key>/. The server names no plugin:
 * adding, removing, renaming or disabling a plugin's API is a portal.json edit
 * (hot-reloaded like the rest of the catalog), never a code change here.
 *
 *   "rea-video": { "url": "/rea-video.html",
 *     "backend": { "proxy": "http://127.0.0.1:8791/api", "tokenFile": "~/.config/rea-video.token" } }
 *   "fail2ban": { "url": "/fail2ban.html",
 *     "backend": { "module": "fail2ban/.server/index.mjs", "options": { … } } }
 *
 * proxy  — every request under /api/<key>/ is forwarded to <proxy>/<rest>
 *          (query kept, body streamed). The dashboard's own credentials (cookie,
 *          Authorization, X-API-Key) never leave this server; a bearer token for
 *          the upstream comes from `tokenFile`. Upstream Set-Cookie is dropped so
 *          a plugin can't overwrite the dashboard's auth cookie. Non-GET/HEAD
 *          requests must carry the API key explicitly (requireExplicitKey).
 * module — an ES module inside the portal-pages dir (keep it under a dot-dir,
 *          which the page plugin's static serving ignores) exporting
 *          `register(router, ctx)`. ctx gives it its key, options, plugin dir,
 *          express (plugins can't resolve the server's node_modules) and the
 *          server's security gates. The module is re-imported when its file's
 *          mtime changes; a module that fails to load answers 503, the server
 *          keeps running.
 *
 * Mount this AFTER every built-in /api route: a built-in route always wins a
 * name clash. Everything here sits behind the global /api key middleware.
 */

export interface PluginContext {
  /** portal.json service key; the plugin is mounted at /api/<key>/. */
  key: string;
  /** The plugin's directory under the portal-pages dir (first path segment of `module`). */
  pluginDir: string;
  /** Free-form JSON from portal.json backend.options. */
  options: Record<string, unknown>;
  express: typeof express;
  /** Demands the API key on the request itself (no soft mode); for mutating routes. */
  requireKey: express.RequestHandler;
  /** Refuses when secrets would cross the network in cleartext (no TLS on a network bind). */
  requireTls: express.RequestHandler;
  log: (msg: string) => void;
}

export interface PortalBackendsOptions {
  /** Current catalog (hot-reloaded portal.json). */
  services: () => Record<string, ServiceConfig>;
  /** Portal page plugins dir (~/.cowork/portal-pages). */
  pagesDir: () => string;
  requireKey: express.RequestHandler;
  requireTls: express.RequestHandler;
  log?: (msg: string) => void;
}

class PluginError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Request headers worth forwarding upstream. Credentials and hop-by-hop headers are not. */
const FORWARD_REQ = ['accept', 'accept-language', 'content-type', 'range', 'if-none-match', 'if-modified-since', 'if-range', 'cache-control'];
/** Response headers never copied back: hop-by-hop, framing (re-done by Node), cookies. */
const DROP_RES = new Set(['connection', 'keep-alive', 'transfer-encoding', 'set-cookie', 'set-cookie2', 'proxy-authenticate', 'trailer', 'upgrade']);

function hasBody(req: express.Request): boolean {
  const len = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (typeof len === 'string' && len !== '0');
}

function readToken(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try { return fs.readFileSync(expandHome(file), 'utf8').trim() || undefined; } catch { return undefined; }
}

/** Strip Cowork's ?apiKey= query credential before forwarding a request upstream. */
function stripAuthQuery(search: string): string {
  if (!search) return '';
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  if (!params.has('apiKey')) return search;
  params.delete('apiKey');
  const cleaned = params.toString();
  return cleaned ? `?${cleaned}` : '';
}

async function proxy(key: string, cfg: PortalBackendConfig, rest: string, req: express.Request, res: express.Response): Promise<void> {
  const target = cfg.proxy + rest;
  const headers: Record<string, string> = {};
  for (const h of FORWARD_REQ) {
    const v = req.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  headers['x-forwarded-for'] = req.ip || req.socket.remoteAddress || '';
  headers['x-forwarded-proto'] = req.protocol;
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
  const token = readToken(cfg.tokenFile);
  if (token) headers.authorization = `Bearer ${token}`;

  const init: RequestInit & { duplex?: 'half' } = { method: req.method, headers, redirect: 'manual' };
  if (!SAFE_METHODS.has(req.method)) {
    if (req.readableEnded) {
      // A global body parser already consumed it (express.json): send what it parsed.
      if (req.body !== undefined) {
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        init.body = buf as unknown as BodyInit;
        headers['content-length'] = String(buf.length);
      }
    } else if (hasBody(req)) {
      // Untouched stream (uploads): pass it through without buffering.
      if (typeof req.headers['content-length'] === 'string') headers['content-length'] = req.headers['content-length'];
      init.body = req as unknown as BodyInit;
      init.duplex = 'half';
    }
  }

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  init.signal = ac.signal;

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch (e: any) {
    if (ac.signal.aborted) return;
    const why = e?.cause?.code || e?.code || e?.message || String(e);
    res.status(503).json({ error: `${key} backend is not reachable at ${cfg.proxy} (${why})`, code: 'unavailable' });
    return;
  }

  res.status(upstream.status);
  // fetch() already decoded a compressed body, so its encoding/length no longer apply.
  const decoded = upstream.headers.has('content-encoding');
  upstream.headers.forEach((value, name) => {
    const n = name.toLowerCase();
    if (DROP_RES.has(n)) return;
    if (decoded && (n === 'content-encoding' || n === 'content-length')) return;
    res.setHeader(name, value);
  });
  if (!upstream.body || req.method === 'HEAD') { res.end(); return; }
  const body = Readable.fromWeb(upstream.body as any);
  body.on('error', () => res.destroy());
  body.pipe(res);
}

interface Loaded { stamp: string; router: Promise<express.Router> }

export function portalBackendsMiddleware(opts: PortalBackendsOptions): express.RequestHandler {
  const log = opts.log || ((m: string) => console.warn(m));
  const loaded = new Map<string, Loaded>();
  const reported = new Set<string>();

  /** Resolve + (re)load a module backend; cached per key until file or options change. */
  const moduleRouter = (key: string, cfg: PortalBackendConfig): Promise<express.Router> => {
    const pagesDir = opts.pagesDir();
    let root: string;
    let file: string;
    let st: fs.Stats;
    try {
      root = fs.realpathSync(pagesDir);
      file = fs.realpathSync(path.resolve(pagesDir, cfg.module!));
      st = fs.statSync(file);
    } catch {
      return Promise.reject(new PluginError(503, 'plugin-missing',
        `${key}: plugin backend ${cfg.module} is not installed in ${pagesDir}`));
    }
    if (!file.startsWith(root + path.sep)) {
      return Promise.reject(new PluginError(503, 'plugin-error', `${key}: plugin backend resolves outside ${pagesDir}`));
    }
    const stamp = `${file}|${st.mtimeMs}|${JSON.stringify(cfg.options || {})}`;
    const hit = loaded.get(key);
    if (hit && hit.stamp === stamp) return hit.router;

    const pluginDir = path.join(root, path.relative(root, file).split(path.sep)[0]);
    const router = (async () => {
      const mod = await import(`${pathToFileURL(file).href}?v=${st.mtimeMs}`);
      const register = mod.register || mod.default?.register || (typeof mod.default === 'function' ? mod.default : undefined);
      if (typeof register !== 'function') throw new Error(`${cfg.module} does not export register(router, ctx)`);
      const r = express.Router();
      const ctx: PluginContext = {
        key, pluginDir, options: cfg.options || {}, express,
        requireKey: opts.requireKey, requireTls: opts.requireTls,
        log: (m) => console.log(`[plugin ${key}] ${m}`),
      };
      await register(r, ctx);
      log(`portal plugin backend loaded: /api/${key}/ ← ${file}`);
      return r;
    })();
    router.catch(() => { /* reported per request */ });
    loaded.set(key, { stamp, router });
    return router;
  };

  return (req, res, next) => {
    const m = /^\/([A-Za-z0-9_-]{1,64})(\/.*)?$/.exec(req.path);
    if (!m) return next();
    const key = m[1];
    const svc = opts.services()[key];
    const cfg = svc && svc.enabled !== false ? svc.backend : undefined;
    if (!cfg) return next();

    const fail = (e: any) => {
      const status = e instanceof PluginError ? e.status : 503;
      const code = e instanceof PluginError ? e.code : 'plugin-error';
      const msg = e instanceof PluginError ? e.message : `${key}: plugin backend failed to load: ${e?.message || e}`;
      if (!reported.has(msg)) { reported.add(msg); log(msg); }
      if (!res.headersSent) res.status(status).json({ error: msg, code });
    };

    if (cfg.proxy) {
      const q = req.url.indexOf('?');
      const rest = (m[2] || '') + (q >= 0 ? stripAuthQuery(req.url.slice(q)) : '');
      const run = () => proxy(key, cfg, rest, req, res).catch(fail);
      if (SAFE_METHODS.has(req.method)) { void run(); return; }
      opts.requireKey(req, res, () => { void run(); });
      return;
    }

    moduleRouter(key, cfg).then((router) => {
      const { url, baseUrl } = req;
      req.url = req.url.slice(key.length + 1) || '/';
      if (!req.url.startsWith('/')) req.url = '/' + req.url;
      req.baseUrl = `${baseUrl}/${key}`;
      router(req, res, (err?: unknown) => {
        req.url = url;
        req.baseUrl = baseUrl;
        next(err);
      });
    }, fail);
  };
}
