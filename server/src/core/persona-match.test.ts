import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPersona, scorePersona, tokens, extractPromptIntent, MIN_SCORE } from './persona-match.js';
import type { PersonaCard } from '../types.js';

const card = (slug: string, name: string, division: string, description: string, vibe = ''): PersonaCard => ({
  slug, name, division, description, vibe, sourcePath: `/fake/${division}/${slug}.md`, platforms: [],
});

test('tokens: consistent stemming for silent-e plurals, -ss endings, and derivational forms', () => {
  // Silent-e singular/plural alignment
  assert.deepEqual(tokens('database'), tokens('databases'));
  assert.deepEqual(tokens('service'), tokens('services'));
  assert.deepEqual(tokens('pipeline'), tokens('pipelines'));
  assert.deepEqual(tokens('interface'), tokens('interfaces'));

  // -ss / -us / -is endings are not mangled
  assert.deepEqual(tokens('business'), ['business']);
  assert.deepEqual(tokens('access'), ['access']);
  assert.deepEqual(tokens('express'), ['express']);
  assert.deepEqual(tokens('wordpress'), ['wordpress']);
  assert.deepEqual(tokens('analysis'), ['analysis']);

  // Derivational alignment
  assert.deepEqual(tokens('optimize'), tokens('optimizer'));
  assert.deepEqual(tokens('optimize'), tokens('optimization'));
  assert.deepEqual(tokens('optimize'), tokens('optimizing'));
  assert.deepEqual(tokens('deploy'), tokens('deployment'));
  assert.deepEqual(tokens('automate'), tokens('automator'));
  assert.deepEqual(tokens('automate'), tokens('automation'));
});

test('tokens: inflected stop words are filtered after stemming', () => {
  assert.deepEqual(tokens('engineering developers managers specialists working fixed building'), []);
  assert.deepEqual(tokens('hello world works'), []);
});

test('tokens: hyphenated/dotted compounds and CJK bigrams', () => {
  assert.ok(tokens('front-end').includes('frontend'));
  assert.ok(tokens('server-side').includes(tokens('server')[0]));
  assert.ok(tokens('node.js').includes('node'));
  assert.ok(tokens('小红书内容策略').includes('小红'));
  assert.ok(tokens('小红书内容策略').includes('红书'));
});

test('division prefix in slug does not cause false-positive matches on generic briefs', () => {
  const personas: PersonaCard[] = [
    card('testing-reality-checker', 'Reality Checker', 'testing', 'Stops fantasy approvals, evidence-based certification - Default to NEEDS WORK, requires overwhelming proof for production readiness'),
    card('engineering-rag-pipeline-engineer', 'RAG Pipeline Engineer', 'engineering', 'Builds hybrid vector search and retrieval augmented generation pipelines'),
    card('game-development-unreal-world-builder', 'Unreal World Builder', 'game-development', 'Open-world landscape streaming in UE5'),
  ];
  assert.equal(matchPersona('Hello world test\nJust say hello and verify the pipeline works', personas), null);
});

test('single-word homonym does not falsely match unrelated multi-word role title', () => {
  const personas: PersonaCard[] = [
    card('design-persona-walkthrough', 'Persona Walkthrough Specialist', 'design', 'Simulate cognitive walkthroughs of web pages from a defined persona psychological perspective'),
    card('marketing-seo-specialist', 'SEO Specialist', 'marketing', 'Technical SEO, keyword research, organic search ranking'),
    // Pad corpus >= 10 so IDF weighting is active
    ...Array.from({ length: 12 }, (_, i) => card(`eng-p${i}`, `Worker ${i}`, 'engineering', `Unrelated domain alpha${i} beta${i}`)),
  ];
  // "persona" alone should not trigger UX Persona Walkthrough on a routing task
  assert.equal(
    matchPersona('Optimize cowork persona selection\nReview persona selection mechanism and fix routing bugs', personas),
    null
  );
  // Full role name match still works
  assert.equal(
    matchPersona('Run a persona walkthrough on our signup flow', personas)?.slug,
    'design-persona-walkthrough'
  );
  // Single-token role covering full strong set ("SEO") still matches
  assert.equal(matchPersona('Fix SEO', personas)?.slug, 'marketing-seo-specialist');
});

