import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DiscordAdapter, interactionText, COWORK_COMMAND } from './discord.js';
import { ChatService } from './service.js';
import { ChatState } from './state.js';
import type { ChatConfig } from './config.js';
import { fakeFetch, makeStore, mockReqRes, unzipFiles } from './test-helpers.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB_HEX = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('hex');

function setup(sendStatus = 200) {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => {
    if (/\/channels\/[^/]+\/messages$/.test(call.url)) return sendStatus === 429
      ? { status: 429, body: { message: 'rate limited', retry_after: 2.5, global: false } }
      : { status: sendStatus, body: { id: 'msg-1' } };
    if (call.url.includes('/applications/')) return { status: 200, body: [{ id: 'cmd', name: 'cowork' }] };
    return undefined;
  });
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test', stateFile: path.join(root, 'state.json'),
    providers: { discord: { enabled: true, applicationId: 'app1', publicKey: PUB_HEX, botToken: 'bot-token', guildId: 'g1', allowedUsers: ['u-alice'], apiBase: 'https://dc.test' } },
  };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const dc = new DiscordAdapter(cfg.providers!.discord!, svc, ff.fetch);
  svc.registerAdapter(dc);
  return { store, svc, dc, ff };
}

async function post(dc: DiscordAdapter, body: unknown, tamper = false, ts = String(Math.floor(Date.now() / 1000))) {
  const raw = Buffer.from(JSON.stringify(body));
  const sig = crypto.sign(null, Buffer.concat([Buffer.from(ts), raw]), privateKey).toString('hex');
  const { req, res } = mockReqRes(tamper ? Buffer.concat([raw, Buffer.from(' ')]) : raw, { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts });
  await dc.handler(req, res);
  return res;
}

const command = (id: string, sub: string, options: any[] = [], over: Record<string, any> = {}) => ({
  id, type: 2, application_id: 'app1', token: 'itok', guild_id: 'g1', channel_id: 'chan-1',
  member: { user: { id: 'u-alice', username: 'alice' } },
  data: { name: 'cowork', type: 1, options: [{ type: 1, name: sub, options }] }, ...over,
});

test('discord: PING gets PONG; bad or missing signatures get 401', async () => {
  const { dc } = setup();
  assert.deepEqual((await post(dc, { type: 1, id: 'p' })).body, { type: 1 });
  assert.equal((await post(dc, { type: 1, id: 'p' }, true)).statusCode, 401);
  assert.equal((await post(dc, { type: 1, id: 'p' }, false, String(Math.floor(Date.now() / 1000) - 3600))).statusCode, 401, 'stale timestamp = replay');
  const none = mockReqRes(JSON.stringify({ type: 1 }));
  await dc.handler(none.req, none.res);
  assert.equal(none.res.statusCode, 401);
});

test('discord: /cowork run creates one task, replies inline with mentions disabled', async () => {
  const { dc, store } = setup();
  const res = await post(dc, command('ix-1', 'run', [{ type: 3, name: 'prompt', value: 'ping @everyone with the summary' }]));
  assert.equal(res.body.type, 4);
  assert.match(res.body.data.content, /Created task/);
  assert.deepEqual(res.body.data.allowed_mentions, { parse: [] });
  assert.equal(res.body.data.flags, undefined, 'task receipts are visible in the channel');
  await post(dc, command('ix-1', 'run', [{ type: 3, name: 'prompt', value: 'ping @everyone with the summary' }]));
  assert.equal(store.listTasks({ tag: 'chat-discord' }).length, 1);
  const who = await post(dc, command('ix-2', 'whoami'));
  assert.equal(who.body.data.flags, 64, 'whoami is ephemeral');
});

test('discord: options flatten into the shared grammar', () => {
  assert.equal(interactionText({ options: [{ name: 'answer', options: [{ name: 'task', value: 'abc' }, { name: 'text', value: 'yes' }, { name: 'question', value: 2 }] }] }), 'answer abc #2 yes');
  assert.equal(interactionText({ options: [{ name: 'status' }] }), 'status');
  assert.equal(COWORK_COMMAND.options.find(o => o.name === 'answer')!.options!.map(o => o.required).join(), 'true,true,false', 'required options first');
});

