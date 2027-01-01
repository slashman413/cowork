import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizeClaudeUsage, normalizeCodexRateLimits, normalizeAgyQuota, mergeAgyWindows, agyUserAgent, installedAgyUserAgent, _resetAgyUserAgent, isMeteredExec, findRateLimitsSnapshot, discoverAgyRefreshToken, readCachedAgyToken, agyOAuthClients, UsagePoller, agyWindowMatchesModel, parseAgyUsageText } from './usage-probe.js';

// Shape captured from a live GET /api/oauth/usage response (values trimmed).
const CLAUDE_LIVE_SHAPE = {
  five_hour: { utilization: 8.0, resets_at: '2026-08-06T05:40:00.494068+00:00' },
  seven_day: null,
  limits: [
    { kind: 'session', group: 'session', percent: 8, severity: 'normal', resets_at: '2026-08-06T05:40:00.494068+00:00', scope: null, is_active: true }
  ]
};

test('claude: prefers limits[] and maps session → 5h with reset', () => {
  const w = normalizeClaudeUsage(CLAUDE_LIVE_SHAPE);
  assert.deepEqual(w, [{ label: '5h', usedPct: 8, resetsAt: '2026-08-06T05:40:00.494068+00:00' }]);
});

test('claude: maps weekly kinds and skips inactive limits', () => {
  const w = normalizeClaudeUsage({
    limits: [
      { kind: 'session', percent: 12.34, resets_at: 'A', is_active: true },
      { kind: 'weekly', percent: 55, resets_at: 'B', is_active: true },
      { kind: 'seven_day_opus', percent: 90, resets_at: 'C', is_active: false }
    ]
  });
  assert.deepEqual(w.map(x => x.label), ['5h', '7d']);
  assert.equal(w[0].usedPct, 12.3);
});

test('claude: weekly_all is the same weekly cap as weekly/7d and does not duplicate', () => {
  // The usage payload lists BOTH `weekly` and `weekly_all` for the same weekly
  // window; they must collapse to a single 7d meter (first writer wins), not
  // surface a redundant raw `weekly_all` row.
  const w = normalizeClaudeUsage({
    limits: [
      { kind: 'session', percent: 8, resets_at: 'A', is_active: true },
      { kind: 'weekly', percent: 55, resets_at: 'B', is_active: true },
      { kind: 'weekly_all', percent: 55, resets_at: 'B', is_active: true }
    ]
  });
  assert.deepEqual(w.map(x => x.label), ['5h', '7d']);
});

test('claude: merges 5h from top-level five_hour when limits[] carries only weekly', () => {
  // A plan with weekly caps: limits[] lists ONLY the weekly limit; the 5h
  // session lives solely at the top-level five_hour. Both meters must surface,
  // 5h ordered first — the old limits[]-only path dropped the 5h meter here.
  const w = normalizeClaudeUsage({
    five_hour: { utilization: 12, resets_at: 'FIVE' },
    seven_day: null,
    limits: [{ kind: 'weekly', percent: 55, resets_at: 'WEEK', is_active: true }]
  });
  assert.deepEqual(w, [
    { label: '5h', usedPct: 12, resetsAt: 'FIVE' },
    { label: '7d', usedPct: 55, resetsAt: 'WEEK' }
  ]);
});

test('claude: limits[] wins over a duplicate top-level window (no double row)', () => {
  const w = normalizeClaudeUsage({
    five_hour: { utilization: 99, resets_at: 'TOP' },
    limits: [{ kind: 'session', percent: 8, resets_at: 'AUTH', is_active: true }]
  });
  assert.deepEqual(w, [{ label: '5h', usedPct: 8, resetsAt: 'AUTH' }]);
});

test('claude: falls back to five_hour/seven_day objects when limits[] is absent', () => {
  const w = normalizeClaudeUsage({
    five_hour: { utilization: 40, resets_at: 'X' },
    seven_day: { utilization: 71.5, resets_at: 'Y' }
  });
  assert.deepEqual(w, [
    { label: '5h', usedPct: 40, resetsAt: 'X' },
    { label: '7d', usedPct: 71.5, resetsAt: 'Y' }
  ]);
});

test('claude: fallback picks up ANY utilization-bearing window key (weekly variants)', () => {
  const w = normalizeClaudeUsage({
    five_hour: { utilization: 40, resets_at: 'X' },
    seven_day: { utilization: 71.5, resets_at: 'Y' },
    seven_day_opus: { utilization: 12, resets_at: 'Z' },
    seven_day_oauth_apps: null,                          // null windows skipped
    member_dashboard_available: false                    // non-window keys skipped
  });
  assert.deepEqual(w.map(x => [x.label, x.usedPct]), [['5h', 40], ['7d', 71.5], ['7d-opus', 12]]);
});