test('IDF, aliases, and length normalization match concise tech briefs and resist verbose vibes', () => {
  const verbose508Desc =
    'Expert U.S. federal Section 508 accessibility engineer WCAG 2.0 Level AA WCAG 2.1 AA ADA Title II ' +
    'accessible web ARIA implementation screen reader testing JAWS NVDA VoiceOver keyboard navigation color contrast ' +
    'accessible forms PDFs VPAT ACR authoring automated manual auditing axe WAVE Lighthouse remediation government enterprise sites';
  const verbose508Vibe =
    'Meticulous accessibility engineer making sure every user regardless of ability can perceive navigate understand operate a site ' +
    'holding the line on federal legal baseline testing with real assistive technology instead of trusting a green automated score ' +
    'barriers scanner cannot catch lock screen reader user out of government service legal right to use';

  const personas: PersonaCard[] = [
    card('engineering-frontend-developer', 'Frontend Developer', 'engineering', 'Modern web technologies, React/Vue/Angular frameworks, UI implementation, and performance optimization', 'Builds responsive, accessible web apps'),
    card('engineering-devops-automator', 'DevOps Automator', 'engineering', 'Infrastructure automation, CI/CD pipeline development, and cloud operations'),
    card('engineering-database-optimizer', 'Database Optimizer', 'engineering', 'Schema design, query optimization, indexing strategies, and performance tuning for PostgreSQL and MySQL'),
    card('support-infrastructure-maintainer', 'Infrastructure Maintainer', 'support', 'System reliability, performance optimization, and technical operations management', 'Keeps the servers humming and alerts quiet'),
    card('testing-accessibility-auditor', 'Accessibility Auditor', 'testing', 'Audits interfaces against WCAG standards, tests with assistive technologies, screen reader testing, inclusive design'),
    card('engineering-section-508-specialist', 'Section 508 Accessibility Specialist', 'engineering', verbose508Desc, verbose508Vibe),
    card('marketing-seo-specialist', 'SEO Specialist', 'marketing', 'Technical SEO, content optimization, keyword research, organic search growth'),
    ...Array.from({ length: 10 }, (_, i) => card(`filler-${i}`, `Filler Role ${i}`, 'specialized', `Generic placeholder domain${i} item${i}`)),
  ];

  assert.equal(
    matchPersona('Build React dashboard component\nCreate a responsive React table with Tailwind CSS dark mode and keyboard navigation', personas)?.slug,
    'engineering-frontend-developer'
  );
  assert.equal(
    matchPersona('Kubernetes deployment pipeline\nSet up GitHub Actions CI/CD to build Docker images and deploy to Kubernetes with Terraform', personas)?.slug,
    'engineering-devops-automator'
  );
  assert.equal(
    matchPersona('WCAG accessibility audit\nAudit the web portal against WCAG 2.1 AA with screen reader testing and keyboard focus checks', personas)?.slug,
    'testing-accessibility-auditor'
  );
  assert.equal(
    matchPersona('Linux server nginx tuning\nTroubleshoot high CPU usage, systemd service crashes, and nginx reverse proxy timeouts', personas)?.slug,
    'support-infrastructure-maintainer'
  );
  // Bilingual CJK briefs
  assert.equal(
    matchPersona('優化後端 API 效能與資料庫索引\n分析 PostgreSQL 慢查詢並重構 REST API 快取層', personas)?.slug,
    'engineering-database-optimizer'
  );
  assert.equal(
    matchPersona('寫一篇技術部落格文章\n整理遷移到 TypeScript 的經驗，撰寫 SEO 友善的技術文章', personas)?.slug,
    'marketing-seo-specialist'
  );
});

test('word-boundary phrase matching rejects partial-word substring false positives', () => {
  const ui = card('design-ui-designer', 'UI Designer', 'design', 'Visual design systems');
  const briefNoMatch = 'sui designer workshop';
  const briefMatch = 'need a ui designer for the portal';
  const scoreNo = scorePersona(new Set(tokens(briefNoMatch)), briefNoMatch, ui);
  const scoreYes = scorePersona(new Set(tokens(briefMatch)), briefMatch, ui);
  assert.ok(scoreYes >= scoreNo + 6, `expected word-boundary phrase bonus (${scoreYes} vs ${scoreNo})`);
  assert.ok(MIN_SCORE === 4);
});

