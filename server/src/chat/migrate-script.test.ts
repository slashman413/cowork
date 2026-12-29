// End-to-end tests for deploy/chat-config-migrate.sh: export on one fake
// host, import on another, with real files, modes and a fake /api/workspaces.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadChatConfig, providerEnabled, SECRET_FILE_FIELDS } from './config.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/chat-config-migrate.sh');
const WS = 'ws-target-1111';
const ODD_WS = "ws two;touch EVIL '$x";
const HAS_PY = spawnSync('python3', ['--version']).status === 0;

let server: http.Server;
let apiUrl = '';
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/api/workspaces') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([{ id: WS, name: 'target ws' }, { id: 'ws-src', name: 'same id as source' }, { id: ODD_WS, name: 'odd' }]));
    } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  apiUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(() => new Promise<void>(r => server.close(() => r())));

function home(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-'));
  fs.mkdirSync(path.join(h, '.cowork'), { mode: 0o700 });
  fs.mkdirSync(path.join(h, '.priv'), { mode: 0o700 });
  return h;
}

// Async spawn: spawnSync would block the event loop that serves the fake API.
function run(h: string, args: string[], api = apiUrl, extra: Record<string, string> = {}, cwd?: string): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    const c = spawn('bash', [SCRIPT, ...args], { cwd, env: { PATH: process.env.PATH, HOME: h, COWORK_API_URL: api, ...extra } });
    let out = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { out += d; });
    c.on('close', code => resolve({ code, out }));
  });
}

const mode = (f: string) => fs.statSync(f).mode & 0o777;
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf-8'));

function sourceHost(): { h: string; bundle: string } {
  const h = home();
  fs.writeFileSync(path.join(h, '.priv', 'line-channel-secret'), 'sec-123\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h, '.priv', 'line-channel-access-token'), 'tok-456\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h, 'discord-token-elsewhere'), 'dtok\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h, '.cowork', 'chat.json'), JSON.stringify({
    dashboardUrl: 'https://source-host:6868',
    stateFile: '/source/only/state.json',
    workspaceId: 'ws-src',
    excerptChars: 400,
    providers: {
      line: { enabled: true, channelSecretFile: '~/.priv/line-channel-secret',
        channelAccessTokenFile: '~/.priv/line-channel-access-token', allowedUsers: ['Uabc'] },
      discord: { enabled: true, applicationId: '42', publicKey: 'ab', botTokenFile: path.join(h, 'discord-token-elsewhere'),
        allowedUsers: ['7'], workspaceId: 'ws-src' },
    },
  }));
  fs.writeFileSync(path.join(h, '.cowork', 'chat-state.json'), '{"links":{}}');
  const bundle = path.join(h, 'bundle.tgz');
  return { h, bundle };
}

test('export writes a private bundle with rewritten secret refs and no host state', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  const r = await run(h, ['export', bundle]);
  assert.equal(r.code, 0, r.out);
  assert.equal(mode(bundle), 0o600);
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-x-'));
  assert.equal(spawnSync('tar', ['-xzf', bundle, '-C', x]).status, 0);
  assert.deepEqual(fs.readdirSync(path.join(x, 'priv')).sort(), ['discord-token-elsewhere', 'line-channel-access-token', 'line-channel-secret']);
  const c = readJson(path.join(x, 'chat.json'));
  assert.equal(c.dashboardUrl, undefined);
  assert.equal(c.stateFile, undefined);
  assert.equal(c.providers.discord.botTokenFile, '~/.priv/discord-token-elsewhere');
  assert.equal(c.providers.line.workspaceId, 'ws-src', 'effective top-level workspace travels with the block');
  assert.ok(!fs.existsSync(path.join(x, 'chat-state.json')));
});

test('import merges into an existing chat.json, keeps other providers, and is idempotent', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  assert.equal((await run(h, ['export', bundle, '--providers', 'line'])).code, 0);
  const t = home();
  const teams = { enabled: true, appIdFile: '~/.priv/teams-app-id', allowedUsers: ['aad'] };
  fs.writeFileSync(path.join(t, '.cowork', 'chat.json'), JSON.stringify({ dashboardUrl: 'https://target:6868', providers: { teams } }));

  const r = await run(t, ['import', bundle, '--workspace', WS]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /LINE Developers Console > Messaging API > Webhook URL/);
  const c = readJson(path.join(t, '.cowork', 'chat.json'));
  assert.deepEqual(c.providers.teams, teams);
  assert.equal(c.dashboardUrl, 'https://target:6868');
  assert.equal(c.providers.line.workspaceId, WS);
  assert.equal(c.providers.discord, undefined, '--providers line left discord out');
  assert.equal(fs.readFileSync(path.join(t, '.priv', 'line-channel-access-token'), 'utf-8'), 'tok-456\n');
  assert.equal(mode(path.join(t, '.priv', 'line-channel-secret')), 0o600);
  assert.equal(mode(path.join(t, '.cowork', 'chat.json')), 0o600);
  assert.ok(fs.readdirSync(path.join(t, '.cowork')).some(f => f.startsWith('chat.json.before-import-')));

  const again = await run(t, ['import', bundle, '--workspace', WS]);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /providers\.line \(unchanged\)/);
});

