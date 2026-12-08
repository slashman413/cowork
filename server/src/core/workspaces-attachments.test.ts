import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Store } from './store.js';
import { EventBus } from './events.js';
import { Dispatcher } from './dispatcher.js';
import { Workspaces } from './workspaces.js';
import type { Config } from '../types.js';

// Project Sessions: files attached in the session composer (attach button,
// clipboard paste, drag-and-drop) reach the turn's task as input files the agent
// is pointed at, and stay visible in later turns' history.

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ws-attach-'));
  const paths: any = {};
  for (const k of ['inbox', 'artifacts', 'inputs', 'status', 'decisions', 'goals', 'workspaces', 'agencyAgents']) {
    paths[k] = path.join(root, k);
    fs.mkdirSync(paths[k], { recursive: true });
  }
  const config = {
    server: { port: 6868, host: '127.0.0.1' },
    paths,
    platforms: {},
    inbox: { maxRetries: 3 },
    orchestration: { maxConcurrent: 2, agents: { 'local-cc-opus-5-5': { location: 'local', exec: 'claude', model: 'claude-opus-5-5' } }, roleChains: {} },
  } as unknown as Config;
  const eventBus = new EventBus();
  const store = new Store(config, eventBus);
  store.initialize();
  const workspaces = new Workspaces(paths.workspaces, store, eventBus);
  workspaces.attachToEventBus();
  const dispatcher = new Dispatcher(config, store, eventBus);
  return { store, workspaces, dispatcher, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// 1x1 transparent PNG — what a pasted screenshot looks like on the wire.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('session message with attachments: files land in inputs/<task>, turn records them, prompt lists absolute paths', () => {
  const { store, workspaces, dispatcher, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Attach' });
    const { session } = workspaces.createSession(ws.id, { title: 'Bug triage' });
    const img = store.stageUpload('pasted-2026-12-08_10-00-00.png', PNG);
    const doc = store.stageUpload('spec.md', Buffer.from('# Spec\n'));

    const { turn, task } = workspaces.sendMessage(session.id, {
      prompt: 'What is wrong in this screenshot?',
      inputs: [{ token: img.token, name: img.name }, { token: doc.token, name: doc.name }],
    });

    assert.deepEqual(task.context?.inputFiles, ['pasted-2026-12-08_10-00-00.png', 'spec.md']);
    assert.deepEqual(turn.inputs, ['pasted-2026-12-08_10-00-00.png', 'spec.md']);
    const dir = store.inputsPath(task.id)!;
    assert.ok(dir, 'inputs dir exists');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'pasted-2026-12-08_10-00-00.png')), PNG, 'image bytes intact');

    // The persisted session carries the attachment names (survives reload).
    const reloaded = workspaces.getSession(session.id)!;
    assert.deepEqual(reloaded.turns[0].inputs, ['pasted-2026-12-08_10-00-00.png', 'spec.md']);

    // The brief tells the agent to use them; the dispatcher prompt lists absolute paths.
    assert.match(task.description, /attached 2 file\(s\)/);
    const prompt: string = (dispatcher as any).buildPrompt(store.getTask(task.id), { persona: 'engineer', isRoster: false });
    assert.ok(prompt.includes(path.join(dir, 'pasted-2026-12-08_10-00-00.png')), 'prompt lists image absolute path');
    assert.ok(prompt.includes(path.join(dir, 'spec.md')), 'prompt lists doc absolute path');
  } finally { cleanup(); }
});

test('attachment-only message (pasted image, no text) is accepted with a default instruction', () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Attach' });
    const { session } = workspaces.createSession(ws.id, {});
    const img = store.stageUpload('pasted.png', PNG);
    const { turn, task } = workspaces.sendMessage(session.id, { prompt: '   ', inputs: [{ token: img.token, name: img.name }] });
    assert.equal(turn.prompt, 'Please review the attached file(s).');
    assert.deepEqual(task.context?.inputFiles, ['pasted.png']);
    // No text and no files is still rejected.
    assert.throws(() => workspaces.sendMessage(session.id, { prompt: '' }), /prompt/);
  } finally { cleanup(); }
});

test('later turns see earlier attachments in the carried-over history', () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Attach' });
    const { session } = workspaces.createSession(ws.id, {});
    const img = store.stageUpload('mockup.png', PNG);
    const first = workspaces.sendMessage(session.id, { prompt: 'Build this mockup', inputs: [{ token: img.token, name: img.name }] });
    const t1 = store.getTask(first.task.id)!;
    t1.status = 'done';
    t1.result = 'Built it.';
    store.saveTask(t1);
    const second = workspaces.sendMessage(session.id, { prompt: 'Make the header match the mockup more closely' });
    const abs = path.join(store.inputsPath(first.task.id)!, 'mockup.png');
    assert.ok(second.task.description.includes(abs), 'turn 2 brief references turn 1 attachment by absolute path');
  } finally { cleanup(); }
});

test('replying to a waiting turn with an attachment adds it to the waiting task before it resumes', () => {
  const { store, workspaces, cleanup } = makeEnv();
  try {
    const ws = workspaces.createWorkspace({ name: 'Attach' });
    const { session } = workspaces.createSession(ws.id, {});
    const { task } = workspaces.sendMessage(session.id, { prompt: 'Fix the layout bug' });
    const t = store.getTask(task.id)!;
    t.status = 'wait-input';
    t.interaction = { status: 'pending', fields: [{ id: 'q1', label: 'Which page?', type: 'text' }] } as any;
    store.saveTask(t);

    const img = store.stageUpload('broken-page.png', PNG);
    const out = workspaces.sendMessage(session.id, { prompt: 'This one', inputs: [{ token: img.token, name: img.name }] });

    assert.equal(out.task.id, task.id, 'same task resumes (no new turn)');
    assert.equal(out.task.status, 'pending');
    assert.deepEqual(out.task.context?.inputFiles, ['broken-page.png']);
    assert.match(String((out.task.context?.humanInput as any)?.['Which page?']), /This one[\s\S]*broken-page\.png/);
    assert.deepEqual(workspaces.getSession(session.id)!.turns.at(-1)!.inputs, ['broken-page.png']);
  } finally { cleanup(); }
});
