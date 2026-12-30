import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { parseCommand } from './commands.js';
import { ChatService, SendError, notifyKey, type ChatAdapter } from './service.js';
import { ChatState, type Destination } from './state.js';
import { loadChatConfig, missingFields, providerEnabled, allowPrompts, type ChatConfig } from './config.js';
import { makeStore } from './test-helpers.js';
import fs from 'fs';

const dest: Destination = { provider: 'line', id: 'U1', private: true };

function setup(extra: Partial<ChatConfig> = {}) {
  const { store, root } = makeStore();
  const stateFile = path.join(root, 'chat-state.json');
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test:6868', stateFile,
    providers: { line: { enabled: true, channelSecret: 's', channelAccessToken: 't', allowedUsers: ['alice'], admins: ['root'] } },
    ...extra,
  };
  const svc = new ChatService(cfg, store, new ChatState(stateFile));
  return { store, root, cfg, svc, stateFile };
}

const msg = (eventId: string, text: string, userId = 'alice') => ({ provider: 'line' as const, eventId, userId, text, dest });

test('parseCommand handles prefixes, mentions, bot suffixes and answer numbering', () => {
  assert.deepEqual(parseCommand('/run@CoworkBot build it'), { kind: 'run', prompt: 'build it' });
  assert.deepEqual(parseCommand('<at>Cowork</at> cowork status abc123'), { kind: 'status', taskId: 'abc123' });
  assert.deepEqual(parseCommand('answer abc #2 use blue'), { kind: 'answer', taskId: 'abc', answers: [{ field: 2, text: 'use blue' }] });
  assert.deepEqual(parseCommand('answer abc #1 red #2 next week'), { kind: 'answer', taskId: 'abc', answers: [{ field: 1, text: 'red' }, { field: 2, text: 'next week' }] });
  assert.deepEqual(parseCommand('answer abc 2 cats'), { kind: 'answer', taskId: 'abc', answers: [{ text: '2 cats' }] });
  assert.deepEqual(parseCommand('answer abc use #2 pencils'), { kind: 'answer', taskId: 'abc', answers: [{ text: 'use #2 pencils' }] });
  assert.equal(parseCommand('answer abc #1 '.trim()).kind, 'error');
  assert.equal(parseCommand('run').kind, 'error');
  assert.equal(parseCommand('').kind, 'help');
  assert.equal(parseCommand('dance').kind, 'unknown');
});

test('run creates exactly one task per provider event, even when the event is replayed', async () => {
  const { svc, store } = setup();
  const r1 = await svc.handle(msg('ev1', 'run write a haiku'));
  const r2 = await svc.handle(msg('ev1', 'run write a haiku'));
  assert.equal(r1, r2, 'replay returns the recorded reply');
  const tasks = store.listTasks({ tag: 'chat' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].from.agent, 'line:alice');
  assert.match(r1, new RegExp(`Created task ${tasks[0].id.slice(0, 8)}`));
  assert.doesNotMatch(r1, /https?:\/\/|#tasks\//, 'no dashboard link: chat users cannot open it');
});

test('a crash between createTask and the dedupe record still yields one task on replay', async () => {
  const { svc, store, cfg, stateFile } = setup();
  await svc.handle(msg('ev9', 'run thing'));
  const tid = store.listTasks({ tag: 'chat' })[0].id;
  // Simulate the crash: the dedupe entry is still "pending" (no reply recorded).
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
  raw.seen['line:ev9'] = { at: Date.now(), pending: true };
  fs.writeFileSync(stateFile, JSON.stringify(raw));
  const svc2 = new ChatService(cfg, store, new ChatState(stateFile));
  const r = await svc2.handle(msg('ev9', 'run thing'));
  assert.equal(store.listTasks({ tag: 'chat' }).length, 1);
  assert.match(r, new RegExp(tid.slice(0, 8)));
});

test('unauthorized users only get whoami/help; others cannot see a task they did not submit', async () => {
  const { svc, store } = setup();
  assert.match(await svc.handle(msg('e1', 'run hi', 'mallory')), /not authorized.*mallory/);
  assert.match(await svc.handle(msg('e2', 'whoami', 'mallory')), /user id: mallory/);
  assert.equal(store.listTasks({}).length, 0);
  await svc.handle(msg('e3', 'run mine'));
  const id = store.listTasks({})[0].id;
  const other = { ...msg('e4', `status ${id.slice(0, 8)}`, 'bob') };
  (svc as any).cfg.providers.line.allowedUsers.push('bob');
  assert.match(await svc.handle(other), /No task/);
  assert.match(await svc.handle(msg('e5', `status ${id.slice(0, 8)}`, 'root')), /pending/, 'admin sees any chat task');
  const web = store.createTask({ title: 'dashboard task', description: 'x', from: { platform: 'web', agent: 'u' }, to: {}, priority: 'normal' } as any);
  assert.match(await svc.handle(msg('e7', `status ${web.id.slice(0, 8)}`, 'root')), /No task/, 'admins cannot reach non-chat tasks');
  assert.match(await svc.handle(msg('e6', 'status')), /Your recent tasks/);
});

test('answer resumes a wait-input task once; replaying the answer does not re-submit', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('a1', 'run pick a colour'));
  const id = store.listTasks({})[0].id;
  store.parkForInput({ taskId: id, questions: ['Which colour?'] });
  assert.match(svc.statusText(store.getTask(id)!, dest), /1\. Which colour\?/);
  const r = await svc.handle(msg('a2', `answer ${id.slice(0, 8)} blue`));
  assert.match(r, /resumed/);
  const t = store.getTask(id)!;
  assert.equal(t.status, 'pending');
  assert.equal(t.context?.humanInput?.['Which colour?'], 'blue');
  assert.match(t.interaction!.submittedBy!, /alice via line/);
  assert.equal(await svc.handle(msg('a2', `answer ${id.slice(0, 8)} blue`)), r);
  assert.match(await svc.handle(msg('a3', `answer ${id.slice(0, 8)} red`)), /not waiting/);
});