test('import refuses a differing secret or provider block unless --force, and backs up what it replaces', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  assert.equal((await run(h, ['export', bundle])).code, 0);
  const t = home();
  fs.writeFileSync(path.join(t, '.priv', 'line-channel-secret'), 'other\n', { mode: 0o600 });
  fs.writeFileSync(path.join(t, '.cowork', 'chat.json'), JSON.stringify({ providers: { line: { enabled: false } } }));

  const r = await run(t, ['import', bundle]);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /line-channel-secret exists with different content/);
  assert.match(r.out, /providers\.line already exists here and differs/);
  assert.equal(fs.readFileSync(path.join(t, '.priv', 'line-channel-secret'), 'utf-8'), 'other\n', 'nothing written on refusal');

  const f = await run(t, ['import', bundle, '--force']);
  assert.equal(f.code, 0, f.out);
  assert.equal(fs.readFileSync(path.join(t, '.priv', 'line-channel-secret'), 'utf-8'), 'sec-123\n');
  const bak = fs.readdirSync(path.join(t, '.priv')).find(n => n.startsWith('line-channel-secret.before-import-'));
  assert.ok(bak, 'old secret backed up');
  assert.equal(fs.readFileSync(path.join(t, '.priv', bak!), 'utf-8'), 'other\n');
  assert.equal(readJson(path.join(t, '.cowork', 'chat.json')).providers.line.enabled, true);
});

test('import rejects a workspace the target does not have and lists the ones it has', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  const c = readJson(path.join(h, '.cowork', 'chat.json'));
  c.providers.line.workspaceId = 'ws-missing';
  fs.writeFileSync(path.join(h, '.cowork', 'chat.json'), JSON.stringify(c));
  assert.equal((await run(h, ['export', bundle, '--providers', 'line'])).code, 0);
  const t = home();
  const r = await run(t, ['import', bundle]);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /workspace ws-missing does not exist on this server/);
  assert.match(r.out, new RegExp(`${WS}\\s+target ws`));
  assert.ok(!fs.existsSync(path.join(t, '.cowork', 'chat.json')));
  // Unreachable server: warn, do not block.
  const w = await run(t, ['import', bundle], 'http://127.0.0.1:1');
  assert.equal(w.code, 0, w.out);
  assert.match(w.out, /could not list workspaces/);
});

test('import --dry-run changes nothing', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  assert.equal((await run(h, ['export', bundle])).code, 0);
  const t = home();
  const r = await run(t, ['import', bundle, '--dry-run']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Dry run: nothing changed/);
  assert.deepEqual(fs.readdirSync(path.join(t, '.priv')), []);
  assert.ok(!fs.existsSync(path.join(t, '.cowork', 'chat.json')));
});

test('import refuses a bundle with an unexpected or path-traversing entry', { skip: !HAS_PY }, async () => {
  const t = home();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-evil-'));
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ kind: 'cowork-chat-bundle', version: 1, providers: ['line'] }));
  fs.writeFileSync(path.join(d, 'chat.json'), JSON.stringify({ providers: { line: { enabled: true } } }));
  fs.writeFileSync(path.join(d, 'evil'), 'x');
  const bundle = path.join(d, 'evil.tgz');
  assert.equal(spawnSync('tar', ['-czf', bundle, '-C', d, 'manifest.json', 'chat.json', '--transform', 's,^evil$,priv/../../evil,', 'evil']).status, 0);
  const r = await run(t, ['import', bundle]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unexpected entry/);
  assert.ok(!fs.existsSync(path.join(t, 'evil')));
  assert.ok(!fs.existsSync(path.join(t, '.cowork', 'chat.json')));
});

test('export fails clearly when a named secret file is missing', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  fs.rmSync(path.join(h, '.priv', 'line-channel-access-token'));
  const r = await run(h, ['export', bundle]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /line\.channelAccessTokenFile .*line-channel-access-token: No such file/);
  assert.ok(!fs.existsSync(bundle));
});

