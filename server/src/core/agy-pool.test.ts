import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, readFileSync, existsSync, rmSync, unlinkSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgyAccountPool, parseAgyError, parseGoDuration, agyLeaseOutcome, agyQuotaGroup, syncShadowHome,
  resolveAgyPoolConfig, writeAccountRecord, maskEmail, isValidAccountId, tokenEmail, resolveTokenFile
} from './agy-pool.js';

// Captured on this host 2026-12-12 (task 400c661f fixtures/agy-429-stderr.txt, error_id redacted).
const STDERR_429 = 'Error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 11h9m43s.\n'
  + 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 11h9m43s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"REDACTED"}\n';

function fakeHome(): string {
  const h = mkdtempSync(join(tmpdir(), 'agy-pool-home-'));
  mkdirSync(join(h, '.priv')); writeFileSync(join(h, '.priv', 'secret'), 's');
  mkdirSync(join(h, '.cowork')); writeFileSync(join(h, '.cowork', 'config.json'), '{}');
  mkdirSync(join(h, '.gemini', 'antigravity-cli', 'log'), { recursive: true });
  mkdirSync(join(h, '.gemini', 'config'));
  writeFileSync(join(h, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
  writeFileSync(join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'real@x.com', token: { refresh_token: 'R' } }));
  writeFileSync(join(h, '.gemini', 'antigravity-cli', 'installation_id'), 'real-install');
  return h;
}

