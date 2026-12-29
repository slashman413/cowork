import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { TelegramAdapter } from './telegram.js';
import { ChatService } from './service.js';
import { ChatState } from './state.js';
import type { ChatConfig, TelegramConfig } from './config.js';
import { fakeFetch, makeStore, mockReqRes } from './test-helpers.js';

const BASE = 'https://tg.test/bot123:SECRET';

function setup(tgOver: Partial<TelegramConfig> = {}, updates: any[][] = []) {
  const { store, root } = makeStore();
  const batches = [...updates];
  const ff = fakeFetch(call => {
    if (call.url === `${BASE}/getUpdates`) return { body: { ok: true, result: batches.shift() || [] } };
    if (call.url === `${BASE}/sendMessage`) return { body: { ok: true, result: { message_id: 7 } } };
    if (call.url === `${BASE}/deleteWebhook`) return { body: { ok: true, result: true } };
    return undefined;
  });
  const stateFile = path.join(root, 'state.json');
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test', stateFile,
    providers: { telegram: { enabled: true, botToken: '123:SECRET', allowedUsers: ['42'], allowPrompts: true, apiBase: 'https://tg.test', pollTimeoutSec: 0, ...tgOver } },
  };
  const svc = new ChatService(cfg, store, new ChatState(stateFile));
  const tg = new TelegramAdapter(cfg.providers!.telegram!, svc, ff.fetch);
  svc.registerAdapter(tg);
  return { store, svc, tg, ff, cfg, stateFile, root };
}

const upd = (id: number, text: string, chat: any = { id: 42, type: 'private' }, from: any = { id: 42, username: 'alice', is_bot: false }) =>
  ({ update_id: id, message: { message_id: id, date: 0, chat, from, text } });

test('telegram: polling handles a batch, checkpoints the offset and replies via sendMessage', async () => {
  const { tg, store, ff, svc } = setup({}, [[upd(100, '/run draft the newsletter'), upd(101, '/status')]]);
  assert.equal(await tg.pollOnce(), 2);
  assert.equal(svc.state.getCursor('telegram.offset'), 102);
  assert.equal(store.listTasks({ tag: 'chat-telegram' }).length, 1);
  const sends = ff.calls.filter(c => c.url.endsWith('/sendMessage')).map(c => JSON.parse(c.body));
  assert.equal(sends.length, 2);
  assert.equal(sends[0].chat_id, '42');
  assert.match(sends[0].text, /Created task/);
  assert.match(sends[1].text, /Your recent tasks/);
  await tg.pollOnce();
  const second = JSON.parse(ff.calls.filter(c => c.url.endsWith('/getUpdates'))[1].body);
  assert.equal(second.offset, 102, 'next poll asks for updates after the checkpoint');
});

test('telegram: an update re-read after a crash (offset not saved) does not create a second task', async () => {
  const { tg, store, svc, cfg, stateFile } = setup({}, [[upd(200, '/run once only')]]);
  await tg.pollOnce();
  svc.state.setCursor('telegram.offset', 200);    // crash before checkpoint
  const svc2 = new ChatService(cfg, store, new ChatState(stateFile));
  const ff2 = setup({}, [[upd(200, '/run once only')]]).ff;
  const tg2 = new TelegramAdapter(cfg.providers!.telegram!, svc2, ff2.fetch);
  await tg2.pollOnce();
  assert.equal(store.listTasks({ tag: 'chat-telegram' }).length, 1);
  void tg;
});

test('telegram: prompts are refused unless allowPrompts is set; groups need /commands; bots are ignored', async () => {
  const { tg, store, ff } = setup({ allowPrompts: undefined }, [[
    upd(1, '/run blocked by default'),
    upd(2, 'chatter in a group', { id: -100, type: 'supergroup' }),
    upd(3, '/whoami', { id: 42, type: 'private' }, { id: 9, is_bot: true }),
  ]]);
  await tg.pollOnce();
  assert.equal(store.listTasks({}).length, 0);
  const sends = ff.calls.filter(c => c.url.endsWith('/sendMessage')).map(c => JSON.parse(c.body).text);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /disabled for telegram/);
});

