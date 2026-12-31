/**
 * Project-persistent files: `<paths.projects>/<project-id>/` (or `shared/`) is where a
 * task puts what must outlive it. No delete path may reach it, and every local run must
 * be told where it is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Workspaces } from './workspaces.js';
import { Dispatcher } from './dispatcher.js';
import { projectFilesDir } from './project-files.js';
import type { Config, Task } from '../types.js';

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-project-files-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'projects', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    server: { port: 0 }, paths, platforms: {}, inbox: { maxRetries: 3 },
    orchestration: { agents: {}, roles: {}, roleChains: {}, defaultRole: 'generalist' },
  } as unknown as Config;
  const eventBus = new EventBus();
  const store = new Store(config, eventBus);
  store.initialize();
  const projects = new Workspaces(paths.projects, store, eventBus);
  projects.attachToEventBus();
  return { root, paths, config, store, eventBus, projects, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Give a task artifacts, plus a persistent file and a link to it from inside the artifacts. */
function seedFiles(env: ReturnType<typeof makeEnv>, taskId: string, projectId?: string): string {
  const dir = projectFilesDir(env.config, projectId);
  fs.mkdirSync(dir, { recursive: true });
  const kept = path.join(dir, `pipeline-${taskId}.py`);
  fs.writeFileSync(kept, 'print("live")\n');
  const art = path.join(env.paths.artifacts, taskId);
  fs.mkdirSync(art, { recursive: true });
  fs.writeFileSync(path.join(art, 'scratch.txt'), 'x');
  fs.symlinkSync(dir, path.join(art, 'project'));
  return kept;
}

test('projectFilesDir: per project, shared without one, and never outside paths.projects', () => {
  const env = makeEnv();
  try {
    assert.equal(projectFilesDir(env.config, 'abc-123'), path.join(env.paths.projects, 'abc-123'));
    assert.equal(projectFilesDir(env.config), path.join(env.paths.projects, 'shared'));
    for (const bad of ['..', '../artifacts', 'a/b', '.', '', 'sessions']) {
      assert.equal(projectFilesDir(env.config, bad), path.join(env.paths.projects, 'shared'), JSON.stringify(bad));
    }
  } finally { env.cleanup(); }
});

test('deleting a task, session or project, and purging, all leave project-persistent files alone', () => {
  const env = makeEnv();
  try {
    const { store, projects } = env;
    const ws = projects.createWorkspace({ name: 'P' });
    const { session, task } = projects.createSession(ws.id, { title: 'S', prompt: 'go' }) as any;
    const plain = projects.createWorkspaceTask(ws.id, { title: 'one', description: 'd' });
    const run = store.createTask({ title: 'run', description: 'd', from: { platform: 't', agent: 'a' }, context: { scheduledParentId: 'x' } } as any);
    const kept = [seedFiles(env, plain.id, ws.id), seedFiles(env, run.id), seedFiles(env, task.id, ws.id)];
    const intact = (after: string) => { for (const f of kept) assert.equal(fs.readFileSync(f, 'utf-8'), 'print("live")\n', `${f} after ${after}`); };

    assert.equal(store.deleteTask(plain.id).artifacts, true);
    intact('deleteTask');

    const old = store.getTask(run.id)!;
    old.status = 'done';
    old.completedAt = new Date(Date.now() - 40 * 86400000).toISOString();
    store.saveTask(old);
    assert.equal(store.purgeTasks({ olderThanDays: 30 }).purged.length, 1);
    intact('purgeTasks');

    assert.equal(projects.deleteSession(session.id, { deleteTasks: true }).deletedTasks, 1);
    assert.equal(fs.existsSync(path.join(env.paths.artifacts, task.id)), false, 'the task files themselves are gone');
    intact('deleteSession');

    assert.equal(projects.deleteWorkspace(ws.id).deleted, true);
    intact('deleteWorkspace');
  } finally { env.cleanup(); }
});

test('a persistent folder beside the project records is not read as a project', () => {
  const env = makeEnv();
  try {
    const ws = env.projects.createWorkspace({ name: 'P' });
    fs.mkdirSync(projectFilesDir(env.config, ws.id), { recursive: true });
    fs.mkdirSync(projectFilesDir(env.config), { recursive: true });
    assert.deepEqual(env.projects.listWorkspaces().map(w => w.id), [ws.id]);
  } finally { env.cleanup(); }
});

test('local prompts name the project-persistent folder; remote prompts do not', () => {
  const env = makeEnv();
  try {
    const dispatcher = new Dispatcher(env.config, env.store, env.eventBus);
    const prompt = (task: Task, agentId: string) => (dispatcher as any).buildPrompt(task, { persona: 'generalist', isRoster: false, exec: 'claude', agentId }) as string;
    const ws = env.projects.createWorkspace({ name: 'P' });
    const inProject = env.projects.createWorkspaceTask(ws.id, { title: 't', description: 'd' });
    const alone = env.store.createTask({ title: 't', description: 'd', from: { platform: 't', agent: 'a' } } as any);

    assert.ok(prompt(inProject, 'local-x').includes(projectFilesDir(env.config, ws.id)));
    assert.ok(prompt(alone, 'local-x').includes(projectFilesDir(env.config)));
    assert.ok(!prompt(inProject, 'remote-x').includes(env.paths.projects), 'a remote agent cannot see this host');
  } finally { env.cleanup(); }
});
