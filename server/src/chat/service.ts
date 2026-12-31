import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Store } from '../core/store.js';
import type { EventBus } from '../core/events.js';
import type { Task } from '../types.js';
import { attentionLine, taskAttention } from '../core/attention.js';
import { allowPrompts, type ChatConfig, type ChatProviderId, type ProviderCommon } from './config.js';
import { HELP_TEXT, parseCommand } from './commands.js';
import { ChatState, type Destination, type OutboxItem } from './state.js';
import { zipFiles, type ZipEntry } from './zip.js';

/**
 * Provider-neutral core of the chat integrations: turns a verified inbound
 * message into a Cowork task operation, and turns task state changes into
 * outbound notifications through a durable outbox. Adapters (teams.ts,
 * line.ts, telegram.ts, discord.ts) only verify, normalize and send.
 */

export interface InboundMessage {
  provider: ChatProviderId;
  /** Provider-unique id of this delivery (activity id, webhookEventId, update_id, interaction id). */
  eventId: string;
  userId: string;
  userName?: string;
  text: string;
  dest: Destination;
}

/** Thrown by an adapter's send(). */
export class SendError extends Error {
  constructor(message: string, public opts: { retryable: boolean; retryAfterMs?: number; gone?: boolean } = { retryable: true }) {
    super(message);
  }
}

/** A file attached to a chat message (a finished task's outputs). */
export interface ChatFile { name: string; data: Buffer }

/** What the core knows about a proactive message beyond its text. */
export interface SendContext {
  /** The requester's user id on this provider, so an adapter can fall back to a DM. */
  userId?: string;
  /** Task output files; only passed to adapters with `acceptsFiles`, and only where the destination may see results. */
  files?: ChatFile[];
}

export interface ChatAdapter {
  readonly id: ChatProviderId;
  /** True when send() delivers ctx.files as attachments. */
  readonly acceptsFiles?: boolean;
  /** Deliver a proactive message. Resolve = provider accepted it. */
  send(dest: Destination, text: string, item: Pick<OutboxItem, 'id' | 'retryKey'>, ctx?: SendContext): Promise<void>;
  start?(): void | Promise<void>;
  stop?(): void;
}

const MAX_ATTEMPTS = 8;
const DELIVER_TICK_MS = 2000;
/** More deliverables than this go out as one zip instead of loose files. */
export const MAX_LOOSE_FILES = 3;
/** Caps per message (Discord allows ~10 MiB on an unboosted server): files in one zip, and total bytes before compression. */
const MAX_ZIP_ENTRIES = 50;
const MAX_FILES_BYTES = 8 * 1024 * 1024;

export function shortId(id: string): string { return id.slice(0, 8); }

/**
 * The state a notification is owed for, or null when nothing is worth posting.
 * Built on core/attention.ts so chat, the session tree and the Tasks Inbox panel
 * agree on what "done", "failed" and "needs you" mean. Key formats are stable
 * (ask:/done:/failed:/rejected: + new concerns:) so existing links are not
 * re-announced after an upgrade.
 */
export function notifyKey(task: Task | null): string | null {
  if (!task) return null;
  const a = taskAttention(task);
  switch (a.state) {
    case 'needs-you': {
      const labels = (task.interaction?.fields || []).map(f => f.label).join('\u0000');
      return `ask:${crypto.createHash('sha256').update(labels).digest('hex').slice(0, 12)}`;
    }
    case 'failed': return `${task.status === 'rejected' ? 'rejected' : 'failed'}:${task.completedAt || ''}`;
    case 'concerns': return `concerns:${task.completedAt || ''}`;
    case 'done': return `done:${task.completedAt || ''}`;
    default: return null;
  }
}

const FINISH_KEY = /^(done|failed|rejected|concerns):/;

/** Same completion, new label (e.g. a key notified as done: before concerns: existed). */
function sameFinish(a: string, b: string | undefined): boolean {
  return !!b && FINISH_KEY.test(a) && FINISH_KEY.test(b) && a.slice(a.indexOf(':')) === b.slice(b.indexOf(':'));
}

