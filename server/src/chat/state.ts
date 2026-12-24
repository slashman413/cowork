import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { ChatProviderId } from './config.js';

/**
 * Durable chat-integration state: one JSON file, written atomically
 * (tmp + rename) on every change. The task Store stays the authority for task
 * content and status; this file only remembers what the chat side needs to be
 * replay-safe across restarts:
 *
 *   seen    — inbound event keys already handled (dedupe of provider retries),
 *             with the reply that was sent so a retry gets the same answer.
 *   links   — task id → who asked for it and where to notify, plus the last
 *             notified state so a restart never skips a transition. Delivery is
 *             at-least-once: a crash after the provider accepted a send but before
 *             it was recorded re-sends it (LINE's retry key and Discord's nonce
 *             absorb that; Teams and Telegram may show it twice).
 *   outbox  — proactive messages not yet accepted by the provider, with a
 *             stable retry key and backoff.
 *   cursors — per-provider checkpoints (Telegram getUpdates offset).
 *
 * The server is a single process, so a synchronous write per mutation is the
 * whole concurrency story.
 */

/** Where a notification goes. Provider-specific fields are opaque to the core. */
export interface Destination {
  provider: ChatProviderId;
  /** Stable id of the conversation (chat id, channel id, LINE to, Teams conv id). */
  id: string;
  /** 1:1 conversation (excerpts allowed). */
  private: boolean;
  /** Provider extras needed to send (Teams serviceUrl/tenant, Telegram thread …). */
  extra?: Record<string, string | number | undefined>;
}

export interface TaskLink {
  taskId: string;
  provider: ChatProviderId;
  /** `<provider>:<user id>` of the requester. */
  principal: string;
  dest: Destination;
  createdAt: string;
  /** Last state a notification was enqueued for (see notifyKey in service.ts). */
  lastKey?: string;
  /** Bumped on every lastKey change; part of the outbox key so a repeated
   *  state (the same question asked again) is a new message, while a crash
   *  between enqueue and setLinkKey still dedupes. */
  gen?: number;
}

export interface OutboxItem {
  id: string;
  dest: Destination;
  text: string;
  /** Dedupe key: `<taskId>|<state key>`. */
  key: string;
  /** Stable idempotency key reused on every attempt (LINE X-Line-Retry-Key, Discord nonce). */
  retryKey: string;
  status: 'pending' | 'sent' | 'dead';
  attempts: number;
  nextAt: number;
  createdAt: number;
  sentAt?: number;
  lastError?: string;
}

export interface SeenEntry { at: number; reply?: string; taskId?: string; pending?: boolean }

interface StateData {
  version: 1;
  seen: Record<string, SeenEntry>;
  links: Record<string, TaskLink>;
  outbox: OutboxItem[];
  cursors: Record<string, string | number>;
  suspended: Record<string, { at: number; reason: string }>;
  /** Answers collected from chat for a multi-question packet, held until every
   *  required question is covered (submitInteraction validates the whole packet). */
  partials: Record<string, { sig: string; values: Record<string, string | boolean>; at: number }>;
}

const SEEN_TTL_MS = 3 * 24 * 3600_000;      // > every provider's redelivery window
const LINK_TTL_MS = 30 * 24 * 3600_000;
const SENT_TTL_MS = 24 * 3600_000;
const DEAD_TTL_MS = 7 * 24 * 3600_000;

export function destKey(d: Pick<Destination, 'provider' | 'id'>): string { return `${d.provider}:${d.id}`; }

export class ChatState {
  private data: StateData;

