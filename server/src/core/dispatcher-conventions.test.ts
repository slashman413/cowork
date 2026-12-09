import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderConventions } from './dispatcher.js';

test('renderConventions lists only enabled, non-script local-* agents', () => {
  const out = renderConventions('agents: {{LOCAL_AGENTS}}', {
    'local-cc-opus-5-5': { exec: 'claude' },
    'local-codex-gpt-6.1-sol': { exec: 'codex' },
    'local-codex-default': { exec: 'codex', disabled: true },
    'local-script-eval-harness': { exec: 'script' },
    'remote-x-cc-opus': { exec: 'claude' },
    'kneo350-dsh-qwen3.8-27b': { exec: 'dsh' },
  });
  assert.equal(out, 'agents: `local-cc-opus-5-5`, `local-codex-gpt-6.1-sol`');
});

test('renderConventions handles no agents and no placeholder', () => {
  assert.equal(renderConventions('a {{LOCAL_AGENTS}}', undefined), 'a (none configured)');
  assert.equal(renderConventions('plain', {}), 'plain');
});

test('CONVENTIONS.md §6 does not hardcode a host-specific agent or home dir', () => {
  const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'CONVENTIONS.md'), 'utf-8');
  const s6 = text.slice(text.indexOf('## 6.'), text.indexOf('## 7.'));
  assert.ok(s6.includes('{{LOCAL_AGENTS}}'));
  assert.ok(!/local-hermes|\/home\/wayne/.test(s6));
});

// This server's registry (2026-12-09): no *-hermes-* agent at all. Task 33b31346
// was refused by local-codex-gpt-6.1-sol because §6 pinned local-hermes-qwen3.8-27b.
const NO_HERMES: Record<string, any> = {
  'local-cc-opus-5-5': { exec: 'claude' },
  'local-cc-sonnet-5-5': { exec: 'claude' },
  'local-codex-gpt-6.1-sol': { exec: 'codex' },
  'local-codex-codex-auto-review': { exec: 'codex' },
  'local-script-eval-harness': { exec: 'script' },
  'kneo350-dsh-qwen3.8-27b': { exec: 'dsh' },
};

test('server without hermes: nothing routes to an unregistered hermes agent', async () => {
  const { canonicalAgentId } = await import('../config.js');
  const { defaultWrapAgent } = await import('./integrations.js');
  const { selectSpecJudge } = await import('./result-verifier.js');
  const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'CONVENTIONS.md'), 'utf-8');
  const rendered = renderConventions(text, NO_HERMES);
  assert.ok(!/hermes/i.test(rendered.slice(rendered.indexOf('## 6.'), rendered.indexOf('## 7.'))));
  assert.match(rendered, /`local-codex-gpt-6\.1-sol`/);
  const cfg: any = { orchestration: { agents: NO_HERMES } };
  for (const id of Object.keys(NO_HERMES)) assert.equal(canonicalAgentId(cfg, id), id);
  const wrap = defaultWrapAgent(undefined, Object.keys(NO_HERMES).filter(id => id.startsWith('local-')));
  assert.ok(wrap && NO_HERMES[wrap], `wrap agent ${wrap} must be registered`);
  const judge = selectSpecJudge('local-codex-gpt-6.1-sol', { agents: NO_HERMES });
  assert.ok(judge === null || NO_HERMES[judge], `judge ${judge} must be registered or skipped`);
});