export function statusLabel(task: Task): string {
  const a = taskAttention(task);
  switch (a.state) {
    case 'needs-you': return 'waiting for your answer';
    case 'failed': return task.status === 'rejected' ? 'rejected' : a.reason.kind === 'failed' && a.reason.why === 'blocked' ? 'blocked' : 'failed';
    case 'concerns': return 'done with concerns';
    case 'done': return 'done';
    case 'waiting': return a.reason.kind === 'background' ? 'waiting on background work' : 'waiting on an upstream task';
    default: return task.status;
  }
}

export class ChatService {
  private adapters = new Map<ChatProviderId, ChatAdapter>();
  private timers: NodeJS.Timeout[] = [];
  private delivering = false;
  /** Called after a chat task is created (index.ts wires the brief sharpener). */
  onTaskCreated?: (task: Task) => void;

  constructor(private cfg: ChatConfig, private store: Store, readonly state: ChatState) {}

  registerAdapter(a: ChatAdapter): void { this.adapters.set(a.id, a); }
  adapter(id: ChatProviderId): ChatAdapter | undefined { return this.adapters.get(id); }
  adapterIds(): ChatProviderId[] { return [...this.adapters.keys()]; }

  private provider(id: ChatProviderId): ProviderCommon { return (this.cfg.providers as any)?.[id] || {}; }

  private isAllowed(id: ChatProviderId, userId: string): boolean {
    const list = this.provider(id).allowedUsers || [];
    return list.includes('*') || list.includes(userId) || this.isAdmin(id, userId);
  }
  private isAdmin(id: ChatProviderId, userId: string): boolean {
    return (this.provider(id).admins || []).includes(userId);
  }

  /** Chat task the user may see, or null (not found and not permitted look the same).
   *  Only tasks created from chat are reachable — admins see every chat task, never
   *  dashboard/agent tasks. */
  private accessibleTask(msg: Pick<InboundMessage, 'provider' | 'userId'>, ref: string): Task | null {
    const task = this.store.getTask(ref);
    if (!task) return null;
    const link = this.state.getLink(task.id);
    if (!link) return null;
    return this.isAdmin(msg.provider, msg.userId) || link.principal === `${msg.provider}:${msg.userId}` ? task : null;
  }