test('telegram: forum topic replies keep message_thread_id; 429 honours retry_after; 403 marks the chat gone', async () => {
  const { tg, svc, ff } = setup({}, [[upd(5, '/run topic job', { id: -200, type: 'supergroup' }, { id: 42, is_bot: false })]]);
  (ff.calls as any);
  const u = upd(5, '/run topic job', { id: -200, type: 'supergroup' }, { id: 42, is_bot: false });
  (u.message as any).message_thread_id = 77;
  await tg.processUpdate(u);
  const sent = JSON.parse(ff.calls.filter(c => c.url.endsWith('/sendMessage'))[0].body);
  assert.equal(sent.message_thread_id, 77);

  const { store, root } = makeStore();
  const errs = fakeFetch(call => call.url.endsWith('/sendMessage')
    ? (JSON.parse(call.body).chat_id === 'slow'
      ? { status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 33 } } }
      : { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } })
    : undefined);
  const svc2 = new ChatService({ stateFile: path.join(root, 's.json'), providers: {} }, store, new ChatState(path.join(root, 's.json')));
  svc2.registerAdapter(new TelegramAdapter({ botToken: '1:x', apiBase: 'https://tg.test' }, svc2, errs.fetch));
  svc2.state.enqueue({ provider: 'telegram', id: 'slow', private: true }, 'a', 'k1');
  svc2.state.enqueue({ provider: 'telegram', id: 'blocked', private: true }, 'b', 'k2');
  const before = Date.now();
  await svc2.deliver();
  const [slow, blocked] = svc2.state.outbox();
  assert.equal(slow.status, 'pending');
  assert.ok(slow.nextAt - before >= 33_000);
  assert.equal(blocked.status, 'dead');
  assert.equal(svc2.state.isSuspended({ provider: 'telegram', id: 'blocked' }), true);
  void svc;
});

test('telegram: webhook mode checks the secret token header', async () => {
  const { tg, store } = setup({ mode: 'webhook', webhookSecret: 'hook-secret' });
  const bad = mockReqRes(JSON.stringify(upd(9, '/run x')), { 'x-telegram-bot-api-secret-token': 'nope' });
  await tg.handler(bad.req, bad.res);
  assert.equal(bad.res.statusCode, 401);
  const good = mockReqRes(JSON.stringify(upd(9, '/run x')), { 'x-telegram-bot-api-secret-token': 'hook-secret' });
  await tg.handler(good.req, good.res);
  assert.equal(good.res.statusCode, 200);
  assert.equal(store.listTasks({}).length, 1);
});

test('telegram: an update that throws is skipped and the offset still advances', async () => {
  const { tg, svc, store } = setup({}, [[upd(300, '/run first'), upd(301, '/run second')]]);
  const orig = svc.handle.bind(svc);
  let n = 0;
  (svc as any).handle = async (m: any) => { if (n++ === 0) throw new Error('disk full'); return orig(m); };
  assert.equal(await tg.pollOnce(), 2);
  assert.equal(svc.state.getCursor('telegram.offset'), 302);
  assert.equal(store.listTasks({}).length, 1, 'the later update still ran');
});

test('telegram: a finished task posts its text, then result.md and outputs as documents; no dashboard link', async () => {
  const { tg, store, ff, svc, root } = setup({}, [[upd(300, '/run weekly report')]]);
  await tg.pollOnce();
  const t = store.listTasks({ tag: 'chat-telegram' })[0];
  const outDir = path.join(root, 'artifacts', t.id, 'outputs');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'report.md'), 'REPORT');
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = 'TG-RESULT'; t.outputs = ['report.md'];
  store.saveTask(t);
  ff.calls.length = 0;
  svc.reconcile();
  await svc.deliver();
  const urls = ff.calls.map(c => c.url.replace(BASE, ''));
  assert.deepEqual(urls, ['/sendMessage', '/sendDocument', '/sendDocument'], 'text first, then one upload per file');
  assert.doesNotMatch(JSON.parse(ff.calls[0].body).text, /https?:\/\/|#tasks\//);
  const docs = await Promise.all(ff.calls.slice(1).map(async c => [(c.form!.get('document') as File).name, await (c.form!.get('document') as File).text(), c.form!.get('chat_id')]));
  assert.deepEqual(docs, [['result.md', '# weekly report\n\nTG-RESULT\n', '42'], ['report.md', 'REPORT', '42']]);
  assert.equal(svc.state.outbox()[0].status, 'sent');
  // status <task> in the 1:1 chat re-sends the files after the reply.
  ff.calls.length = 0;
  await tg.processUpdate(upd(301, `/status ${t.id.slice(0, 8)}`));
  assert.deepEqual(ff.calls.map(c => c.url.replace(BASE, '')), ['/sendMessage', '/sendDocument', '/sendDocument']);
});

test('telegram: a failed document upload is logged and does not fail (or re-send) the delivery', async () => {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => call.url.endsWith('/sendMessage') ? { body: { ok: true, result: {} } } : call.url.endsWith('/sendDocument') ? { status: 413, body: { ok: false, description: 'Request Entity Too Large' } } : undefined);
  const cfg: ChatConfig = { stateFile: path.join(root, 's.json'), providers: { telegram: { enabled: true, botToken: '123:SECRET', allowedUsers: ['42'], apiBase: 'https://tg.test' } } };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const tg = new TelegramAdapter(cfg.providers!.telegram!, svc, ff.fetch);
  await tg.send({ provider: 'telegram', id: '42', private: true }, 'hi', undefined, { files: [{ name: 'big.zip', data: Buffer.from('x') }] });
  assert.deepEqual(ff.calls.map(c => c.url.replace(BASE, '')), ['/sendMessage', '/sendDocument']);
});