  constructor(private file: string) {
    this.data = { version: 1, seen: {}, links: {}, outbox: [], cursors: {}, suspended: {}, partials: {} };
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
        this.data = { ...this.data, ...parsed };
      }
    } catch (e) {
      // Keep the unreadable file for inspection instead of silently overwriting it.
      const bak = `${file}.corrupt-${Date.now()}`;
      try { fs.renameSync(file, bak); } catch { /* ignore */ }
      console.error(`chat: state file unreadable, moved to ${bak}:`, (e as Error).message);
    }
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // ── inbound dedupe ──────────────────────────────────────────────────────
  getSeen(key: string): SeenEntry | undefined { return this.data.seen[key]; }
  markSeen(key: string, entry: Omit<SeenEntry, 'at'>): void {
    this.data.seen[key] = { at: this.data.seen[key]?.at || Date.now(), ...entry };
    this.save();
  }

  // ── task links ──────────────────────────────────────────────────────────
  addLink(link: TaskLink): void { this.data.links[link.taskId] = link; this.save(); }
  getLink(taskId: string): TaskLink | undefined { return this.data.links[taskId]; }
  links(): TaskLink[] { return Object.values(this.data.links); }
  setLinkKey(taskId: string, key: string): void {
    const l = this.data.links[taskId];
    if (l) { l.lastKey = key; l.gen = (l.gen || 0) + 1; this.save(); }
  }
  removeLink(taskId: string): void { delete this.data.links[taskId]; this.save(); }

  // ── outbox ──────────────────────────────────────────────────────────────
  enqueue(dest: Destination, text: string, key: string): OutboxItem | null {
    if (this.data.outbox.some(o => o.key === key && o.dest.provider === dest.provider && o.dest.id === dest.id)) return null;
    const item: OutboxItem = {
      id: crypto.randomUUID(), dest, text, key, retryKey: crypto.randomUUID(),
      status: 'pending', attempts: 0, nextAt: Date.now(), createdAt: Date.now(),
    };
    this.data.outbox.push(item);
    this.save();
    return item;
  }
  due(now = Date.now()): OutboxItem[] {
    return this.data.outbox.filter(o => o.status === 'pending' && o.nextAt <= now);
  }
  outbox(): OutboxItem[] { return this.data.outbox; }
  updateOutbox(id: string, patch: Partial<OutboxItem>): void {
    const o = this.data.outbox.find(x => x.id === id);
    if (o) { Object.assign(o, patch); this.save(); }
  }

  // ── partial answers ─────────────────────────────────────────────────────
  getPartial(taskId: string, sig: string): Record<string, string | boolean> {
    const p = this.data.partials[taskId];
    return p && p.sig === sig ? { ...p.values } : {};
  }
  setPartial(taskId: string, sig: string, values: Record<string, string | boolean>): void {
    this.data.partials[taskId] = { sig, values, at: Date.now() };
    this.save();
  }
  clearPartial(taskId: string): void {
    if (this.data.partials[taskId]) { delete this.data.partials[taskId]; this.save(); }
  }

  // ── cursors / suspension ────────────────────────────────────────────────
  getCursor(name: string): string | number | undefined { return this.data.cursors[name]; }
  setCursor(name: string, v: string | number): void { this.data.cursors[name] = v; this.save(); }
  suspend(dest: Pick<Destination, 'provider' | 'id'>, reason: string): void {
    this.data.suspended[destKey(dest)] = { at: Date.now(), reason };
    this.save();
  }
  unsuspend(dest: Pick<Destination, 'provider' | 'id'>): void {
    if (this.data.suspended[destKey(dest)]) { delete this.data.suspended[destKey(dest)]; this.save(); }
  }
  isSuspended(dest: Pick<Destination, 'provider' | 'id'>): boolean { return !!this.data.suspended[destKey(dest)]; }

  /** Drop expired dedupe keys, old links and settled outbox rows. */
  prune(now = Date.now()): void {
    let changed = false;
    for (const [k, v] of Object.entries(this.data.seen)) if (now - v.at > SEEN_TTL_MS) { delete this.data.seen[k]; changed = true; }
    for (const [k, v] of Object.entries(this.data.links)) if (now - Date.parse(v.createdAt) > LINK_TTL_MS) { delete this.data.links[k]; changed = true; }
    for (const [k, v] of Object.entries(this.data.partials)) if (now - v.at > LINK_TTL_MS) { delete this.data.partials[k]; changed = true; }
    const before = this.data.outbox.length;
    this.data.outbox = this.data.outbox.filter(o =>
      o.status === 'pending' || (o.status === 'sent' && now - (o.sentAt || o.createdAt) < SENT_TTL_MS)
      || (o.status === 'dead' && now - o.createdAt < DEAD_TTL_MS));
    if (this.data.outbox.length !== before) changed = true;
    if (changed) this.save();
  }

  counts(): { links: number; seen: number; outbox: Record<string, number>; suspended: number } {
    const outbox: Record<string, number> = { pending: 0, sent: 0, dead: 0 };
    for (const o of this.data.outbox) outbox[o.status]++;
    return { links: Object.keys(this.data.links).length, seen: Object.keys(this.data.seen).length, outbox, suspended: Object.keys(this.data.suspended).length };
  }
}