  /**
   * Handle one verified inbound message and return the reply text. Replays of
   * the same provider event return the recorded reply without repeating the
   * side effect (no second task, no second answer).
   */
  async handle(msg: InboundMessage): Promise<string> {
    const key = `${msg.provider}:${msg.eventId}`;
    const seen = this.state.getSeen(key);
    if (seen && !seen.pending) return seen.reply || '';
    if (this.state.isSuspended(msg.dest)) this.state.unsuspend(msg.dest);   // they came back

    const cmd = parseCommand(msg.text);
    const principal = `${msg.provider}:${msg.userId}`;
    const reply = (text: string, extra: { taskId?: string } = {}) => { this.state.markSeen(key, { reply: text, ...extra }); return text; };

    if (cmd.kind === 'whoami') {
      return reply(`Your ${msg.provider} user id: ${msg.userId}\nConversation id: ${msg.dest.id}` +
        (this.isAllowed(msg.provider, msg.userId) ? '\nYou are allowed to use this bot.' : '\nAsk a Cowork operator to add your user id to the allowlist.'));
    }
    if (cmd.kind === 'help') return reply(HELP_TEXT);
    if (!this.isAllowed(msg.provider, msg.userId)) {
      return reply(`You are not authorized to use this Cowork bot. Your user id is ${msg.userId} — send it to a Cowork operator.`);
    }
    if (cmd.kind === 'error') return reply(cmd.message);
    if (cmd.kind === 'unknown') return reply(`Unknown command. ${HELP_TEXT}`);

    if ((cmd.kind === 'run' || cmd.kind === 'answer') && !allowPrompts(this.cfg, msg.provider)) {
      return reply(`Submitting prompts and answers is disabled for ${msg.provider} on this server. Status and notifications still work.`);
    }

    if (cmd.kind === 'run') {
      // Crash between createTask and markSeen: the task carries its event key, so a
      // replay finds it instead of creating a second one.
      if (seen?.pending) {
        const existing = this.store.listTasks({ tag: 'chat' }).find(t => t.context?.chatOrigin?.eventKey === key);
        if (existing) return reply(this.createdText(existing), { taskId: existing.id });
      }
      this.state.markSeen(key, { pending: true });
      const p = this.provider(msg.provider);
      const workspaceId = p.workspaceId || this.cfg.workspaceId;
      const title = cmd.prompt.replace(/\s+/g, ' ').slice(0, 80);
      const task = this.store.createTask({
        title,
        description: cmd.prompt,
        from: { platform: 'chat', agent: principal },
        to: {},
        priority: 'normal',
        ...(workspaceId ? { workspaceId } : {}),
        tags: ['chat', `chat-${msg.provider}`],
        context: { chatOrigin: { provider: msg.provider, eventKey: key, user: msg.userName || msg.userId } },
      } as any);
      this.state.addLink({ taskId: task.id, provider: msg.provider, principal, dest: msg.dest, createdAt: new Date().toISOString() });
      const text = reply(this.createdText(task), { taskId: task.id });
      try { this.onTaskCreated?.(task); } catch (e) { console.error('chat: onTaskCreated failed:', e); }
      return text;
    }

    if (cmd.kind === 'status') {
      if (!cmd.taskId) {
        const mine = this.state.links().filter(l => l.principal === principal)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
        if (!mine.length) return reply('You have no tasks from chat yet. Start one with: run <prompt>');
        const lines = mine.map(l => {
          const t = this.store.getTask(l.taskId);
          return t ? `${shortId(t.id)} — ${statusLabel(t)} — ${t.title}` : `${shortId(l.taskId)} — deleted`;
        });
        return reply(['Your recent tasks:', ...lines].join('\n'));
      }
      const task = this.accessibleTask(msg, cmd.taskId);
      if (!task) return reply(`No task ${cmd.taskId} that you can see.`);
      return reply(this.statusText(task, msg.dest));
    }

    // answer
    const task = this.accessibleTask(msg, cmd.taskId);
    if (!task) return reply(`No task ${cmd.taskId} that you can see.`);
    if (task.status !== 'wait-input' || !task.interaction || task.interaction.status === 'submitted') {
      return reply(`Task ${shortId(task.id)} is not waiting for an answer (status: ${statusLabel(task)}).`);
    }
    const fields = task.interaction.fields;
    // Partials belong to one question round: gen changes whenever the link leaves or
    // re-enters a notified state, so leftovers from an earlier round never carry over.
    const sig = `${this.state.getLink(task.id)?.gen || 0}|${notifyKey(task) || 'ask'}`;
    const responses = this.state.getPartial(task.id, sig);
    const empty = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    const touched: number[] = [];
    // "#1 see issue #42" — a #n beyond the question count is text, not a question number.
    const answers = cmd.answers.length > 1 && cmd.answers.some(a => !a.field || a.field > fields.length)
      ? (() => {
          const out: Array<{ field?: number; text: string }> = [];
          for (const a of cmd.answers) {
            if (a.field && a.field <= fields.length) out.push({ ...a });
            else if (out.length) out[out.length - 1].text += ` #${a.field} ${a.text}`;
            else out.push(a);
          }
          return out;
        })()
      : cmd.answers;
    for (const a of answers) {
      const field = a.field
        ? fields[a.field - 1]
        : fields.find(f => f.required && empty(responses[f.id]) && empty(f.value)) || fields.find(f => empty(responses[f.id])) || fields[0];
      if (!field) return reply(`Task ${shortId(task.id)} has no question #${a.field}. It asks:\n${this.questionList(task)}`);
      let value: string | boolean = a.text;
      if (field.type === 'checkbox') value = /^(y|yes|true|1|ok|done|✓)$/i.test(a.text);
      if (field.type === 'select' && field.options?.length && !field.options.includes(a.text)) {
        return reply(`Question ${fields.indexOf(field) + 1} needs one of: ${field.options.join(', ')}`);
      }
      responses[field.id] = value;
      touched.push(fields.indexOf(field) + 1);
    }
    // submitInteraction validates the whole packet, so hold partial answers until
    // every required question is covered, then submit them together.
    const missing = fields.filter(f => f.required && f.type !== 'checkbox' && empty(responses[f.id]) && empty(f.value));
    if (missing.length) {
      this.state.setPartial(task.id, sig, responses);
      return reply(`Saved your answer to question ${touched.join(', ')}. Task ${shortId(task.id)} resumes once these are answered:\n` +
        missing.map(f => `${fields.indexOf(f) + 1}. ${f.label}`).join('\n') + `\nReply: answer ${shortId(task.id)} #n <text>`);
    }
    try {
      this.store.submitInteraction({ taskId: task.id, responses, submittedBy: `${msg.userName || msg.userId} via ${msg.provider}` });
    } catch (e) {
      return reply(`Not submitted: ${(e as Error).message}. Answer each required question with: answer ${shortId(task.id)} #n <text>`);
    }
    this.state.clearPartial(task.id);
    this.state.setLinkKey(task.id, `answered:${Date.now()}`);
    return reply(`Answer recorded. Task ${shortId(task.id)} resumed.`);
  }

