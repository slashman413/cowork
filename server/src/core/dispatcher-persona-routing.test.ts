import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { Roster } from './roster.js';
import type { Config, PersonaCard, Task } from '../types.js';

const ROSTER: PersonaCard[] = [
  { slug: 'security-architect', name: 'Security Architect', division: 'security', description: 'Application and platform security architecture', sourcePath: '/p/1.md', platforms: [] },
  { slug: 'security-cloud-security-architect', name: 'Cloud Security Architect', division: 'security', description: 'Zero trust AWS Azure GCP cloud security architecture', sourcePath: '/p/2.md', platforms: [] },
  { slug: 'engineering-ai-remediation', name: 'AI Remediation Engineer', division: 'engineering', description: 'Data remediation pipelines', sourcePath: '/p/3.md', platforms: [] },
  { slug: 'engineering-backend-architect', name: 'Backend Architect', division: 'engineering', description: 'Scalable APIs, databases, and server-side architecture', sourcePath: '/p/4.md', platforms: [] },
  { slug: 'engineering-frontend-developer', name: 'Frontend Developer', division: 'engineering', description: 'React, Vue, and CSS UI implementation', sourcePath: '/p/5.md', platforms: [] },
  { slug: 'marketing-seo-specialist', name: 'SEO Specialist', division: 'marketing', description: 'Technical SEO, keyword research, organic search ranking', sourcePath: '/p/6.md', platforms: [] },
  { slug: 'support-responder', name: 'Support Responder', division: 'support', description: 'Customer support issue resolution', sourcePath: '/p/7.md', platforms: [] },
  { slug: 'research-synthesist', name: 'Research Synthesist', division: 'research', description: 'Literature review and evidence synthesis', sourcePath: '/p/8.md', platforms: [] },
];

const DIV_META = {
  security: { label: 'Security' },
  engineering: { label: 'Engineering' },
  marketing: { label: 'Marketing' },
  support: { label: 'Support' },
  research: { label: 'Research' },
};

function makeHarness(orch: Record<string, any>, reply: (prompt: string) => string | Promise<string>) {
  const tasks = new Map<string, Task>();
  const divisions = [...new Set(ROSTER.map(p => p.division!))].sort();
  const store = {
    getTask: (id: string) => tasks.get(id) || null,
    saveTask: (t: Task) => { tasks.set(t.id, t); },
    divisionIds: () => divisions,
    getDivisions: () => DIV_META,
    personasInDivision: (div: string) => ROSTER.filter(p => p.division === div),
    getRoster: () => ROSTER,
    getPersona: (slug: string) => {
      const p = ROSTER.find(x => x.slug === slug);
      return p ? { name: p.name, division: p.division!, persona: p.description, sourcePath: p.sourcePath } : null;
    },
  };
  const config = {
    paths: { status: fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-pr-')) },
    inbox: { maxRetries: 3 },
    orchestration: {
      agents: {},
      roleChains: { generalist: { description: 'fallback', agents: [] } },
      defaultChain: [],
      classifier: { enabled: true, exec: 'agy', model: 'gemini-3.8-flash', fallbackRole: 'generalist', timeoutMs: 1000 },
      ...orch,
    },
  } as unknown as Config;
  const d = new Dispatcher(config, store as any, {} as any);
  const prompts: string[] = [];
  (d as any).askRouter = async (p: string) => { prompts.push(p); return await reply(p); };
  const put = (title: string, description = '', context: Record<string, any> = {}) => {
    const t = { id: `t${tasks.size + 1}`, title, description, status: 'pending', context } as Task;
    tasks.set(t.id, t);
    return t;
  };
  const route = async (t: Task) => {
    (d as any).route(t);
    for (let i = 0; i < 40 && (d as any).classifying.has(t.id); i++) await new Promise(r => setTimeout(r, 5));
    return tasks.get(t.id)!;
  };
  return { d, put, route, prompts };
}

test('pickLast: hyphenated suffix slug does not hijack longer slug', async () => {
  const h = makeHarness({}, p => p.includes('Divisions:') ? 'security' : 'security-cloud-security-architect');
  const t = await h.route(h.put('Design zero-trust AWS security'));
  assert.equal(t.context!.persona, 'security-cloud-security-architect');
  assert.equal(t.context!.division, 'security');
  assert.equal(t.context!.personaMatch, 'router');
  assert.equal(t.context!.routedBy, 'gemini-3.8-flash');
});

test('Stage 1 division/workRole collision on "research": "engineering research" keeps engineering division', async () => {
  const h = makeHarness({ workRoles: { enabled: true, budget: 'large' } },
    p => p.includes('Divisions:') ? 'engineering research' : 'engineering-backend-architect');
  const t = await h.route(h.put('Investigate how database connection pooling works'));
  assert.equal(t.context!.division, 'engineering');
  assert.equal(t.context!.workRole, 'research');
  assert.equal(t.context!.persona, 'engineering-backend-architect');
  assert.equal(t.context!.personaMatch, 'router');
});

test('Stage 1 "research research" routes to research division and skips redundant Stage 2 call for 1-persona division', async () => {
  const h = makeHarness({ workRoles: { enabled: true, budget: 'large' } },
    () => 'research research');
  const t = await h.route(h.put('Synthesize academic papers on caching'));
  assert.equal(t.context!.division, 'research');
  assert.equal(t.context!.workRole, 'research');
  assert.equal(t.context!.persona, 'research-synthesist');
  assert.equal(t.context!.personaMatch, 'router');
  assert.equal(h.prompts.length, 1, 'single-persona division should skip Stage 2 LLM call');
});

test('Stage 1 rate-limit error containing "support" does not falsely route to support division', async () => {
  const h = makeHarness({}, () => 'Error 429: rate limit exceeded. Please contact support or try again later.');
  const t = await h.route(h.put('Hello there', 'Just checking in'));
  assert.equal(t.context!.persona, 'generalist');
  assert.equal(t.context!.division, undefined);
  assert.equal(t.context!.personaMatch, 'fallback');
});

test('Stage 2 recovers unprefixed slug and display name replies as router matches', async () => {
  const h1 = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'backend-architect');
  const t1 = await h1.route(h1.put('Scale API layer'));
  assert.equal(t1.context!.persona, 'engineering-backend-architect');
  assert.equal(t1.context!.personaMatch, 'router');

  const h2 = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'Backend Architect');
  const t2 = await h2.route(h2.put('Scale API layer'));
  assert.equal(t2.context!.persona, 'engineering-backend-architect');
  assert.equal(t2.context!.personaMatch, 'router');
});