test('extractPromptIntent strips boilerplate, code fences, file paths, and negated clauses while promoting goal sections', () => {
  const raw = [
    'Continue: Update README documentation',
    'Clarify installation steps. Do not implement Kubernetes or PostgreSQL migrations.',
    '```bash',
    'npx playwright test --grep security',
    '```',
    '## Additional instructions for this continuation',
    'Focus on getting-started examples for local setup.',
    '# How to verify',
    '- Run npx playwright test',
    '- Run security penetration scan',
    '# Attached input files',
    '- /home/user/security-penetration-test-report.md',
    '- /home/user/kubernetes-terraform-cluster.md',
    '# Timebox',
    'Spend at most 30 min.',
  ].join('\n');

  const intent = extractPromptIntent(raw);
  assert.match(intent.primaryText, /Update README documentation/);
  assert.match(intent.primaryText, /getting-started examples/);
  assert.doesNotMatch(intent.cleanedText, /playwright/i);
  assert.doesNotMatch(intent.cleanedText, /penetration/i);
  assert.doesNotMatch(intent.cleanedText, /kubernetes/i);
  assert.doesNotMatch(intent.cleanedText, /postgresql/i);
  assert.doesNotMatch(intent.cleanedText, /timebox/i);
});

test('goal/intent alignment: primary deliverable beats incidental subject-matter keywords and boilerplate', () => {
  const personas: PersonaCard[] = [
    card('design-ui-designer', 'UI Designer', 'design', 'Visual design systems, component libraries, responsive layout, typography, and landing page UI'),
    card('security-penetration-tester', 'Penetration Tester', 'security', 'Offensive security specialist conducting authorized penetration tests and red team operations'),
    card('testing-test-automation-engineer', 'Test Automation Engineer', 'testing', 'End-to-end test automation with Playwright and Cypress'),
    card('testing-accessibility-auditor', 'Accessibility Auditor', 'testing', 'Audits interfaces against WCAG standards and assistive technologies'),
    card('specialized-hr-onboarding', 'HR Onboarding', 'specialized', 'Employee onboarding checklist, orientation, and new hire documentation'),
    card('engineering-database-optimizer', 'Database Optimizer', 'engineering', 'PostgreSQL and MySQL query optimization, indexing, and schema design'),
    card('engineering-devops-automator', 'DevOps Automator', 'engineering', 'Kubernetes, Docker, Terraform, and CI/CD pipeline automation'),
    card('marketing-seo-specialist', 'SEO Specialist', 'marketing', 'Technical SEO, content optimization, blog writing, and organic search growth'),
    ...Array.from({ length: 12 }, (_, i) => card(`filler-${i}`, `Filler Role ${i}`, 'specialized', `Unrelated domain${i} item${i}`)),
  ];

  // Primary deliverable is UI landing page design; "cybersecurity penetration testing" is the product subject
  assert.equal(
    matchPersona(
      'Design a landing page UI for our cybersecurity penetration testing platform\nCreate responsive layout, typography, and component hierarchy',
      personas
    )?.slug,
    'design-ui-designer'
  );

  // Boilerplate # How to verify mentioning Playwright & WCAG must not hijack an HR onboarding task
  assert.equal(
    matchPersona(
      'Update onboarding checklist\nAdd two new orientation steps for new hires\n\n# How to verify\n- Run npx playwright test\n- Verify WCAG accessibility',
      personas
    )?.slug,
    'specialized-hr-onboarding'
  );

  // Boilerplate # Attached input files mentioning security/k8s paths must fall back safely to null (generalist)
  assert.equal(
    matchPersona(
      'Update README documentation\nClarify installation steps\n\n# Attached input files\n- /home/user/security-penetration-test-report.md\n- /home/user/kubernetes-terraform-cluster.md',
      personas
    ),
    null
  );

  // Negated domain clause ("Do not implement ...") must not pull in Database Optimizer
  assert.equal(
    matchPersona(
      'Design responsive landing page UI\nFocus on typography and layout. Do not implement PostgreSQL database schemas or Kubernetes deployment pipelines.',
      personas
    )?.slug,
    'design-ui-designer'
  );
});