test('claude: appends the extra-usage credits row on both paths; caps at 8 windows', () => {
  const extra = { is_enabled: true, utilization: 94.88 };
  // limits[] path (the live shape) still gets the credits row appended.
  const a = normalizeClaudeUsage({ ...CLAUDE_LIVE_SHAPE, extra_usage: extra });
  assert.deepEqual(a.map(x => x.label), ['5h', 'credits']);
  assert.equal(a[1].usedPct, 94.9);
  // fallback path too, and disabled/garbage credit blocks are ignored.
  const b = normalizeClaudeUsage({ five_hour: { utilization: 10 }, extra_usage: extra });
  assert.deepEqual(b.map(x => x.label), ['5h', 'credits']);
  assert.deepEqual(normalizeClaudeUsage({ five_hour: { utilization: 10 }, extra_usage: { is_enabled: false, utilization: 50 } }).map(x => x.label), ['5h']);
  // cap: 9 window keys + credits → 8 rows total (heartbeat schema max).
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`seven_day_v${i}`, { utilization: i }]));
  assert.equal(normalizeClaudeUsage({ ...many, extra_usage: extra }).length, 8);
});

test('claude: ignores Anthropic internal A/B codename buckets (no garbage rows)', () => {
  // Captured from a real GET /api/oauth/usage: alongside the genuine windows the
  // payload carries rotating experimental buckets under codename keys, some with
  // a utilization (nimbus_quill:0). Those are NOT user quotas and must not leak
  // into the meters — only 5h + credits should surface here.
  const w = normalizeClaudeUsage({
    five_hour: { utilization: 15, resets_at: '2026-08-08T19:30:00Z' },
    seven_day: null, seven_day_opus: null, seven_day_sonnet: null,
    tangelo: null, iguana_necktie: null,
    nimbus_quill: { utilization: 0, resets_at: null },
    cinder_cove: null, amber_ladder: null, omelette_promotional: null,
    extra_usage: { is_enabled: true, utilization: 100 },
    limits: [{ kind: 'session', percent: 15, is_active: true, resets_at: '2026-08-08T19:30:00Z' }],
    spend: { percent: 100 }, member_dashboard_available: false
  });
  assert.deepEqual(w.map(x => x.label), ['5h', 'credits']);
});

test('claude: clamps out-of-range percents and returns [] on garbage', () => {
  assert.deepEqual(normalizeClaudeUsage({ limits: [{ kind: 'session', percent: 250, is_active: true }] })[0].usedPct, 100);
  assert.deepEqual(normalizeClaudeUsage(null), []);
  assert.deepEqual(normalizeClaudeUsage({ limits: [{ kind: 'session', percent: 'nope' }] }), []);
});

test('codex: maps primary/secondary windows with absolute reset times', () => {
  const at = Date.parse('2026-08-06T00:00:00Z');
  const w = normalizeCodexRateLimits({
    primary: { used_percent: 62.5, window_minutes: 300, resets_in_seconds: 3600 },
    secondary: { used_percent: 21, window_minutes: 10080, resets_in_seconds: 86400 }
  }, at);
  assert.deepEqual(w, [
    { label: '5h', usedPct: 62.5, resetsAt: '2026-08-06T01:00:00.000Z' },
    { label: '7d', usedPct: 21, resetsAt: '2026-08-07T00:00:00.000Z' }
  ]);
});

test('codex: unusual window sizes get derived labels; missing fields are skipped', () => {
  const w = normalizeCodexRateLimits({
    primary: { used_percent: 10, window_minutes: 60 },
    secondary: { window_minutes: 10080 }   // no used_percent → skipped
  }, 0);
  assert.deepEqual(w, [{ label: '1h', usedPct: 10, resetsAt: undefined }]);
});

test('codex: supports resets_at epoch seconds/ms and ISO strings (codex >= 0.172)', () => {
  const w = normalizeCodexRateLimits({
    primary: { used_percent: 0, window_minutes: 43200, resets_at: 1796275413 },
    secondary: { used_percent: 15, window_minutes: 300, resets_at: '2026-11-29T06:00:00.000Z' }
  }, 0);
  assert.deepEqual(w, [
    { label: '30d', usedPct: 0, resetsAt: '2026-12-03T05:23:33.000Z' },
    { label: '5h', usedPct: 15, resetsAt: '2026-11-29T06:00:00.000Z' }
  ]);
});

