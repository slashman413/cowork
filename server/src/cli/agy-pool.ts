/**
 * agy-pool — enrol and inspect the Google accounts cowork's agy runs rotate across.
 *
 *   npm run agy-pool -- list
 *   npm run agy-pool -- login <id>            # human step: open URL, paste code (agy login --no-browser)
 *   npm run agy-pool -- login <id> --relay    # same, but the code comes from the portal's remote browser (the portal's Web Login page, platform "agy")
 *   npm run agy-pool -- doctor [id]           # per account: signed-in email, `agy models` count, forks
 *   npm run agy-pool -- shell <id> [--docker] [-- agy args]   # run agy interactively as <id>
 *   npm run agy-pool -- disable|enable <id>
 *
 * The account `default` is the real $HOME login (today: whoever `agy login --status`
 * reports). Every other account lives in <pool>/<id>/home, a shadow HOME whose
 * entries are symlinks to the real $HOME except the agy credential. See
 * core/agy-pool.ts. This CLI never prints token contents.
 */
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_HEADLESS_SSH_CONNECTION, AgyAccountPool, DEFAULT_ACCOUNT_ID, isValidAccountId, readAccountRecord, resolveAgyPoolConfig,
  resolveTokenFile, syncShadowHome, tokenEmail, writeAccountRecord, type AgyAccount
} from '../core/agy-pool.js';

const HOME = homedir();
const REAL_TOKEN = join(HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

function poolConfig() {
  let raw: any;
  try { raw = JSON.parse(readFileSync(join(HOME, '.cowork', 'config.json'), 'utf8'))?.orchestration?.agyPool; } catch { raw = undefined; }
  return resolveAgyPoolConfig(raw, HOME);
}

function sha(p: string): string {
  try { return createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16); } catch { return '(none)'; }
}

/** Guard value for the real login: the legacy token, plus the agy ≥1.5 `-unified` file if one ever appears. */
function realSha(): string {
  const u = REAL_TOKEN + '-unified';
  return existsSync(u) ? `${sha(REAL_TOKEN)}+unified:${sha(u)}` : sha(REAL_TOKEN);
}

function agyBin(): string {
  const r = spawnSync('bash', ['-lc', 'command -v agy'], { encoding: 'utf8' });
  const p = r.stdout.trim();
  if (!p) { console.error('agy not found on PATH'); process.exit(2); }
  return realpathSync(p);
}

/** Public CA bundle copied under the pool dir (inside the $HOME mount) for `shell --docker`. */
function caBundle(): string {
  const dst = join(poolConfig().dir, 'ca-certificates.crt');
  try { copyFileSync('/etc/ssl/certs/ca-certificates.crt', dst); } catch { /* keep the last copy */ }
  return dst;
}

function envFor(acct: AgyAccount): NodeJS.ProcessEnv {
  return acct.home
    ? { ...process.env, HOME: acct.home, DBUS_SESSION_BUS_ADDRESS: '', SSH_CONNECTION: AGY_HEADLESS_SSH_CONNECTION, COWORK_AGY_ACCOUNT: acct.id }
    : { ...process.env };
}

function findAccount(pool: AgyAccountPool, id: string): AgyAccount {
  const a = pool.accounts().find(x => x.id === id);
  if (!a) { console.error(`no such account: ${id} (see \`list\`)`); process.exit(2); }
  return a;
}

