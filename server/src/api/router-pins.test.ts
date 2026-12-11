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

// Cowork v2.0 legacy-pin window (CEO decision 3): converted with Deprecation/Sunset for 7 days after P2, then 400.
async function withServer(autoRoute: Record<string, any>, fn: (post: (body: any) => Promise<Response>) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-pins-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'workflows', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const store = new Store({ paths, platforms: {}, orchestration: { agents: {}, autoRoute } } as unknown as Config, new EventBus());
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(store, new EventBus()));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const post = (body: any) => fetch(`${base}/inbox`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try { await fn(post); } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
const task = (context: any) => ({ title: 't', description: 'd', from: { platform: 'test', agent: 'x' }, context });

test('POST /inbox pin inside the window: accepted with Deprecation + Sunset headers', async () => {
  const shipped = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await withServer({ mode: 'on', legacyPins: 'convert', p2ShippedAt: shipped }, async post => {
    const r = await post(task({ agent: 'local-cc-opus-5-5' }));
    assert.ok(r.status < 300, `status ${r.status}`);
    assert.equal(r.headers.get('deprecation'), 'true');
    assert.equal(new Date(r.headers.get('sunset')!).getTime(), new Date(Date.parse(shipped) + 7 * 86_400_000).setMilliseconds(0));
    const ok = await post(task({ requirements: { role: 'feature', primary: 'code', constraints: [], source: 'template' } }));
    assert.equal(ok.headers.get('deprecation'), null, 'requirements-only tasks carry no deprecation');
  });
});

test('POST /inbox pin after the 7-day window: 400 AGENT_PIN_REMOVED', async () => {
  await withServer({ mode: 'on', legacyPins: 'convert', p2ShippedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }, async post => {
    const r = await post(task({ agent: 'local-cc-opus-5-5' }));
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as any).code, 'AGENT_PIN_REMOVED');
    const auto = await post(task({ agent: 'local-cc-opus-5-5', agentAuto: true }));
    assert.ok(auto.status < 300, 'dispatcher-published (agentAuto) wire field still accepted');
  });
});

test('POST /inbox pin with routing off: unchanged pre-v2 behaviour', async () => {
  await withServer({ mode: 'off' }, async post => {
    const r = await post(task({ agent: 'local-cc-opus-5-5' }));
    assert.ok(r.status < 300);
    assert.equal(r.headers.get('deprecation'), null);
  });
});
