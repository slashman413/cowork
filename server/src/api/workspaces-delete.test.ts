/**
 * DELETE /api/workspaces/:id — the "also delete related tasks" option.
 *  - default (no param) and ?deleteTasks=true: project, sessions and every child task are gone
 *  - ?deleteTasks=false: project + sessions gone, tasks kept with all project/session links cleared
 */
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
import { createApiRouter } from './router.js';
import { createWorkspaceRouter } from './workspaces.js';
import type { Config } from '../types.js';

async function withApp(fn: (h: { req: (m: string, u: string, b?: any) => Promise<{ status: number; data: any }>; store: Store; paths: any; deletedEvents: string[] }) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ws-del-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const eventBus = new EventBus();
  const deletedEvents: string[] = [];
  eventBus.on('taskDeleted', (e: any) => deletedEvents.push(e.payload.taskId));
  const store = new Store({ paths, platforms: {}, orchestration: { agents: {} } } as unknown as Config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(store, eventBus));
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
  try { await fn({ req, store, paths, deletedEvents }); } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function seedProject(req: any) {
  const ws = (await req('POST', '/workspaces', { name: 'del-proj', path: '/tmp/del-proj' })).data;
  const t1 = (await req('POST', `/workspaces/${ws.id}/tasks`, { title: 'child one', description: 'a' })).data;
  const t2 = (await req('POST', `/workspaces/${ws.id}/tasks`, { title: 'child two', description: 'b' })).data;
  const sess = (await req('POST', `/workspaces/${ws.id}/sessions`, { title: 'S', prompt: 'session turn' })).data;
  const other = (await req('POST', '/inbox', { title: 'unrelated', description: 'x', from: { platform: 't', agent: 'a' } })).data;
  return { ws, taskIds: [t1.id, t2.id, sess.task.id], sessionId: sess.session.id, otherId: other.id };
}

for (const mode of ['default', 'explicit-true'] as const) {
  test(`DELETE /workspaces/:id (${mode}) deletes the project, its sessions and all its child tasks`, async () => {
    await withApp(async ({ req, store, paths, deletedEvents }) => {
      const { ws, taskIds, sessionId, otherId } = await seedProject(req);
      // give one child an artifact dir to prove cleanup goes through Store.deleteTask
      fs.mkdirSync(path.join(paths.artifacts, taskIds[0]), { recursive: true });
      fs.writeFileSync(path.join(paths.artifacts, taskIds[0], 'out.md'), 'x');

      const url = mode === 'default' ? `/workspaces/${ws.id}` : `/workspaces/${ws.id}?deleteTasks=true`;
      const del = await req('DELETE', url);
      assert.equal(del.status, 200);
      assert.equal(del.data.ok, true);
      assert.equal(del.data.deletedTasks, 3);
      assert.equal(del.data.detachedTasks, 0);
      assert.equal(del.data.deletedSessions, 1);

      for (const id of taskIds) {
        assert.equal(store.getTask(id), null, `task ${id} should be deleted`);
        assert.equal((await req('GET', `/inbox/${id}`)).status, 404);
      }
      assert.deepEqual([...deletedEvents].sort(), [...taskIds].sort(), 'taskDeleted fired per child (dispatcher kills live agents)');
      assert.equal(fs.existsSync(path.join(paths.artifacts, taskIds[0])), false, 'artifacts removed');
      assert.ok(store.getTask(otherId), 'unrelated task untouched');
      assert.equal((await req('GET', `/workspaces/${ws.id}`)).status, 404);
      assert.equal((await req('GET', `/sessions/${sessionId}`)).status, 404);
    });
  });
}

for (const flag of ['?deleteTasks=false', '?deleteTasks=0', 'body:false'] as const) {
  test(`DELETE /workspaces/:id ${flag} keeps tasks and clears every project/session link`, async () => {
    await withApp(async ({ req, store, deletedEvents }) => {
      const { ws, taskIds, sessionId, otherId } = await seedProject(req);
      const del = flag === 'body:false'
        ? await req('DELETE', `/workspaces/${ws.id}`, { deleteTasks: false })
        : await req('DELETE', `/workspaces/${ws.id}${flag}`);
      assert.equal(del.status, 200);
      assert.equal(del.data.deletedTasks, 0);
      assert.equal(del.data.detachedTasks, 3);
      assert.deepEqual(deletedEvents, []);

      for (const id of taskIds) {
        const t = store.getTask(id)!;
        assert.ok(t, `task ${id} kept`);
        assert.equal(t.workspaceId, undefined);
        assert.equal(t.sessionId, undefined);
        for (const k of ['workspaceId', 'workspaceName', 'workspacePath', 'sessionId', 'sessionTitle', 'sessionTurnId', 'sessionTurnIndex']) {
          assert.equal(t.context?.[k], undefined, `context.${k} cleared on ${id}`);
        }
        const viaApi = await req('GET', `/inbox/${id}`);
        assert.equal(viaApi.status, 200);
      }
      // Kept tasks show up as unassigned, not under the dead project id.
      const unassigned = await req('GET', '/inbox?workspaceId=unassigned');
      const ids = new Set((unassigned.data.tasks || unassigned.data).map((t: any) => t.id));
      for (const id of taskIds) assert.ok(ids.has(id), `${id} listed as unassigned`);
      const scoped = await req('GET', `/inbox?workspaceId=${ws.id}`);
      assert.equal((scoped.data.tasks || scoped.data).length, 0);
      assert.ok(store.getTask(otherId));
      assert.equal((await req('GET', `/workspaces/${ws.id}`)).status, 404);
      assert.equal((await req('GET', `/sessions/${sessionId}`)).status, 404);
      // Project list still renders (no dangling reference errors)
      const list = await req('GET', '/workspaces');
      assert.equal(list.status, 200);
      assert.equal(list.data.length, 0);
    });
  });
}

test('DELETE /workspaces/:id on an unknown id is 404 for both modes', async () => {
  await withApp(async ({ req }) => {
    assert.equal((await req('DELETE', '/workspaces/nope')).status, 404);
    assert.equal((await req('DELETE', '/workspaces/nope?deleteTasks=false')).status, 404);
  });
});