function agyStatus(acct: AgyAccount): { ok: boolean; line: string } {
  const r = spawnSync(agyBin(), ['login', '--status'], { env: envFor(acct), cwd: acct.home || HOME, encoding: 'utf8', timeout: 60_000 });
  return { ok: r.status === 0, line: `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').pop() || '' };
}

function agyModelsCount(acct: AgyAccount): { n: number; err?: string } {
  const r = spawnSync(agyBin(), ['models'], { env: envFor(acct), cwd: acct.home || HOME, encoding: 'utf8', timeout: 120_000 });
  const n = (r.stdout || '').split('\n').filter(l => l.includes('\t')).length;
  return n ? { n } : { n: 0, err: `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').pop() };
}

/**
 * `login <id> --relay`: no terminal needed. Keeps `agy login --no-browser` alive (its PKCE
 * verifier lives in that process), publishes the sign-in URL as <pool>/.pending-login.json,
 * and waits for the OAuth callback URL to appear in <pool>/<id>/login-callback.txt. The
 * cowork portal's remote browser (Web Login page plugin, relay platform "agy" in
 * scripts/gmail_agent_browser_relay.py) opens the URL, lets the human sign in, intercepts
 * https://antigravity.google/oauth-callback and writes that file. Run it detached, e.g.
 *   systemd-run --user --unit agy-pool-login-<id> --collect npm --prefix <server> run agy-pool -- login <id> --relay
 */
async function relayLogin(dir: string, id: string, home: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  const timeoutMs = Number(process.env.AGY_POOL_LOGIN_TIMEOUT_MS || 60 * 60_000);
  const pending = join(dir, '.pending-login.json');
  const cbFile = join(dir, id, 'login-callback.txt');
  try { unlinkSync(cbFile); } catch { /* none */ }
  const deadline = Date.now() + timeoutMs;
  // `agy login --no-browser` gives up after 5 min on its own (and its PKCE verifier dies with
  // it), which is shorter than a human needs for password + 2-step. Keep respawning it with a
  // fresh URL until a callback arrives or our own deadline passes.
  for (let attempt = 1; ; attempt++) {
    const r = await relayLoginOnce(pending, cbFile, id, home, env, deadline, attempt);
    // A callback for an expired URL (human was still typing when agy respawned) fails the
    // state check; the Google session is in the browser profile now, so one more round only
    // needs account choice + Allow.
    const stale = r.handedOff && r.code !== 0 && /state mismatch/i.test(r.out);
    if ((r.handedOff && !stale) || Date.now() > deadline) {
      try { if (JSON.parse(readFileSync(pending, 'utf8')).id === id) unlinkSync(pending); } catch { /* gone */ }
      if (!r.handedOff) console.error(`relay: no callback within ${Math.round(timeoutMs / 60_000)} min — giving up.`);
      return r.code;
    }
    console.log(`relay: agy login exited (${r.code}) ${stale ? 'on a callback for an expired URL' : 'before a callback arrived'} — publishing a fresh sign-in URL (attempt ${attempt + 1}).`);
  }
}

async function relayLoginOnce(pending: string, cbFile: string, id: string, home: string, env: NodeJS.ProcessEnv,
  deadline: number, attempt: number): Promise<{ code: number | null; handedOff: boolean; out: string }> {
  const child = spawn(agyBin(), ['login', '--no-browser'], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let published = false;
  let handedOff = false;
  const onData = (b: Buffer) => {
    out += b.toString();
    const m = /https:\/\/accounts\.google\.com\/\S+/.exec(out);
    if (m && !published) {
      published = true;
      writeFileSync(pending, JSON.stringify({ id, url: m[0], attempt, pid: process.pid, startedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
      console.log(`relay: sign-in URL published for "${id}" — open the portal's Web Login page (platform agy) and press Start.`);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const timer = setInterval(() => {
    if (existsSync(cbFile)) {
      const url = readFileSync(cbFile, 'utf8').trim();
      unlinkSync(cbFile);
      if (!handedOff && /^https:\/\/antigravity\.google\/oauth-callback\?.*\bcode=/.test(url)) {
        handedOff = true;
        console.log('relay: callback received, handing it to agy.');
        child.stdin.end(url + '\n');
      }
    } else if (!handedOff && Date.now() > deadline) {
      child.kill('SIGTERM');
    }
  }, 1000);
  const code: number | null = await new Promise(res => child.on('exit', (c) => res(c)));
  clearInterval(timer);
  console.log(out.replace(/https:\/\/accounts\.google\.com\/\S+/g, '<sign-in URL>').replace(/code=[^&\s]+/g, 'code=<redacted>').trim().split('\n').slice(-3).join('\n'));
  return { code, handedOff, out };
}

const [cmd, ...rest] = process.argv.slice(2);
const cfg = poolConfig();
const pool = new AgyAccountPool(cfg, { log: (m) => console.error(m) });

switch (cmd) {
  case 'list': {
    console.log(`pool dir: ${cfg.dir}   enabled in ~/.cowork/config.json: ${cfg.enabled}`);
    for (const r of pool.snapshot()) {
      const cool = Object.entries(r.cooling).map(([g, t]) => `${g} cooling until ${t}`).join('; ');
      console.log(`${r.account.id.padEnd(16)} ${r.account.label.padEnd(20)} ${r.account.origin.padEnd(9)} ${r.account.disabled ? 'DISABLED' : 'active  '} ${cool}`);
    }
    break;
  }

  case 'login': {
    const id = rest[0];
    if (!id || !isValidAccountId(id)) { console.error('usage: login <id> [--relay]   (id: a-z0-9._- , not "default")'); process.exit(2); }
    const relay = rest.includes('--relay');
    if (!relay && !process.stdin.isTTY) console.error('warning: stdin is not a TTY — run this in your own terminal so you can paste the code, or use --relay.');
    const dir = cfg.dir;
    const prev = readAccountRecord(dir, id);
    writeAccountRecord(dir, prev || { id, origin: 'agy-login', createdAt: new Date().toISOString() });
    const home = join(dir, id, 'home');
    syncShadowHome(HOME, home);
    const realBefore = realSha();
    const env = { ...process.env, HOME: home, DBUS_SESSION_BUS_ADDRESS: '', SSH_CONNECTION: AGY_HEADLESS_SSH_CONNECTION };
    let status: number | null;
    if (relay) {
      status = await relayLogin(dir, id, home, env);
    } else {
      console.log(`Signing in pool account "${id}". Open the URL below in a browser where you are signed in`);
      console.log(`with the Google account you want for "${id}", approve, then paste the code here.\n`);
      status = spawnSync(agyBin(), ['login', '--no-browser'], { stdio: 'inherit', cwd: home, env }).status;
    }
    const tok = resolveTokenFile(home);
    const email = tokenEmail(tok);
    const realAfter = realSha();
    if (realBefore !== realAfter) console.error(`WARNING: the real ~/.gemini token changed during login (${realBefore} → ${realAfter}).`);
    if (status !== 0 || !email) { console.error(`login failed (exit ${status}); account "${id}" stays disabled until a token exists.`); process.exit(1); }
    writeAccountRecord(dir, { ...(readAccountRecord(dir, id) || { id, origin: 'agy-login', createdAt: new Date().toISOString() }), email });
    const dis = join(dir, id, 'DISABLED'); if (existsSync(dis)) unlinkSync(dis);
    const realEmail = tokenEmail(REAL_TOKEN);
    if (email === realEmail && cfg.includeDefault) console.error(`note: ${email} is also the default (real $HOME) account — both entries would share one quota.`);
    for (const other of pool.accounts()) {
      if (other.id !== id && other.id !== DEFAULT_ACCOUNT_ID && tokenEmail(other.tokenFile) === email) console.error(`note: ${email} is already enrolled as "${other.id}".`);
    }
    console.log(`\nOK: "${id}" is signed in as ${email}. Real token unchanged: ${realBefore === realAfter}. Next: npm run agy-pool -- doctor ${id}`);
    break;
  }

  case 'doctor': {
    const only = rest[0];
    const realBefore = realSha();
    let bad = 0;
    for (const a of pool.accounts()) {
      if (only && a.id !== only) continue;
      const fork = a.home ? syncShadowHome(HOME, a.home).forked : [];
      const st = agyStatus(a);
      const m = st.ok ? agyModelsCount(a) : { n: 0, err: 'not signed in' };
      const email = tokenEmail(a.tokenFile);
      const pass = st.ok && m.n > 0 && !a.disabled;
      if (!pass) bad++;
      console.log(`${pass ? 'PASS' : 'FAIL'} ${a.id.padEnd(16)} ${st.line}  models=${m.n}${m.err ? ` (${m.err})` : ''}${a.disabled ? ' DISABLED' : ''}`
        + `${email ? '' : ' no-token'}${fork.length ? ` forked: ${fork.join(',')}` : ''}`);
    }
    const realAfter = realSha();
    console.log(`${realBefore === realAfter ? 'PASS' : 'WARN'} real ~/.gemini token sha ${realBefore} → ${realAfter}`);
    process.exit(bad ? 1 : 0);
  }

  case 'disable':
  case 'enable': {
    const id = rest[0];
    findAccount(pool, id);
    const f = join(cfg.dir, id, 'DISABLED');
    if (cmd === 'disable') writeFileSync(f, `disabled by hand ${new Date().toISOString()}\n`);
    else if (existsSync(f)) unlinkSync(f);
    console.log(`${id}: ${cmd}d`);
    break;
  }

  case 'shell': {
    const id = rest[0];
    const a = findAccount(pool, id);
    const docker = rest.includes('--docker');
    const dd = rest.indexOf('--');
    const agyArgs = dd >= 0 ? rest.slice(dd + 1) : [];
    if (a.home) syncShadowHome(HOME, a.home);
    const agy = agyBin();
    if (!docker) {
      const c = spawn(agy, agyArgs, { stdio: 'inherit', env: envFor(a) });
      c.on('exit', (code) => process.exit(code ?? 1));
      break;
    }
    // Manual use only — the dispatcher never runs agy in Docker (472f6b33 E1: the
    // container outlives cowork's process-group kill). $HOME is mounted at the same
    // path, so ~/.priv, ~/.cowork, ~/workspace and the shadow-home symlinks resolve;
    // HOME points at the account's shadow home, so the credential stays per-account.
    const name = `agy-pool-${id}-${process.pid}`;
    const cwd = process.cwd().startsWith(HOME) ? process.cwd() : HOME;
    const args = ['run', '--rm', '-i', ...(process.stdin.isTTY ? ['-t'] : []), '--init', '--name', name,
      '--user', `${process.getuid!()}:${process.getgid!()}`, '--network', 'host',
      '-e', `HOME=${a.home || HOME}`, '-e', 'DBUS_SESSION_BUS_ADDRESS=', '-e', `SSH_CONNECTION=${AGY_HEADLESS_SSH_CONNECTION}`,
      '-e', `LANG=${process.env.LANG || 'C.UTF-8'}`, '-e', `TERM=${process.env.TERM || 'xterm-256color'}`, '-e', `COWORK_AGY_ACCOUNT=${id}`,
      // The host docker guard refuses bind-mounting /etc/ssl/certs, and debian:bookworm ships
      // no CA bundle: hand agy (Go) a copy of the host's public bundle under $HOME instead.
      '-e', `SSL_CERT_FILE=${caBundle()}`,
      '-v', `${HOME}:${HOME}`, '-w', cwd,
      process.env.AGY_POOL_IMAGE || 'debian:bookworm', agy, ...agyArgs];
    console.error(`agy-pool shell: docker ${name}: -v ${HOME}:${HOME} (so ~/.priv, ~/.cowork resolve), HOME=${a.home || HOME}, cwd=${cwd}`);
    const c = spawn('docker', args, { stdio: 'inherit' });
    const reap = () => { spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); };
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => { reap(); process.exit(130); });
    c.on('exit', (code) => { reap(); process.exit(code ?? 1); });
    break;
  }

  default:
    console.log('usage: agy-pool list | login <id> [--relay] | doctor [id] | shell <id> [--docker] [-- agy args] | disable <id> | enable <id>');
    process.exit(cmd ? 2 : 0);
}
