import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import { createChat } from './index.js';
import { lineSignature } from './line.js';
import { fakeFetch, makeStore } from './test-helpers.js';

/**
 * Real HTTP through the same mounting index.ts uses: /hooks/chat with
 * express.raw BEFORE a global express.json(). Proves signatures are checked
 * over the bytes on the wire (a JSON re-serialization would break them) and
 * that disabled providers 404.
 */
test('hooks mounted before express.json verify LINE and Discord signatures over the wire bytes', async () => {
  const { store, root } = makeStore();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubHex = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('hex');
  const ff = fakeFetch(() => ({ body: {} }));
  const chat = createChat({
    store, fetchFn: ff.fetch, configFile: path.join(root, 'chat.json'),
    config: {
      stateFile: path.join(root, 'state.json'),
      providers: {
        line: { enabled: true, channelSecret: 'sec', channelAccessToken: 'tok', allowedUsers: ['U1'], apiBase: 'https://line.test' },
        discord: { enabled: true, applicationId: 'a', publicKey: pubHex, botToken: 'b', allowedUsers: ['d1'] },
      },
    },
  });
  const app = express();
  app.use('/hooks/chat', express.raw({ type: () => true, limit: '1mb' }), chat.hooks);
  app.use(express.json());
  app.use('/api', chat.api);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // Whitespace + key order a JSON round-trip would not preserve.
    const lineRaw = `{"destination":"x",  "events":[{"type":"message","webhookEventId":"W1","replyToken":"r","source":{"type":"user","userId":"U1"},"message":{"type":"text","id":"m","text":"run wire test"}}]}`;
    const ok = await fetch(`${base}/hooks/chat/line`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': lineSignature('sec', Buffer.from(lineRaw)) }, body: lineRaw });
    assert.equal(ok.status, 200);
    assert.equal(store.listTasks({ tag: 'chat-line' }).length, 1);
    const bad = await fetch(`${base}/hooks/chat/line`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': lineSignature('sec', Buffer.from(JSON.stringify(JSON.parse(lineRaw)))) }, body: lineRaw });
    assert.equal(bad.status, 401, 'a signature over re-serialized JSON does not match the wire bytes');

    const dRaw = `{"type": 1, "id":"p1"}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.sign(null, Buffer.from(ts + dRaw), privateKey).toString('hex');
    const pong = await fetch(`${base}/hooks/chat/discord`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': ts }, body: dRaw });
    assert.equal(pong.status, 200);
    assert.deepEqual(await pong.json(), { type: 1 });

    assert.equal((await fetch(`${base}/hooks/chat/teams`, { method: 'POST', body: '{}' })).status, 404, 'teams not enabled');
    assert.equal((await fetch(`${base}/hooks/chat/telegram`, { method: 'POST', body: '{}' })).status, 404, 'telegram not in webhook mode');

    const st = await (await fetch(`${base}/api/chat/status`)).json();
    assert.equal(st.providers.line.running, true);
    assert.equal(st.providers.teams.running, false);
    assert.equal(st.counts.links, 1);
    assert.doesNotMatch(JSON.stringify(st), /"sec"|"tok"/, 'status never echoes secrets');
    assert.equal(st.providers.discord.portal, null, 'no portal check has run yet (start() not called)');

    // fakeFetch answers {} for /applications/@me: no endpoint, wrong key, wrong id.
    const check = await (await fetch(`${base}/api/chat/discord/check`, { method: 'POST' })).json();
    assert.equal(check.ok, false);
    assert.match(check.problems.join('\n'), /Interactions Endpoint URL is not set/);
    const st2 = await (await fetch(`${base}/api/chat/status`)).json();
    assert.deepEqual(st2.providers.discord.portal, check, 'status shows the latest check');
    assert.equal(st2.providers.line.portal, undefined);
  } finally {
    server.close();
    chat.stop();
  }
});