  private createdText(task: Task): string {
    return `Created task ${shortId(task.id)}: ${task.title}\nI'll message you here when it finishes or needs input.`;
  }

  private questionList(task: Task): string {
    return (task.interaction?.fields || []).map((f, i) =>
      `${i + 1}. ${f.label}${f.required ? ' (required)' : ''}${f.type === 'select' && f.options ? ` [${f.options.join(' / ')}]` : ''}`).join('\n');
  }

  /** Results (excerpts, outputs) go to 1:1 chats, and to groups only when the operator opted in. */
  private mayShowResults(dest: Destination): boolean {
    return dest.private || !!this.provider(dest.provider).excerptsInGroups;
  }

  /**
   * A finished task's deliverables as attachments: its result as result.md plus
   * the files in its outputs/ dir. Up to MAX_LOOSE_FILES go out as they are;
   * more are zipped into one archive (result.md, outputs/<path>). Capped by
   * count and total size; files that resolve outside outputs/ are skipped.
   */
  taskFiles(task: Task): ChatFile[] {
    const entries: ZipEntry[] = [];
    let total = 0;
    const result = task.result?.trim() || '';
    if (result) {
      const data = Buffer.from(`# ${task.title}\n\n${result}\n`, 'utf-8');
      if (data.length <= MAX_FILES_BYTES) { entries.push({ path: 'result.md', data }); total += data.length; }
    }
    const dir = task.outputs?.length ? this.store.artifactsPath(task.id) : null;
    let root: string | null = null;
    try { root = dir ? fs.realpathSync(path.join(dir, 'outputs')) : null; } catch { root = null; }
    const seen = new Set<string>();
    for (const rel of root ? task.outputs! : []) {
      if (entries.length >= MAX_ZIP_ENTRIES) break;
      try {
        const real = fs.realpathSync(path.resolve(root!, rel));
        if (!real.startsWith(root! + path.sep) || seen.has(real)) continue;
        const st = fs.statSync(real);
        if (!st.isFile() || total + st.size > MAX_FILES_BYTES) continue;
        const data = fs.readFileSync(real);
        if (total + data.length > MAX_FILES_BYTES) continue;   // grew since the stat
        seen.add(real);
        entries.push({ path: `outputs/${path.relative(root!, real).split(path.sep).join('/')}`, data });
        total += data.length;
      } catch { /* removed since the task finished */ }
    }
    if (entries.length > MAX_LOOSE_FILES) {
      return [{ name: `task-${shortId(task.id)}-files.zip`, data: zipFiles(entries) }];
    }
    const names = new Set<string>();
    return entries.map(e => ({ name: uniqueName(path.posix.basename(e.path), names), data: e.data }));
  }

  /** Attachments for a `status <task>` reply: the deliverables of a finished task the requester may see here. */
  statusFiles(msg: Pick<InboundMessage, 'provider' | 'userId' | 'dest'>, ref: string): ChatFile[] {
    if (!this.isAllowed(msg.provider, msg.userId)) return [];
    const task = ref ? this.accessibleTask(msg, ref) : null;
    if (!task || task.status !== 'done' || !this.mayShowResults(msg.dest)) return [];
    return this.taskFiles(task);
  }

