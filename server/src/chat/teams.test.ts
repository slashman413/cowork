import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import path from 'path';
import { TeamsAdapter, BOT_FRAMEWORK_ISSUER } from './teams.js';
import { ChatService } from './service.js';
import { ChatState } from './state.js';
import type { ChatConfig } from './config.js';
import { fakeFetch, makeStore, mockReqRes } from './test-helpers.js';

const APP_ID = '11111111-2222-3333-4444-555555555555';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as any), kid: 'k1', use: 'sig', endorsements: ['msteams'] };

function sign(claims: Record<string, unknown>, key = privateKey, kid = 'k1'): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `${h}.${p}.${s}`;
}
const now = () => Math.floor(Date.now() / 1000);
const goodClaims = (over: Record<string, unknown> = {}) => ({ iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, exp: now() + 600, nbf: now() - 10, serviceurl: SERVICE_URL, ...over });

function activity(over: Record<string, any> = {}) {
  return {
    type: 'message', id: 'act-1', channelId: 'msteams', serviceUrl: SERVICE_URL, text: '<at>Cowork</at> run summarize the release',
    from: { id: '29:user', aadObjectId: 'aad-alice', name: 'Alice' },
    recipient: { id: '28:bot', name: 'Cowork' },
    conversation: { id: 'a:conv1', conversationType: 'personal', tenantId: 'tenant-1' },
    channelData: { tenant: { id: 'tenant-1' } },
    ...over,
  };
}

function setup(teamsOver: Record<string, unknown> = {}) {
  const { store, root } = makeStore();
  const ff = fakeFetch(call => {
    if (call.url === 'https://meta.test/openid') return { body: { jwks_uri: 'https://meta.test/keys' } };
    if (call.url === 'https://meta.test/keys') return { body: { keys: [jwk] } };
    if (call.url === 'https://login.test/token') return { body: { access_token: 'out-token', expires_in: 3600 } };
    if (call.url.startsWith(SERVICE_URL.replace(/\/$/, '') + '/v3/conversations/')) return { status: 201, body: { id: 'sent-1' } };
    return undefined;
  });
  const cfg: ChatConfig = {
    dashboardUrl: 'https://cowork.test', stateFile: path.join(root, 'state.json'),
    providers: { teams: { enabled: true, appId: APP_ID, appPassword: 'pw', allowedUsers: ['aad-alice'], allowedTenants: ['tenant-1'],
      openIdMetadataUrl: 'https://meta.test/openid', tokenUrl: 'https://login.test/token', ...teamsOver } },
  };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const teams = new TeamsAdapter(cfg.providers!.teams!, svc, ff.fetch);
  svc.registerAdapter(teams);
  return { store, svc, teams, ff };
}

async function post(teams: TeamsAdapter, act: any, token: string) {
  const { req, res } = mockReqRes(JSON.stringify(act), { authorization: `Bearer ${token}` });
  await teams.handler(req, res);
  await Promise.all([...teams.inflight]);
  return res;
}

test('teams: a valid Bot Connector JWT creates a task and replies through the serviceUrl', async () => {
  const { store, teams, ff } = setup();
  const res = await post(teams, activity(), sign(goodClaims()));
  assert.equal(res.statusCode, 200);
  const tasks = store.listTasks({ tag: 'chat-teams' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].description, 'run summarize the release'.slice(4));
  assert.equal(tasks[0].from.agent, 'teams:aad-alice');
  const reply = ff.calls.find(c => c.url.includes('/v3/conversations/'))!;
  assert.equal(reply.url, `${SERVICE_URL}v3/conversations/a%3Aconv1/activities/act-1`);
  assert.equal(reply.headers.authorization, 'Bearer out-token');
  assert.match(JSON.parse(reply.body).text, /Created task/);
  const tok = ff.calls.find(c => c.url === 'https://login.test/token')!;
  assert.match(tok.body, /scope=https%3A%2F%2Fapi.botframework.com%2F.default/);
  // Replay of the same activity id: no second task.
  await post(teams, activity(), sign(goodClaims()));
  assert.equal(store.listTasks({ tag: 'chat-teams' }).length, 1);
});