test('reconcile notifies each transition once and survives a restart without re-sending', async () => {
  const { svc, store, cfg, stateFile } = setup();
  await svc.handle(msg('n1', 'run report'));
  const id = store.listTasks({})[0].id;
  assert.equal(svc.reconcile(), 0, 'pending tasks are not announced');
  store.parkForInput({ taskId: id, questions: ['Q?'] });
  assert.equal(svc.reconcile(), 1);
  assert.equal(svc.reconcile(), 0);
  await svc.handle(msg('n2', `answer ${id.slice(0, 8)} yes`));
  const t = store.getTask(id)!;
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = 'MARKER-42 all good';
  store.saveTask(t);
  const svc2 = new ChatService(cfg, store, new ChatState(stateFile));   // restart
  assert.equal(svc2.reconcile(), 1);
  assert.equal(svc2.reconcile(), 0);
  const texts = svc2.state.outbox().map(o => o.text);
  assert.match(texts[0], /needs your input/);
  assert.match(texts[1], /✅ Task .* done[\s\S]*MARKER-42/);
  // Same question asked again after an answer is a new notification.
  store.parkForInput({ taskId: id, questions: ['Q?'] });
  await svc2.handle(msg('n3', `answer ${id.slice(0, 8)} again`));
  store.parkForInput({ taskId: id, questions: ['Q?'] });
  assert.equal(svc2.reconcile(), 1);
});

test('excerpts are withheld from group destinations unless excerptsInGroups', async () => {
  const { svc, store } = setup();
  const group: Destination = { provider: 'line', id: 'C1', private: false };
  await svc.handle({ ...msg('g1', 'run x'), dest: group });
  const t = store.listTasks({})[0];
  t.status = 'done'; t.completedAt = 'now'; t.result = 'SECRET-RESULT'; store.saveTask(t);
  svc.reconcile();
  assert.doesNotMatch(svc.state.outbox()[0].text, /SECRET-RESULT/);
  t.status = 'done'; t.failed = true; t.completedAt = 'later'; store.saveTask(t);
  assert.equal(notifyKey(store.getTask(t.id)), 'failed:later');
});