test('agy: inverts remaining→used, keeps remainingPct, and derives labels from grouped buckets', () => {
  // Shape mirrors retrieveUserQuotaSummary: buckets nested under a group,
  // each carrying a REMAINING percent (the CLI renders "%.0f%% remaining").
  const w = normalizeAgyQuota({
    quotaSummaryGroups: [{
      quotaSummaryBuckets: [
        { remaining: 82, windowMinutes: 300, resetTime: '2026-08-06T05:00:00Z' },
        { remaining: 40.5, windowMinutes: 10080, resetTime: '2026-08-13T00:00:00Z' }
      ]
    }]
  });
  assert.deepEqual(w, [
    { label: '5h', usedPct: 18, resetsAt: '2026-08-06T05:00:00Z', remainingPct: 82 },
    { label: '7d', usedPct: 59.5, resetsAt: '2026-08-13T00:00:00Z', remainingPct: 40.5 }
  ]);
});

test('agy: real schema — remainingFraction, groups, member models, disabled 5h bucket', () => {
  // Mirrors the live retrieveUserQuotaSummary: two model-groups, each with a
  // 7d + 5h bucket reporting a *fraction* (0–1) left; the Claude/GPT group has
  // hit its weekly cap (0% left) so its 5h bucket is disabled.
  const w = normalizeAgyQuota({
    quotaSummaryGroups: [
      {
        groupName: 'Gemini Models',
        modelDisplayNames: ['Gemini Flash', 'Gemini Pro'],
        quotaSummaryBuckets: [
          { remainingFraction: 0.7415, minutesPerBucket: 10080, resetTime: '2026-08-13T00:00:00Z' },
          { remainingFraction: 0.9161, movingWindowSize: '18000s', resetTime: '2026-08-11T06:00:00Z' }
        ]
      },
      {
        groupName: 'Claude and GPT Models',
        models: [{ displayName: 'Claude Opus' }, { displayName: 'Claude Sonnet' }, { displayName: 'GPT-OSS' }],
        quotaSummaryBuckets: [
          { remainingFraction: 0, minutesPerBucket: 10080, resetTime: '2026-08-15T00:00:00Z' },
          { minutesPerBucket: 300, disabled: true, disabledMessage: 'Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply.' }
        ]
      }
    ]
  });
  assert.equal(w.length, 4);
  assert.deepEqual(w[0], {
    label: '7d', usedPct: 25.8, resetsAt: '2026-08-13T00:00:00Z', remainingPct: 74.15,
    group: 'Gemini Models', groupModels: ['Gemini Flash', 'Gemini Pro']
  });
  assert.equal(w[1].label, '5h');            // 18000s = 300min → 5h
  assert.equal(w[1].remainingPct, 91.61);
  assert.equal(w[2].remainingPct, 0);        // weekly cap hit
  assert.equal(w[2].group, 'Claude and GPT Models');
  assert.deepEqual(w[2].groupModels, ['Claude Opus', 'Claude Sonnet', 'GPT-OSS']);
  assert.equal(w[3].label, '5h');
  assert.equal(w[3].remainingPct, undefined);
  assert.match(w[3].disabledNote, /5-hour limit does not currently apply/);
  assert.equal(w[3].usedPct, 100);
});

test('agy: live daily schema — window strings, models in group description, disabled bucket keeps no bar', () => {
  // Exact shape of the Antigravity CLI's retrieveUserQuotaSummary (daily host):
  // `window` is a STRING ("weekly"/"5h"), member models are named inline in the
  // group `description`, and the Claude/GPT 5h bucket is disabled yet still
  // reports remainingFraction:1 — which must NOT render as a 100% bar.
  const w = normalizeAgyQuota({
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini Flash, Gemini Pro',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-08-13T06:16:47Z', remainingFraction: 0.7415407 },
          { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-08-11T15:44:38Z', remainingFraction: 1 }
        ]
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-08-15T15:34:06Z', remainingFraction: 0 },
          { bucketId: '3p-5h', window: '5h', resetTime: '2026-08-11T15:44:38Z', disabled: true, remainingFraction: 1,
            description: 'You have hit your weekly limit, the 5-hour limit does not currently apply.' }
        ]
      }
    ]
  });
  assert.equal(w.length, 4);
  assert.deepEqual(w[0], {
    label: '7d', usedPct: 25.8, resetsAt: '2026-08-13T06:16:47Z', remainingPct: 74.15,
    group: 'Gemini Models', groupModels: ['Gemini Flash', 'Gemini Pro']
  });
  assert.equal(w[1].label, '5h');
  assert.equal(w[1].remainingPct, 100);
  assert.equal(w[2].label, '7d');
  assert.equal(w[2].remainingPct, 0);        // 3p weekly cap hit
  assert.deepEqual(w[2].groupModels, ['Claude Opus', 'Claude Sonnet', 'GPT-OSS']);
  assert.equal(w[3].label, '5h');
  assert.equal(w[3].remainingPct, undefined, 'disabled 5h bucket must not carry a remaining bar');
  assert.match(w[3].disabledNote, /5-hour limit does not currently apply/);
});