  private excerpt(task: Task, dest: Destination): string {
    const n = this.cfg.excerptChars ?? 600;
    if (!n || !task.result) return '';
    if (!this.mayShowResults(dest)) return '';
    const r = task.result.trim();
    return r.length > n ? `${r.slice(0, n).trimEnd()}…` : r;
  }

  statusText(task: Task, dest: Destination): string {
    const parts = [`Task ${shortId(task.id)} — ${statusLabel(task)}`, task.title];
    if (task.status === 'wait-input' && task.interaction?.status !== 'submitted') {
      parts.push(this.questionList(task), `Reply: answer ${shortId(task.id)} <text>`);
    }
    const ex = task.status === 'done' ? this.excerpt(task, dest) : '';
    if (ex) parts.push('', ex);
    if (task.status === 'done' && task.outputs?.length && this.mayShowResults(dest)) {
      parts.push(`Outputs: ${task.outputs.slice(0, 5).join(', ')}${task.outputs.length > 5 ? ` (+${task.outputs.length - 5})` : ''}`);
    }
    return parts.join('\n');
  }

  notificationText(task: Task, key: string, dest: Destination): string {
    if (key.startsWith('ask:')) {
      return [`❓ Task ${shortId(task.id)} needs your input: ${task.title}`, this.questionList(task),
        (task.interaction?.fields.length || 0) > 1 ? `Reply: answer ${shortId(task.id)} #1 <text> #2 <text>` : `Reply: answer ${shortId(task.id)} <text>`].filter(Boolean).join('\n');
    }
    const id = shortId(task.id);
    const head = key.startsWith('done:') ? `✅ Task ${id} done`
      : key.startsWith('concerns:') ? `⚠️ Task ${id} done with concerns`
      : key.startsWith('failed:') ? `❌ Task ${id} ${statusLabel(task)}`
      : `⛔ Task ${id} rejected`;
    const a = taskAttention(task);
    // The "why" (unproven delivery stages, the BLOCKED reason) is not result text, so groups see it too.
    const why = a.state === 'concerns' || (a.state === 'failed' && a.reason.kind === 'failed' && a.reason.why === 'blocked')
      ? attentionLine(a.reason) : '';
    const ex = this.excerpt(task, dest);
    const outs = task.outputs?.length && this.mayShowResults(dest)
      ? `Outputs: ${task.outputs.slice(0, 5).join(', ')}` : '';
    return [`${head}: ${task.title}`, why, ex, outs].filter(Boolean).join('\n');
  }

  /** Compare each linked task with what was last notified; enqueue what's owed. Returns #enqueued. */
  reconcile(): number {
    let n = 0;
    for (const link of this.state.links()) {
      const task = this.store.getTask(link.taskId);
      if (!task) { this.state.removeLink(link.taskId); continue; }
      const key = notifyKey(task);
      if (!key) {
        // Leaving a notified state (answered on the dashboard, re-run…) re-arms the
        // link, so the same question asked again later is announced again, and drops
        // any half-collected chat answers for the finished round.
        if (link.lastKey && !link.lastKey.startsWith('idle')) { this.state.setLinkKey(task.id, 'idle'); this.state.clearPartial(task.id); }
        continue;
      }
      if (key === link.lastKey) continue;
      // Already announced this completion under its old label: re-label, don't re-post.
      if (sameFinish(key, link.lastKey)) { this.state.setLinkKey(task.id, key); continue; }
      // Persist the outbox row before advancing lastKey: a crash in between re-enqueues,
      // and enqueue() drops the duplicate by key.
      if (this.state.enqueue(link.dest, this.notificationText(task, key, link.dest), `${task.id}|${link.gen || 0}|${key}`)) n++;
      this.state.setLinkKey(task.id, key);
    }
    return n;
  }

