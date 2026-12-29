import { SendError } from './service.js';

export type FetchFn = typeof fetch;

export interface HttpResult { status: number; body: any; headers: Headers }

export async function requestJson(fetchFn: FetchFn, url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; form?: Record<string, string>; multipart?: FormData; timeoutMs?: number; signal?: AbortSignal }): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(init.headers || {}) };
  let body: string | FormData | undefined;
  if (init.multipart) {
    body = init.multipart;   // fetch sets the multipart Content-Type with its boundary
  } else if (init.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  } else if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const signal = init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 15000);
  const res = await fetchFn(url, { method: init.method || (body ? 'POST' : 'GET'), headers, body, signal });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* keep text */ }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** Map a provider HTTP failure onto retry semantics shared by every adapter. */
export function sendErrorFor(provider: string, r: HttpResult, opts: { goneOn?: number[]; permanentOn?: number[]; retryAfterMs?: number } = {}): SendError {
  const desc = typeof r.body === 'string' ? r.body.slice(0, 200) : JSON.stringify(r.body).slice(0, 200);
  const msg = `${provider} HTTP ${r.status}: ${desc}`;
  if (r.status === 429) {
    const ra = opts.retryAfterMs ?? (Number(r.headers.get('retry-after')) * 1000 || 30_000);
    return new SendError(msg, { retryable: true, retryAfterMs: ra });
  }
  if ((opts.goneOn || []).includes(r.status)) return new SendError(msg, { retryable: false, gone: true });
  if ((opts.permanentOn || [400]).includes(r.status)) return new SendError(msg, { retryable: false });
  return new SendError(msg, { retryable: r.status >= 500 || r.status === 408 || r.status === 401 });
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