function enrol(dir: string, id: string, email: string): void {
  writeAccountRecord(dir, { id, email, origin: 'agy-login', createdAt: '2026-12-13T00:00:00Z' });
  const cli = join(dir, id, 'home', '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email, token: { refresh_token: id } }));
}

function setup(now = () => 1_000_000) {
  const home = fakeHome();
  const dir = join(home, '.cowork', 'agy-pool');
  const cfg = resolveAgyPoolConfig({ enabled: true, dir }, home);
  const logs: string[] = [];
  const pool = new AgyAccountPool(cfg, { now, realHome: home, log: (m) => logs.push(m) });
  return { home, dir, cfg, pool, logs, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('parseGoDuration / parseAgyError: real captured 429 line → exact reset', () => {
  assert.equal(parseGoDuration('11h9m43s'), 40_183_000);
  assert.equal(parseGoDuration('45m'), 2_700_000);
  assert.equal(parseGoDuration('500ms'), 500);
  assert.equal(parseGoDuration('soon'), undefined);
  const e = parseAgyError(STDERR_429)!;
  assert.equal(e.code, 429);
  assert.equal(e.status, 'RESOURCE_EXHAUSTED');
  assert.equal(e.retryable, true);
  assert.equal(e.resetsInMs, 40_183_000);
  assert.equal(parseAgyError('Error: something else'), null);
  assert.equal(parseAgyError(undefined), null);
});

test('agyLeaseOutcome: ok / 429 with reset / auth failure / other', () => {
  assert.deepEqual(agyLeaseOutcome({ ok: true, text: 'OK' }), { kind: 'ok' });
  assert.deepEqual(agyLeaseOutcome({ ok: false, stderr: STDERR_429 }, 0), { kind: 'rate-limited', resetsAt: new Date(40_183_000).toISOString() });
  assert.deepEqual(agyLeaseOutcome({ ok: false, stderr: "Error: not signed in; run 'agy login' to sign in" }), { kind: 'auth-failed' });
  assert.deepEqual(agyLeaseOutcome({ ok: false, text: 'TIMEOUT after 6000000ms' }), { kind: 'other' });
});

test('agyQuotaGroup: claude/gpt vs gemini', () => {
  assert.equal(agyQuotaGroup('claude-opus-5-5-high'), 'claude-gpt');
  assert.equal(agyQuotaGroup('local-agy-claude-sonnet-5-5'), 'claude-gpt');
  assert.equal(agyQuotaGroup('gpt-oss-120b-medium'), 'claude-gpt');
  assert.equal(agyQuotaGroup('gemini-4-hydrogen-low'), 'gemini');
  assert.equal(agyQuotaGroup(''), 'gemini');
});

test('helpers: maskEmail, account id validation, tokenEmail', () => {
  assert.equal(maskEmail('pool2@example.com'), 'po…@example.com');
  assert.ok(isValidAccountId('pool2'));
  assert.ok(!isValidAccountId('default'));
  assert.ok(!isValidAccountId('../x'));
  assert.ok(!isValidAccountId('Upper'));
  const { home, cleanup } = setup();
  assert.equal(tokenEmail(join(home, '.gemini/antigravity-cli/antigravity-oauth-token')), 'real@x.com');
  cleanup();
});

test('syncShadowHome: links all of $HOME (incl. ~/.priv, ~/.cowork) except the owned credential; idempotent; reports forks', () => {
  const { home, cleanup } = setup();
  const sh = join(home, '.cowork', 'agy-pool', 'a', 'home');
  const r1 = syncShadowHome(home, sh);
  assert.ok(r1.linked > 0);
  assert.ok(lstatSync(join(sh, '.priv')).isSymbolicLink());
  assert.equal(readFileSync(join(sh, '.priv', 'secret'), 'utf8'), 's');
  assert.equal(readFileSync(join(sh, '.cowork', 'config.json'), 'utf8'), '{}');
  assert.ok(lstatSync(join(sh, '.gemini')).isDirectory() && !lstatSync(join(sh, '.gemini')).isSymbolicLink());
  assert.ok(lstatSync(join(sh, '.gemini', 'config')).isSymbolicLink());
  const cli = join(sh, '.gemini', 'antigravity-cli');
  assert.ok(lstatSync(join(cli, 'settings.json')).isSymbolicLink());
  assert.ok(!existsSync(join(cli, 'antigravity-oauth-token')), 'credential is never linked from the real home');
  assert.notEqual(readFileSync(join(cli, 'installation_id'), 'utf8'), 'real-install', 'own installation id');
  // idempotent
  const r2 = syncShadowHome(home, sh);
  assert.deepEqual(r2, { linked: 0, pruned: 0, forked: [] });
  // new real entry gets linked; removed one pruned; a forked file is reported, not deleted
  writeFileSync(join(home, '.newrc'), 'n');
  unlinkSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'));
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{}');   // recreate real
  unlinkSync(join(cli, 'settings.json')); writeFileSync(join(cli, 'settings.json'), '{"forked":1}');
  rmSync(join(home, '.gemini', 'config'), { recursive: true });
  const r3 = syncShadowHome(home, sh);
  assert.ok(lstatSync(join(sh, '.newrc')).isSymbolicLink());
  assert.equal(r3.pruned, 1);
  assert.deepEqual(r3.forked, ['.gemini/antigravity-cli/settings.json']);
  assert.equal(readFileSync(join(cli, 'settings.json'), 'utf8'), '{"forked":1}');
  cleanup();
});

test('pool: default first; leases spread least-leased; env patch only for shadow accounts', () => {
  const { dir, pool, cleanup } = setup();
  enrol(dir, 'pool2', 'pool2@example.com');
  assert.deepEqual(pool.accounts().map(a => [a.id, a.label]), [['default', 're…@x.com'], ['pool2', 'po…@example.com']]);
  const a = pool.acquire('gemini-4-hydrogen-low'); assert.ok(a.ok);
  const b = pool.acquire('gemini-4-hydrogen-low'); assert.ok(b.ok);
  if (!a.ok || !b.ok) return;
  assert.equal(a.lease.account.id, 'default');
  assert.deepEqual(a.lease.env, { COWORK_AGY_ACCOUNT: 'default' }, 'default account = today: no HOME override');
  assert.equal(b.lease.account.id, 'pool2');
  assert.equal(b.lease.env.HOME, join(dir, 'pool2', 'home'));
  assert.equal(b.lease.env.DBUS_SESSION_BUS_ADDRESS, '');
  // agy 1.5.30 only reads a file-based `-unified` login when SSH_CONNECTION is present.
  assert.ok(b.lease.env.SSH_CONNECTION);
  assert.ok(lstatSync(join(dir, 'pool2', 'home', '.priv')).isSymbolicLink(), 'acquire syncs the shadow home');
  a.lease.release({ kind: 'ok' }); a.lease.release({ kind: 'ok' });   // idempotent
  assert.deepEqual(pool.snapshot().map(r => r.leases), [0, 1]);
  cleanup();
});

test('pool: 429 cools one account for one group only; coolingUntil = earliest reset when ALL cool; persisted', () => {
  let t = 1_000_000;
  const { dir, cfg, home, pool, cleanup } = setup(() => t);
  enrol(dir, 'pool2', 'pool2@example.com');
  const a = pool.acquire('claude-opus-5-5-high'); assert.ok(a.ok); if (!a.ok) return;
  a.lease.release(agyLeaseOutcome({ ok: false, stderr: STDERR_429 }, t));
  assert.equal(pool.coolingUntil('claude-opus-5-5-high'), undefined, 'another account still has claude quota');
  const b = pool.acquire('claude-opus-5-5-high'); assert.ok(b.ok); if (!b.ok) return;
  assert.equal(b.lease.account.id, 'pool2', 'cooling account skipped');
  b.lease.release({ kind: 'rate-limited', resetsAt: new Date(t + 3_600_000).toISOString() });
  assert.equal(pool.coolingUntil('claude-opus-5-5-high'), new Date(t + 3_600_000).toISOString(), 'earliest of the two resets');
  assert.equal(pool.coolingUntil('gemini-4-hydrogen-low'), undefined, 'gemini group independent');
  const c = pool.acquire('claude-opus-5-5-high');
  assert.equal(c.ok, false);
  // persisted across a restart
  const pool2 = new AgyAccountPool(cfg, { now: () => t, realHome: home, log: () => {} });
  assert.equal(pool2.coolingUntil('claude-opus-5-5-high'), new Date(t + 3_600_000).toISOString());
  // time passes → usable again
  t += 3_600_001;
  assert.equal(pool2.coolingUntil('claude-opus-5-5-high'), undefined);
  const d = pool2.acquire('claude-opus-5-5-high'); assert.ok(d.ok);
  if (d.ok) assert.equal(d.lease.account.id, 'pool2');
  cleanup();
});

test('pool: 429 without a reset time → 15 min fallback; ok clears it', () => {
  const t = 1_000_000;
  const { pool, cleanup } = setup(() => t);
  const a = pool.acquire('gemini-4-hydrogen-low'); assert.ok(a.ok); if (!a.ok) return;
  a.lease.release({ kind: 'rate-limited' });
  assert.equal(pool.coolingUntil('gemini-4-hydrogen-low'), new Date(t + 15 * 60_000).toISOString());
  pool.noteRateLimited('default', 'gemini', new Date(t - 1).toISOString());   // expired
  assert.equal(pool.coolingUntil('gemini-4-hydrogen-low'), undefined);
  cleanup();
});

test('pool: auth failure disables a shadow account (never default); missing token = disabled', () => {
  const { dir, pool, logs, cleanup } = setup();
  enrol(dir, 'pool2', 'pool2@example.com');
  writeAccountRecord(dir, { id: 'pending', origin: 'agy-login', createdAt: 'x' });   // enrolled, never signed in
  assert.equal(pool.accounts().find(a => a.id === 'pending')!.disabled, true);
  pool.acquire('gemini');                       // default
  const b = pool.acquire('gemini'); assert.ok(b.ok); if (!b.ok) return;
  assert.equal(b.lease.account.id, 'pool2');
  b.lease.release({ kind: 'auth-failed' });
  assert.ok(existsSync(join(dir, 'pool2', 'DISABLED')));
  assert.equal(pool.accounts().find(a => a.id === 'pool2')!.disabled, true);
  assert.match(logs.join('\n'), /DISABLED/);
  cleanup();
});

test('pool: maxLeasesPerAccount caps concurrency', () => {
  const home = fakeHome();
  const dir = join(home, '.cowork', 'agy-pool');
  const pool = new AgyAccountPool(resolveAgyPoolConfig({ enabled: true, dir, maxLeasesPerAccount: 1 }, home), { realHome: home, log: () => {} });
  assert.ok(pool.acquire('gemini').ok);
  assert.equal(pool.acquire('gemini').ok, false);
  rmSync(home, { recursive: true, force: true });
});

test('resolveAgyPoolConfig: off by default', () => {
  const c = resolveAgyPoolConfig(undefined, '/h');
  assert.deepEqual(c, { enabled: false, dir: '/h/.cowork/agy-pool', includeDefault: true });
  void readlinkSync;
});

test('agy >=1.5 unified token: an account holding only `-unified` is signed in; the real unified file is never shared', () => {
  const { home, dir, pool, cleanup } = setup();
  try {
    // agy 1.5.30 `agy login` writes antigravity-oauth-token-unified (+ an empty -session file), not the legacy name.
    writeAccountRecord(dir, { id: 'pool2', origin: 'agy-login', createdAt: '2026-12-13T00:00:00Z' });
    const cli = join(dir, 'pool2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(cli, { recursive: true });
    const uni = join(cli, 'antigravity-oauth-token-unified');
    writeFileSync(uni, JSON.stringify({ id_token_email: 'pool2@example.com', unified: true, token: { refresh_token: 'U' } }));
    assert.equal(resolveTokenFile(join(dir, 'pool2', 'home')), uni);
    const a = pool.accounts().find(x => x.id === 'pool2')!;
    assert.equal(a.tokenFile, uni);
    assert.equal(a.disabled, false);
    assert.equal(tokenEmail(a.tokenFile), 'pool2@example.com');
    // Legacy-only homes still resolve to the legacy file.
    assert.match(resolveTokenFile(home), /antigravity-oauth-token$/);
    // A unified token in the REAL home must not be symlinked into a fresh shadow home (it would log the
    // shadow account in as the real one and agy's refresh would write through to the real file).
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), JSON.stringify({ id_token_email: 'real@x.com' }));
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session'), '');
    const fresh = join(dir, 'pool3', 'home');
    syncShadowHome(home, fresh);
    for (const n of ['antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']) {
      assert.equal(existsSync(join(fresh, '.gemini', 'antigravity-cli', n)), false, n + ' leaked into the shadow home');
    }
  } finally { cleanup(); }
});

test('pool: usableAccounts lists non-disabled accounts not cooling for the model group', () => {
  const t = 1_000_000;
  const { dir, pool, cleanup } = setup(() => t);
  enrol(dir, 'pool2', 'pool2@example.com');
  enrol(dir, 'pool3', 'pool3@example.com');
  assert.deepEqual(pool.usableAccounts('gemini-4-neon').map(a => a.id), ['default', 'pool2', 'pool3']);
  pool.noteRateLimited('pool2', 'gemini', new Date(t + 60_000).toISOString());
  pool.noteRateLimited('default', 'claude-gpt', new Date(t + 60_000).toISOString());
  assert.deepEqual(pool.usableAccounts('gemini-4-neon').map(a => a.id), ['default', 'pool3']);
  assert.deepEqual(pool.usableAccounts('claude-opus-5-5').map(a => a.id), ['pool2', 'pool3']);
  writeFileSync(join(dir, 'pool3', 'DISABLED'), 'x');
  assert.deepEqual(pool.usableAccounts('gemini-4-neon').map(a => a.id), ['default']);
  cleanup();
});