  /** Attempt every due outbox item once. */
  async deliver(now = Date.now()): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (const item of this.state.due(now)) {
        const adapter = this.adapters.get(item.dest.provider);
        if (!adapter) continue;                       // provider off: keep it queued
        if (this.state.isSuspended(item.dest)) {
          this.state.updateOutbox(item.id, { status: 'dead', lastError: 'destination suspended (bot removed or blocked)' });
          continue;
        }
        const attempts = item.attempts + 1;
        try {
          await adapter.send(item.dest, item.text, item, this.sendContext(item, adapter));
          this.state.updateOutbox(item.id, { status: 'sent', attempts, sentAt: Date.now(), lastError: undefined });
        } catch (e) {
          const se = e instanceof SendError ? e : new SendError((e as Error)?.message || String(e), { retryable: true });
          if (se.opts.gone) this.state.suspend(item.dest, se.message);
          if (!se.opts.retryable || se.opts.gone || attempts >= MAX_ATTEMPTS) {
            this.state.updateOutbox(item.id, { status: 'dead', attempts, lastError: redact(se.message) });
            console.warn(`chat: ${item.dest.provider} delivery ${item.id} dead after ${attempts} attempt(s): ${redact(se.message)}`);
          } else {
            const backoff = se.opts.retryAfterMs ?? Math.min(300_000, 1000 * 2 ** attempts) + Math.floor(Math.random() * 500);
            this.state.updateOutbox(item.id, { attempts, nextAt: Date.now() + backoff, lastError: redact(se.message) });
          }
        }
      }
    } finally { this.delivering = false; }
  }

  /** Outbox key is `<taskId>|<gen>|<state key>` (see reconcile). */
  private sendContext(item: OutboxItem, adapter: ChatAdapter): SendContext {
    const [taskId, , ...rest] = item.key.split('|');
    const stateKey = rest.join('|');
    const link = this.state.getLink(taskId);
    const ctx: SendContext = {};
    if (link?.provider === item.dest.provider) ctx.userId = link.principal.slice(link.provider.length + 1);
    if (adapter.acceptsFiles && stateKey.startsWith('done:') && this.mayShowResults(item.dest)) {
      const task = this.store.getTask(taskId);
      if (task?.status === 'done') ctx.files = this.taskFiles(task);
    }
    return ctx;
  }

  /** Re-queue a dead outbox item (operator retry). */
  retry(id: string): boolean {
    const o = this.state.outbox().find(x => x.id === id);
    if (!o || o.status !== 'dead') return false;
    this.state.unsuspend(o.dest);
    this.state.updateOutbox(id, { status: 'pending', attempts: 0, nextAt: Date.now() });
    return true;
  }

  start(eventBus?: EventBus): void {
    const tick = () => { try { this.reconcile(); } catch (e) { console.error('chat: reconcile failed:', e); } void this.deliver(); };
    const reconcileMs = Math.max(2000, this.cfg.reconcileMs ?? 15000);
    this.timers.push(setInterval(tick, reconcileMs));
    this.timers.push(setInterval(() => void this.deliver(), DELIVER_TICK_MS));
    this.timers.push(setInterval(() => this.state.prune(), 3600_000));
    for (const t of this.timers) t.unref?.();
    // Events are only wakeups — reconcile reads the task file, so a missed event costs latency, not a message.
    // taskUpdated brings wait-input parks (questions) without waiting for the timer.
    let wake: NodeJS.Timeout | null = null;
    const soon = () => { if (wake) return; wake = setTimeout(() => { wake = null; tick(); }, 250); wake.unref?.(); };
    eventBus?.on('taskCompleted', soon);
    eventBus?.on('taskUpdated', soon);
    tick();
    for (const a of this.adapters.values()) {
      Promise.resolve(a.start?.()).catch(e => console.error(`chat: ${a.id} start failed:`, (e as Error).message));
    }
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const a of this.adapters.values()) a.stop?.();
  }
}

/** `name`, or `name (2)`, `name (3)`… — the first not yet in `taken` (which it joins). */
function uniqueName(name: string, taken: Set<string>): string {
  const ext = path.posix.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let out = name;
  for (let i = 2; taken.has(out); i++) out = `${stem} (${i})${ext}`;
  taken.add(out);
  return out;
}

/** Strip anything that looks like a credential before it reaches logs/state. */
export function redact(s: string): string {
  return String(s)
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>')
    .replace(/(Bearer|Bot)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1 <redacted>')
    .slice(0, 500);
}
