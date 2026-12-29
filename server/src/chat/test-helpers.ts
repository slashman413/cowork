import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from '../core/store.js';
import { EventBus } from '../core/events.js';
import type { Config } from '../types.js';

/** Test-only helpers for src/chat/*.test.ts (a temp Store and a scripted fetch). */

export function makeStore(): { store: Store; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-chat-'));
  const paths = {
    inbox: path.join(root, 'inbox'), artifacts: path.join(root, 'artifacts'), inputs: path.join(root, 'inputs'),
    status: path.join(root, 'status'), decisions: path.join(root, 'decisions'), workflows: path.join(root, 'workflows'),
    agencyAgents: path.join(root, 'agency-agents'),
  };
  for (const p of Object.values(paths)) fs.mkdirSync(p, { recursive: true });
  const config = { paths, orchestration: { agents: {} } } as unknown as Config;
  return { store: new Store(config, new EventBus()), root };
}

export interface FetchCall { url: string; method: string; headers: Record<string, string>; body: string; form?: FormData }
type Route = (call: FetchCall) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

/** A fetch that answers from `route` and records every call. */
export function fakeFetch(route: Route): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const f = (async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v);
    const call: FetchCall = { url: String(input), method: init.method || 'GET', headers, body: typeof init.body === 'string' ? init.body : '', ...(init.body instanceof FormData ? { form: init.body } : {}) };
    calls.push(call);
    const r = route(call) || { status: 404, body: { error: 'no route' } };
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { fetch: f, calls };
}

/** Minimal Express-like req/res pair for calling an adapter handler directly. */
export function mockReqRes(body: Buffer | string, headers: Record<string, string> = {}) {
  const res: any = { statusCode: 200, body: undefined as any, headersSent: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; res.headersSent = true; return res; };
  res.end = () => { res.headersSent = true; return res; };
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const req: any = { body: Buffer.isBuffer(body) ? body : Buffer.from(body), headers: lower, path: '/' };
  return { req, res };
}
