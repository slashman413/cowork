import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ATTENTION_META, ATTENTION_RANK, ATTENTION_STATES } from './attention.js';

// The dashboard half of the Attention Hub (public/js/attention-view.js +
// the turn callouts in workspaces-view.js), rendered with the REAL shipped
// files in a VM the way index.html loads them. The server decides every
// state; these tests pin what the UI promises on top of that:
//   - one labelled glyph per state (never colour alone), quiet once seen
//   - panel order: questions first and never folded; other groups fold at 5
//   - the first-paint fallback stays identical to the server's ATTENTION_META

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '../..');

function load() {
  const appSrc = fs.readFileSync(path.join(serverDir, 'public/js/app.js'), 'utf8');
  const pick = (re: RegExp) => {
    const m = appSrc.match(re);
    assert.ok(m, `app.js no longer defines ${re}`);
    return m[0];
  };
  const prelude = [
    pick(/function esc\(s\) \{[\s\S]*?\n\}/),
    pick(/function timeAgo\(iso\) \{[\s\S]*?\n\}/),
    pick(/const MEDIA_KIND = \[[\s\S]*?\];/),
    pick(/function mediaKindFor\(f\) \{.*\}/),
    pick(/const TEXT_RE = .*;/),
    pick(/const HTML_RE = .*;/),
  ].join('\n');
  const warnings: string[] = [];
  const ctx: any = {
    document: {}, localStorage: { getItem: () => null, setItem() {} },
    console: { ...console, warn: (m: string) => warnings.push(m) },
  };
  ctx.window = ctx; // in the browser `window` is the global
  vm.createContext(ctx);
  vm.runInContext(`${prelude}\nclass App {}\nfunction shortAgent(a) { return a; }\nthis.App = App;`, ctx);
  for (const f of ['public/js/workspaces-view.js', 'public/js/attention-view.js']) {
    vm.runInContext(fs.readFileSync(path.join(serverDir, f), 'utf8'), ctx);
  }
  return { ctx, proto: ctx.App.prototype, warnings };
}

const item = (state: string, n: number, extra: Record<string, unknown> = {}) => ({
  subject: `task:${state}-${n}`, kind: 'task', state, title: `${state} ${n}`, line: `${state} line ${n}`,
  revision: `${state}:r${n}`, unseen: true, href: `#tasks/${state}-${n}`,
  updatedAt: new Date().toISOString(), workspaceName: 'Proj', ...extra,
});

test('every state renders one labelled glyph (role=img + aria-label), quiet check once a done result is seen', () => {
  const { ctx } = load();
  for (const s of ATTENTION_STATES) {
    const html: string = ctx.attnGlyph(s, { unseen: true });
    assert.match(html, /role="img"/, s);
    assert.match(html, new RegExp(`aria-label="${ATTENTION_META[s].label}"`), s);
    assert.match(html, new RegExp(`data-lucide="${ATTENTION_META[s].icon}"`), s);
    assert.match(html, new RegExp(`data-tone="${ATTENTION_META[s].tone}"`), s);
  }
  const seenDone: string = ctx.attnGlyph('done', { unseen: false });
  assert.match(seenDone, /data-tone="quiet"/);
  assert.match(seenDone, /data-lucide="check"/);
});

test('unknown state from a newer server renders a labelled fallback and warns once (skew is visible, not blank)', () => {
  const { ctx, warnings } = load();
  const a: string = ctx.attnGlyph('brand-new-state');
  ctx.attnGlyph('brand-new-state');
  assert.match(a, /aria-label="brand-new-state"/);
  assert.equal(warnings.length, 1);
  assert.equal(ctx.attnRank('brand-new-state'), 99);
});

test('first-paint fallback meta is identical to the server ATTENTION_META / ATTENTION_RANK', () => {
  const { ctx } = load();
  for (const s of ATTENTION_STATES) {
    assert.equal(ctx.attnLabel(s), ATTENTION_META[s].label, s);
    assert.equal(ctx.attnRank(s), ATTENTION_RANK[s], s);
  }
});