test('Stage 2 empty/garbage reply never blindly picks personasIn[0]; falls back to keyword then generalist', async () => {
  // Weak brief → must fall back to generalist (NOT engineering-ai-remediation = personasIn[0])
  const h1 = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : '');
  const t1 = await h1.route(h1.put('Quick check', 'Hello there'));
  assert.equal(t1.context!.persona, 'generalist');
  assert.equal(t1.context!.division, undefined);
  assert.equal(t1.context!.personaMatch, 'fallback');
  assert.equal(t1.context!.routedBy, 'gemini-3.8-flash');

  // Strong in-division brief → keyword match with personaMatch='keyword'
  const h2 = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'unknown-slug');
  const t2 = await h2.route(h2.put('Fix React frontend UI', 'CSS layout breaks on mobile'));
  assert.equal(t2.context!.persona, 'engineering-frontend-developer');
  assert.equal(t2.context!.division, 'engineering');
  assert.equal(t2.context!.personaMatch, 'keyword');

  // Stage 1 picked wrong division (engineering) for an SEO brief + Stage 2 failed → global keyword recovery
  const h3 = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : '');
  const t3 = await h3.route(h3.put('Technical SEO audit', 'Improve organic search ranking and keyword research'));
  assert.equal(t3.context!.persona, 'marketing-seo-specialist');
  assert.equal(t3.context!.division, 'marketing');
  assert.equal(t3.context!.personaMatch, 'keyword');
});

test('Stage 1 honors pre-set valid context.division and includes persona previews in division prompt', async () => {
  const hPreset = makeHarness({ workRoles: { enabled: true, budget: 'large' } },
    () => 'security-cloud-security-architect');
  const tPreset = await hPreset.route(hPreset.put('Audit AWS IAM', 'Fix overly broad roles', { division: 'security' }));
  assert.equal(tPreset.context!.division, 'security');
  assert.equal(tPreset.context!.persona, 'security-cloud-security-architect');
  assert.equal(hPreset.prompts.length, 1, 'preset division skips Stage 1 call');
  assert.equal(tPreset.context!.workRole, 'bug-fix');

  const hPrompt = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'engineering-backend-architect');
  await hPrompt.route(hPrompt.put('Huge brief', 'x'.repeat(10_000)));
  assert.match(hPrompt.prompts[0], /Engineering \(3:.*Backend Architect/);
  assert.ok(hPrompt.prompts[0].length < 4000, 'huge task description should be capped in router prompt');
});

test('classifier disabled respects fallbackRole and still applies keyword workRole', async () => {
  const h = makeHarness({
    classifier: { enabled: false, exec: 'agy', model: 'gemini-3.8-flash', fallbackRole: 'orchestrator', timeoutMs: 1000 },
    workRoles: { enabled: true, budget: 'medium' },
  }, () => { throw new Error('should not call askRouter'); });
  const t = await h.route(h.put('Fix broken button', 'It crashes on click'));
  assert.equal(t.context!.persona, 'orchestrator');
  assert.equal(t.context!.personaMatch, 'fallback');
  assert.equal(t.context!.workRole, 'bug-fix');
  assert.equal(t.context!.thinking, 'high');
});

test('routerModel skips disabled agents and canonicalizes aliases', () => {
  const h = makeHarness({
    classifier: undefined,
    roleChains: { orchestrator: { description: 'orch', agents: ['disabled-local', 'enabled-local'] } },
    agents: {
      'disabled-local': { location: 'local', exec: 'hermes', model: 'bad-model', disabled: true, description: '' },
      'enabled-local': { location: 'local', exec: 'agy', model: 'gemini-3.8-flash', description: '' },
    },
  }, () => '');
  assert.deepEqual((h.d as any).routerModel(), { exec: 'agy', model: 'gemini-3.8-flash' });
});

