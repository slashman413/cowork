import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { LineAdapter, lineSignature } from './line.js';
import { ChatService } from './service.js';
import { ChatState } from './state.js';
import type { ChatConfig } from './config.js';
import { fakeFetch, makeStore, mockReqRes } from './test-helpers.js';

const SECRET = 'line-channel-secret';

function setup(pushStatus = 200) {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => {
    if (call.url === 'https://line.test/v2/bot/message/reply') return { body: {} };
    if (call.url === 'https://line.test/v2/bot/message/push') return { status: pushStatus, body: pushStatus === 200 ? { sentMessages: [{ id: '1' }] } : { message: 'x' } };
    return undefined;
  });
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test', stateFile: path.join(root, 'state.json'),
    providers: { line: { enabled: true, channelSecret: SECRET, channelAccessToken: 'line-token', allowedUsers: ['U-alice'], apiBase: 'https://line.test' } },
  };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const line = new LineAdapter(cfg.providers!.line!, svc, ff.fetch);
  svc.registerAdapter(line);
  return { store, svc, line, ff };
}

const textEvent = (id: string, text: string, over: Record<string, any> = {}) => ({
  type: 'message', webhookEventId: id, replyToken: `rt-${id}`, deliveryContext: { isRedelivery: false },
  source: { type: 'user', userId: 'U-alice' }, message: { type: 'text', id: `m-${id}`, text }, timestamp: Date.now(), mode: 'active', ...over,
});

async function post(line: LineAdapter, body: unknown, sig?: string) {
  const raw = Buffer.from(JSON.stringify(body));
  const { req, res } = mockReqRes(raw, { 'x-line-signature': sig ?? lineSignature(SECRET, raw) });
  await line.handler(req, res);
  await Promise.all([...line.inflight]);
  return res;
}

test('line: signature over raw bytes is required; console verify (empty batch) gets 200', async () => {
  const { line, store } = setup();
  assert.equal((await post(line, { destination: 'x', events: [] })).statusCode, 200);
  assert.equal((await post(line, { destination: 'x', events: [textEvent('e1', 'run hi')] }, 'AAAA')).statusCode, 401);
  const raw = Buffer.from(JSON.stringify({ events: [textEvent('e1', 'run hi')] }));
  const tampered = mockReqRes(Buffer.concat([raw, Buffer.from(' ')]), { 'x-line-signature': lineSignature(SECRET, raw) });
  await line.handler(tampered.req, tampered.res);
  assert.equal(tampered.res.statusCode, 401, 'one extra byte breaks the signature');
  assert.equal(store.listTasks({}).length, 0);
});

test('line: a text event creates a task and replies with the reply token; redelivery makes no duplicate', async () => {
  const { line, store, ff } = setup();
  const res = await post(line, { events: [textEvent('ev-1', 'run translate the memo')] });
  assert.equal(res.statusCode, 200);
  assert.equal(store.listTasks({ tag: 'chat-line' }).length, 1);
  const reply = ff.calls.find(c => c.url.endsWith('/reply'))!;
  assert.equal(reply.headers.authorization, 'Bearer line-token');
  const rb = JSON.parse(reply.body);
  assert.equal(rb.replyToken, 'rt-ev-1');
  assert.match(rb.messages[0].text, /Created task/);
  await post(line, { events: [textEvent('ev-1', 'run translate the memo', { deliveryContext: { isRedelivery: true } })] });
  assert.equal(store.listTasks({ tag: 'chat-line' }).length, 1);
  assert.equal(ff.calls.filter(c => c.url.endsWith('/reply')).length, 1, 'no reply attempt with a spent token');
});

test('line: completion is pushed once with a stable X-Line-Retry-Key; 409 counts as accepted', async () => {
  const { line, store, svc, ff } = setup();
  await post(line, { events: [textEvent('ev-2', 'run job')] });
  const t = store.listTasks({})[0];
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = 'LINE-MARKER'; store.saveTask(t);
  svc.reconcile();
  await svc.deliver();
  const push = ff.calls.find(c => c.url.endsWith('/push'))!;
  const body = JSON.parse(push.body);
  assert.equal(body.to, 'U-alice');
  assert.match(body.messages[0].text, /LINE-MARKER/);
  assert.equal(push.headers['x-line-retry-key'], svc.state.outbox()[0].retryKey);
  assert.equal(svc.state.outbox()[0].status, 'sent');

  const s409 = setup(409);
  s409.svc.state.enqueue({ provider: 'line', id: 'U-alice', private: true }, 'x', 'k');
  await s409.svc.deliver();
  assert.equal(s409.svc.state.outbox()[0].status, 'sent');
  void line;
});

test('line: group commands use the group as destination; unfollow suspends; 429 backs off', async () => {
  const { line, store, svc } = setup(429);
  const grp = { source: { type: 'group', groupId: 'C-grp', userId: 'U-alice' } };
  await post(line, { events: [
    textEvent('g0', 'lunch anyone?', grp),
    textEvent('g0c', 'cowork is nice', grp),
    textEvent('g0b', 'run is what I did this morning', { source: { type: 'group', groupId: 'C-grp', userId: 'U-stranger' } }),
  ] });
  assert.equal(store.listTasks({}).length, 0, 'group chatter is ignored');
  await post(line, { events: [textEvent('g1', '@Cowork run in group', { ...grp, message: { type: 'text', id: 'm', text: '@Cowork run in group',
    mention: { mentionees: [{ index: 0, length: 7, type: 'user', isSelf: true }] } } })] });
  assert.equal(store.listTasks({})[0]?.description, 'in group', 'mention of the bot is stripped');
  await post(line, { events: [textEvent('g2', 'cowork status', grp)] });
  const t = store.listTasks({})[0];
  assert.equal(svc.state.getLink(t.id)!.dest.id, 'C-grp');
  assert.equal(svc.state.getLink(t.id)!.dest.private, false);
  svc.state.enqueue({ provider: 'line', id: 'C-grp', private: false }, 'x', 'k');
  await svc.deliver();
  const o = svc.state.outbox()[0];
  assert.equal(o.status, 'pending');
  assert.ok(o.nextAt - Date.now() > 10 * 60_000, 'quota/rate 429 waits ~15 min');
  await post(line, { events: [{ type: 'unfollow', webhookEventId: 'u1', source: { type: 'user', userId: 'U-alice' } }] });
  assert.equal(svc.state.isSuspended({ provider: 'line', id: 'U-alice' }), true);
});

test('line: events older than the dedupe window are dropped (replayed captured bytes)', async () => {
  const { line, store } = setup();
  await post(line, { events: [textEvent('old', 'run stale', { timestamp: Date.now() - 4 * 24 * 3600_000 })] });
  assert.equal(store.listTasks({}).length, 0);
});