test('discord: completion notification posts to the channel with a nonce; 429 uses retry_after', async () => {
  const { dc, store, svc, ff } = setup();
  await post(dc, command('ix-3', 'run', [{ type: 3, name: 'prompt', value: 'job' }]));
  const t = store.listTasks({})[0];
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = 'DISCORD-MARKER'; store.saveTask(t);
  svc.reconcile();
  await svc.deliver();
  const sent = ff.calls.find(c => c.url === 'https://dc.test/channels/chan-1/messages')!;
  assert.equal(sent.headers.authorization, 'Bot bot-token');
  const body = JSON.parse(sent.body);
  assert.equal(body.enforce_nonce, true);
  assert.equal(body.nonce.length, 25);
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.doesNotMatch(body.content, /DISCORD-MARKER/, 'guild channel: no excerpt by default');
  assert.match(body.content, /✅/);

  const rl = setup(429);
  rl.svc.state.enqueue({ provider: 'discord', id: 'c', private: false }, 'x', 'k');
  const before = Date.now();
  await rl.svc.deliver();
  const o = rl.svc.state.outbox()[0];
  assert.equal(o.status, 'pending');
  assert.ok(o.nextAt - before >= 2500 && o.nextAt - before < 10_000);
  void dc;
});

test('discord: registerCommands bulk-overwrites the guild command set', async () => {
  const { dc, ff } = setup();
  const r = await dc.registerCommands();
  assert.equal(r.status, 200);
  const call = ff.calls.find(c => c.url.includes('/applications/'))!;
  assert.equal(call.url, 'https://dc.test/applications/app1/guilds/g1/commands');
  assert.equal(call.method, 'PUT');
  assert.equal(JSON.parse(call.body)[0].name, 'cowork');
});

function portalSetup(app: { status?: number; body?: any } | 'throw') {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => {
    if (call.url.endsWith('/applications/@me')) {
      if (app === 'throw') throw new Error('getaddrinfo ENOTFOUND');
      return app;
    }
    return undefined;
  });
  const cfg: ChatConfig = {
    stateFile: path.join(root, 'state.json'),
    providers: { discord: { enabled: true, applicationId: 'app1', publicKey: PUB_HEX, botToken: 'bot-token', allowedUsers: ['u-alice'], apiBase: 'https://dc.test' } },
  };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  return { dc: new DiscordAdapter(cfg.providers!.discord!, svc, ff.fetch), ff };
}

test('discord portal check: matching app with an interactions endpoint is OK', async () => {
  const { dc, ff } = portalSetup({ status: 200, body: { id: 'app1', verify_key: PUB_HEX.toUpperCase(), interactions_endpoint_url: 'https://x.test/hooks/chat/discord' } });
  const c = await dc.checkPortal();
  assert.deepEqual([c.ok, c.problems, c.interactionsEndpointUrl], [true, [], 'https://x.test/hooks/chat/discord']);
  assert.equal(ff.calls[0].headers.authorization, 'Bot bot-token');
  assert.equal(dc.lastPortalCheck, c);
});

test('discord portal check: endpoint saved on the Webhooks page instead is named as the cause', async () => {
  const { dc } = portalSetup({ status: 200, body: { id: 'app1', verify_key: PUB_HEX, interactions_endpoint_url: null, event_webhooks_url: 'https://x.test/hooks/chat/discord' } });
  const c = await dc.checkPortal();
  assert.equal(c.ok, false);
  assert.equal(c.problems.length, 1);
  assert.match(c.problems[0], /Interactions Endpoint URL is not set.*General Information.*did not respond.*Webhooks \(event webhooks\) page/);
});

test('discord portal check: wrong key, wrong app id, and non-cowork endpoint are each reported', async () => {
  const { dc } = portalSetup({ status: 200, body: { id: 'other', verify_key: 'ab'.repeat(32), interactions_endpoint_url: 'https://x.test/interactions' } });
  const c = await dc.checkPortal();
  assert.equal(c.ok, false);
  assert.equal(c.problems.length, 3);
  assert.match(c.problems.join('\n'), /application other, but applicationId is app1/);
  assert.match(c.problems.join('\n'), /publicKey does not match/);
  assert.match(c.problems.join('\n'), /not a \/hooks\/chat\/discord route/);
});