test('deliver retries with backoff, marks gone destinations, and stops at the attempt cap', async () => {
  const { svc, store } = setup();
  const outcomes: Array<() => void> = [
    () => { throw new SendError('5xx', { retryable: true }); },
    () => {},
  ];
  let calls = 0;
  const adapter: ChatAdapter = { id: 'line', async send() { calls++; (outcomes.shift() || (() => {}))(); } };
  svc.registerAdapter(adapter);
  svc.state.enqueue(dest, 'hello', 'k1');
  await svc.deliver();
  assert.equal(svc.state.outbox()[0].status, 'pending');
  assert.equal(svc.state.outbox()[0].attempts, 1);
  await svc.deliver(Date.now() + 10 * 60_000);
  assert.equal(svc.state.outbox()[0].status, 'sent');
  assert.equal(calls, 2);

  const goneAdapter: ChatAdapter = { id: 'line', async send() { throw new SendError('blocked', { retryable: false, gone: true }); } };
  svc.registerAdapter(goneAdapter);
  svc.state.enqueue(dest, 'again', 'k2');
  await svc.deliver();
  assert.equal(svc.state.outbox()[1].status, 'dead');
  assert.equal(svc.state.isSuspended(dest), true);
  assert.equal(svc.retry(svc.state.outbox()[1].id), true);
  assert.equal(svc.state.isSuspended(dest), false);
  void store;
});

test('config: env secrets override the file; telegram prompts are off by default', () => {
  const { root } = makeStore();
  const file = path.join(root, 'chat.json');
  fs.writeFileSync(file, JSON.stringify({ providers: { telegram: { enabled: true }, discord: { enabled: true, applicationId: 'a' } } }));
  const cfg = loadChatConfig(file, { COWORK_TELEGRAM_BOT_TOKEN: '123:abc' } as any);
  assert.equal(providerEnabled(cfg, 'telegram'), true);
  assert.deepEqual(missingFields(cfg, 'discord'), ['publicKey', 'botToken']);
  assert.equal(providerEnabled(cfg, 'discord'), false);
  assert.equal(allowPrompts(cfg, 'telegram'), false);
  assert.equal(allowPrompts(cfg, 'teams'), true);
  assert.equal(cfg.stateFile, path.join(root, 'chat-state.json'));
});

test('several questions: partial answers are held and submitted together once all required ones are in', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('m1', 'run plan the trip'));
  const id = store.listTasks({})[0].id;
  const sid = id.slice(0, 8);
  store.parkForInput({ taskId: id, questions: ['Where to?', 'When?'] });
  // Answer the optional second question first: saved, task still waiting, nothing lost.
  assert.match(await svc.handle(msg('m2', `answer ${sid} #2 in May`)), /resumes once these are answered:\n1\. Where to\?/);
  assert.equal(store.getTask(id)!.status, 'wait-input');
  assert.match(await svc.handle(msg('m3', `answer ${sid} Kyoto`)), /resumed/);
  const t = store.getTask(id)!;
  assert.equal(t.status, 'pending');
  assert.deepEqual(t.context?.humanInput, { 'Where to?': 'Kyoto', 'When?': 'in May' });
  // Both at once.
  store.parkForInput({ taskId: id, questions: ['A?', 'B?'] });
  assert.match(await svc.handle(msg('m4', `answer ${sid} #1 yes #2 no`)), /resumed/);
  assert.equal(store.getTask(id)!.context?.humanInput?.['B?'], 'no');
  assert.match(await svc.handle(msg('m5', `answer ${sid} #9 x`)), /not waiting/);
});

test('a question answered on the dashboard and asked again is announced again', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('r1', 'run x'));
  const id = store.listTasks({})[0].id;
  store.parkForInput({ taskId: id, questions: ['Same?'] });
  assert.equal(svc.reconcile(), 1);
  store.submitInteraction({ taskId: id, responses: { q1: 'via dashboard' } });
  assert.equal(svc.reconcile(), 0);
  store.parkForInput({ taskId: id, questions: ['Same?'] });
  assert.equal(svc.reconcile(), 1);
});

test('config: <field>File reads a secret from disk; env still wins; a missing file leaves the field missing', () => {
  const { root } = makeStore();
  const secret = path.join(root, 'teams-cred');
  fs.writeFileSync(secret, '  s3cret-value \n');
  const file = path.join(root, 'chat.json');
  fs.writeFileSync(file, JSON.stringify({ providers: {
    teams: { enabled: true, appId: 'app', appPasswordFile: secret },
    discord: { enabled: true, applicationId: 'a', publicKey: 'k', botTokenFile: path.join(root, 'nope') },
  } }));
  const cfg = loadChatConfig(file, {} as any);
  assert.equal((cfg.providers!.teams as any).appPassword, 's3cret-value');
  assert.equal(providerEnabled(cfg, 'teams'), true);
  assert.deepEqual(missingFields(cfg, 'discord'), ['botToken']);
  const viaEnv = loadChatConfig(file, { COWORK_TEAMS_APP_PASSWORD: 'from-env' } as any);
  assert.equal((viaEnv.providers!.teams as any).appPassword, 'from-env');
  fs.writeFileSync(secret, '\n');
  assert.deepEqual(missingFields(loadChatConfig(file, {} as any), 'teams'), ['appPassword']);
});