test('agy: bucket displayName → title; prose group description (Argon) → groupNote', () => {
  const w = normalizeAgyQuota({
    description: 'Within each group, models share a weekly limit and a 5-hour limit.',
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini Flash, Gemini Pro',
        buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 }]
      },
      {
        displayName: 'Gemini 4 Argon',
        description: 'For paid Pro plans, Argon quota is separate.',
        buckets: [{ bucketId: 'argon-weekly', displayName: 'Gemini 4 Argon Weekly Limit', window: 'weekly', remainingFraction: 1 }]
      }
    ],
    buckets: [{ bucketId: 'flat', window: '5h', remainingFraction: 0.5 }]
  });
  assert.equal(w[0].title, 'Weekly Limit Remaining');
  assert.equal(w[0].groupNote, undefined, 'a model-list description is not a note');
  assert.equal(w[1].group, 'Gemini 4 Argon');
  assert.equal(w[1].title, 'Gemini 4 Argon Weekly Limit');
  assert.equal(w[1].groupNote, 'For paid Pro plans, Argon quota is separate.');
  assert.equal(w[1].groupModels, undefined);
  assert.equal(w[2].groupNote, undefined, 'the response-level description is not a group note');
});

test('agy: mergeAgyWindows unions hosts, first host wins per group+window', () => {
  const plain = normalizeAgyQuota({ groups: [
    { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.97 }, { window: '5h', remainingFraction: 0.99 }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0 }] }
  ] });
  const daily = normalizeAgyQuota({ groups: [
    { displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0.5 }] }
  ] });
  const m = mergeAgyWindows([...plain, ...daily]);
  assert.deepEqual(m.map(w => `${w.group}/${w.label}`), ['Gemini Models/7d', 'Gemini Models/5h', 'Claude and GPT models/7d']);
  assert.equal(m[2].remainingPct, 0, 'first host wins');
});

