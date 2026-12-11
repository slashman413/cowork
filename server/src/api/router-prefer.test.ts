import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { Store } from '../core/store.js';
import { EventBus } from '../core/events.js';
import { createApiRouter } from './router.js';
import type { Config } from '../types.js';

// V2-UI R2: reassign / edit carry routing PREFERENCES (prefer, continuedFromAgent), not pins.
async function withServer(fn: (call: (method: string, p: string, body?: any) => Promise<any>, store: Store) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-prefer-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'agencyAgents']) {
    paths[k] = path.join(root, k); fs.mkdirSync(paths[k], { recursive: true });
  }
  const store = new Store({ paths, platforms: {}, orchestration: { agents: {}, autoRoute: { mode: 'on', legacyPins: 'honor' } } } as unknown as Config, new EventBus());
  const app = express(); app.use(express.json()); app.use('/api', createApiRouter(store, new EventBus()));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const call = async (method: string, p: string, body?: any) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  try { await fn(call, store); } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
const mk = { title: 't', description: 'd', from: { platform: 'test', agent: 'x' }, context: {} };

test('reassign with prefer: response + stored task carry the new preferences, pin cleared', async () => {
  await withServer(async (call, store) => {
    const c = await call('POST', '/inbox', { ...mk, context: { prefer: { local: false } } });
    assert.ok(c.status < 300, JSON.stringify(c.body));
    const id = c.body.id || c.body.task?.id;
    assert.ok(id, 'created id');
    const r = await call('POST', `/inbox/${id}/reassign`, { agent: '', prefer: { local: true, family: 'claude' }, continuedFromAgent: 'local-cc-opus-5-5' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.context.prefer, { local: true, family: 'claude' });
    assert.equal(r.body.context.continuedFromAgent, 'local-cc-opus-5-5');
    assert.ok(!r.body.context.agent, 'no pin');
    assert.deepEqual(store.getTask(id)!.context!.prefer, { local: true, family: 'claude' });
  });
});

test('edit with context.prefer sets, and null clears, the preferences', async () => {
  await withServer(async (call, store) => {
    const c = await call('POST', '/inbox', { ...mk, scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
    assert.equal(c.body.status ?? c.body.task?.status, 'scheduled');
    const id = c.body.id || c.body.task?.id;
    const e = await call('POST', `/inbox/${id}/edit`, { context: { prefer: { avoid: ['local-cc-opus-5-5'] } } });
    assert.equal(e.status, 200, JSON.stringify(e.body));
    assert.deepEqual(e.body.context.prefer, { avoid: ['local-cc-opus-5-5'] });
    const cl = await call('POST', `/inbox/${id}/edit`, { context: { prefer: null } });
    assert.equal(cl.status, 200);
    assert.equal(store.getTask(id)!.context!.prefer, undefined);
  });
});