test('config: a chat.json that is not an object disables chat instead of crashing', () => {
  const { root } = makeStore();
  const file = path.join(root, 'chat.json');
  for (const bad of ['"x"', 'true', '5', '[]', 'null']) {
    fs.writeFileSync(file, bad);
    const cfg = loadChatConfig(file, {} as any);
    assert.equal(cfg.enabled, false, bad);
    assert.deepEqual(cfg.providers, {});
  }
});

test('review round 2: stale partials never leak into a later round; "#42" inside an answer is text', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('p1', 'run y'));
  const id = store.listTasks({})[0].id;
  const sid = id.slice(0, 8);
  store.parkForInput({ taskId: id, questions: ['Q1?', 'Q2?'] });
  svc.reconcile();
  await svc.handle(msg('p2', `answer ${sid} #2 OLD`));
  store.submitInteraction({ taskId: id, responses: { q1: 'dash' } });      // answered on the dashboard
  svc.reconcile();
  store.parkForInput({ taskId: id, questions: ['Q1?', 'Q2?'] });
  svc.reconcile();
  await svc.handle(msg('p3', `answer ${sid} #1 new`));
  assert.equal(store.getTask(id)!.interaction!.fields.find(f => f.id === 'q2')!.value, undefined, 'OLD did not carry over');
  store.parkForInput({ taskId: id, questions: ['Q1?', 'Q2?'] });
  svc.reconcile();
  assert.match(await svc.handle(msg('p4', `answer ${sid} #1 see issue #42 for details`)), /resumed/);
  assert.equal(store.getTask(id)!.context?.humanInput?.['Q1?'], 'see issue #42 for details');
});

test('attention parity: DONE_WITH_CONCERNS posts its own message with the unproven stage; BLOCKED says blocked', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('c1', 'run deploy it'));
  const t = store.listTasks({ tag: 'chat' })[0];
  t.status = 'done'; t.completedAt = 'c-1'; t.result = 'shipped';
  t.context = { ...(t.context || {}), resultStatus: 'DONE_WITH_CONCERNS', concerns: 'Delivery: deploy not proven.', deliveryGaps: ['deploy'] };
  store.saveTask(t);
  assert.equal(notifyKey(store.getTask(t.id)), 'concerns:c-1');
  assert.equal(svc.reconcile(), 1);
  const text = svc.state.outbox().at(-1)!.text;
  assert.match(text, /⚠️ Task .* done with concerns/);
  assert.match(text, /Not proven: deploy/);

  await svc.handle(msg('c2', 'run need creds'));
  const b = store.listTasks({ tag: 'chat' }).find(x => x.id !== t.id)!;
  b.status = 'done'; b.completedAt = 'b-1'; b.result = 'FAILED — STATUS: BLOCKED';
  b.context = { ...(b.context || {}), resultStatus: 'BLOCKED', blockedReason: 'no deploy key' };
  store.saveTask(b);
  assert.equal(svc.reconcile(), 1);
  assert.match(svc.state.outbox().at(-1)!.text, /❌ Task .* blocked[\s\S]*Blocked: no deploy key/);
});

test('attention parity: a completion already announced under its old label is not re-posted after upgrade', async () => {
  const { svc, store } = setup();
  await svc.handle(msg('u1', 'run x'));
  const t = store.listTasks({ tag: 'chat' })[0];
  t.status = 'done'; t.completedAt = 'u-1'; t.result = 'ok';
  t.context = { ...(t.context || {}), resultStatus: 'DONE_WITH_CONCERNS', concerns: 'gap' };
  store.saveTask(t);
  svc.state.setLinkKey(t.id, 'done:u-1');   // what the old notifyKey recorded for this completion
  assert.equal(svc.reconcile(), 0, 'no second message for the same completion');
  assert.equal(svc.state.getLink(t.id)!.lastKey, 'concerns:u-1', 're-labelled');
  t.completedAt = 'u-2'; store.saveTask(t);
  assert.equal(svc.reconcile(), 1, 'a new completion still notifies');
});