test('agy: readCachedAgyToken honours nested antigravity + flat gemini shapes and expiry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tok-'));
  try {
    const f = (name: string, obj: unknown) => {
      const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p;
    };
    const future = new Date(Date.now() + 3600_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    // Antigravity CLI nested shape with an RFC3339 expiry string.
    assert.equal(readCachedAgyToken(f('agy.json', { token: { access_token: 'agy-live', expiry: future }, auth_method: 'consumer' })), 'agy-live');
    assert.equal(readCachedAgyToken(f('agy-exp.json', { token: { access_token: 'agy-dead', expiry: past } })), null);
    // gemini-cli flat shape with an epoch-ms expiry_date.
    assert.equal(readCachedAgyToken(f('gem.json', { access_token: 'gem-live', expiry_date: Date.now() + 3600_000 })), 'gem-live');
    assert.equal(readCachedAgyToken(f('gem-exp.json', { access_token: 'gem-dead', expiry_date: Date.now() - 60_000 })), null);
    // No expiry → treated as usable.
    assert.equal(readCachedAgyToken(f('noexp.json', { token: { access_token: 'agy-noexp' } })), 'agy-noexp');
    assert.equal(readCachedAgyToken(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agy: accepts flat buckets, alias fields, and slug labels; clamps + skips garbage', () => {
  const w = normalizeAgyQuota({
    buckets: [
      { percentRemaining: 100, displayName: 'Gemini 3 Pro Requests' }, // used 0, name slug
      { remaining: -5 },                                               // used clamps to 100
      { displayName: 'no-remaining-field' }                            // skipped (no remaining, not disabled)
    ]
  });
  assert.equal(w.length, 2);
  assert.deepEqual(w[0], { label: 'Gemini 3 Pro', usedPct: 0, resetsAt: undefined, remainingPct: 100, title: 'Gemini 3 Pro Requests' });
  assert.equal(w[1].usedPct, 100);
  assert.equal(w[1].remainingPct, 0);
  assert.deepEqual(normalizeAgyQuota(null), []);
});

test('codex: finds rate_limits regardless of rollout nesting (version drift)', () => {
  const snap = { primary: { used_percent: 5, window_minutes: 300 } };
  // (a) modern shape: payload.rate_limits
  assert.equal(findRateLimitsSnapshot({ type: 'event_msg', payload: { type: 'token_count', rate_limits: snap } }), snap);
  // (b) legacy Event{id,msg} wrapper: payload.msg.rate_limits — the path the
  //     old hard-coded probe missed, leaving the codex meter permanently empty.
  assert.equal(findRateLimitsSnapshot({ type: 'event_msg', payload: { msg: { type: 'token_count', rate_limits: snap } } }), snap);
  // (c) top-level rate_limits
  assert.equal(findRateLimitsSnapshot({ rate_limits: snap }), snap);
  // A bare {} rate_limits with no primary/secondary is not a usable snapshot.
  assert.equal(findRateLimitsSnapshot({ payload: { rate_limits: {} } }), null);
  assert.equal(findRateLimitsSnapshot({ type: 'response_item', payload: { text: 'hi' } }), null);
  assert.equal(findRateLimitsSnapshot(null), null);
});

test('agy: discovers a refresh token from user_refresh.antigravity or oauth_creds.json', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  const gemini = path.join(home, '.gemini');
  fs.mkdirSync(gemini, { recursive: true });
  try {
    assert.equal(discoverAgyRefreshToken(home), null);   // nothing on disk yet
    // gemini-cli oauth_creds.json with a refresh_token
    fs.writeFileSync(path.join(gemini, 'oauth_creds.json'), JSON.stringify({ access_token: 'a', refresh_token: '1//gemini-rt', expiry_date: 1 }));
    assert.equal(discoverAgyRefreshToken(home), '1//gemini-rt');
    // Antigravity's bare-string user_refresh.antigravity wins (checked first)
    fs.writeFileSync(path.join(gemini, 'user_refresh.antigravity'), '1//agy-rt\n');
    assert.equal(discoverAgyRefreshToken(home), '1//agy-rt');
    // ...and a JSON-shaped variant of that file also works
    fs.writeFileSync(path.join(gemini, 'user_refresh.antigravity'), JSON.stringify({ refresh_token: '1//agy-json-rt' }));
    assert.equal(discoverAgyRefreshToken(home), '1//agy-json-rt');
    // The Antigravity CLI token file (nested under `token`) is checked first.
    const agyCli = path.join(gemini, 'antigravity-cli');
    fs.mkdirSync(agyCli, { recursive: true });
    fs.writeFileSync(path.join(agyCli, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'a', refresh_token: '1//agy-cli-rt' }, auth_method: 'consumer' }));
    assert.equal(discoverAgyRefreshToken(home), '1//agy-cli-rt');
    // agy >= 1.6.7 writes `antigravity-oauth-token-unified` instead of the old
    // file; with the old one gone it must be discovered too.
    fs.rmSync(path.join(agyCli, 'antigravity-oauth-token'));
    fs.writeFileSync(path.join(agyCli, 'antigravity-oauth-token-unified'), JSON.stringify({ token: { access_token: 'a', refresh_token: '1//agy-unified-rt', expiry: '2099-01-01T00:00:00Z' }, auth_method: 'consumer', unified: true }));
    assert.equal(discoverAgyRefreshToken(home), '1//agy-unified-rt');
    // The unified token's access_token is readable with the expiry honoured.
    assert.equal(readCachedAgyToken(path.join(agyCli, 'antigravity-oauth-token-unified')), 'a');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('metered execs: claude/codex/agy yes; hermes/ollama/script no', () => {
  assert.equal(isMeteredExec('claude'), true);
  assert.equal(isMeteredExec('codex'), true);
  assert.equal(isMeteredExec('agy'), true);
  for (const e of ['hermes', 'ollama', 'script', undefined]) assert.equal(isMeteredExec(e), false);
});

test('agy: OAuth clients come from env/file — override, Antigravity, then Gemini CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oauth-'));
  const file = path.join(dir, 'oauth-clients.env');
  try {
    // No env, no file → no clients (nothing hardcoded).
    assert.deepEqual(agyOAuthClients({}, file), []);
    fs.writeFileSync(file, [
      '# comment',
      'AGY_OAUTH_CLIENT_ID=agy-id',
      'AGY_OAUTH_CLIENT_SECRET="agy-secret"',
      'GEMINI_OAUTH_CLIENT_ID=gem-id',
      'GEMINI_OAUTH_CLIENT_SECRET=gem-secret',
      'AGY_CLIENT_ID=half-pair-ignored'
    ].join('\n'));
    assert.deepEqual(agyOAuthClients({}, file), [
      { clientId: 'agy-id', clientSecret: 'agy-secret' },
      { clientId: 'gem-id', clientSecret: 'gem-secret' }
    ]);
    // Process env wins over the file; the explicit override goes first; dupes dropped.
    assert.deepEqual(agyOAuthClients({ AGY_CLIENT_ID: 'gem-id', AGY_CLIENT_SECRET: 'x', GEMINI_OAUTH_CLIENT_SECRET: 'gem-env' }, file), [
      { clientId: 'gem-id', clientSecret: 'x' },
      { clientId: 'agy-id', clientSecret: 'agy-secret' }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UsagePoller: refreshExec ignores non-metered execs and handles local agents', async () => {
  const store = {
    setAgentUsage: () => {}
  } as any;
  const agents = {
    'local-hermes': { location: 'local', exec: 'hermes' },
    'remote-agy': { location: 'remote', exec: 'agy' }
  } as any;
  const poller = new UsagePoller(store, () => agents, 60000);
  // hermes is unmetered -> no-op
  await poller.refreshExec('hermes');
  // remote-agy is remote -> no-op
  await poller.refreshExec('agy');
  poller.stop();
});

test('UsagePoller: defaults to 30s interval', () => {
  const poller = new UsagePoller({} as any, () => ({}));
  assert.equal((poller as any).intervalMs, 30000);
});


test('agy: User-Agent mirrors agy\'s own `antigravity/cli/<version> (…)` shape (gates the Argon group)', () => {
  const prev = process.env.AGY_USER_AGENT;
  delete process.env.AGY_USER_AGENT;
  try {
    assert.match(agyUserAgent('1.3.6'), /^antigravity\/cli\/1\.3\.6 \(aidev_client; os_type=\w+; arch=\w+\)$/);
    process.env.AGY_USER_AGENT = 'custom/1';
    assert.equal(agyUserAgent('1.3.6'), 'custom/1');
  } finally {
    if (prev === undefined) delete process.env.AGY_USER_AGENT; else process.env.AGY_USER_AGENT = prev;
  }
});

test('agy: live daily- host shape with all three groups incl. Gemini 4 Argon', () => {
  const w = normalizeAgyQuota({
    groups: [
      { displayName: 'Gemini Models', description: 'Models within this group: Gemini Flash, Gemini Pro',
        buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 }] },
      { displayName: 'Claude and GPT models', description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
        buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: '2026-10-20T03:08:29Z' }] },
      { displayName: 'Gemini 4 Argon', description: 'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
        buckets: [{ bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon Weekly Limit', window: 'weekly', resetTime: '2026-10-23T01:47:51Z', remainingFraction: 1 }] }
    ]
  });
  assert.deepEqual(w.map(x => x.group), ['Gemini Models', 'Claude and GPT models', 'Gemini 4 Argon']);
  const argon = w[2];
  assert.equal(argon.label, '7d');
  assert.equal(argon.title, 'Gemini 4 Argon Weekly Limit');
  assert.equal(argon.remainingPct, 100);
  assert.match(argon.groupNote!, /^For paid Pro plans, Argon quota is separate/);
});

test('installedAgyUserAgent: a failed version lookup is retried, a successful one memoised', async () => {
  const saved = process.env.AGY_USER_AGENT;
  delete process.env.AGY_USER_AGENT;
  try {
    _resetAgyUserAgent();
    let calls = 0;
    const fail = async () => { calls++; throw new Error('ETIMEDOUT'); };
    assert.match(await installedAgyUserAgent(fail), /antigravity\/cli\/1\.6\.7 /);
    const ok = async () => { calls++; return { stdout: 'agy 1.9.2\n' }; };
    assert.match(await installedAgyUserAgent(ok), /antigravity\/cli\/1\.9\.2 /, 'fallback must not be pinned');
    assert.match(await installedAgyUserAgent(fail), /antigravity\/cli\/1\.9\.2 /, 'success is memoised');
    assert.equal(calls, 2);
    // Unparseable output is a failure too.
    _resetAgyUserAgent();
    assert.match(await installedAgyUserAgent(async () => ({ stdout: 'garbage' })), /1\.6\.7/);
    assert.match(await installedAgyUserAgent(ok), /1\.9\.2/);
  } finally {
    if (saved === undefined) delete process.env.AGY_USER_AGENT; else process.env.AGY_USER_AGENT = saved;
    _resetAgyUserAgent();
  }
});

test('agyWindowMatchesModel: partitions Antigravity quota groups by model family', () => {
  const geminiWin = { label: '5h', usedPct: 10, group: 'Gemini Models', groupModels: ['Gemini Flash', 'Gemini Pro'], title: 'Five Hour Limit Remaining' };
  const claudeWin = { label: '7d', usedPct: 100, group: 'Claude and GPT models', groupModels: ['Claude Opus', 'Claude Sonnet', 'GPT-OSS'], title: 'Weekly Limit Remaining' };
  const argonWin = { label: '7d', usedPct: 100, group: 'Gemini 4 Argon', title: 'Gemini 4 Argon Weekly Limit', groupNote: 'Argon quota is separate' };
  const ungroupedWin = { label: '5h', usedPct: 20 };

  // Standard Gemini models (gemini-3.8-flash, gemini-4-neon, gemini-4-hydrogen, agy-neon, agy-hydrogen, etc.)
  assert.equal(agyWindowMatchesModel('local-agy-gemini-3.8-flash', geminiWin), true);
  assert.equal(agyWindowMatchesModel('gemini-3.8-flash-high', geminiWin), true);
  assert.equal(agyWindowMatchesModel('local-agy-gemini-3.8-flash', claudeWin), false, 'gemini must not match claude/gpt group');
  assert.equal(agyWindowMatchesModel('local-agy-gemini-3.8-flash', argonWin), false, 'gemini must not match argon group');
  assert.equal(agyWindowMatchesModel('local-agy-gemini-3.8-flash', ungroupedWin), true, 'ungrouped matches all');

  // Neon and Hydrogen models (both full gemini-4-* slugs and shorthand agy-neon / agy-hydrogen ids)
  for (const neonId of ['agy-neon', 'local-agy-neon', 'local-agy-gemini-4-neon', 'gemini-4-neon', 'gemini-4-neon-xhigh', 'gemini-pro-orchestrator-neon']) {
    assert.equal(agyWindowMatchesModel(neonId, geminiWin), true, `${neonId} matches Gemini Models`);
    assert.equal(agyWindowMatchesModel(neonId, claudeWin), false, `${neonId} must not match Claude/GPT`);
    assert.equal(agyWindowMatchesModel(neonId, argonWin), false, `${neonId} must not match Argon`);
    assert.equal(agyWindowMatchesModel(neonId, ungroupedWin), true, `${neonId} matches ungrouped`);
  }
  for (const hydrogenId of ['agy-hydrogen', 'local-agy-hydrogen', 'local-agy-gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-4-hydrogen-xhigh']) {
    assert.equal(agyWindowMatchesModel(hydrogenId, geminiWin), true, `${hydrogenId} matches Gemini Models`);
    assert.equal(agyWindowMatchesModel(hydrogenId, claudeWin), false, `${hydrogenId} must not match Claude/GPT`);
    assert.equal(agyWindowMatchesModel(hydrogenId, argonWin), false, `${hydrogenId} must not match Argon`);
    assert.equal(agyWindowMatchesModel(hydrogenId, ungroupedWin), true, `${hydrogenId} matches ungrouped`);
  }

  // Argon models (legacy separate Argon group vs agy 1.5.16 unified Gemini Models group)
  assert.equal(agyWindowMatchesModel('local-agy-gemini-4-argon', argonWin), true);
  assert.equal(agyWindowMatchesModel('gemini-4-argon-high', argonWin), true);
  assert.equal(agyWindowMatchesModel('local-agy-gemini-4-argon', geminiWin), false, 'argon must not match standard gemini group when argon is not in groupModels');
  assert.equal(agyWindowMatchesModel('local-agy-gemini-4-argon', claudeWin), false, 'argon must not match claude/gpt group');

  const unifiedGeminiWin = {
    label: '5h', usedPct: 51, group: 'Gemini Models',
    groupModels: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'],
    title: 'Five Hour Limit Remaining'
  };
  for (const id of ['local-agy-gemini-4-argon', 'gemini-4-argon-high', 'local-agy-gemini-pro-orchestrator-argon', 'local-agy-gemini-4-carbon', 'agy-carbon', 'local-agy-gemini-pro-orchestrator']) {
    assert.equal(agyWindowMatchesModel(id, unifiedGeminiWin), true, `${id} matches unified Gemini Models group`);
    assert.equal(agyWindowMatchesModel(id, claudeWin), false, `${id} must not match Claude/GPT`);
  }

  // agy 1.5.27 live group: Argon is gone from groupModels, but Orchestrator (Argon)
  // remains and bills Gemini Models — it must still get the Gemini windows.
  const liveGeminiWin = { label: '7d', usedPct: 37, group: 'Gemini Models', groupModels: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'], title: 'Weekly Limit Remaining' };
  for (const id of ['local-agy-gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-argon']) {
    assert.equal(agyWindowMatchesModel(id, liveGeminiWin), true, `${id} matches Gemini Models`);
    assert.equal(agyWindowMatchesModel(id, claudeWin), false, `${id} must not match Claude/GPT`);
  }
  assert.equal(agyWindowMatchesModel('local-agy-gemini-4-argon', liveGeminiWin), false, 'standalone argon still needs Argon in groupModels');

  // Claude models
  assert.equal(agyWindowMatchesModel('local-agy-claude-opus-5-5', claudeWin), true);
  assert.equal(agyWindowMatchesModel('local-agy-claude-opus-5-5', geminiWin), false);
  assert.equal(agyWindowMatchesModel('local-agy-claude-opus-5-5', argonWin), false);

  // GPT models
  assert.equal(agyWindowMatchesModel('local-agy-gpt-oss-120b', claudeWin), true);
  assert.equal(agyWindowMatchesModel('local-agy-gpt-oss-120b', geminiWin), false);
  assert.equal(agyWindowMatchesModel('local-agy-gpt-oss-120b', argonWin), false);
});

test('agyWindowMatchesModel: Helium bills the shared Gemini group (agy 1.6.1), or its own window if one appears', () => {
  const models = ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen'];
  const gemini = { label: '7d', usedPct: 100, group: 'Gemini Models', groupModels: models };
  const claude = { label: '7d', usedPct: 10, group: 'Claude and GPT models', groupModels: ['Claude Opus 5.5', 'Claude Sonnet 5.5'] };
  const helium = { label: '7d', usedPct: 10, group: 'Gemini Helium' };
  for (const id of ['agy-helium', 'local-agy-gemini-helium', 'gemini-helium-xhigh']) {
    assert.equal(agyWindowMatchesModel(id, gemini), true, id);
    assert.equal(agyWindowMatchesModel(id, claude), false, id);
    assert.equal(agyWindowMatchesModel(id, helium), true, id);
  }
  assert.equal(agyWindowMatchesModel('local-agy-gemini-4-hydrogen', helium), false);
});

test('agy: live 1.5.25 two-group payload with disabled 5h bucket and Neon/Carbon/Hydrogen models', () => {
  const w = normalizeAgyQuota({
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
        buckets: [
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: '2026-12-08T06:04:05Z', remainingFraction: 0.11324925 },
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', resetTime: '2026-12-05T19:30:15Z', remainingFraction: 0.4434592 }
        ]
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        buckets: [
          { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: '2026-12-08T22:12:10Z', remainingFraction: 0 },
          { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', disabled: true, remainingFraction: 1, description: 'You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 3 days, 5 hours.' }
        ]
      }
    ]
  });
  assert.equal(w.length, 4);
  assert.deepEqual(w[0].groupModels, ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen']);
  assert.equal(w[0].remainingPct, 11.32);
  assert.equal(w[1].remainingPct, 44.35);
  assert.deepEqual(w[2].groupModels, ['Claude Opus 5.5', 'Claude Sonnet 5.5']);
  assert.equal(w[2].remainingPct, 0);
  assert.equal(w[2].usedPct, 100);
  assert.equal(w[3].label, '5h');
  assert.equal(w[3].remainingPct, undefined, 'disabled bucket omits remainingPct so UI renders disabled note instead of 100% bar');
  assert.match(w[3].disabledNote!, /hit your weekly limit/);
});

test('agy usage text: parses weekly/5h rows, disabled rows and resets', () => {
  const w = parseAgyUsageText([
    'Gemini Models\tWeekly Limit Remaining\t0%\t2027-01-03T03:05:46Z',
    'Gemini Models\tFive Hour Limit Remaining\tdisabled\t',
    'Claude and GPT models\tWeekly Limit Remaining\t92%\t2027-01-08T03:29:47Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t84%\t2027-01-01T08:29:47Z',
    'garbage line'
  ].join('\n'));
  assert.equal(w.length, 4);
  assert.deepEqual(w[0], { label: '7d', usedPct: 100, group: 'Gemini Models', title: 'Weekly Limit Remaining', remainingPct: 0, resetsAt: '2027-01-03T03:05:46Z' });
  assert.equal(w[1].label, '5h');
  assert.ok(w[1].disabledNote && w[1].resetsAt === undefined);
  assert.equal(w[3].usedPct, 16);
  // group matching: the exhausted Gemini weekly window must cool Gemini agents and only them
  assert.equal(agyWindowMatchesModel('gemini-4-neon', w[0]), true);
  assert.equal(agyWindowMatchesModel('claude-sonnet-5-5', w[0]), false);
  assert.equal(agyWindowMatchesModel('claude-sonnet-5-5', w[2]), true);
});
