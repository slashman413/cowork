import crypto from 'crypto';
import type { Request, Response } from 'express';
import type { LineConfig } from './config.js';
import type { ChatAdapter, ChatService } from './service.js';
import type { Destination, OutboxItem } from './state.js';
import { requestJson, sendErrorFor, truncate, type FetchFn } from './http.js';
import { HELP_TEXT } from './commands.js';

/**
 * LINE Messaging API.
 *
 * Inbound  POST /hooks/chat/line — `x-line-signature` = base64 HMAC-SHA256 of
 *          the raw body with the channel secret. Every event in the batch is
 *          handled (deduped by webhookEventId) before the 200; an empty batch
 *          (the console's "Verify" button) just gets 200.
 * Replies  the one-time replyToken (free, does not count against quota).
 * Later    push to the user/group/room, with a stable X-Line-Retry-Key per
 *          outbox item so a retried push is never delivered twice (409 =
 *          already accepted). Pushes count against the monthly quota.
 */

const API = 'https://api.line.me';
const TEXT_MAX = 5000;
const MAX_EVENT_AGE_MS = 2 * 24 * 3600_000;   // < ChatState's 3-day dedupe TTL

export function lineSignature(secret: string, raw: Buffer): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('base64');
}

export class LineAdapter implements ChatAdapter {
  readonly id = 'line' as const;
  readonly inflight = new Set<Promise<unknown>>();

  constructor(private cfg: LineConfig, private service: ChatService, private fetchFn: FetchFn = fetch) {}

  private api(): string { return (this.cfg.apiBase || API).replace(/\/+$/, ''); }

  verify(raw: Buffer, signature: string | undefined): boolean {
    if (!signature || !this.cfg.channelSecret) return false;
    const want = Buffer.from(lineSignature(this.cfg.channelSecret, raw));
    const got = Buffer.from(signature);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }

  static destination(source: any): Destination | null {
    if (!source) return null;
    if (source.type === 'group' && source.groupId) return { provider: 'line', id: source.groupId, private: false };
    if (source.type === 'room' && source.roomId) return { provider: 'line', id: source.roomId, private: false };
    if (source.type === 'user' && source.userId) return { provider: 'line', id: source.userId, private: true };
    return null;
  }

  /**
   * LINE delivers every group/room message to the webhook. Only handle ones aimed
   * at the bot — an @mention of it, or text starting with "/" or "cowork" — with
   * the mention removed. Returns null for everything else. 1:1 chats pass through.
   */
  static addressedText(ev: any, isPrivate: boolean): string | null {
    let text = String(ev.message?.text || '');
    if (isPrivate) return text;
    const self = (ev.message?.mention?.mentionees || []).filter((m: any) => m?.isSelf && Number.isInteger(m.index) && Number.isInteger(m.length));
    if (self.length) {
      for (const m of [...self].sort((a: any, b: any) => b.index - a.index)) text = text.slice(0, m.index) + ' ' + text.slice(m.index + m.length);
      return text.trim();
    }
    return /^\s*(\/|cowork\s+(run|status|answer|whoami|help)\b)/i.test(text) ? text : null;
  }

  handler = async (req: Request, res: Response): Promise<void> => {
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));
    if (!this.verify(raw, req.headers['x-line-signature'] as string | undefined)) {
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    let body: any;
    try { body = JSON.parse(raw.toString('utf-8')); } catch { res.status(400).json({ error: 'invalid JSON' }); return; }
    const replies: Array<{ token: string; text: string }> = [];
    for (const ev of Array.isArray(body.events) ? body.events : []) {
      const dest = LineAdapter.destination(ev.source);
      if (!dest) continue;
      if (ev.type === 'unfollow' || ev.type === 'leave') { this.service.state.suspend(dest, ev.type); continue; }
      if (ev.type === 'follow' || ev.type === 'join') {
        this.service.state.unsuspend(dest);
        if (ev.replyToken) replies.push({ token: ev.replyToken, text: `Hi — I'm the Cowork bot.\n${HELP_TEXT}` });
        continue;
      }
      if (ev.type !== 'message' || ev.message?.type !== 'text' || !ev.source?.userId) continue;
      // Older than the dedupe window: a replay of captured bytes, not a LINE redelivery.
      if (typeof ev.timestamp === 'number' && Date.now() - ev.timestamp > MAX_EVENT_AGE_MS) continue;
      const text = LineAdapter.addressedText(ev, dest.private);
      if (text === null) continue;          // group chatter not aimed at the bot
      const reply = await this.service.handle({
        provider: 'line', eventId: String(ev.webhookEventId || ev.message.id), userId: ev.source.userId,
        text, dest,
      });
      // A redelivered event's reply token is not usable again; the recorded reply was already sent.
      if (reply && ev.replyToken && !ev.deliveryContext?.isRedelivery) replies.push({ token: ev.replyToken, text: reply });
    }
    res.status(200).json({});
    for (const r of replies) this.track(this.reply(r.token, r.text));
  };

  private track(p: Promise<unknown>): void {
    const q = p.catch(e => console.warn('chat: line reply failed:', (e as Error).message)).finally(() => this.inflight.delete(q));
    this.inflight.add(q);
  }

  private async reply(replyToken: string, text: string): Promise<void> {
    const r = await requestJson(this.fetchFn, `${this.api()}/v2/bot/message/reply`, {
      headers: { Authorization: `Bearer ${this.cfg.channelAccessToken}` },
      body: { replyToken, messages: [{ type: 'text', text: truncate(text, TEXT_MAX) }] },
    });
    if (r.status !== 200) throw sendErrorFor('line', r);
  }

  async send(dest: Destination, text: string, item: Pick<OutboxItem, 'retryKey'>): Promise<void> {
    const r = await requestJson(this.fetchFn, `${this.api()}/v2/bot/message/push`, {
      headers: { Authorization: `Bearer ${this.cfg.channelAccessToken}`, 'X-Line-Retry-Key': item.retryKey },
      body: { to: dest.id, messages: [{ type: 'text', text: truncate(text, TEXT_MAX) }] },
    });
    if (r.status === 200) return;
    if (r.status === 409) return;          // same retry key already accepted
    // 429 covers both rate limit and the monthly quota — back off for a while either way.
    throw sendErrorFor('line', r, { permanentOn: [400, 403], retryAfterMs: r.status === 429 ? 15 * 60_000 : undefined });
  }
}
