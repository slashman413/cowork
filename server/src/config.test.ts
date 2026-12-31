import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** G1: a live config written before PS-1..PS-8 (no methods/tiers/spec/panel)
 *  must still get the pstack features via loadConfig's default merge. */
function withConfig(obj: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-cfg-'));
  process.env.COWORK_CONFIG = join(dir, 'config.json');
  writeFileSync(process.env.COWORK_CONFIG, JSON.stringify(obj));
  return dir;
}

test('loadConfig: missing methods falls back to defaults (G1)', async () => {
  const dir = withConfig({ orchestration: { enabled: true, verifier: { enabled: true, minLength: 3 } } });
  try {
    const { loadConfig, PS_DEFAULTS } = await import('./config.js');
    const c = loadConfig();
    assert.equal(c.orchestration.methods?.enabled, true);
    assert.equal(c.orchestration.methods?.cards?.['research-report'], 'on');
    assert.equal(c.orchestration.methods?.cards?.['technical-writing'], 'shadow');
    assert.deepEqual(c.orchestration.tiers, PS_DEFAULTS.tiers);
    assert.equal(c.orchestration.verifier?.spec?.mode, 'shadow');
    assert.equal(c.orchestration.verifier?.panel?.size, 2);
    assert.equal(c.orchestration.verifier?.minLength, 3, 'existing verifier keys preserved');
    assert.equal(c.orchestration.prAutomation?.mode, 'shadow');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig: live values win over PS defaults', async () => {
  const dir = withConfig({ orchestration: {
    methods: { enabled: false, cards: { 'bug-fix': 'on' } },
    tiers: { judgment: ['x'] },
    verifier: { spec: { enabled: false }, panel: { enabled: false } },
    prAutomation: { mode: 'merge' }
  } });
  try {
    const { loadConfig } = await import('./config.js');
    const c = loadConfig();
    assert.equal(c.orchestration.methods?.enabled, false);
    assert.equal(c.orchestration.methods?.cards?.['bug-fix'], 'on');
    assert.equal(c.orchestration.methods?.cards?.['feature'], 'shadow');
    assert.deepEqual(c.orchestration.tiers, { judgment: ['x'] });
    assert.equal(c.orchestration.verifier?.spec?.enabled, false);
    assert.equal(c.orchestration.verifier?.panel?.enabled, false);
    assert.equal(c.orchestration.prAutomation?.mode, 'merge');
    assert.equal(c.orchestration.prAutomation?.mergeMethod, 'squash');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig: paths.integrations defaults to /data/cowork/integrations and feeds integrations.root', async () => {
  const dir = withConfig({ integrations: { adviseChain: ['a'] } });
  try {
    const { loadConfig } = await import('./config.js');
    const { DEFAULT_INTEGRATIONS_ROOT, Integrations } = await import('./core/integrations.js');
    assert.equal(DEFAULT_INTEGRATIONS_ROOT, '/data/cowork/integrations');
    const c = loadConfig();
    assert.equal(c.paths.integrations, '/data/cowork/integrations');
    assert.equal(c.integrations?.root, '/data/cowork/integrations');
    assert.deepEqual(c.integrations?.adviseChain, ['a'], 'other integrations keys preserved');
    assert.equal(new Integrations(c.integrations).root, '/data/cowork/integrations');
    assert.equal(new Integrations({}).root, '/data/cowork/integrations', 'bare default');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig: configured paths.integrations is used (and wins over integrations.root)', async () => {
  const dir = withConfig({ paths: { integrations: '/srv/int' }, integrations: { root: '/old/root' } });
  try {
    const { loadConfig } = await import('./config.js');
    const c = loadConfig();
    assert.equal(c.paths.integrations, '/srv/int');
    assert.equal(c.integrations?.root, '/srv/int');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig: legacy integrations.root without paths.integrations is honoured and shown in paths', async () => {
  const dir = withConfig({ integrations: { root: '/legacy/int' } });
  try {
    const { loadConfig } = await import('./config.js');
    const c = loadConfig();
    assert.equal(c.paths.integrations, '/legacy/int');
    assert.equal(c.integrations?.root, '/legacy/int');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** paths.projects names the project store; paths.workspaces is its pre-2027 name. */
async function projectsPathFor(paths: Record<string, string>): Promise<string> {
  const dir = withConfig({ paths });
  try {
    const { loadConfig } = await import('./config.js');
    return loadConfig().paths.projects;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('loadConfig: paths.projects is used, and wins over the legacy paths.workspaces', async () => {
  assert.equal(await projectsPathFor({ projects: '/srv/projects' }), '/srv/projects');
  assert.equal(await projectsPathFor({ projects: '/srv/projects', workspaces: '/srv/old' }), '/srv/projects');
});

test('loadConfig: a config that only has paths.workspaces keeps its project store', async () => {
  assert.equal(await projectsPathFor({ workspaces: '/srv/old' }), '/srv/old');
});

test('loadConfig: with neither key, projects/ sits beside inbox unless only a legacy workspaces/ exists', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-state-'));
  try {
    const inbox = join(root, 'inbox');
    assert.equal(await projectsPathFor({ inbox }), join(root, 'projects'), 'fresh install');
    mkdirSync(join(root, 'workspaces'));
    assert.equal(await projectsPathFor({ inbox }), join(root, 'workspaces'), 'existing records are not orphaned by an upgrade');
    mkdirSync(join(root, 'projects'));
    assert.equal(await projectsPathFor({ inbox }), join(root, 'projects'), 'after the move');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('loadConfig: PORT env var overrides default port, and COWORK_PORT takes precedence over PORT', async () => {
  const dir = withConfig({ server: { port: 6868 } });
  const prevCoworkPort = process.env.COWORK_PORT;
  const prevPort = process.env.PORT;
  try {
    const { loadConfig } = await import('./config.js');
    delete process.env.COWORK_PORT;
    process.env.PORT = '8081';
    assert.equal(loadConfig().server.port, 8081, 'falls back to standard PORT for container runtimes');

    process.env.COWORK_PORT = '7000';
    assert.equal(loadConfig().server.port, 7000, 'COWORK_PORT overrides PORT');
  } finally {
    if (prevCoworkPort === undefined) delete process.env.COWORK_PORT; else process.env.COWORK_PORT = prevCoworkPort;
    if (prevPort === undefined) delete process.env.PORT; else process.env.PORT = prevPort;
    rmSync(dir, { recursive: true, force: true });
  }
});