test('narrow specialist domain-qualifier guard prevents mismatched niche personas and supports safe fallback', () => {
  const personas: PersonaCard[] = [
    card('security-blockchain-security-auditor', 'Blockchain Security Auditor', 'security', 'Smart contract security auditor specializing in Solidity vulnerability detection, SQL and auth audit checks, OWASP'),
    card('security-application-security-engineer', 'Application Security Engineer', 'security', 'Application security audits, SQL injection, auth bypass, and OWASP Top 10 vulnerability reviews'),
    card('specialized-legal-document-review', 'Legal Document Review', 'specialized', 'Legal document review for contracts, litigation briefs, and regulatory filings'),
    card('specialized-healthcare-customer-service', 'Healthcare Customer Service', 'specialized', 'Healthcare patient support, billing inquiries, and customer service'),
    ...Array.from({ length: 14 }, (_, i) => card(`filler-${i}`, `Filler Role ${i}`, 'specialized', `Unrelated domain${i} item${i}`)),
  ];

  // Generic web/SQL security audit must not be hijacked by Blockchain Security Auditor
  assert.equal(
    matchPersona(
      'Security audit of login API and SQL queries\nCheck for SQL injection, auth bypass, and OWASP Top 10 vulnerabilities',
      personas
    )?.slug,
    'security-application-security-engineer'
  );

  // Actual blockchain audit still selects Blockchain Security Auditor
  assert.equal(
    matchPersona(
      'Blockchain smart contract security audit\nReview Solidity contracts for reentrancy and vulnerability detection',
      personas
    )?.slug,
    'security-blockchain-security-auditor'
  );

  // Broad cross-functional coordination mentioning "legal" and "brief" must fall back to null (generalist)
  assert.equal(
    matchPersona(
      'Coordinate Q3 launch across engineering, marketing, and legal\nCollect status updates from teams and summarize blockers in a brief note',
      personas
    ),
    null
  );
});

test('extractPromptIntent preserves inline goal text on # Task: / # Goal: headings after boilerplate sections', () => {
  const raw = [
    '# Cowork Operating Rules',
    'Never archive git repos or touch ~/.priv credentials.',
    '---',
    '# Task: Design a dark-mode dashboard UI for our payment gateway',
    'Create a clean visual hierarchy.',
    '# How to verify',
    '- npm run typecheck',
    '- npx playwright test',
  ].join('\n');

  const intent = extractPromptIntent(raw);
  assert.match(intent.primaryText, /Design a dark-mode dashboard UI/);
  assert.match(intent.secondaryText, /payment gateway/);
  assert.doesNotMatch(intent.cleanedText, /archive git repos/i);
  assert.doesNotMatch(intent.cleanedText, /playwright/i);
});

test('action-defining intent nouns prevent non-testing API fixes from matching API Tester and support unit-test/docs routing', () => {
  const personas: PersonaCard[] = [
    card('testing-api-tester', 'API Tester', 'testing', 'Expert API testing specialist focused on comprehensive API validation, performance testing, and quality assurance'),
    card('engineering-backend-architect', 'Backend Architect', 'engineering', 'Senior backend architect specializing in scalable system design, database architecture, API development, and Express server-side code'),
    card('engineering-technical-writer', 'Technical Writer', 'engineering', 'Expert technical writer specializing in developer documentation, API references, README files, and tutorials'),
    card('engineering-payments-billing-engineer', 'Payments & Billing Engineer', 'engineering', 'Expert payments engineer for PSP integrations, Stripe, invoice billing, and webhook processing'),
    card('testing-test-automation-engineer', 'Test Automation Engineer', 'testing', 'Expert test automation engineer for Playwright, Cypress, Vitest, Jest, and unit test coverage'),
    card('project-management-meeting-notes-specialist', 'Meeting Notes Specialist', 'project-management', 'Extract structured decisions, action items, and open questions from meeting transcripts or rough notes'),
    ...Array.from({ length: 14 }, (_, i) => card(`filler-${i}`, `Filler Role ${i}`, 'specialized', `Unrelated domain${i} item${i}`)),
  ];

  // Non-testing REST API bug fix should route to Backend Architect, not API Tester
  assert.equal(
    matchPersona(
      'Fix TypeScript type errors in REST API\nResolve compilation errors in Express route handlers and request validation types',
      personas
    )?.slug,
    'engineering-backend-architect'
  );

  // Unit tests for payment billing service: primary intent is testing, not payments implementation
  assert.equal(
    matchPersona(
      'Write unit tests for payment billing service\nAdd Vitest test coverage for invoice calculation and retry edge cases',
      personas
    )?.slug,
    'testing-test-automation-engineer'
  );

  // API documentation rewrite with negated Playwright/Kubernetes clause routes to Technical Writer
  assert.equal(
    matchPersona(
      'Audit and rewrite REST API documentation\nClarify authentication headers and error codes. Do not write Playwright tests or touch Kubernetes manifests.',
      personas
    )?.slug,
    'engineering-technical-writer'
  );

  // Simple PR status check mentioning "note" and "open" must not match Meeting Notes Specialist
  assert.equal(
    matchPersona(
      "Check status of today's open PRs\nList open pull requests and note which ones are waiting for review",
      personas
    ),
    null
  );
});