test('push exports, copies and imports over ssh without leaving the bundle on either side', { skip: !HAS_PY }, async () => {
  const { h } = sourceHost();
  const t = home();
  // ssh/scp stand-ins: run the remote command locally with the target's HOME.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-bin-'));
  const remoteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-rtmp-'));
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env bash\nwhile [[ "$1" == -* ]]; do shift; done\nshift\nHOME='${t}' TMPDIR='${remoteTmp}' exec bash -c "$*"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'scp'), `#!/usr/bin/env bash\n[[ "$1" == -q ]] && shift\ncp "$1" "\${2#*:}"\n`, { mode: 0o755 });
  const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-ltmp-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-cwd-'));
  const r = await run(h, ['push', 'target-host', '--providers', 'line', '--workspace', ODD_WS], apiUrl,
    { PATH: `${bin}:${process.env.PATH}`, TMPDIR: localTmp }, cwd);
  assert.equal(r.code, 0, r.out);
  const c = readJson(path.join(t, '.cowork', 'chat.json'));
  assert.equal(c.providers.line.workspaceId, ODD_WS, 'argument with spaces and shell metacharacters arrives intact');
  assert.equal(fs.readFileSync(path.join(t, '.priv', 'line-channel-secret'), 'utf-8'), 'sec-123\n');
  assert.deepEqual(fs.readdirSync(remoteTmp), [], 'remote bundle removed');
  assert.deepEqual(fs.readdirSync(localTmp), [], 'local bundle removed');
  assert.deepEqual(fs.readdirSync(cwd), [], 'nothing was executed from the argument');
  const bad = await run(h, ['push', 'target-host', '--workspace'], apiUrl, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(bad.code, 2);
  assert.match(bad.out, /--workspace needs a value/);
});

test('the server loads the imported config: secrets resolve and the provider starts', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  assert.equal((await run(h, ['export', bundle])).code, 0);
  // Default ~/.priv, and a priv dir outside HOME (absolute refs).
  const t = home();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-priv-'));
  const t2 = home();
  assert.equal((await run(t, ['import', bundle, '--workspace', WS])).code, 0);
  const r2 = await run(t2, ['import', bundle, '--workspace', WS], apiUrl, { COWORK_PRIV_DIR: outside });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(readJson(path.join(t2, '.cowork', 'chat.json')).providers.line.channelSecretFile, path.join(outside, 'line-channel-secret'));
  const oldHome = process.env.HOME;
  try {
    for (const target of [t, t2]) {
      process.env.HOME = target;
      const cfg = loadChatConfig(path.join(target, '.cowork', 'chat.json'), {});
      assert.equal(cfg.providers!.line!.channelSecret, 'sec-123');
      assert.equal(cfg.providers!.line!.channelAccessToken, 'tok-456');
      assert.equal(cfg.providers!.discord!.botToken, 'dtok');
      assert.ok(providerEnabled(cfg, 'line') && providerEnabled(cfg, 'discord'));
    }
  } finally { process.env.HOME = oldHome; }
});

test('import tolerates "providers": null on the target and rejects dot-only secret names', { skip: !HAS_PY }, async () => {
  const { h, bundle } = sourceHost();
  assert.equal((await run(h, ['export', bundle, '--providers', 'line'])).code, 0);
  const t = home();
  fs.writeFileSync(path.join(t, '.cowork', 'chat.json'), '{"providers": null, "dashboardUrl": "https://t"}');
  const r = await run(t, ['import', bundle, '--workspace', WS]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(Object.keys(readJson(path.join(t, '.cowork', 'chat.json')).providers), ['line']);

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-dots-'));
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ kind: 'cowork-chat-bundle', version: 1, providers: ['line'] }));
  fs.writeFileSync(path.join(d, 'chat.json'), JSON.stringify({ providers: { line: { enabled: true } } }));
  fs.writeFileSync(path.join(d, 'x'), 'x');
  const evil = path.join(d, 'dots.tgz');
  assert.equal(spawnSync('tar', ['-czf', evil, '-C', d, 'manifest.json', 'chat.json', '--transform', 's,^x$,priv/..,', 'x']).status, 0);
  const e = await run(home(), ['import', evil]);
  assert.equal(e.code, 1, e.out);
  assert.match(e.out, /unexpected entry/);
});

test('the script knows the same <field>File secrets as the server', () => {
  const src = fs.readFileSync(SCRIPT, 'utf-8');
  const block = src.slice(src.indexOf('SECRET_FILE_FIELDS = {'), src.indexOf('}', src.indexOf('SECRET_FILE_FIELDS = {')));
  const parsed: Record<string, string[]> = {};
  for (const m of block.matchAll(/'(\w+)': \(([^)]*)\)/g)) parsed[m[1]] = [...m[2].matchAll(/'(\w+)'/g)].map(x => x[1]);
  assert.deepEqual(parsed, SECRET_FILE_FIELDS);
});