test('discord portal check: bad token and network failure are reported, not thrown', async () => {
  const bad = await portalSetup({ status: 401, body: { message: '401: Unauthorized' } }).dc.checkPortal();
  assert.deepEqual([bad.ok, bad.problems], [false, ['GET /applications/@me returned HTTP 401 — check botToken']]);
  const down = await portalSetup('throw').dc.checkPortal();
  assert.equal(down.ok, false);
  assert.match(down.problems[0], /could not reach Discord: getaddrinfo ENOTFOUND/);
});

test('discord portal check: a fetch error that echoes a malformed token never returns it', async () => {
  // Real fetch: a token with an inner newline makes Headers throw with the header value in the message.
  const { store, root } = makeStore();
  const token = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde\nsecretsecretsecret';
  const cfg: ChatConfig = { stateFile: path.join(root, 'state.json'), providers: { discord: { enabled: true, applicationId: 'app1', publicKey: PUB_HEX, botToken: token, apiBase: 'https://dc.invalid' } } };
  const dc = new DiscordAdapter(cfg.providers!.discord!, new ChatService(cfg, store, new ChatState(cfg.stateFile!)));
  const c = await dc.checkPortal();
  assert.equal(c.ok, false);
  assert.match(c.problems[0], /^could not reach Discord: /);
  assert.doesNotMatch(JSON.stringify(c), /secretsecret|MTIzNDU2/);
});

test('discord portal check: only 401/403 blame the token; the newest check wins', async () => {
  assert.deepEqual((await portalSetup({ status: 503, body: 'down' }).dc.checkPortal()).problems, ['GET /applications/@me returned HTTP 503']);
  assert.match((await portalSetup({ status: 403, body: {} }).dc.checkPortal()).problems[0], /check botToken/);

  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let n = 0;
  const { store, root } = makeStore();
  const slowFirst = (async () => {
    const first = ++n === 1;
    if (first) await gate;
    return new Response(JSON.stringify({ id: 'app1', verify_key: PUB_HEX, interactions_endpoint_url: first ? null : 'https://x.test/hooks/chat/discord' }), { status: 200 });
  }) as typeof fetch;
  const cfg: ChatConfig = { stateFile: path.join(root, 'state.json'), providers: { discord: { enabled: true, applicationId: 'app1', publicKey: PUB_HEX, botToken: 't', apiBase: 'https://dc.test' } } };
  const dc = new DiscordAdapter(cfg.providers!.discord!, new ChatService(cfg, store, new ChatState(cfg.stateFile!)), slowFirst);
  const older = dc.checkPortal();
  const newer = await dc.checkPortal();
  release();
  assert.equal((await older).ok, false);
  assert.equal(newer.ok, true);
  assert.equal(dc.lastPortalCheck, newer, 'the slow older result did not overwrite the newer one');
});

/** Routes for the "app installed without a bot user" case: the guild channel answers 403 50001. */
function dmSetup(opts: { excerptsInGroups?: boolean; dmStatus?: number } = {}) {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => {
    if (call.url === 'https://dc.test/channels/chan-1/messages') return { status: 403, body: { message: 'Missing Access', code: 50001 } };
    if (call.url === 'https://dc.test/users/@me/channels') return { status: 200, body: { id: 'dm-1', type: 1 } };
    if (call.url === 'https://dc.test/channels/dm-1/messages') return opts.dmStatus
      ? { status: opts.dmStatus, body: { message: 'Cannot send messages to this user', code: 50007 } }
      : { status: 200, body: { id: 'msg-dm' } };
    if (call.url.startsWith('https://dc.test/webhooks/')) return { status: 200, body: { id: 'msg-f' } };
    return undefined;
  });
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test', stateFile: path.join(root, 'state.json'),
    providers: { discord: { enabled: true, applicationId: 'app1', publicKey: PUB_HEX, botToken: 'bot-token', allowedUsers: ['u-alice'], apiBase: 'https://dc.test', excerptsInGroups: opts.excerptsInGroups } },
  };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const dc = new DiscordAdapter(cfg.providers!.discord!, svc, ff.fetch);
  svc.registerAdapter(dc);
  return { store, svc, dc, ff, root };
}

/** Create a task from Discord and finish it with output files on disk. */
async function finishedTask(s: ReturnType<typeof dmSetup>, outputs: Record<string, string>, result = 'REPORT-RESULT') {
  await post(s.dc, command(`ix-${Math.random()}`, 'run', [{ type: 3, name: 'prompt', value: 'daily report' }]));
  const t = s.store.listTasks({ tag: 'chat-discord' })[0];
  const outDir = path.join(s.root, 'artifacts', t.id, 'outputs');
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, text] of Object.entries(outputs)) fs.writeFileSync(path.join(outDir, name), text);
  fs.writeFileSync(path.join(s.root, 'secret.txt'), 'SECRET');
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = result;
  t.outputs = [...Object.keys(outputs), '../../secret.txt'];
  s.store.saveTask(t);
  return t;
}

