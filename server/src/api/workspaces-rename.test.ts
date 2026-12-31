import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { Store } from '../core/store.js';
import { EventBus } from '../core/events.js';
import { Workspaces } from '../core/workspaces.js';
import { createWorkspaceRouter } from './workspaces.js';
import type { Config } from '../types.js';

test('PATCH /sessions/:id renames a project session (normalized, persisted, validated)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ws-rename-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const eventBus = new EventBus();
  const store = new Store({ paths, platforms: {}, orchestration: { agents: {} } } as unknown as Config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  const app = express();
  app.use(express.json());
  app.use('/api', createWorkspaceRouter(workspaces));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const req = async (method: string, url: string, body?: any) => {
    const res = await fetch(base + url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() as any };
  };


  try {
    const ws = await req('POST', '/workspaces', { name: 'rename-ws' });
    const created = await req('POST', `/workspaces/${ws.data.id}/sessions`, { title: 'New session' });
    assert.equal(created.status, 201);
    const sid = created.data.session.id;

    // Rename: whitespace and newlines collapse to a single trimmed line.
    const renamed = await req('PATCH', `/sessions/${sid}`, { title: '  Release\n  planning   v2  ' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.title, 'Release planning v2');

    // Persisted: visible via detail, the workspace list (sidebar), and the scoped session list.
    assert.equal((await req('GET', `/sessions/${sid}`)).data.title, 'Release planning v2');
    const list = await req('GET', '/workspaces');
    assert.equal(list.data[0].sessions.find((s: any) => s.id === sid).title, 'Release planning v2');
    const scoped = await req('GET', `/workspaces/${ws.data.id}/sessions`);
    assert.equal(scoped.data.sessions.find((s: any) => s.id === sid).title, 'Release planning v2');
    // /projects is the same resource under its current name.
    assert.deepEqual((await req('GET', '/projects')).data, list.data);
    assert.equal((await req('GET', `/projects/${ws.data.id}`)).data.id, ws.data.id);
    assert.equal((await req('GET', '/projects/nope')).data.error, 'Project not found');
    // Survives a fresh Workspaces instance (on-disk).
    const reloaded = new Workspaces(paths.workspaces, store, eventBus);
    assert.equal(reloaded.getSession(sid)?.title, 'Release planning v2');

    // Long names are capped at 120 chars.
    const long = await req('PATCH', `/sessions/${sid}`, { title: 'x'.repeat(300) });
    assert.equal(long.status, 200);
    assert.equal(long.data.title.length, 120);

    // Blank / non-string names are rejected with 400 and leave the title unchanged.
    for (const bad of ['', '   \n\t ', null, 42]) {
      const r = await req('PATCH', `/sessions/${sid}`, { title: bad });
      assert.equal(r.status, 400, `title=${JSON.stringify(bad)} should 400`);
      assert.match(r.data.error, /title/);
    }
    assert.equal((await req('GET', `/sessions/${sid}`)).data.title, 'x'.repeat(120));

    // A PATCH without `title` (e.g. pin) does not touch the name.
    const pinned = await req('PATCH', `/sessions/${sid}`, { pinned: true });
    assert.equal(pinned.data.title, 'x'.repeat(120));

    // A user-chosen name is kept when the first message is sent (no auto-title overwrite).
    await req('PATCH', `/sessions/${sid}`, { title: 'My chosen name' });
    const sent = await req('POST', `/sessions/${sid}/messages`, { prompt: 'Do something completely different' });
    assert.equal(sent.status, 201);
    assert.equal(sent.data.session.title, 'My chosen name');

    // Unknown session → 404.
    assert.equal((await req('PATCH', '/sessions/nope', { title: 'x' })).status, 404);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
