// Regression for "to-dos stuck but the job is done" in dsh-web (session-31d7d041…):
// the agent wrote its todo list once, context compaction then ran 8 times, no
// summary carried the list, so the model never called todo_write again and the
// UI kept showing 1 in_progress / 4 pending after the turn finished.
// deploy/dsh/dsh-todo-context-plugin.mjs restates the open list as runtime
// context, which dsh re-injects after every compaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const pluginUrl = new URL('../../../deploy/dsh/dsh-todo-context-plugin.mjs', import.meta.url);

type Ev = { type: string; data?: any };

/** Minimal stand-ins for the two dsh services the plugin injects. */
async function load() {
  const plugin = await import(pluginUrl.href);
  const contexts: any[] = [];
  let definition: any;
  const ctx = {
    systemPrompt: { context: (c: any) => { contexts.push(c); return () => {}; } },
    sessionProjections: {
      register: async (def: any) => {
        definition = def;
        const states = new Map<any, any>();
        return {
          stateOf: (session: any) => {
            let s = def.init();
            for (const ev of session.events as Ev[]) s = def.apply(s, ev);
            states.set(session, s);
            return s;
          },
        };
      },
    },
  };
  await plugin.apply(ctx);
  const context = contexts[0];
  const textFor = (events: Ev[]) => context.text({ agent: { session: { events } } });
  return { plugin, context, definition, textFor };
}

const TODOS = [
  { content: 'Probe board state via webapp API (grab c97a, inspect U-Boot env + kernel net state)', status: 'in_progress' },
  { content: 'Configure U-Boot env (ethaddr/ipaddr/serverip/netmask/gatewayip, saveenv)', status: 'pending' },
  { content: 'Configure Linux kernel networking (persistent IP for eth0)', status: 'pending' },
  { content: 'Verify board reaches this PC (ping/TFTP from board, reboot persistence)', status: 'pending' },
  { content: 'Record results per repo conventions', status: 'pending' },
];

// The event shape of the stuck session: one todo/write, then repeated compaction.
const STUCK_SESSION: Ev[] = [
  { type: 'turn/start' },
  { type: 'todo/write', data: { todos: TODOS } },
  ...Array.from({ length: 8 }, () => [
    { type: 'compaction/start' }, { type: 'compaction/summary' }, { type: 'compaction/end' },
    { type: 'assistant/message' },
  ]).flat(),
];

test('dsh-todo-context plugin registers a runtime context and a todo projection', async () => {
  const { plugin, context, definition } = await load();
  assert.equal(plugin.name, 'cowork-todo-context');
  assert.deepEqual(plugin.inject, ['systemPrompt', 'sessionProjections']);
  assert.equal(typeof context.text, 'function');
  assert.equal(context.interpolate, false, 'todo text must not be {{variable}}-interpolated');
  assert.ok(Number.isFinite(context.order));
  assert.equal(typeof definition.stateSchema.parse, 'function');
});

test('the open todo list stays in model context after compaction', async () => {
  const { textFor } = await load();
  const text: string = textFor(STUCK_SESSION);
  for (const todo of TODOS) assert.ok(text.includes(JSON.stringify(todo.content)), `missing ${todo.content}`);
  assert.match(text, /\[in_progress\] "Probe board state/);
  assert.match(text, /\[pending\] "Record results per repo conventions"/);
  assert.match(text, /todo_write/, 'tells the model how to reconcile the list');
});

test('a fully completed list, a cleared list, or a new turn leaves no todo context', async () => {
  const { textFor } = await load();
  const done = TODOS.map(t => ({ ...t, status: 'completed' }));
  assert.equal(textFor([...STUCK_SESSION, { type: 'todo/write', data: { todos: done } }]), '');
  assert.equal(textFor([...STUCK_SESSION, { type: 'todo/write', data: { todos: [] } }]), '');
  assert.equal(textFor([...STUCK_SESSION, { type: 'turn/end' }, { type: 'turn/start' }]), '');
  assert.equal(textFor([]), '');
  assert.equal(textFor([{ type: 'assistant/message' }]), '');
});

test('no agent session (global assembly) yields no todo context', async () => {
  const { context } = await load();
  assert.equal(context.text({}), '');
});

test('the projection returns the same state for unrelated events and validates persisted state', async () => {
  const { definition } = await load();
  const s0 = definition.init();
  const s1 = definition.apply(s0, { type: 'todo/write', data: { todos: TODOS } });
  assert.equal(definition.apply(s1, { type: 'assistant/message' }), s1);
  assert.equal(definition.apply(s1, { type: 'compaction/end' }), s1);
  assert.deepEqual(definition.stateSchema.parse(s1), s1);
  assert.equal(definition.stateSchema.parse(null), null);
  assert.throws(() => definition.stateSchema.parse([{ content: 'x', status: 'bogus' }]));
  assert.throws(() => definition.stateSchema.parse('nope'));
});

test('a very long list is capped and says items were omitted', async () => {
  const { textFor } = await load();
  const many = Array.from({ length: 400 }, (_, i) => ({ content: `step ${i} ${'x'.repeat(80)}`, status: i === 0 ? 'in_progress' : 'pending' }));
  const text: string = textFor([{ type: 'todo/write', data: { todos: many } }]);
  assert.ok(text.length <= 8192, `text length ${text.length}`);
  assert.match(text, /\[in_progress\] "step 0 /);
  assert.match(text, /omitted/);
});
