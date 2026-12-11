import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import { orchestrationStatus, validateAutoRoute } from './orchestration.js';
import { COWORK_ORCHESTRATION_VERSION } from '../core/auto-route.js';
import { EXPLORE_CAP_PCT } from '../core/capabilities.js';

/** Cowork v2.0 dashboard API + routing UI (V2-UI-UX-RECOMMENDATIONS R1/R3/R4). */

const cfg = (autoRoute: any) => ({ orchestration: { autoRoute } } as any);

test('status: defaults when autoRoute is unset', () => {
  const st = orchestrationStatus({ orchestration: {} } as any);
  assert.equal(st.version, COWORK_ORCHESTRATION_VERSION);
  assert.equal(st.mode, 'off');
  assert.equal(st.pinPolicy, 'honor');
  assert.equal(st.sunset, null);
  assert.equal(st.explorePct, EXPLORE_CAP_PCT);
});

test('status: convert window reports a sunset, then closes into reject', () => {
  const ar = { mode: 'on', legacyPins: 'convert', p2ShippedAt: '2026-12-01T00:00:00.000Z', deprecationDays: 7 };
  const before = orchestrationStatus(cfg(ar), Date.parse('2026-12-05T00:00:00Z'));
  assert.equal(before.pinPolicy, 'convert');
  assert.equal(before.legacyPins, 'convert');
  assert.equal(before.sunset, '2026-12-08T00:00:00.000Z');
  const after = orchestrationStatus(cfg(ar), Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(after.pinPolicy, 'reject');
  assert.equal(after.legacyPins, 'convert');
});

test('status: explorePct is clamped to the hard cap', () => {
  assert.equal(orchestrationStatus(cfg({ mode: 'on', explorePct: 20 })).explorePct, EXPLORE_CAP_PCT);
  assert.equal(orchestrationStatus(cfg({ mode: 'on', explorePct: -1 })).explorePct, 0);
  assert.equal(orchestrationStatus(cfg({ mode: 'on', explorePct: 2 })).explorePct, 2);
});

test('validateAutoRoute: accepts the live config and unset', () => {
  assert.deepEqual(validateAutoRoute(undefined), []);
  assert.deepEqual(validateAutoRoute({ mode: 'on', legacyPins: 'honor', deprecationDays: 7 }), []);
  assert.deepEqual(validateAutoRoute({ mode: 'shadow', legacyPins: 'convert', p2ShippedAt: '2026-12-11T00:00:00Z', explorePct: 5 }), []);
});

test('validateAutoRoute: rejects the typos that would silently split behaviour', () => {
  assert.equal(validateAutoRoute({ mode: 'On' }).length, 1);
  assert.equal(validateAutoRoute({ legacyPins: 'keep' }).length, 1);
  assert.equal(validateAutoRoute({ explorePct: 20 }).length, 1);
  assert.equal(validateAutoRoute({ deprecationDays: 1.5 }).length, 1);
  assert.equal(validateAutoRoute({ p2ShippedAt: 'tomorrow' }).length, 1);
  assert.equal(validateAutoRoute([]).length, 1);
});

// ── browser module smoke test: run public/js/routing-ui.js in a vm with a stub window ──
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.resolve(HERE, '../../public/js/routing-ui.js');

export function loadRoutingUI(apiStub: Record<string, any> = {}) {
  const listeners: Record<string, Function[]> = {};
  const win: any = {
    setTimeout: (f: Function) => 0,
    api: { get: async () => ({}), post: async () => ({}), ...apiStub },
    addEventListener: (n: string, f: Function) => { (listeners[n] ||= []).push(f); },
    dispatchEvent: () => true,
  };
  win.window = win;
  vm.runInNewContext(fs.readFileSync(UI, 'utf8'), win, { filename: 'routing-ui.js' });
  return win.CoworkRouting;
}

test('routing UI: Routing section shows trial badge, planned order and scores', () => {
  const R = loadRoutingUI();
  const html = R.sectionHTML({ status: 'done',
    context: {
      route: { chain: ['local-dsh-qwen3-8-27b', 'local-agy-gemini-4-hydrogen', 'local-cc-sonnet-5-5'], registryVersion: '2026-12-11.1', explored: true,
        reasons: ['local-agy-gemini-4-hydrogen 0.818 (prior 0.90, cost -0.083)'] },
      requirements: { role: 'mechanical', primary: 'x', budget: 'small', constraints: [], source: 'router' },
    },
  }, [{ agent: 'local-dsh-qwen3-8-27b', ok: true, final: true }]);
  assert.match(html, /Routing/);
  assert.match(html, /Auto · v2/);
  assert.match(html, /🧪 Trial/);
  assert.match(html, /Mechanical work/);
  assert.match(html, /Budget: small/);
  assert.match(html, /Show scores/);
  assert.match(html, /0\.818/);
  assert.match(html, /not needed/); // untried rungs greyed
});

test('routing UI: pinned, below-bar and migrated-pin provenance', () => {
  const R = loadRoutingUI();
  assert.match(R.sectionHTML({ context: { agent: 'local-cc-opus-5-5' } }, []), /📌 Pinned[\s\S]*Auto skipped/);
  assert.match(R.sectionHTML({ context: { route: { chain: ['a'], belowBar: true } } }, []), /Below bar[\s\S]*quality bar/);
  assert.match(R.sectionHTML({ context: { legacyPin: 'local-cc-opus-5-5', requirements: { role: 'feature', primary: 'x', constraints: [], source: 'migrated-pin' } } }, []),
    /kept it as a preference/);
  assert.equal(R.sectionHTML({ context: {} }, []), '');
});

test('routing UI: client validator mirrors the server', () => {
  const R = loadRoutingUI();
  for (const ar of [undefined, { mode: 'on' }, { mode: 'On' }, { explorePct: 9 }, { legacyPins: 'convert', p2ShippedAt: 'x' }, { deprecationDays: 400 }]) {
    assert.equal(R.validateAutoRoute(ar).length, validateAutoRoute(ar).length, JSON.stringify(ar));
  }
});

// ── Phase 2 (R2/R6–R8): preferences instead of pins ──
import { preferFromContext, requirementsForTask, loadRegistry, REPO_REGISTRY_PATH } from '../core/auto-route.js';

test('prefer: local / family / avoid map to constraints + affinity, never a pin', () => {
  const p = preferFromContext({ prefer: { local: true, family: 'gpt', avoid: ['local-cc-opus-5-5', ''] } });
  assert.deepEqual(p.constraints, [{ kind: 'location', value: 'local' }, { kind: 'exclude', agents: ['local-cc-opus-5-5'] }]);
  assert.deepEqual(p.affinity, { preferFamily: 'openai' });
  assert.deepEqual(preferFromContext({ prefer: { family: 'bogus' } }), { constraints: [], affinity: {} });
  assert.deepEqual(preferFromContext({}), { constraints: [], affinity: {} });
});

test('prefer: requirementsForTask carries preferences + continuedFromAgent', () => {
  const reg = loadRegistry({ repoPath: REPO_REGISTRY_PATH, livePath: '' });
  const req = requirementsForTask(reg, { orchestration: {} } as any, {
    context: { workRole: 'feature', continuedFromAgent: 'local-cc-sonnet-5-5', prefer: { local: true, family: 'claude' } },
  });
  assert.ok(req.constraints.some(c => c.kind === 'location' && c.value === 'local'));
  assert.equal(req.affinity?.preferFamily, 'claude');
  assert.equal(req.affinity?.continueFromAgent, 'local-cc-sonnet-5-5');
});

test('routing UI: shared control is Auto-first, offers "prefer last agent", groups exact agents', () => {
  const R = loadRoutingUI();
  const html = R.controlHTML('nt-agent', { agents: ['local-cc-opus-5-5', 'local-agy-gemini-4-hydrogen'], selected: 'local-cc-opus-5-5', continueFrom: 'local-cc-opus-5-5' });
  assert.match(html, /<option value="" >🤖 Auto — Cowork picks the best available agent|<option value="">🤖 Auto — Cowork picks the best available agent/);
  assert.match(html, /value="@continue" selected>🤖 Auto · prefer the last agent \(opus-5-5 \(claude\)\)/); // re-run defaults to prefer, not pin
  assert.match(html, /optgroup label="Exact agent \(being phased out\)"/);
  assert.match(html, /Must run on this machine/);
  assert.match(html, /nt-agent-family/);
  assert.match(html, /nt-agent-avoid/);
  assert.equal(R.routeNote({ prefer: { local: true }, continuedFromAgent: 'local-cc-opus-5-5' }), 'Cowork will pick the agent (must run locally, prefers opus-5-5 (claude))');
  assert.equal(R.routeNote({ agent: 'local-cc-opus-5-5' }), 'pinned to opus-5-5 (claude)');
  const ctx = R.applyToContext({ agent: 'x' }, { continuedFromAgent: 'a', prefer: { family: 'claude' } });
  assert.equal(ctx.agent, undefined);
  assert.equal(ctx.continuedFromAgent, 'a');
});