async function formFiles(form: FormData | undefined): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of form ? [...form.entries()] : []) if (k.startsWith('files[')) out[(v as File).name] = await (v as File).text();
  return out;
}

test('discord: channel the bot cannot post in (50001) → completion goes to the requester DM with outputs attached', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  await finishedTask(s, { 'report.md': '# Project A\n- shipped' });
  s.svc.reconcile();
  await s.svc.deliver();
  const open = s.ff.calls.find(c => c.url === 'https://dc.test/users/@me/channels')!;
  assert.deepEqual(JSON.parse(open.body), { recipient_id: 'u-alice' });
  const dm = s.ff.calls.find(c => c.url === 'https://dc.test/channels/dm-1/messages')!;
  assert.ok(dm.form, 'multipart when there are files');
  const payload = JSON.parse(String(dm.form!.get('payload_json')));
  assert.match(payload.content, /✅ Task .* done/);
  assert.match(payload.content, /REPORT-RESULT/);
  assert.doesNotMatch(payload.content, /https?:\/\/|#tasks\//, 'no dashboard link');
  assert.deepEqual(payload.attachments, [{ id: 0, filename: 'result.md' }, { id: 1, filename: 'report.md' }]);
  assert.deepEqual(await formFiles(dm.form), { 'result.md': '# daily report\n\nREPORT-RESULT\n', 'report.md': '# Project A\n- shipped' },
    'result.md plus outputs/ files; ../ escapes are skipped');
  assert.equal(s.svc.state.outbox()[0].status, 'sent');
});

test('discord: without excerptsInGroups a guild notification carries no files, even via the DM fallback', async () => {
  const s = dmSetup();
  await finishedTask(s, { 'report.md': 'private' });
  s.svc.reconcile();
  await s.svc.deliver();
  const dm = s.ff.calls.find(c => c.url === 'https://dc.test/channels/dm-1/messages')!;
  assert.equal(dm.form, undefined);
  assert.doesNotMatch(JSON.parse(dm.body).content, /REPORT-RESULT/);
  assert.equal(s.svc.state.outbox()[0].status, 'sent');
});

test('discord: DM refused too → dead item names both the channel and the DM failure', async () => {
  const s = dmSetup({ dmStatus: 403 });
  await finishedTask(s, {});
  s.svc.reconcile();
  await s.svc.deliver();
  const o = s.svc.state.outbox()[0];
  assert.equal(o.status, 'dead');
  assert.match(o.lastError!, /channel chan-1: Missing Access \(50001\); DM fallback\) HTTP 403.*50007/);
  assert.equal(s.svc.state.isSuspended({ provider: 'discord', id: 'chan-1', private: false }), false,
    'one user\'s closed DMs must not suspend the shared channel for everyone else\'s fallback');
  s.svc.state.enqueue({ provider: 'discord', id: 'chan-1', private: false }, 'second', 'k2');
  await s.svc.deliver();
  assert.equal(s.ff.calls.filter(c => c.url === 'https://dc.test/channels/chan-1/messages').length, 2, 'the channel is still tried');
});

test('discord: status files are withheld from users no longer on the allowlist', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  const t = await finishedTask(s, { 'a.md': 'AAA' });
  s.svc['cfg'].providers!.discord!.allowedUsers = [];
  const res = await post(s.dc, command('ix-revoked', 'status', [{ type: 3, name: 'task', value: t.id.slice(0, 8) }]));
  assert.match(res.body.data.content, /not authorized/);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(s.ff.calls.some(c => c.url.includes('/webhooks/')), false, 'no follow-up with files');
  assert.deepEqual(s.svc.statusFiles({ provider: 'discord', userId: 'u-alice', dest: { provider: 'discord', id: 'chan-1', private: true } }, t.id), []);
});

