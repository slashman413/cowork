/**
 * Workspaces & Continuous Working Sessions (`core/workspaces.ts`).
 *
 * Layered on top of Cowork's Task Store and Dispatcher, modeled on dsh-web's
 * workspace + continuous session UX:
 *   - A Workspace is a durable container with a stable UUID, display name/title,
 *     optional canonical host directory path, default agent/thinking, automatic
 *     pstack skill settings, and an ordered list of sessions.
 *   - A WorkspaceSession is a continuously working, resumable, multi-turn thread
 *     inside a workspace. Each user message creates a linked workspace-scoped
 *     Task with carried-over transcript context and automatically resolved
 *     vendored pstack skills (`vendor/pstack/skills/<name>/SKILL.md`).
 *   - Tasks can be created directly inside a workspace or spawned by a session;
 *     every query (`GET /api/workspaces/:id/tasks`, `GET /api/inbox?workspaceId=…`,
 *     `GET /api/sessions?workspaceId=…`) scopes cleanly by `workspaceId`.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import type {
  SessionStatus,
  SessionDelivery,
  SessionTurn,
  Task,
  TaskRemovalReason,
  Workspace,
  WorkspaceSession,
} from '../types.js';
import type { EventBus } from './events.js';
import { isFailedTask, type Store } from './store.js';
import {
  listVendoredPstackSkills,
  resolveWorkspaceSessionPstackSkills,
  type ResolvedPstackSkill,
} from './pstack-gates.js';
import { deliveryContext, parseDeliveryPolicy, parseSessionDelivery, resolveDeliveryPolicy } from './delivery.js';
import { attentionView, rollupAttention, type AttentionState, type AttentionView, type SeenCheck } from './attention.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_COWORK_REPO_ROOT = path.resolve(__dirname, '../../..');

export interface WorkspaceWithStats extends Workspace {
  sessionCount: number;
  activeSessionCount: number;
  taskCount: number;
  openTaskCount: number;
  sessions: Array<{
    id: string;
    title: string;
    status: SessionStatus;
    pinned?: boolean;
    archived?: boolean;
    turnCount: number;
    activeTaskId?: string | null;
    agent?: string;
    pstackSkills: string[];
    updatedAt: string;
    /** Auto-delete time (see WorkspaceSessionView.expiresAt); null = never. */
    expiresAt: string | null;
    /** Read-model only (computed on read from the last turn's task + seen marks). */
    attention: SessionAttentionSummary;
  }>;
  /** Most urgent attention state across the listed, non-archived sessions. */
  attention: AttentionState;
  /** Sessions whose latest result has not been seen yet. */
  unseenCount: number;
}

/** The compact attention a session row carries in workspace listings. */
export interface SessionAttentionSummary {
  state: AttentionState;
  line: string;
  unseen: boolean;
  /** For "mark as read / unread" from the tree (POST /api/attention/seen|unseen). */
  notable: boolean;
  subject?: string;
  revision: string;
}

/** GET /api/sessions/:id — a session with attention on it and on every turn (never persisted). */
export type WorkspaceSessionView = WorkspaceSession & {
  /** When the session auto-deletes if nothing happens (inbox.sessionExpiryDays);
   *  null when pinned, busy, or expiry is off. Read-model only. */
  expiresAt: string | null;
  attention: AttentionView;
  turns: Array<SessionTurn & { attention: AttentionView }>;
};

export interface CreateWorkspaceInput {
  name?: string;
  title?: string;
  path?: string;
  description?: string;
  defaultAgent?: string;
  defaultThinking?: string;
  pstackAutoSkills?: boolean;
  pinnedSkills?: string[];
  /** Standing delivery policy (see core/delivery.ts). */
  delivery?: unknown;
}

export interface UpdateWorkspaceInput {
  name?: string;
  title?: string;
  path?: string | null;
  description?: string | null;
  defaultAgent?: string | null;
  defaultThinking?: string | null;
  pstackAutoSkills?: boolean;
  pinnedSkills?: string[];
  /** A policy object sets it; null clears it. */
  delivery?: unknown;
  archived?: boolean;
}

export interface CreateSessionInput {
  title?: string;
  agent?: string;
  thinking?: string;
  autoPstackSkills?: boolean;
  pinnedSkills?: string[];
  /** Session override: a policy, or 'off'. Absent inherits the workspace's. */
  delivery?: unknown;
  /** Optional initial prompt: immediately starts Turn 1 in the session. */
  prompt?: string;
  inputs?: Array<{ token?: string; name?: string }>;
  priority?: Task['priority'];
}

export interface SendSessionMessageInput {
  prompt: string;
  agent?: string;
  thinking?: string;
  inputs?: Array<{ token?: string; name?: string }>;
  skills?: string[];
  priority?: Task['priority'];
  isResume?: boolean;
  /** v2 (V2-UI R8): true = no pin; the session's last agent becomes a soft preference
   *  (context.continuedFromAgent) and `prefer` adds {local, family, avoid[]}. */
  auto?: boolean;
  continuedFromAgent?: string;
  prefer?: { local?: boolean; family?: string; avoid?: string[] };
}

const VALID_ID = /^[a-zA-Z0-9_-]{1,128}$/;