test('panel: needs-you first and never folded; failed/concerns/new results fold at 5 with "Show N more"', () => {
  const { proto } = load();
  const items = [
    ...Array.from({ length: 7 }, (_, i) => item('done', i)),
    ...Array.from({ length: 7 }, (_, i) => item('needs-you', i)),
    ...Array.from({ length: 6 }, (_, i) => item('failed', i)),
  ];
  const self = Object.create(proto);
  const html: string = self._attnPanelHTML({ items });
  const order = [...html.matchAll(/data-attn-group="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(order, ['needs-you', 'failed', 'done']);
  const rowsIn = (g: string) => {
    const seg = html.split(`data-attn-group="${g}"`)[1].split('data-attn-group=')[0];
    return (seg.match(/class="attn-row[" ]/g) || []).length;
  };
  assert.equal(rowsIn('needs-you'), 7, 'questions are never folded');
  assert.equal(rowsIn('failed'), 5);
  assert.equal(rowsIn('done'), 5);
  assert.match(html, /data-attn-expand="failed">Show 1 more/);
  assert.match(html, /data-attn-expand="done">Show 2 more/);
  assert.doesNotMatch(html, /data-attn-seen-group="needs-you"/, 'questions cannot be bulk-dismissed');
  assert.match(html, /data-attn-seen-group="done"/);
  // Rows stay plain links (no role override) and carry the revision the seen-mark needs.
  assert.doesNotMatch(html, /role="listitem"/);
  assert.match(html, /href="#tasks\/needs-you-0"[\s\S]*?data-attn-revision="needs-you:r0"/);
});

test('panel: a focused row deep in a folded group stays visible; expanding shows all', () => {
  const { proto } = load();
  const items = Array.from({ length: 9 }, (_, i) => item('failed', i));
  const self = Object.create(proto);
  self._attnFocus = 'task:failed-7';
  let html: string = self._attnPanelHTML({ items });
  assert.match(html, /data-attn-subject="task:failed-7"/);
  assert.match(html, /Show 1 more/);
  self._attnExpanded = { failed: true };
  html = self._attnPanelHTML({ items });
  assert.equal((html.match(/class="attn-row[" ]/g) || []).length, 9);
});

test('panel: empty snapshot says "You\'re all caught up" as a status region', () => {
  const { proto } = load();
  const html: string = Object.create(proto)._attnPanelHTML({ items: [] });
  assert.match(html, /role="status"[\s\S]*You're all caught up/);
});

test('turn callouts: concerns show unproven stages + prove/accept on the last turn; needs-you explains auto-answer escalation', () => {
  const { proto } = load();
  const self = Object.create(proto);
  const concerns = {
    state: 'concerns', unseen: true, subject: 'task:abc', revision: 'concerns:2026-12-30T00:00:00Z',
    reason: { kind: 'concerns', concerns: 'deploy not proven', deliveryGaps: ['deploy'] },
  };
  const last: string = self._wsTurnCalloutHTML({ id: 't9' }, concerns, true);
  assert.match(last, /Not proven:[\s\S]*>deploy</);
  assert.match(last, /data-ws-prove="t9"/);
  assert.match(last, /data-ws-accept="task:abc" data-ws-accept-rev="concerns:2026-12-30T00:00:00Z"/);
  const older: string = self._wsTurnCalloutHTML({ id: 't1' }, concerns, false);
  assert.doesNotMatch(older, /data-ws-prove|data-ws-accept/, 'actions only on the live (last) turn');
  const seen: string = self._wsTurnCalloutHTML({ id: 't9' }, { ...concerns, unseen: false }, true);
  assert.doesNotMatch(seen, /data-ws-accept/, 'already-read concerns need no Accept');

  const ask: string = self._wsTurnCalloutHTML({ id: 't2' }, {
    state: 'needs-you', reason: { kind: 'question', questions: ['Which env?'], autoAnswer: 'escalated', escalateReason: 'needs a human decision' },
  }, true);
  assert.match(ask, /is-attn/);
  assert.match(ask, /Auto-answer handed this to you: needs a human decision/);
  assert.equal(self._wsTurnCalloutHTML({ id: 't3' }, { state: 'done', reason: { kind: 'none' } }, true), '');
});