test('discord: a group DM (no guild_id, channel type 3) is not treated as private', async () => {
  const s = dmSetup();
  const t = await finishedTask(s, { 'a.md': 'AAA' });
  const groupDm = command('ix-gdm', 'status', [{ type: 3, name: 'task', value: t.id.slice(0, 8) }], { guild_id: undefined, member: undefined, user: { id: 'u-alice', username: 'alice' }, channel: { id: 'gdm-1', type: 3 }, channel_id: 'gdm-1' });
  const res = await post(s.dc, groupDm);
  assert.doesNotMatch(res.body.data.content, /REPORT-RESULT|Outputs:/);
  const dm = command('ix-dm', 'status', [{ type: 3, name: 'task', value: t.id.slice(0, 8) }], { guild_id: undefined, member: undefined, user: { id: 'u-alice', username: 'alice' }, channel: { id: 'dm-9', type: 1 }, channel_id: 'dm-9' });
  assert.match((await post(s.dc, dm)).body.data.content, /REPORT-RESULT/);
});

test('discord: status <task> on a finished task follows up with its output files', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  const t = await finishedTask(s, { 'a.md': 'AAA', 'b.txt': 'BBB' });
  const res = await post(s.dc, command('ix-status', 'status', [{ type: 3, name: 'task', value: t.id.slice(0, 8) }]));
  assert.match(res.body.data.content, /Task .* — done/);
  assert.match(res.body.data.content, /Outputs: a\.md, b\.txt/);
  for (let i = 0; i < 20 && !s.ff.calls.some(c => c.url.includes('/webhooks/')); i++) await new Promise(r => setTimeout(r, 5));
  const fu = s.ff.calls.find(c => c.url === 'https://dc.test/webhooks/app1/itok')!;
  assert.ok(fu, 'follow-up posted to the interaction webhook');
  assert.equal(fu.headers.authorization, undefined, 'interaction webhooks need no bot token');
  assert.deepEqual(await formFiles(fu.form), { 'result.md': '# daily report\n\nREPORT-RESULT\n', 'a.md': 'AAA', 'b.txt': 'BBB' },
    'three files (result + 2 outputs) go out loose, not zipped');
  assert.doesNotMatch(res.body.data.content, /https?:\/\/|#tasks\//, 'no dashboard link');
});

test('discord: more than three files (result.md + outputs) are sent as one zip', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  const t = await finishedTask(s, { 'a.md': 'AAA', 'b.md': 'BBB', '進度.md': '中文內容' });
  s.svc.reconcile();
  await s.svc.deliver();
  const dm = s.ff.calls.find(c => c.url === 'https://dc.test/channels/dm-1/messages')!;
  const payload = JSON.parse(String(dm.form!.get('payload_json')));
  const zipName = `task-${t.id.slice(0, 8)}-files.zip`;
  assert.deepEqual(payload.attachments, [{ id: 0, filename: zipName }]);
  const file = dm.form!.get('files[0]') as File;
  const entries = unzipFiles(Buffer.from(await file.arrayBuffer()));
  assert.deepEqual(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v.toString('utf-8')])), {
    'result.md': '# daily report\n\nREPORT-RESULT\n',
    'outputs/a.md': 'AAA', 'outputs/b.md': 'BBB', 'outputs/進度.md': '中文內容',
  }, 'the ../ escape stays out of the zip too');
});

test('discord: a result with no outputs is attached as result.md, however short; no result and no outputs attaches nothing', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  const t = await finishedTask(s, {}, 'x'.repeat(2000));
  t.outputs = undefined; s.store.saveTask(t);
  assert.deepEqual(s.svc.taskFiles(s.store.getTask(t.id)!).map(f => f.name), ['result.md']);
  t.result = 'short'; s.store.saveTask(t);
  assert.deepEqual(s.svc.taskFiles(s.store.getTask(t.id)!).map(f => f.data.toString()), ['# daily report\n\nshort\n']);
  t.result = ''; s.store.saveTask(t);
  assert.deepEqual(s.svc.taskFiles(s.store.getTask(t.id)!), []);
});

test('discord: an output named result.md does not overwrite the task result', async () => {
  const s = dmSetup({ excerptsInGroups: true });
  const t = await finishedTask(s, { 'result.md': 'OUTPUT-COPY' });
  assert.deepEqual(s.svc.taskFiles(s.store.getTask(t.id)!).map(f => [f.name, f.data.toString()]),
    [['result.md', '# daily report\n\nREPORT-RESULT\n'], ['result (2).md', 'OUTPUT-COPY']]);
});