test('Roster loads nested agency-agents divisions.json schema with _note', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roster-div-'));
  fs.writeFileSync(path.join(tmp, 'divisions.json'), JSON.stringify({
    _note: 'metadata note',
    divisions: {
      engineering: { label: 'Engineering', icon: 'Code', color: '#3B82F6' },
      security: { label: 'Security', icon: 'ShieldCheck', color: '#EF4444' },
    },
  }));
  fs.mkdirSync(path.join(tmp, 'engineering'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'engineering', 'engineering-backend-architect.md'),
    '---\nname: Backend Architect\ndescription: Scalable APIs\n---\nbody');
  const roster = new Roster(tmp);
  const all = roster.loadAll();
  assert.equal(all.length, 1);
  assert.equal(all[0].divisionLabel, 'Engineering');
  assert.equal(all[0].divisionIcon, 'Code');
  assert.equal(roster.getDivisions().engineering.label, 'Engineering');
  assert.equal(roster.getDivisions()._note, undefined);
});

test('Stage 1 explicit "none" declines specialist routing cleanly without forcing keyword fallback', async () => {
  // Even if the brief contains an incidental keyword ("SEO"), an explicit "none"
  // from the Stage 1 router means no specialist fits the task's primary intent.
  const h = makeHarness({ workRoles: { enabled: true, budget: 'large' } }, () => 'none research');
  const t = await h.route(h.put(
    'Coordinate Q3 company-wide planning',
    'Collect updates from SEO, backend, and support teams for the quarterly review'
  ));
  assert.equal(t.context!.persona, 'generalist');
  assert.equal(t.context!.division, undefined);
  assert.equal(t.context!.personaMatch, 'fallback');
  assert.equal(t.context!.workRole, 'research');
  assert.equal(h.prompts.length, 1, 'explicit none in Stage 1 should skip Stage 2');
  assert.match(h.prompts[0], /PRIMARY GOAL/);
  assert.match(h.prompts[0], /- none:/);
});

test('Stage 2 explicit "none" falls back to generalist without forcing a division keyword match', async () => {
  const h = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'none');
  const t = await h.route(h.put(
    'General cross-team process check',
    'Discuss how React and backend teams coordinate releases'
  ));
  assert.equal(t.context!.persona, 'generalist');
  assert.equal(t.context!.division, undefined);
  assert.equal(t.context!.personaMatch, 'fallback');
  assert.equal(h.prompts.length, 2);
  assert.match(h.prompts[1], /PRIMARY GOAL/);
  assert.match(h.prompts[1], /reply "none"/);
});

test('routerTaskBrief strips boilerplate sections and surfaces continuation instructions to the router', async () => {
  const h = makeHarness({}, p => p.includes('Divisions:') ? 'engineering' : 'engineering-backend-architect');
  const desc = [
    'Review API architecture.',
    '```sh',
    'npx playwright test --grep security',
    '```',
    '## Additional instructions for this continuation',
    'Focus on database connection pooling.',
    '# How to verify',
    '- Run npx playwright test',
    '# Attached input files',
    '- /home/user/security-penetration-test-report.md',
  ].join('\n');
  await h.route(h.put('Continue: API scaling review', desc));
  assert.match(h.prompts[0], /Primary goal:/);
  assert.match(h.prompts[0], /Focus on database connection pooling/);
  assert.doesNotMatch(h.prompts[0], /playwright/i);
  assert.doesNotMatch(h.prompts[0], /security-penetration-test-report/i);
});

test('Stage 2 chatty explicit "none" mentioning a rejected slug still falls back to generalist', async () => {
  const h = makeHarness({}, p =>
    p.includes('Divisions:')
      ? 'engineering'
      : 'None of these fit — engineering-backend-architect is too narrow for this general coordination task.'
  );
  const t = await h.route(h.put(
    'Coordinate cross-team release schedule',
    'Align dates across teams'
  ));
  assert.equal(t.context!.persona, 'generalist');
  assert.equal(t.context!.division, undefined);
  assert.equal(t.context!.personaMatch, 'fallback');
});

test('workRole keyword fallback ignores boilerplate verification/negated clauses', async () => {
  const h = makeHarness({
    classifier: { enabled: false, exec: 'agy', model: 'gemini-3.8-flash', fallbackRole: 'generalist', timeoutMs: 1000 },
    workRoles: { enabled: true, budget: 'large' },
  }, () => { throw new Error('should not call askRouter'); });
  const desc = [
    'Write a launch memo summarizing Q4 product milestones.',
    'Do not fix bugs or debug errors.',
    '# How to verify',
    '- Check for errors or failing builds',
  ].join('\n');
  const t = await h.route(h.put('Draft Q4 launch memo', desc));
  // Should classify as prose (memo/write), NOT bug-fix triggered by boilerplate "errors/failing" or negated "fix bugs"
  assert.equal(t.context!.workRole, 'prose');
});