function safeId(id: string): string {
  const s = String(id || '').trim();
  if (!s || !VALID_ID.test(s)) throw new Error(`Invalid id: ${id}`);
  return s;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function normalizeWorkspacePath(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return fs.realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

function sanitizeSkillList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clean = [...new Set(
    raw
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(v => /^[a-z0-9][a-z0-9-]*$/.test(v))
  )];
  return clean;
}

function deriveSessionTitleFromPrompt(prompt: string): string {
  const firstLine = String(prompt || '').trim().split(/\r?\n/)[0] || '';
  const cleaned = firstLine.replace(/^[#>*\-\s]+/, '').trim();
  if (!cleaned) return 'New session';
  return cleaned.length > 64 ? `${cleaned.slice(0, 61).trimEnd()}…` : cleaned;
}

function taskStatusToTurnStatus(task: Task): SessionTurn['status'] {
  if (isFailedTask(task)) return 'failed';
  switch (task.status) {
    case 'done': return 'done';
    case 'in-progress':
    case 'claimed': return 'running';
    case 'wait-input': return 'wait-input';
    case 'paused': return 'paused';
    case 'rejected': return 'failed';
    case 'pending':
    case 'scheduled':
    default:
      return 'pending';
  }
}

function deriveSessionStatus(session: WorkspaceSession): SessionStatus {
  if (session.archived) return 'archived';
  const last = session.turns[session.turns.length - 1];
  if (!last) return 'idle';
  switch (last.status) {
    case 'pending':
    case 'running':
      return 'working';
    case 'wait-input':
      return 'wait-input';
    case 'paused':
      return 'paused';
    case 'failed':
      return 'error';
    case 'done':
    default:
      return 'idle';
  }
}

const OPEN_TASK_STATUSES = new Set(['pending', 'claimed', 'in-progress', 'wait-input', 'scheduled', 'paused']);
/** Default for inbox.sessionExpiryDays (0 disables the session auto-purge). */
export const DEFAULT_SESSION_EXPIRY_DAYS = 7;
const OPEN_TURN_STATUSES = new Set<SessionTurn['status']>(['pending', 'running', 'wait-input', 'paused']);
/** Project/session links stamped on a task's context by sendMessage / createWorkspaceTask. */
const DETACH_CONTEXT_KEYS = ['workspaceId', 'workspaceName', 'workspacePath', 'sessionId', 'sessionTitle', 'sessionTurnId', 'sessionTurnIndex'];
/** Session-only subset of DETACH_CONTEXT_KEYS: cleared when a session is deleted but its tasks are kept in the project. */
const SESSION_CONTEXT_KEYS = ['sessionId', 'sessionTitle', 'sessionTurnId', 'sessionTurnIndex'];
const DELETED_TASK_NOTE = '_The task for this turn was deleted before it finished. Send a new message to continue the session._';

/** A turn whose task is gone keeps its recorded outcome; nothing about it is new. */
function turnOnlyAttention(turn: SessionTurn): AttentionView {
  const state: AttentionState = turn.status === 'failed' ? 'failed'
    : turn.status === 'done' ? 'done'
    : turn.status === 'running' ? 'working'
    : turn.status === 'wait-input' ? 'needs-you'
    : turn.status === 'paused' ? 'paused'
    : 'queued';
  return { state, reason: { kind: 'none' }, line: '', revision: `turn:${turn.status}`, notable: false, unseen: false };
}

export class Workspaces {
  private readonly dir: string;
  private readonly sessionsDir: string;
  private readonly store: Store;
  private readonly eventBus: EventBus;
  private readonly repoRoot: string;
  /** Read-only view of AttentionLedger (set by index.ts); absent → nothing reads as unseen. */
  private seen?: SeenCheck;
  private maxAutoAnswers?: () => number | undefined;

  constructor(
    workspacesDir: string,
    store: Store,
    eventBus: EventBus,
    opts?: { repoRoot?: string },
  ) {
    this.dir = path.resolve(workspacesDir);
    this.sessionsDir = path.join(this.dir, 'sessions');
    this.store = store;
    this.eventBus = eventBus;
    this.repoRoot = opts?.repoRoot || this.detectRepoRoot();
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    // A bulk purge must not take a task out from under a session that still exists
    // (the 6782c84e incident): the session owns its tasks until it is deleted or expires.
    this.store.addPurgeGuard?.(() => {
      const sessionIds = new Set<string>();
      const turnTaskIds = new Set<string>();
      for (const s of this.readAllSessionsRaw()) {
        sessionIds.add(s.id);
        for (const t of s.turns || []) if (t.taskId) turnTaskIds.add(t.taskId);
      }
      return (task: Task) => {
        const sid = task.sessionId || task.context?.sessionId;
        return turnTaskIds.has(task.id) || (typeof sid === 'string' && sessionIds.has(sid)) ? 'session' : null;
      };
    });
  }

  private detectRepoRoot(): string {
    const cfgArt = this.store.getConfig?.()?.paths?.artifacts;
    if (cfgArt) {
      const candidate = path.resolve(cfgArt, '..');
      if (fs.existsSync(path.join(candidate, 'vendor', 'pstack', 'skills'))) {
        return candidate;
      }
    }
    return DEFAULT_COWORK_REPO_ROOT;
  }

  public getRepoRoot(): string {
    return this.repoRoot;
  }

  /** Wire the seen marks in (AttentionLedger stays their only owner; this only reads),
   *  plus the auto-answer cap so "auto-answer gave up" reads the same as in /api/attention. */
  public setSeenCheck(check: SeenCheck, opts: { maxAutoAnswers?: () => number | undefined } = {}): void {
    this.seen = check;
    this.maxAutoAnswers = opts.maxAutoAnswers;
  }

  /** Ids of archived sessions (AttentionService leaves their results out of Needs-you). */
  public archivedSessionIds(): Set<string> {
    return new Set(this.readAllSessionsRaw().filter(s => s.archived).map(s => s.id));
  }

  // ── Attention read-model (core/attention.ts; computed on read, never persisted) ──

  private lookupTask = (id: string) => this.store.getTask(id);

  public turnAttention(turn: SessionTurn): AttentionView {
    const task = turn.taskId ? this.store.getTask(turn.taskId) : null;
    return task ? attentionView(task, this.lookupTask, this.seen, { maxAutoAnswers: this.maxAutoAnswers?.() }) : turnOnlyAttention(turn);
  }

  /** A session reads as its LAST turn: earlier turns' results are superseded by the conversation. */
  public sessionAttention(session: WorkspaceSession): AttentionView {
    const last = session.turns[session.turns.length - 1];
    if (session.archived || !last) {
      return { state: 'done', reason: { kind: 'none' }, line: '', revision: 'session:idle', notable: false, unseen: false };
    }
    return this.turnAttention(last);
  }

  /** A session with attention on it and every turn — for API responses only. */
  public sessionView(session: WorkspaceSession): WorkspaceSessionView {
    const turns = session.turns.map(t => ({ ...t, attention: this.turnAttention(t) }));
    const last = turns[turns.length - 1];
    return { ...session, turns, expiresAt: this.sessionExpiresAt(session), attention: session.archived || !last ? this.sessionAttention(session) : last.attention };
  }

  /** The time this session auto-deletes if left alone, or null (pinned, open turn, expiry off). */
  public sessionExpiresAt(session: WorkspaceSession): string | null {
    const days = this.sessionExpiryDays();
    if (!days || session.pinned || session.status === 'working'
      || (session.turns || []).some(t => OPEN_TURN_STATUSES.has(t.status))) return null;
    return new Date(this.sessionLastActivity(session) + days * 86400000).toISOString();
  }

  /** One row of a workspace listing (shared by listWorkspaces and getWorkspaceDetail). */
  private sessionSummary(s: WorkspaceSession): WorkspaceWithStats['sessions'][number] {
    const last = s.turns[s.turns.length - 1];
    const a = this.sessionAttention(s);
    return {
      id: s.id,
      title: s.title,
      status: s.status,
      pinned: s.pinned,
      archived: s.archived,
      turnCount: s.turns.length,
      activeTaskId: s.activeTaskId,
      agent: s.agent,
      pstackSkills: last?.pstackSkills || [],
      updatedAt: s.updatedAt,
      expiresAt: this.sessionExpiresAt(s),
      attention: { state: a.state, line: a.line, unseen: a.unseen, notable: a.notable, revision: a.revision, ...(a.subject ? { subject: a.subject } : {}) },
    };
  }

  private sessionRollup(rows: WorkspaceWithStats['sessions']): { attention: AttentionState; unseenCount: number } {
    const live = rows.filter(r => !r.archived);
    return { attention: rollupAttention(live.map(r => r.attention.state)), unseenCount: live.filter(r => r.attention.unseen).length };
  }

  private workspaceFile(id: string): string {
    return path.join(this.dir, `${safeId(id)}.json`);
  }

  private sessionFile(id: string): string {
    return path.join(this.sessionsDir, `${safeId(id)}.json`);
  }

  private saveWorkspace(ws: Workspace): void {
    atomicWriteJson(this.workspaceFile(ws.id), ws);
  }

  private saveSession(session: WorkspaceSession): void {
    atomicWriteJson(this.sessionFile(session.id), session);
  }

  /** Hook into EventBus so task lifecycle transitions keep sessions continuously synced. */
  public attachToEventBus(): void {
    const onTaskEvent = (evt: any) => {
      const task: Task | undefined = evt?.payload?.task;
      const taskId: string | undefined = task?.id || evt?.payload?.taskId;
      if (!taskId) return;
      const sessionId = task?.sessionId || task?.context?.sessionId;
      if (typeof sessionId === 'string' && sessionId) {
        this.syncSessionById(sessionId);
        return;
      }
      // Deletion events only carry taskId: sync any session referencing this task.
      if (evt?.type === 'taskDeleted') {
        for (const s of this.readAllSessionsRaw()) {
          if (s.activeTaskId === taskId || s.turns.some(t => t.taskId === taskId)) {
            this.syncSessionById(s.id);
          }
        }
      }
    };
    // taskUpdated covers every in-place change (wait-input park, background
    // defer, release, handover, pause/resume, answers), so a session never shows
    // a stale status until some unrelated read happens to reconcile it.
    this.eventBus.on('taskClaimed', onTaskEvent);
    this.eventBus.on('taskUpdated', onTaskEvent);
    this.eventBus.on('taskCompleted', onTaskEvent);
    this.eventBus.on('taskDeleted', onTaskEvent);
  }

  private readAllWorkspacesRaw(): Workspace[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.dir).filter(f => f.endsWith('.json'));
    } catch {
      return [];
    }
    const list: Workspace[] = [];
    for (const f of files) {
      const ws = readJsonFile<Workspace>(path.join(this.dir, f));
      if (ws && typeof ws.id === 'string') {
        // Normalize older or minimal records cleanly
        ws.name = ws.name || ws.title || ws.id;
        ws.title = ws.title || ws.name;
        ws.sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
        if (typeof ws.pstackAutoSkills !== 'boolean') ws.pstackAutoSkills = true;
        list.push(ws);
      }
    }
    list.sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''));
    return list;
  }

  private readAllSessionsRaw(): WorkspaceSession[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.sessionsDir).filter(f => f.endsWith('.json'));
    } catch {
      return [];
    }
    const list: WorkspaceSession[] = [];
    for (const f of files) {
      const s = readJsonFile<WorkspaceSession>(path.join(this.sessionsDir, f));
      if (s && typeof s.id === 'string' && typeof s.workspaceId === 'string') {
        s.turns = Array.isArray(s.turns) ? s.turns : [];
        if (typeof s.autoPstackSkills !== 'boolean') s.autoPstackSkills = true;
        list.push(s);
      }
    }
    return list;
  }

  /** Reconcile a session's turns against the live Task store. Persists if anything changed. */
  public reconcileSession(session: WorkspaceSession): { session: WorkspaceSession; changed: boolean } {
    let changed = false;
    for (const turn of session.turns) {
      if (!turn.taskId) continue;
      const task = this.store.getTask(turn.taskId);
      if (!task) {
        // Say WHY the task is gone (purged vs deleted, and when) so the session
        // shows it instead of a dead "Task xxxx" link and 404ing file chips.
        if (!turn.taskRemoved || turn.taskRemoved.reason === 'unknown') {
          const tomb = this.store.getTaskTombstone(turn.taskId);
          const next: NonNullable<SessionTurn['taskRemoved']> = tomb
            ? { reason: tomb.reason, at: tomb.at }
            : { reason: 'unknown' };
          if (JSON.stringify(next) !== JSON.stringify(turn.taskRemoved)) {
            turn.taskRemoved = next;
            changed = true;
          }
        }
        // The linked task was deleted (manually, or purged). A finished turn keeps its
        // recorded outcome; an open one must close, otherwise the session stays
        // `working` with activeTaskId -> a missing task forever and the Projects UI
        // loops on progress-poll -> refresh (progress reports status "unknown").
        if (OPEN_TURN_STATUSES.has(turn.status)) {
          turn.status = 'failed';
          if (!turn.response) turn.response = DELETED_TASK_NOTE;
          if (!turn.completedAt) turn.completedAt = new Date().toISOString();
          changed = true;
        }
        continue;
      }
      if (turn.taskRemoved) { delete turn.taskRemoved; changed = true; } // restored from a backup
      const nextStatus = taskStatusToTurnStatus(task);
      if (turn.status !== nextStatus) {
        turn.status = nextStatus;
        changed = true;
      }
      const actualAgent = task.context?.ranAgent || task.context?.liveAgent || task.context?.agent;
      if (typeof actualAgent === 'string' && actualAgent && turn.agent !== actualAgent) {
        turn.agent = actualAgent;
        changed = true;
      }
      if (typeof task.result === 'string' && task.result !== turn.response) {
        turn.response = task.result;
        changed = true;
      }
      if (task.completedAt && task.completedAt !== turn.completedAt) {
        turn.completedAt = task.completedAt;
        changed = true;
      }
      if (Array.isArray(task.artifacts) && JSON.stringify(task.artifacts) !== JSON.stringify(turn.artifacts || [])) {
        turn.artifacts = [...task.artifacts];
        changed = true;
      }
      if (Array.isArray(task.outputs) && JSON.stringify(task.outputs) !== JSON.stringify(turn.outputs || [])) {
        turn.outputs = [...task.outputs];
        changed = true;
      }
    }

    const lastTurn = session.turns[session.turns.length - 1];
    const nextStatus = deriveSessionStatus(session);
    if (session.status !== nextStatus) {
      session.status = nextStatus;
      changed = true;
    }

    const nextActiveTaskId = lastTurn && (lastTurn.status === 'pending' || lastTurn.status === 'running' || lastTurn.status === 'wait-input' || lastTurn.status === 'paused')
      ? (lastTurn.taskId || null)
      : null;
    if ((session.activeTaskId || null) !== nextActiveTaskId) {
      session.activeTaskId = nextActiveTaskId;
      changed = true;
    }

    const lastDone = [...session.turns].reverse().find(t => t.status === 'done' && t.taskId);
    const nextLastTaskId = lastDone?.taskId || session.lastTaskId || null;
    if ((session.lastTaskId || null) !== nextLastTaskId) {
      session.lastTaskId = nextLastTaskId;
      changed = true;
    }

    if (changed) {
      session.updatedAt = new Date().toISOString();
      this.saveSession(session);
    }
    return { session, changed };
  }

  private syncSessionById(sessionId: string): WorkspaceSession | null {
    let raw: WorkspaceSession | null = null;
    try { raw = readJsonFile<WorkspaceSession>(this.sessionFile(sessionId)); } catch { return null; }
    if (!raw) return null;
    const { session, changed } = this.reconcileSession(raw);
    if (changed) {
      this.eventBus.emitSessionUpdated(session.workspaceId, session.id);
      this.eventBus.emitWorkspaceUpdated(session.workspaceId);
    }
    return session;
  }

  // ── Workspace CRUD ────────────────────────────────────────────────────────

  public listWorkspaces(opts?: { includeArchived?: boolean }): WorkspaceWithStats[] {
    const allWorkspaces = this.readAllWorkspacesRaw().filter(ws => opts?.includeArchived || !ws.archived);
    const allTasks = this.store.listTasks({});
    const tasksByWs = new Map<string, Task[]>();
    for (const t of allTasks) {
      const wsId = t.workspaceId || (typeof t.context?.workspaceId === 'string' ? t.context.workspaceId : '');
      if (!wsId) continue;
      const arr = tasksByWs.get(wsId) || [];
      arr.push(t);
      tasksByWs.set(wsId, arr);
    }

    return allWorkspaces.map(ws => {
      const sessions = this.listSessions(ws.id, { includeArchived: opts?.includeArchived });
      const wsTasks = tasksByWs.get(ws.id) || [];
      const openTaskCount = wsTasks.filter(t => OPEN_TASK_STATUSES.has(t.status)).length;
      const activeSessionCount = sessions.filter(s => s.status === 'working' || s.status === 'wait-input').length;
      const rows = sessions.map(s => this.sessionSummary(s));
      return {
        ...ws,
        sessionCount: sessions.length,
        activeSessionCount,
        taskCount: wsTasks.length,
        openTaskCount,
        sessions: rows,
        ...this.sessionRollup(rows),
      };
    });
  }

  public getWorkspace(id: string): Workspace | null {
    try {
      const ws = readJsonFile<Workspace>(this.workspaceFile(id));
      if (!ws) return null;
      ws.name = ws.name || ws.title || ws.id;
      ws.title = ws.title || ws.name;
      ws.sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
      if (typeof ws.pstackAutoSkills !== 'boolean') ws.pstackAutoSkills = true;
      return ws;
    } catch {
      return null;
    }
  }

  public getWorkspaceDetail(id: string): (WorkspaceWithStats & { tasks: Task[] }) | null {
    const ws = this.getWorkspace(id);
    if (!ws) return null;
    const sessions = this.listSessions(ws.id);
    const tasks = this.listWorkspaceTasks(ws.id);
    const openTaskCount = tasks.filter(t => OPEN_TASK_STATUSES.has(t.status)).length;
    const activeSessionCount = sessions.filter(s => s.status === 'working' || s.status === 'wait-input').length;
    const rows = sessions.map(s => this.sessionSummary(s));
    return {
      ...ws,
      sessionCount: sessions.length,
      activeSessionCount,
      taskCount: tasks.length,
      openTaskCount,
      sessions: rows,
      ...this.sessionRollup(rows),
      tasks,
    };
  }

  public createWorkspace(input: CreateWorkspaceInput): Workspace {
    const normPath = normalizeWorkspacePath(input.path);
    const rawName = (typeof input.name === 'string' && input.name.trim())
      || (typeof input.title === 'string' && input.title.trim())
      || (normPath ? (path.basename(normPath) || normPath) : '');
    if (!rawName) {
      throw new Error('Project name (or title/path) is required');
    }
    const name = rawName.slice(0, 120);
    const now = new Date().toISOString();
    const ws: Workspace = {
      id: uuidv4(),
      name,
      title: name,
      ...(normPath ? { path: normPath } : {}),
      ...(typeof input.description === 'string' && input.description.trim() ? { description: input.description.trim().slice(0, 2000) } : {}),
      ...(typeof input.defaultAgent === 'string' && input.defaultAgent.trim() ? { defaultAgent: input.defaultAgent.trim() } : {}),
      ...(typeof input.defaultThinking === 'string' && input.defaultThinking.trim() ? { defaultThinking: input.defaultThinking.trim() } : {}),
      pstackAutoSkills: input.pstackAutoSkills !== false,
      ...(sanitizeSkillList(input.pinnedSkills)?.length ? { pinnedSkills: sanitizeSkillList(input.pinnedSkills) } : {}),
      ...(input.delivery !== undefined && input.delivery !== null ? { delivery: parseDeliveryPolicy(input.delivery) } : {}),
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    };
    this.saveWorkspace(ws);
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return ws;
  }

  public updateWorkspace(id: string, patch: UpdateWorkspaceInput): Workspace | null {
    const ws = this.getWorkspace(id);
    if (!ws) return null;
    const nextName = (typeof patch.name === 'string' && patch.name.trim())
      || (typeof patch.title === 'string' && patch.title.trim());
    if (nextName) {
      ws.name = nextName.slice(0, 120);
      ws.title = ws.name;
    }
    if (patch.path !== undefined) {
      const p = normalizeWorkspacePath(patch.path);
      if (p) ws.path = p;
      else delete ws.path;
    }
    if (patch.description !== undefined) {
      if (typeof patch.description === 'string' && patch.description.trim()) {
        ws.description = patch.description.trim().slice(0, 2000);
      } else {
        delete ws.description;
      }
    }
    if (patch.defaultAgent !== undefined) {
      if (typeof patch.defaultAgent === 'string' && patch.defaultAgent.trim()) ws.defaultAgent = patch.defaultAgent.trim();
      else delete ws.defaultAgent;
    }
    if (patch.defaultThinking !== undefined) {
      if (typeof patch.defaultThinking === 'string' && patch.defaultThinking.trim()) ws.defaultThinking = patch.defaultThinking.trim();
      else delete ws.defaultThinking;
    }
    if (typeof patch.pstackAutoSkills === 'boolean') {
      ws.pstackAutoSkills = patch.pstackAutoSkills;
    }
    if (patch.pinnedSkills !== undefined) {
      const skills = sanitizeSkillList(patch.pinnedSkills);
      if (skills && skills.length) ws.pinnedSkills = skills;
      else delete ws.pinnedSkills;
    }
    if (patch.delivery !== undefined) {
      if (patch.delivery === null) delete ws.delivery;
      else ws.delivery = parseDeliveryPolicy(patch.delivery);
    }
    if (typeof patch.archived === 'boolean') {
      ws.archived = patch.archived;
    }
    ws.updatedAt = new Date().toISOString();
    this.saveWorkspace(ws);
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return ws;
  }

  /**
   * Delete a project (workspace) and its sessions.
   *
   * `deleteTasks` (default **true**) also deletes every task that belongs to the
   * project — tasks scoped by workspaceId plus any task a session turn points at —
   * through Store.deleteTask, so artifacts/inputs are removed and `taskDeleted`
   * fires (the dispatcher kills a still-running agent). With `deleteTasks: false`
   * the tasks are kept and fully detached: every project/session link the session
   * runner stamped on them is cleared, so nothing points at the deleted project.
   */
  public deleteWorkspace(
    id: string,
    opts?: { deleteTasks?: boolean },
  ): { deleted: boolean; deletedSessions: number; detachedTasks: number; deletedTasks: number } {
    const deleteTasks = opts?.deleteTasks !== false;
    const ws = this.getWorkspace(id);
    if (!ws) return { deleted: false, deletedSessions: 0, detachedTasks: 0, deletedTasks: 0 };

    // Sessions go first so taskDeleted events below find no session to re-sync.
    const turnTaskIds = new Set<string>();
    let deletedSessions = 0;
    for (const s of this.readAllSessionsRaw()) {
      if (s.workspaceId === ws.id) {
        for (const t of s.turns) if (t.taskId) turnTaskIds.add(t.taskId);
        try { fs.rmSync(this.sessionFile(s.id), { force: true }); deletedSessions++; } catch { /* ignore */ }
      }
    }

    const ownedIds = new Set<string>(this.listWorkspaceTasks(ws.id).map(t => t.id));
    if (deleteTasks) {
      // Turn tasks are the project's too (even one whose workspace link was lost).
      for (const tid of turnTaskIds) ownedIds.add(tid);
    }

    let detachedTasks = 0;
    let deletedTasks = 0;
    for (const taskId of ownedIds) {
      if (deleteTasks) {
        if (this.store.deleteTask(taskId).deleted) deletedTasks++;
        continue;
      }
      const t = this.store.getTask(taskId);
      if (!t) continue;
      delete t.workspaceId;
      delete t.sessionId;
      if (t.context) {
        for (const k of DETACH_CONTEXT_KEYS) delete t.context[k];
      }
      this.store.saveTask(t);
      detachedTasks++;
    }

    try { fs.rmSync(this.workspaceFile(ws.id), { force: true }); } catch { /* ignore */ }
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return { deleted: true, deletedSessions, detachedTasks, deletedTasks };
  }

  // ── Sessions ──────────────────────────────────────────────────────────────

  public listSessions(workspaceId?: string, opts?: { includeArchived?: boolean }): WorkspaceSession[] {
    const all = this.readAllSessionsRaw()
      .filter(s => (!workspaceId || s.workspaceId === workspaceId) && (opts?.includeArchived || !s.archived))
      .map(s => this.reconcileSession(s).session);

    if (workspaceId) {
      const ws = this.getWorkspace(workspaceId);
      const order = new Map((ws?.sessionIds || []).map((sid, idx) => [sid, idx]));
      all.sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        const oa = order.has(a.id) ? order.get(a.id)! : Number.MAX_SAFE_INTEGER;
        const ob = order.has(b.id) ? order.get(b.id)! : Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
        return Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt);
      });
    } else {
      all.sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
    }
    return all;
  }

  public getSession(sessionId: string): WorkspaceSession | null {
    try {
      const raw = readJsonFile<WorkspaceSession>(this.sessionFile(sessionId));
      if (!raw) return null;
      return this.reconcileSession(raw).session;
    } catch {
      return null;
    }
  }

  public createSession(workspaceId: string, input: CreateSessionInput = {}): { session: WorkspaceSession; task?: Task; turn?: SessionTurn } {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`Project ${workspaceId} not found`);

    const now = new Date().toISOString();
    const initialTitle = (typeof input.title === 'string' && input.title.trim())
      ? input.title.trim().slice(0, 120)
      : (typeof input.prompt === 'string' && input.prompt.trim()
        ? deriveSessionTitleFromPrompt(input.prompt)
        : 'New session');

    const session: WorkspaceSession = {
      id: uuidv4(),
      workspaceId: ws.id,
      title: initialTitle,
      status: 'idle',
      agent: (typeof input.agent === 'string' && input.agent.trim()) ? input.agent.trim() : ws.defaultAgent,
      thinking: (typeof input.thinking === 'string' && input.thinking.trim()) ? input.thinking.trim() : ws.defaultThinking,
      autoPstackSkills: input.autoPstackSkills !== undefined ? !!input.autoPstackSkills : ws.pstackAutoSkills !== false,
      ...(sanitizeSkillList(input.pinnedSkills)?.length ? { pinnedSkills: sanitizeSkillList(input.pinnedSkills) } : {}),
      ...(input.delivery !== undefined && input.delivery !== null ? { delivery: parseSessionDelivery(input.delivery) as SessionDelivery } : {}),
      turns: [],
      activeTaskId: null,
      lastTaskId: null,
      createdAt: now,
      updatedAt: now,
    };

    this.saveSession(session);
    ws.sessionIds = [session.id, ...ws.sessionIds.filter(id => id !== session.id)];
    ws.updatedAt = now;
    this.saveWorkspace(ws);
    this.eventBus.emitSessionUpdated(ws.id, session.id);
    this.eventBus.emitWorkspaceUpdated(ws.id);

    if (typeof input.prompt === 'string' && input.prompt.trim()) {
      const sent = this.sendMessage(session.id, {
        prompt: input.prompt,
        agent: input.agent,
        thinking: input.thinking,
        inputs: input.inputs,
        priority: input.priority,
      });
      return { session: sent.session, task: sent.task, turn: sent.turn };
    }

    return { session };
  }

  public updateSession(sessionId: string, patch: {
    title?: string;
    pinned?: boolean;
    archived?: boolean;
    agent?: string | null;
    thinking?: string | null;
    autoPstackSkills?: boolean;
    pinnedSkills?: string[];
    /** A policy or 'off' overrides the workspace; null goes back to inheriting it. */
    delivery?: unknown;
    beforeSessionId?: string | null;
  }): WorkspaceSession | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    if (patch.title !== undefined) {
      // Rename: collapse whitespace/newlines to a single line; reject blank names
      // instead of silently keeping the old one so the UI can surface the error.
      if (typeof patch.title !== 'string') throw new Error('title must be a string');
      const title = patch.title.replace(/\s+/g, ' ').trim();
      if (!title) throw new Error('title cannot be empty');
      session.title = title.slice(0, 120);
    }
    if (typeof patch.pinned === 'boolean') session.pinned = patch.pinned;
    if (typeof patch.archived === 'boolean') {
      session.archived = patch.archived;
      session.status = deriveSessionStatus(session);
    }
    if (patch.agent !== undefined) {
      if (typeof patch.agent === 'string' && patch.agent.trim()) session.agent = patch.agent.trim();
      else delete session.agent;
    }
    if (patch.thinking !== undefined) {
      if (typeof patch.thinking === 'string' && patch.thinking.trim()) session.thinking = patch.thinking.trim();
      else delete session.thinking;
    }
    if (typeof patch.autoPstackSkills === 'boolean') session.autoPstackSkills = patch.autoPstackSkills;
    if (patch.pinnedSkills !== undefined) {
      const skills = sanitizeSkillList(patch.pinnedSkills);
      if (skills && skills.length) session.pinnedSkills = skills;
      else delete session.pinnedSkills;
    }
    if (patch.delivery !== undefined) {
      const d = parseSessionDelivery(patch.delivery);
      if (d === null) delete session.delivery;
      else session.delivery = d;
    }

    if (patch.beforeSessionId !== undefined) {
      const ws = this.getWorkspace(session.workspaceId);
      if (ws) {
        const filtered = ws.sessionIds.filter(id => id !== session.id);
        if (patch.beforeSessionId && filtered.includes(patch.beforeSessionId)) {
          const idx = filtered.indexOf(patch.beforeSessionId);
          filtered.splice(idx, 0, session.id);
        } else {
          filtered.push(session.id);
        }
        ws.sessionIds = filtered;
        ws.updatedAt = new Date().toISOString();
        this.saveWorkspace(ws);
      }
    }

    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    this.eventBus.emitSessionUpdated(session.workspaceId, session.id);
    this.eventBus.emitWorkspaceUpdated(session.workspaceId);
    return session;
  }

  public forkSession(sessionId: string, opts?: { title?: string; upToTurnIndex?: number }): WorkspaceSession | null {
    const src = this.getSession(sessionId);
    if (!src) return null;
    const ws = this.getWorkspace(src.workspaceId);
    if (!ws) return null;

    const now = new Date().toISOString();
    const limit = typeof opts?.upToTurnIndex === 'number' && opts.upToTurnIndex > 0
      ? opts.upToTurnIndex
      : src.turns.length;

    const copiedTurns: SessionTurn[] = src.turns
      .filter(t => t.index <= limit)
      .map((t, idx) => ({
        ...t,
        id: uuidv4(),
        index: idx + 1,
        status: t.status === 'done' ? 'done' : (t.status === 'failed' ? 'failed' : 'done'),
      }));

    const forked: WorkspaceSession = {
      id: uuidv4(),
      workspaceId: ws.id,
      title: (typeof opts?.title === 'string' && opts.title.trim()) ? opts.title.trim().slice(0, 120) : `Fork: ${src.title}`.slice(0, 120),
      status: 'idle',
      agent: src.agent,
      thinking: src.thinking,
      autoPstackSkills: src.autoPstackSkills,
      ...(src.pinnedSkills?.length ? { pinnedSkills: [...src.pinnedSkills] } : {}),
      ...(src.delivery ? { delivery: src.delivery } : {}),
      turns: copiedTurns,
      activeTaskId: null,
      lastTaskId: [...copiedTurns].reverse().find(t => t.taskId)?.taskId || null,
      forkedFromSessionId: src.id,
      createdAt: now,
      updatedAt: now,
    };

    this.saveSession(forked);
    ws.sessionIds = [forked.id, ...ws.sessionIds.filter(id => id !== forked.id)];
    ws.updatedAt = now;
    this.saveWorkspace(ws);
    this.eventBus.emitSessionUpdated(ws.id, forked.id);
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return forked;
  }

  /**
   * Delete a project session.
   *
   * `deleteTasks` (default **true**) also deletes the session's child tasks — every
   * task a turn points at plus any task stamped with this sessionId — through
   * Store.deleteTask, so artifacts/inputs are removed and `taskDeleted` fires (the
   * dispatcher kills a still-running agent). With `deleteTasks: false` the tasks are
   * kept in the project but every session link (sessionId, context.sessionId/
   * sessionTitle/sessionTurnId/sessionTurnIndex) is cleared, so nothing points at
   * the deleted session. The project link (workspaceId) is left intact.
   * A task another session's turn still references (forks share turn tasks) is
   * never deleted; it is only unlinked from this session.
   */
  public deleteSession(
    sessionId: string,
    opts?: {
      deleteTasks?: boolean;
      /** A task this returns true for is unlinked instead of deleted (expiry keeps
       *  unfinished, keep-tagged and live-goal tasks). */
      keepTask?: (task: Task) => boolean;
      /** Tombstone reason for the deleted tasks (default 'deleted'). */
      reason?: TaskRemovalReason;
    },
  ): { deleted: boolean; deletedTasks: number; detachedTasks: number } {
    const deleteTasks = opts?.deleteTasks !== false;
    const session = this.getSession(sessionId);
    if (!session) return { deleted: false, deletedTasks: 0, detachedTasks: 0 };

    const ownedIds = new Set<string>();
    for (const t of session.turns) if (t.taskId) ownedIds.add(t.taskId);
    for (const t of this.store.listTasks({ sessionId: session.id })) ownedIds.add(t.id);
    // Forks copy turns with the SAME taskId, so a task can be shared with another
    // session (the fork, or the source a fork came from). A shared task is never
    // deleted — that would wipe the other session's outputs, or kill its live agent.
    const sharedIds = new Set<string>();
    for (const other of this.readAllSessionsRaw()) {
      if (other.id === session.id) continue;
      for (const t of other.turns || []) if (t.taskId && ownedIds.has(t.taskId)) sharedIds.add(t.taskId);
    }

    const ws = this.getWorkspace(session.workspaceId);
    if (ws) {
      ws.sessionIds = ws.sessionIds.filter(id => id !== session.id);
      ws.updatedAt = new Date().toISOString();
      this.saveWorkspace(ws);
    }

    // Session file goes first so the taskDeleted events below find no session to re-sync.
    try { fs.rmSync(this.sessionFile(session.id), { force: true }); } catch { /* ignore */ }

    let deletedTasks = 0;
    let detachedTasks = 0;
    for (const taskId of ownedIds) {
      if (deleteTasks && !sharedIds.has(taskId)) {
        const cur = opts?.keepTask ? this.store.getTask(taskId) : null;
        if (!cur || !opts?.keepTask?.(cur)) {
          if (this.store.deleteTask(taskId, { reason: opts?.reason || 'deleted' }).deleted) deletedTasks++;
          continue;
        }
      }
      // Kept (option off, or shared with another session): unlink it from this session.
      const t = this.store.getTask(taskId);
      if (!t) continue;
      // Only unlink tasks that still point at this session (a task stamped with
      // another session — e.g. the fork's source — keeps its link).
      if ((t.sessionId || t.context?.sessionId) !== session.id) continue;
      delete t.sessionId;
      if (t.context) {
        for (const k of SESSION_CONTEXT_KEYS) delete t.context[k];
      }
      this.store.saveTask(t);
      detachedTasks++;
    }

    this.eventBus.emitWorkspaceUpdated(session.workspaceId);
    return { deleted: true, deletedTasks, detachedTasks };
  }

  /** When a session was last used: its creation, or the latest turn start/finish.
   *  (`updatedAt` is not used — reconcile bumps it on bookkeeping-only changes.) */
  public sessionLastActivity(session: WorkspaceSession): number {
    let last = Date.parse(session.createdAt || '') || 0;
    for (const t of session.turns || []) {
      for (const v of [t.createdAt, t.completedAt]) {
        const ms = v ? Date.parse(v) : NaN;
        if (Number.isFinite(ms) && ms > last) last = ms;
      }
    }
    return last;
  }

  /** inbox.sessionExpiryDays (default 7; 0 or less disables). */
  public sessionExpiryDays(): number {
    const raw = Number(this.store.getConfig?.()?.inbox?.sessionExpiryDays ?? DEFAULT_SESSION_EXPIRY_DAYS);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  /**
   * Auto-purge project sessions idle for more than inbox.sessionExpiryDays: the
   * session file goes, and its child tasks are deleted with their artifacts
   * (tombstone reason `session-expired`). Never expires a pinned session or one
   * with an open turn (pending/running/wait-input/paused). A child task that is
   * unfinished, tagged keep/important/pinned, or part of a live goal is unlinked
   * from the session instead of deleted; a task shared with a fork is kept too.
   * Pass dryRun to preview.
   */
  public expireInactiveSessions(opts: { dryRun?: boolean; now?: number; days?: number } = {}): {
    disabled: boolean; days: number; dryRun: boolean;
    expired: Array<{ id: string; title: string; workspaceId: string; lastActivityAt: string; turns: number; deletedTasks?: number; detachedTasks?: number; archivedTo?: string }>;
    keptCount: number;
    archive?: { mode: string; dir: string } | null;
  } {
    const days = opts.days ?? this.sessionExpiryDays();
    const dryRun = !!opts.dryRun;
    if (!(days > 0)) return { disabled: true, days: 0, dryRun, expired: [], keptCount: 0 };
    const cutoff = (opts.now ?? Date.now()) - days * 86400000;
    const keepTags = new Set(['keep', 'important', 'pinned']);
    const goalsDir = this.store.getConfig?.()?.paths?.goals;
    const liveGoal = (goalId: unknown) => typeof goalId === 'string' && !!goalsDir && /^[\w-]+$/.test(goalId)
      && fs.existsSync(path.join(goalsDir, `${goalId}.json`));
    const keepTask = (t: Task) => !(t.status === 'done' || t.status === 'rejected')
      || (t.tags || []).some(x => keepTags.has(String(x).toLowerCase()))
      || liveGoal(t.context?.goalId)
      || !!(t as any).recurrence || !!t.context?.recurrence;

    const expired: ReturnType<Workspaces['expireInactiveSessions']>['expired'] = [];
    let keptCount = 0;
    const archive = this.expiryArchivePlan();
    for (const raw of this.readAllSessionsRaw()) {
      const session = this.reconcileSession(raw).session;
      const open = (session.turns || []).some(t => OPEN_TURN_STATUSES.has(t.status)) || session.status === 'working';
      const last = this.sessionLastActivity(session);
      if (session.pinned || open || last >= cutoff) { keptCount++; continue; }
      const row = {
        id: session.id, title: session.title, workspaceId: session.workspaceId,
        lastActivityAt: new Date(last).toISOString(), turns: (session.turns || []).length,
      };
      if (dryRun) { expired.push(row); continue; }
      let archivedTo: string | undefined;
      if (archive) {
        try { archivedTo = this.archiveSession(session, archive.root); }
        catch (e) {
          // No backup, no delete: leave the session for the next sweep.
          console.error(`Workspaces: could not archive session ${session.id}, not expiring it:`, e);
          keptCount++; continue;
        }
      }
      const out = this.deleteSession(session.id, { deleteTasks: true, keepTask, reason: 'session-expired' });
      if (out.deleted) expired.push({ ...row, deletedTasks: out.deletedTasks, detachedTasks: out.detachedTasks, ...(archivedTo ? { archivedTo } : {}) });
    }
    if (!dryRun && expired.length) {
      console.log(`Workspaces: expired ${expired.length} session(s) idle > ${days}d${archive ? ` (archived to ${archive.root})` : ''}: `
        + expired.map(e => `${e.id} "${String(e.title || '').slice(0, 40)}" (${e.deletedTasks} task(s) deleted, ${e.detachedTasks} kept)`).join('; '));
      if (archive) {
        const at = new Date().toISOString();
        try {
          fs.mkdirSync(archive.root, { recursive: true });
          fs.appendFileSync(path.join(archive.root, 'archive-log.jsonl'),
            expired.map(e => JSON.stringify({ at, reason: 'session-expired', days, ...e })).join('\n') + '\n');
        } catch (e) { console.error('Workspaces: could not write archive-log.jsonl:', e); }
        if (archive.mode === 'first-run' && archive.stateFile) {
          try { atomicWriteJson(archive.stateFile, { firstArchivedRunAt: at, archiveDir: archive.root, sessions: expired.map(e => e.id) }); }
          catch (e) { console.error('Workspaces: could not record first expiry run:', e); }
        }
      }
    }
    return { disabled: false, days, dryRun, expired, keptCount, archive: archive ? { mode: archive.mode, dir: archive.root } : null };
  }

  /** Where (and whether) this sweep archives expiring sessions; null = delete outright. */
  private expiryArchivePlan(): { mode: 'first-run' | 'always'; root: string; stateFile?: string } | null {
    const cfg = this.store.getConfig?.();
    const mode = cfg?.inbox?.sessionExpiryArchive ?? 'first-run';
    if (mode === 'off') return null;
    const statusDir = cfg?.paths?.status;
    const root = cfg?.inbox?.sessionExpiryArchiveDir
      || (statusDir ? path.join(path.dirname(path.resolve(statusDir)), '.archive') : path.join(this.dir, '..', '.archive'));
    if (mode === 'always') return { mode, root };
    const stateFile = path.join(statusDir || root, 'session-expiry-state.json');
    if (fs.existsSync(stateFile)) return null; // first archived run already happened
    return { mode: 'first-run', root, stateFile };
  }

  /**
   * Copy a session and everything its deletion would remove to `<root>/<session-id>/`:
   * session.json, tasks/<task-id>.json (full records), artifacts/<task-id>/ and
   * inputs/<task-id>/, plus manifest.json. Throws if any copy fails.
   */
  private archiveSession(session: WorkspaceSession, root: string): string {
    const cfg = this.store.getConfig?.();
    const dir = path.join(root, safeId(session.id));
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    atomicWriteJson(path.join(dir, 'session.json'), session);
    const ids = new Set<string>();
    for (const t of session.turns || []) if (t.taskId) ids.add(t.taskId);
    for (const t of this.store.listTasks({ sessionId: session.id })) ids.add(t.id);
    const tasks: Array<{ id: string; title?: string; status?: string; artifacts: boolean; inputs: boolean }> = [];
    for (const id of ids) {
      const task = this.store.getTask(id);
      if (task) atomicWriteJson(path.join(dir, 'tasks', `${safeId(id)}.json`), task);
      const copy = (base: string | undefined, sub: string) => {
        if (!base) return false;
        const src = path.join(base, path.basename(id));
        if (!fs.existsSync(src)) return false;
        fs.cpSync(src, path.join(dir, sub, path.basename(id)), { recursive: true, verbatimSymlinks: true });
        return true;
      };
      tasks.push({ id, title: task?.title, status: task?.status,
        artifacts: copy(cfg?.paths?.artifacts, 'artifacts'), inputs: copy(cfg?.paths?.inputs, 'inputs') });
    }
    atomicWriteJson(path.join(dir, 'manifest.json'), {
      archivedAt: new Date().toISOString(), reason: 'session-expired',
      session: { id: session.id, title: session.title, workspaceId: session.workspaceId, turns: (session.turns || []).length },
      tasks,
      restore: 'Copy session.json to <paths.projects>/sessions/<id>.json and add the id to the project sessionIds; '
        + 'artifacts/ and inputs/ go back under paths.artifacts / paths.inputs; task records are in tasks/.',
    });
    return dir;
  }

  /**
   * Resolve applicable vendored pstack skills for a workspace session turn.
   */
  public resolvePstackSkillsForTurn(
    ws: Workspace,
    session: WorkspaceSession,
    opts: { prompt: string; title?: string; turnIndex: number; isResume?: boolean; extraSkills?: string[] },
  ): ResolvedPstackSkill[] {
    const autoEnabled = ws.pstackAutoSkills !== false && session.autoPstackSkills !== false;
    const pinnedSkills = [
      ...(ws.pinnedSkills || []),
      ...(session.pinnedSkills || []),
      ...(sanitizeSkillList(opts.extraSkills) || []),
    ];
    return resolveWorkspaceSessionPstackSkills({
      repoRoot: this.repoRoot,
      prompt: opts.prompt,
      title: opts.title,
      turnIndex: opts.turnIndex,
      isResume: opts.isResume,
      workspacePath: ws.path,
      pinnedSkills,
      autoSkills: autoEnabled,
    });
  }

  /**
   * Send a user message into a continuous workspace session.
   * - Automatically resolves & attaches vendored pstack skills.
   * - Carries forward recent session transcript & workspace context.
   * - If the active turn is parked on `wait-input` with interaction fields, answers it in place.
   */
  public sendMessage(sessionId: string, input: SendSessionMessageInput): { session: WorkspaceSession; turn: SessionTurn; task: Task } {
    const stagedInputs = Array.isArray(input.inputs)
      ? input.inputs.filter(i => i && typeof i.token === 'string' && i.token.trim())
      : [];
    // A message may be attachments only (e.g. a pasted screenshot) — give the
    // agent a neutral instruction rather than rejecting it.
    let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt && stagedInputs.length) prompt = 'Please review the attached file(s).';
    if (!prompt) throw new Error('prompt (non-empty string) is required');

    const session = this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const ws = this.getWorkspace(session.workspaceId);
    if (!ws) throw new Error(`Project ${session.workspaceId} not found`);

    // If the active turn is waiting on human input and has an interaction packet,
    // submit the user's message directly so the task immediately resumes.
    if (session.activeTaskId) {
      const activeTask = this.store.getTask(session.activeTaskId);
      if (activeTask && activeTask.status === 'wait-input' && activeTask.interaction?.fields?.length) {
        const responses: Record<string, string> = {};
        for (const field of activeTask.interaction.fields) {
          responses[field.id] = prompt;
        }
        // Attach files to the waiting task BEFORE resuming it so the re-run
        // brief lists them alongside the reply.
        const before = new Set(this.store.listInputs(activeTask.id));
        if (stagedInputs.length) this.store.appendInputs(activeTask.id, stagedInputs);
        const added = this.store.listInputs(activeTask.id).filter(f => !before.has(f));
        const updatedTask = this.store.submitInteraction({
          taskId: activeTask.id,
          responses: added.length
            ? Object.fromEntries(Object.entries(responses).map(([k, v]) => [k, `${v}\n\n[Attached files: ${added.join(', ')} — see the attached-files list in your brief]`]))
            : responses,
          submittedBy: `workspace:${ws.name}`,
        });
        if (updatedTask) {
          const activeTurn = session.turns[session.turns.length - 1];
          if (activeTurn) {
            activeTurn.prompt = `${activeTurn.prompt}\n\n[User reply]: ${prompt}`;
            activeTurn.status = 'pending';
            if (added.length) activeTurn.inputs = [...new Set([...(activeTurn.inputs || []), ...added])];
          }
          session.status = 'working';
          session.updatedAt = new Date().toISOString();
          this.saveSession(session);
          this.eventBus.emitSessionUpdated(ws.id, session.id);
          this.eventBus.emitWorkspaceUpdated(ws.id);
          return { session, turn: activeTurn, task: updatedTask };
        }
      }
    }

    const turnIndex = session.turns.length + 1;
    const isFirstTurn = session.turns.length === 0;
    const delivery = resolveDeliveryPolicy(ws, session);
    if (isFirstTurn && (!session.title || session.title === 'New session')) {
      session.title = deriveSessionTitleFromPrompt(prompt);
    }

    const autoRoute = input.auto === true && !(typeof input.agent === 'string' && input.agent.trim());
    const preferAgent = autoRoute
      ? ((typeof input.continuedFromAgent === 'string' && input.continuedFromAgent.trim()) || '')
      : '';
    const chosenAgent = autoRoute ? undefined : (typeof input.agent === 'string' && input.agent.trim())
      ? input.agent.trim()
      : (session.agent || ws.defaultAgent);
    const chosenThinking = (typeof input.thinking === 'string' && input.thinking.trim())
      ? input.thinking.trim()
      : (session.thinking || ws.defaultThinking);

    if (chosenAgent) session.agent = chosenAgent;
    if (chosenThinking) session.thinking = chosenThinking;

    const resolvedSkills = this.resolvePstackSkillsForTurn(ws, session, {
      prompt,
      title: session.title,
      turnIndex,
      isResume: input.isResume,
      // A delivery turn always carries the verification discipline its first step needs.
      extraSkills: [...(input.skills || []), ...(delivery ? ['principle-prove-it-works'] : [])],
    });
    const pstackSkills = resolvedSkills.map(s => s.name);
    const pstackReasons = Object.fromEntries(resolvedSkills.map(s => [s.name, `${s.source}: ${s.reason}`]));

    // Build continuous session brief carrying workspace context + recent turns
    const transcriptTurns = session.turns.slice(-6);
    const descLines: string[] = [];
    descLines.push(`## Project Session Context`);
    descLines.push(`- Project: ${ws.name} (\`${ws.id}\`)`);
    if (ws.path) descLines.push(`- Project path: \`${ws.path}\``);
    if (ws.description) descLines.push(`- Project brief: ${ws.description}`);
    descLines.push(`- Session: ${session.title} (\`${session.id}\`, turn #${turnIndex})`);
    if (pstackSkills.length) {
      descLines.push(`- Auto-applied pstack skills: ${pstackSkills.map(s => `\`${s}\``).join(', ')}`);
    }
    descLines.push('');

    if (transcriptTurns.length > 0) {
      descLines.push(`## Prior Session History (continue seamlessly from here)`);
      for (const prev of transcriptTurns) {
        const snippetPrompt = prev.prompt.length > 500 ? `${prev.prompt.slice(0, 500)}…` : prev.prompt;
        descLines.push(`### Turn ${prev.index} — User`);
        descLines.push(snippetPrompt);
        if (prev.response) {
          const snippetResp = prev.response.length > 900 ? `${prev.response.slice(0, 900)}…` : prev.response;
          descLines.push(`### Turn ${prev.index} — Assistant (${prev.status})`);
          descLines.push(snippetResp);
        }
        if (prev.inputs?.length && prev.taskId) {
          const dir = this.store.inputsPath(prev.taskId);
          descLines.push(`Files the user attached on that turn: ${prev.inputs.map(f => dir ? `\`${path.join(dir, f)}\`` : f).join(', ')}`);
        }
        if (prev.outputs?.length) {
          descLines.push(`Outputs produced: ${prev.outputs.join(', ')}`);
        }
        descLines.push('');
      }
    }

    descLines.push(`## Current Turn (#${turnIndex}) — User Request`);
    descLines.push(prompt);
    if (stagedInputs.length) {
      descLines.push('');
      descLines.push(`The user attached ${stagedInputs.length} file(s) to this message (e.g. pasted screenshots or documents). Treat them as direct input to this request — open each one (images can be viewed with your file-reading tool). Their absolute paths are listed in the attached-files section of this brief.`);
    }

    const turnId = uuidv4();
    const taskContext: Record<string, any> = {
      workspaceId: ws.id,
      workspaceName: ws.name,
      ...(ws.path ? { workspacePath: ws.path } : {}),
      sessionId: session.id,
      sessionTitle: session.title,
      sessionTurnId: turnId,
      sessionTurnIndex: turnIndex,
      autoPstackSkills: ws.pstackAutoSkills !== false && session.autoPstackSkills !== false,
      pstackSkills,
      pstackSkillReasons: pstackReasons,
      ...(session.lastTaskId ? { continuedFrom: session.lastTaskId } : {}),
      ...(chosenAgent ? { agent: chosenAgent } : {}),
      ...(preferAgent ? { continuedFromAgent: preferAgent } : {}),
      ...(autoRoute && input.prefer && typeof input.prefer === 'object' && !Array.isArray(input.prefer) ? { prefer: input.prefer } : {}),
      ...(chosenThinking ? { thinking: chosenThinking } : {}),
      ...(delivery ? deliveryContext(delivery) : {}),
    };

    const task = this.store.createTask({
      title: `[${ws.name}] ${session.title} (turn ${turnIndex})`,
      description: descLines.join('\n'),
      from: { platform: 'workspace-session', agent: `workspace:${ws.name}` },
      to: chosenAgent ? { agent: chosenAgent } : {},
      priority: input.priority || 'normal',
      workspaceId: ws.id,
      sessionId: session.id,
      context: taskContext,
      tags: ['workspace-session', `ws:${ws.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32)}`],
    }, {
      inputs: stagedInputs.length ? stagedInputs : undefined,
    });
    const attachedNames = Array.isArray(task.context?.inputFiles) ? (task.context!.inputFiles as string[]) : [];

    const now = new Date().toISOString();
    const turn: SessionTurn = {
      id: turnId,
      index: turnIndex,
      prompt,
      taskId: task.id,
      status: 'pending',
      agent: chosenAgent,
      thinking: chosenThinking,
      pstackSkills,
      pstackReasons,
      ...(attachedNames.length ? { inputs: attachedNames } : {}),
      createdAt: now,
    };

    session.turns.push(turn);
    session.activeTaskId = task.id;
    session.status = 'working';
    session.archived = false;
    session.updatedAt = now;
    this.saveSession(session);

    ws.updatedAt = now;
    this.saveWorkspace(ws);
    this.eventBus.emitSessionUpdated(ws.id, session.id);
    this.eventBus.emitWorkspaceUpdated(ws.id);

    return { session, turn, task };
  }

  /**
   * Pause the currently active turn in a session.
   */
  public pauseSession(sessionId: string): { session: WorkspaceSession; pausedTask?: Task } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    let pausedTask: Task | undefined;
    if (session.activeTaskId) {
      const res = this.store.pauseTask(session.activeTaskId, { by: 'workspace-session', reason: 'Paused from project session' });
      if (res?.task) pausedTask = res.task;
    }
    const last = session.turns[session.turns.length - 1];
    if (last && (last.status === 'pending' || last.status === 'running')) {
      last.status = 'paused';
    }
    session.status = 'paused';
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    this.eventBus.emitSessionUpdated(session.workspaceId, session.id);
    this.eventBus.emitWorkspaceUpdated(session.workspaceId);
    return { session, pausedTask };
  }

  /**
   * Resume a paused, failed, wait-input, or idle session continuously.
   */
  public resumeSession(
    sessionId: string,
    opts?: { prompt?: string; agent?: string; thinking?: string },
  ): { session: WorkspaceSession; task?: Task; action: 'resumed-task' | 'reran-turn' | 'continued-turn' } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    const last = session.turns[session.turns.length - 1];
    if (session.activeTaskId && !opts?.prompt) {
      const activeTask = this.store.getTask(session.activeTaskId);
      if (activeTask && activeTask.status === 'paused') {
        const resumed = this.store.resumeTask(activeTask.id, { by: 'workspace-session' });
        if (resumed) {
          if (last) last.status = 'pending';
          session.status = 'working';
          session.updatedAt = new Date().toISOString();
          this.saveSession(session);
          this.eventBus.emitSessionUpdated(session.workspaceId, session.id);
          this.eventBus.emitWorkspaceUpdated(session.workspaceId);
          return { session, task: resumed, action: 'resumed-task' };
        }
      }
    }

    if (last && last.status === 'failed' && last.taskId && !opts?.prompt) {
      const rerun = this.store.rerunTask(last.taskId, opts?.agent);
      if (rerun) {
        last.status = 'pending';
        delete last.response;
        delete last.completedAt;
        session.activeTaskId = rerun.id;
        session.status = 'working';
        session.updatedAt = new Date().toISOString();
        this.saveSession(session);
        this.eventBus.emitSessionUpdated(session.workspaceId, session.id);
        this.eventBus.emitWorkspaceUpdated(session.workspaceId);
        return { session, task: rerun, action: 'reran-turn' };
      }
    }

    const sent = this.sendMessage(session.id, {
      prompt: opts?.prompt?.trim() || 'Resume this project session from where we left off, recall prior progress, and continue.',
      agent: opts?.agent,
      thinking: opts?.thinking,
      isResume: true,
    });
    return { session: sent.session, task: sent.task, action: 'continued-turn' };
  }

  // ── Workspace-Scoped Tasks ────────────────────────────────────────────────

  public listWorkspaceTasks(
    workspaceId: string,
    filters?: { status?: string; platform?: string; agent?: string; tag?: string; sessionId?: string; limit?: number },
  ): Task[] {
    return this.store.listTasks({
      ...filters,
      workspaceId,
    });
  }

  public createWorkspaceTask(
    workspaceId: string,
    params: {
      title: string;
      description: string;
      from?: { platform: string; agent: string };
      to?: { platform?: string; agent?: string };
      priority?: Task['priority'];
      skill?: string;
      context?: Record<string, any>;
      tags?: string[];
      sessionId?: string;
      scheduledAt?: string;
      recurrence?: any;
      interaction?: any;
    },
    opts?: { inputs?: Array<{ token?: string; name?: string }> },
  ): Task {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`Project ${workspaceId} not found`);

    const ctx: Record<string, any> = {
      ...(params.context || {}),
      workspaceId: ws.id,
      workspaceName: ws.name,
      ...(ws.path ? { workspacePath: ws.path } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    };
    if (!ctx.agent && ws.defaultAgent) ctx.agent = ws.defaultAgent;
    if (!ctx.thinking && ws.defaultThinking) ctx.thinking = ws.defaultThinking;
    // Workspace tasks inherit the standing delivery policy; a task may set its own or opt out with 'off'.
    // null / absent inherits, the same as on the workspace and session endpoints.
    const taskDelivery = ctx.delivery === 'off' ? null
      : ctx.delivery !== undefined && ctx.delivery !== null ? parseDeliveryPolicy(ctx.delivery)
      : ws.delivery || null;
    delete ctx.delivery;
    delete ctx.deliveryPrompt;
    if (taskDelivery) Object.assign(ctx, deliveryContext(taskDelivery));

    if (ws.pstackAutoSkills !== false && ctx.autoPstackSkills !== false) {
      const resolved = resolveWorkspaceSessionPstackSkills({
        repoRoot: this.repoRoot,
        title: params.title,
        prompt: params.description,
        workspacePath: ws.path,
        explicitSkill: ctx.skill,
        pinnedSkills: ws.pinnedSkills,
        autoSkills: true,
      });
      if (resolved.length) {
        ctx.autoPstackSkills = true;
        ctx.pstackSkills = resolved.map(s => s.name);
        ctx.pstackSkillReasons = Object.fromEntries(resolved.map(s => [s.name, `${s.source}: ${s.reason}`]));
      }
    }

    const task = this.store.createTask({
      title: params.title,
      description: params.description,
      from: params.from || { platform: 'dashboard', agent: `workspace:${ws.name}` },
      to: params.to || (ctx.agent ? { agent: ctx.agent } : {}),
      priority: params.priority || 'normal',
      skill: params.skill,
      workspaceId: ws.id,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      context: ctx,
      tags: params.tags,
      interaction: params.interaction,
      scheduledAt: params.scheduledAt,
      recurrence: params.recurrence,
    }, opts);

    ws.updatedAt = new Date().toISOString();
    this.saveWorkspace(ws);
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return task;
  }

  public attachTaskToWorkspace(workspaceId: string, taskId: string): Task | null {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`Project ${workspaceId} not found`);
    const task = this.store.getTask(taskId);
    if (!task) return null;
    task.workspaceId = ws.id;
    task.context = {
      ...(task.context || {}),
      workspaceId: ws.id,
      workspaceName: ws.name,
      ...(ws.path ? { workspacePath: ws.path } : {}),
    };
    this.store.saveTask(task, { notify: 'always' });   // emits taskUpdated
    this.eventBus.emitWorkspaceUpdated(ws.id);
    return task;
  }

  public detachTaskFromWorkspace(workspaceId: string, taskId: string): Task | null {
    const task = this.store.getTask(taskId);
    if (!task) return null;
    const currentWs = task.workspaceId || task.context?.workspaceId;
    if (currentWs !== workspaceId) return task;
    delete task.workspaceId;
    if (task.context) {
      delete task.context.workspaceId;
      delete task.context.workspaceName;
      delete task.context.workspacePath;
    }
    this.store.saveTask(task, { notify: 'always' });   // emits taskUpdated
    this.eventBus.emitWorkspaceUpdated(workspaceId);
    return task;
  }

  public availablePstackSkills() {
    return listVendoredPstackSkills(this.repoRoot).map(s => ({
      name: s.name,
      description: s.description,
    }));
  }
}