test('teams: rejects forged, expired, wrong-audience, wrong-issuer and serviceUrl-swapped tokens', async () => {
  const { store, teams } = setup();
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const cases: Array<[string, string, any?]> = [
    ['forged', sign(goodClaims(), other)],
    ['expired', sign(goodClaims({ exp: now() - 400 }))],
    ['audience', sign(goodClaims({ aud: 'someone-else' }))],
    ['issuer', sign(goodClaims({ iss: 'https://evil.test' }))],
    ['serviceUrl', sign(goodClaims()), activity({ serviceUrl: 'https://evil.test/' })],
    ['kid', sign(goodClaims(), privateKey, 'unknown')],
  ];
  for (const [name, token, act] of cases) {
    const res = await post(teams, act || activity(), token);
    assert.equal(res.statusCode, 401, name);
  }
  const noAuth = mockReqRes(JSON.stringify(activity()));
  await teams.handler(noAuth.req, noAuth.res);
  assert.equal(noAuth.res.statusCode, 401);
  const res = await post(teams, activity({ channelId: 'webchat' }), sign(goodClaims()));
  assert.equal(res.statusCode, 403, 'channel endorsement enforced');
  assert.equal(store.listTasks({}).length, 0);
});

test('teams: other tenants are ignored; uninstall suspends the conversation', async () => {
  const { store, teams, svc } = setup();
  const res = await post(teams, activity({ channelData: { tenant: { id: 'tenant-x' } }, conversation: { id: 'a:c', tenantId: 'tenant-x', conversationType: 'personal' } }), sign(goodClaims()));
  assert.equal(res.statusCode, 200);
  assert.equal(store.listTasks({}).length, 0);
  await post(teams, activity({ type: 'installationUpdate', action: 'remove', id: 'x2' }), sign(goodClaims()));
  assert.equal(svc.state.isSuspended({ provider: 'teams', id: 'a:conv1' }), true);
});

test('teams: proactive notification after completion uses the stored conversation reference', async () => {
  const { store, teams, svc, ff } = setup();
  await post(teams, activity(), sign(goodClaims()));
  const t = store.listTasks({})[0];
  t.status = 'done'; t.completedAt = new Date().toISOString(); t.result = 'TEAMS-MARKER'; store.saveTask(t);
  assert.equal(svc.reconcile(), 1);
  await svc.deliver();
  const sent = ff.calls.filter(c => c.url === `${SERVICE_URL}v3/conversations/a%3Aconv1/activities`);
  assert.equal(sent.length, 1);
  assert.match(JSON.parse(sent[0].body).text, /✅[\s\S]*TEAMS-MARKER/);
  assert.doesNotMatch(JSON.parse(sent[0].body).text, /https?:\/\/|#tasks\//, 'no dashboard link');
  assert.equal(svc.state.outbox()[0].status, 'sent');
  void teams;
});

test('teams: 403 from the connector suspends the destination, 401 refreshes the token once', async () => {
  const { store } = makeStore();
  let tokens = 0; let posts = 0;
  const ff = fakeFetch(call => {
    if (call.url === 'https://login.test/token') { tokens++; return { body: { access_token: `t${tokens}`, expires_in: 3600 } }; }
    if (call.url.includes('/v3/conversations/ok')) { posts++; return posts === 1 ? { status: 401 } : { status: 201, body: {} }; }
    if (call.url.includes('/v3/conversations/gone')) return { status: 403, body: { error: { code: 'BotNotInConversationRoster' } } };
    return undefined;
  });
  const cfg: ChatConfig = { stateFile: path.join(makeStore().root, 's.json'), providers: { teams: { enabled: true, appId: APP_ID, appPassword: 'pw', tokenUrl: 'https://login.test/token' } } };
  const svc = new ChatService(cfg, store, new ChatState(cfg.stateFile!));
  const teams = new TeamsAdapter(cfg.providers!.teams!, svc, ff.fetch);
  svc.registerAdapter(teams);
  svc.state.enqueue({ provider: 'teams', id: 'ok', private: true, extra: { serviceUrl: SERVICE_URL } }, 'hi', 'a');
  svc.state.enqueue({ provider: 'teams', id: 'gone', private: true, extra: { serviceUrl: SERVICE_URL } }, 'hi', 'b');
  await svc.deliver();
  const [a, b] = svc.state.outbox();
  assert.equal(a.status, 'sent');
  assert.equal(tokens, 2, 'token refreshed after 401');
  assert.equal(b.status, 'dead');
  assert.equal(svc.state.isSuspended({ provider: 'teams', id: 'gone' }), true);
});

test('teams: a failed signing-key refresh keeps using cached keys', async () => {
  const { store, teams } = setup();
  assert.equal((await post(teams, activity({ id: 'k-1' }), sign(goodClaims()))).statusCode, 200);
  (teams as any).keys.at = 0;                                  // cache is now "stale"
  (teams as any).fetchFn = async () => { throw new Error('login.botframework.com unreachable'); };
  (teams as any).lastKeyFetch = 0;
  const res = await post(teams, activity({ id: 'k-2', text: 'status' }), sign(goodClaims()));
  assert.equal(res.statusCode, 200);
  void store;
});
