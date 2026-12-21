import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import http from 'http';
import https from 'https';
import { URL } from 'url';
import type { ServiceConfig } from '../types.js';

const pexecFile = promisify(execFile);

/**
 * Server-side reachability probe for the Portal's self-hosted services.
 *
 * The dashboard is usually opened from another machine, so the browser can't
 * reliably reach a service's loopback URL and cross-origin checks just trip
 * CORS. The server, however, runs ON the host — so it probes each service's
 * real (localhost) URL here and reports up/down to the UI. Any HTTP response
 * (even 401/403/404) means the port is open and something is listening, so the
 * service counts as online; a connection error or timeout is offline. So is a
 * gateway error (502/503/504): that is a reverse proxy answering for a backend
 * that is down (e.g. Eigent's web proxy while its Brain is dead), and the app
 * behind the card is not usable.
 *
 * Per ServiceConfig semantics, a service with `enabled: false` is listed but
 * never probed — it's reported as disabled rather than offline. `probe` may
 * point the check at a different URL, or turn it off (reason "not probed").
 */

export interface ServiceStatus {
  key: string;
  /** Whether the operator monitors this service (config `enabled`). */
  enabled: boolean;
  /** True when the port answered; false when unreachable OR not probed. */
  online: boolean;
  /** HTTP status code if we got a response, else null. */
  code: number | null;
  /** Round-trip in ms, or null when not probed. */
  ms: number | null;
  /** Short reason when not online (timeout / unreachable / disabled / no url). */
  reason?: string;
  /** systemd --user unit backing this service, when one is configured. Presence
   *  is what tells the UI to render Start/Stop/Restart controls for the card. */
  unit?: string;
  /** Whether boot-autostart Enable/Disable is exposed for this unit. */
  controllable?: boolean;
  /** Runtime unit state: active | inactive | failed | activating | unknown. */
  active?: string;
  /** Boot-autostart state: enabled | disabled | static | masked | unknown. */
  autostart?: string;
}

/** Result of an in-process health check for a feature this server serves itself. */
export interface LocalHealth { ok: boolean; reason?: string }

/**
 * In-process health checks, keyed by the same-origin path a portal.json entry
 * names as its `probe` (e.g. "probe": "/api/obsidian"). The server registers
 * checks for the features it serves itself; which Portal entry uses one is
 * decided in portal.json only — no entry key is named in code.
 */
export type LocalHealthChecks = Record<string, () => LocalHealth | Promise<LocalHealth>>;

export async function probeServices(
  services: Record<string, ServiceConfig> | undefined,
  timeoutMs = 2500,
  localChecks: LocalHealthChecks = {},
): Promise<Record<string, ServiceStatus>> {
  // services comes from portal.json (core/portal-config.ts) — the same catalog
  // the Portal renders, so every card has a matching probe result.
  const entries = Object.entries(services || {});
  const results = await Promise.all(entries.map(([key, svc]) => probeOne(key, svc, timeoutMs, localChecks)));
  const out: Record<string, ServiceStatus> = {};
  for (const r of results) out[r.key] = r;
  return out;
}

/**
 * Unit-name shape guard. Units come from config, never from a request, so this
 * is defense-in-depth: it keeps a malformed config entry from ever reaching
 * systemctl and bounds what the reachability decorator will query.
 */
export const UNIT_RE = /^[A-Za-z0-9@._:-]+\.(service|socket|timer|target)$/;

/**
 * `systemctl --user <subcmd> <unit>` state for one unit. is-active / is-enabled
 * signal state via EXIT CODE (non-zero = inactive/disabled/failed), so a
 * rejection is normal here, not an error — we read the trimmed stdout regardless
 * and only fall back to "unknown" when there is nothing to read.
 */
async function systemctlQuery(subcmd: 'is-active' | 'is-enabled', unit: string): Promise<string> {
  try {
    const { stdout } = await pexecFile('systemctl', ['--user', subcmd, unit], { timeout: 4000 });
    return stdout.trim() || 'unknown';
  } catch (e: any) {
    const s = String(e?.stdout || '').trim();
    return s || 'unknown'; // "inactive" / "failed" / "disabled" / "static" arrive here
  }
}

/** Read runtime (active) and boot-autostart (enabled) state for a --user unit. */
export async function unitState(unit: string): Promise<{ active: string; autostart: string }> {
  if (!UNIT_RE.test(unit)) return { active: 'unknown', autostart: 'unknown' };
  const [active, autostart] = await Promise.all([
    systemctlQuery('is-active', unit),
    systemctlQuery('is-enabled', unit),
  ]);
  return { active, autostart };
}

/** Proxy-says-the-backend-is-down statuses: the port answers, the app doesn't. */
const GATEWAY_DOWN = new Set([502, 503, 504]);

function expandHome(file: string): string {
  return file.startsWith('~') ? `${os.homedir()}${file.slice(1)}` : file;
}

/**
 * Make a status-only request. Node's built-in fetch does not expose a per-
 * request CA option, so HTTPS probes with a configured private CA use the
 * native https client instead of weakening TLS verification process-wide.
 */
function requestStatus(url: string, timeoutMs: number, caCert?: string): Promise<number> {
  const parsed = new URL(url);
  const transport = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
  if (!transport) return Promise.reject(new Error('unsupported protocol'));
  const ca = parsed.protocol === 'https:' && caCert ? fs.readFileSync(expandHome(caCert)) : undefined;
  return new Promise<number>((resolve, reject) => {
    const req = transport.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      ...(ca ? { ca } : {}),
    }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

async function probeOne(key: string, svc: ServiceConfig, timeoutMs: number, localChecks: LocalHealthChecks): Promise<ServiceStatus> {
  const enabled = svc?.enabled !== false;
  if (!svc?.url) return { key, enabled, online: false, code: null, ms: null, reason: 'no url' };
  if (!enabled) return { key, enabled, online: false, code: null, ms: null, reason: 'disabled' };
  // probe:false opts out. A same-origin path (e.g. "/api/obsidian") names one
  // of this server's in-process health checks; any other relative url is a
  // page this dashboard serves and has no separate host to probe.
  const url = svc.probe === false ? '' : (svc.probe || svc.url);
  const local = Object.prototype.hasOwnProperty.call(localChecks, url) ? localChecks[url] : undefined;
  if (local) {
    try {
      const h = await local();
      return { key, enabled, online: h.ok, code: null, ms: null, ...(h.ok || !h.reason ? {} : { reason: h.reason }) };
    } catch (e: any) {
      return { key, enabled, online: false, code: null, ms: null, reason: String(e?.message || e) };
    }
  }
  if (!/^https?:\/\//i.test(url)) return { key, enabled, online: false, code: null, ms: null, reason: 'not probed' };

  const started = Date.now();
  try {
    // The request does not follow redirects, so a login redirect still counts
    // as "up" without an extra hop; the status line is all we need.
    const code = await requestStatus(url, timeoutMs, svc.caCert);
    const ms = Date.now() - started;
    if (GATEWAY_DOWN.has(code)) {
      return { key, enabled, online: false, code, ms, reason: `upstream ${code}` };
    }
    return { key, enabled, online: true, code: code || null, ms };
  } catch (e: any) {
    const reason = e?.code === 'ETIMEDOUT' ? 'timeout' : (e?.cause?.code || e?.code || 'unreachable');
    return { key, enabled, online: false, code: null, ms: Date.now() - started, reason: String(reason) };
  }
}
