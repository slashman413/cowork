/**
 * Cowork todo-context plugin for DeepSeek Harness (dsh) 0.2.x.
 *
 * Problem: `todo_write` records the agent's task list only as a tool call in
 * the conversation. Context compaction replaces that span with a summary that
 * never mentions the list, so after compaction the model no longer knows it
 * has open todos. It finishes the work without another `todo_write`, and the
 * Web UI (which keeps the last list visible after the turn ends) shows items
 * stuck at in_progress/pending. Seen on session-31d7d041… (one todo_write,
 * then 8 compactions, then a finished turn with 1 in_progress / 4 pending).
 *
 * Fix: restate the latest unfinished list as a runtime-context section. dsh
 * re-injects runtime context whenever it changes and after every compaction
 * that removes the previous snapshot, so the list stays visible to the model
 * for the whole turn. Nothing in the dsh packages is modified; this file is
 * loaded as a separate plugin by path from a cordis patch file. Upstream dsh
 * 0.4.0 adds an opt-in stale-list reminder in dsh-tool-todo for this issue;
 * drop this plugin after upgrading to it.
 *
 * Install (every profile, incl. dsh-web and the cowork headless agent): append to
 * ~/.dsh/cordis.patch.yml, then `systemctl --user restart dsh-web` when idle:
 *   - insert:
 *       - id: cowork-todo-context
 *         name: '/home/max-chang/workspace/cowork/deploy/dsh/dsh-todo-context-plugin.mjs'
 */

export const name = 'cowork-todo-context';
export const inject = ['systemPrompt', 'sessionProjections'];

const CONTEXT_NAME = 'cowork:todo-list';
/** After the dsh runtime contexts (HARNESS_SOURCE 200, WEB_SURFACE 210). */
const CONTEXT_ORDER = 300;
const PROJECTION_KEY = 'coworkOpenTodos';
const MAX_CHARS = 8192;
const STATUSES = new Set(['pending', 'in_progress', 'completed']);

const HEAD = [
  'Your current todo list (latest todo_write; restated here because context compaction may have removed it):',
];
const TAIL = [
  'Keep this list in sync with actual progress: call todo_write with the complete list to mark finished '
    + 'items `completed` as soon as they are done, and before your final answer reconcile every item '
    + '(mark it completed, or drop it if no longer relevant). Use `todos: []` to clear the list.',
];
const OMITTED = '[further todo items omitted to keep this note short; rebuild the list with todo_write if you need them]';

function isTodoList(value) {
  return Array.isArray(value) && value.every(item => item !== null && typeof item === 'object'
    && typeof item.content === 'string' && STATUSES.has(item.status));
}

/** Persisted-state validator (the registry only needs `.parse`). */
const stateSchema = {
  parse(value) {
    if (value === null || isTodoList(value)) return value;
    throw new TypeError(`${PROJECTION_KEY}: expected null or a todo list`);
  },
};

/**
 * Fold: latest todo/write list while any item is unfinished; null when every item is
 * completed, the list is cleared, or a new turn starts (mirrors the UI's `todos` unit).
 */
function fold(state, event) {
  if (event.type === 'todo/write') {
    const todos = event.data?.todos;
    return isTodoList(todos) && todos.some(todo => todo.status !== 'completed') ? todos : null;
  }
  if (event.type === 'turn/start') return state === null ? state : null;
  return state;
}

/** Render the list, capped at MAX_CHARS while keeping the first unfinished item. */
export function renderTodoContext(todos) {
  if (!todos) return '';
  const lines = todos.map((todo, i) => `${i + 1}. [${todo.status}] ${JSON.stringify(todo.content)}`);
  const full = [...HEAD, ...lines, ...TAIL].join('\n');
  if (full.length <= MAX_CHARS) return full;
  const first = Math.max(0, todos.findIndex(todo => todo.status !== 'completed'));
  let budget = MAX_CHARS - [...HEAD, OMITTED, ...TAIL].join('\n').length;
  const kept = [];
  for (const line of lines.slice(first)) {
    const cost = line.length + 1;
    if (cost > budget) break;
    kept.push(line);
    budget -= cost;
  }
  if (kept.length === 0) kept.push(lines[first].slice(0, Math.max(0, budget - 2)) + '…');
  return [...HEAD, ...kept, OMITTED, ...TAIL].join('\n');
}

export async function apply(ctx) {
  const handle = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema,
    init: () => null,
    apply: fold,
  });
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    interpolate: false,
    text: (context) => {
      const session = context?.agent?.session;
      if (session === undefined) return '';
      try {
        return renderTodoContext(handle.stateOf(session));
      } catch (error) {
        // A projection error must not block the model request, but it must be visible.
        ctx.logger?.warn?.(`${name}: todo context unavailable: ${error?.message ?? error}`);
        return '';
      }
    },
  });
}
