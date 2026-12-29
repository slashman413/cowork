import crypto from 'crypto';
import type { Request, Response } from 'express';
import type { TelegramConfig } from './config.js';
import { SendError, redact, type ChatAdapter, type ChatFile, type ChatService, type SendContext } from './service.js';
import type { Destination, OutboxItem } from './state.js';
import { parseCommand } from './commands.js';
import { requestJson, truncate, type FetchFn, type HttpResult } from './http.js';

/**
 * Telegram Bot API.
 *
 * Default `poll` mode needs no inbound HTTPS: one getUpdates long-poll loop per
 * bot. Each update is handled (and its dedupe key persisted) before the offset
 * checkpoint advances, so a restart re-reads at most the update in flight and
 * the dedupe key absorbs it. Telegram keeps undelivered updates for 24 h.
 *
 * `webhook` mode: POST /hooks/chat/telegram with X-Telegram-Bot-Api-Secret-Token
 * checked against webhookSecret (register it with POST /api/chat/telegram/webhook).
 *
 * In groups only explicit /commands are accepted (keep BotFather privacy mode on).
 *
 * A finished task's files (result.md + outputs, or one zip) follow the text as
 * sendDocument uploads, best effort: the text is the delivery, so a failed
 * upload is logged and never re-sends the text.
 */

const API = 'https://api.telegram.org';
const TEXT_MAX = 4096;
const CURSOR = 'telegram.offset';

export class TelegramAdapter implements ChatAdapter {
  readonly id = 'telegram' as const;
  readonly acceptsFiles = true;
  private running = false;
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;

  constructor(private cfg: TelegramConfig, private service: ChatService, private fetchFn: FetchFn = fetch) {}

  private async call(method: string, body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<HttpResult> {
    const base = (this.cfg.apiBase || API).replace(/\/+$/, '');
    return requestJson(this.fetchFn, `${base}/bot${this.cfg.botToken}/${method}`, { body, signal, timeoutMs });
  }

  /** Handle one update. Exposed for webhook mode and tests. */
  async processUpdate(u: any): Promise<void> {
    const msg = u?.message;
    if (!msg || typeof msg.text !== 'string' || !msg.from || msg.from.is_bot) return;
    const isPrivate = msg.chat?.type === 'private';
    if (!isPrivate && !msg.text.startsWith('/')) return;
    const dest: Destination = {
      provider: 'telegram', id: String(msg.chat.id), private: isPrivate,
      extra: msg.message_thread_id ? { threadId: msg.message_thread_id } : undefined,
    };
    const text = await this.service.handle({
      provider: 'telegram', eventId: String(u.update_id), userId: String(msg.from.id),
      userName: msg.from.username || msg.from.first_name, text: msg.text, dest,
    });
    if (text) {
      const cmd = parseCommand(msg.text);
      const files = cmd.kind === 'status' && cmd.taskId
        ? this.service.statusFiles({ provider: 'telegram', userId: String(msg.from.id), dest }, cmd.taskId) : [];
      try { await this.send(dest, text, undefined, { files }); }
      catch (e) { console.warn('chat: telegram reply failed:', (e as Error).message); }
    }
  }

  handler = async (req: Request, res: Response): Promise<void> => {
    const want = Buffer.from(this.cfg.webhookSecret || '');
    const got = Buffer.from(String(req.headers['x-telegram-bot-api-secret-token'] || ''));
    if (this.cfg.mode !== 'webhook' || !want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
      res.status(401).json({ error: 'bad secret token' });
      return;
    }
    let u: any;
    try { u = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf-8') : String(req.body || '')); }
    catch { res.status(400).json({ error: 'invalid JSON' }); return; }
    await this.processUpdate(u);
    res.status(200).json({});
  };

  /** One getUpdates round. Returns the number of updates handled. */
  async pollOnce(signal?: AbortSignal): Promise<number> {
    const offset = Number(this.service.state.getCursor(CURSOR) || 0);
    const timeout = this.cfg.pollTimeoutSec ?? 25;
    const r = await this.call('getUpdates', { offset: offset || undefined, timeout, allowed_updates: ['message'] }, signal, (timeout + 10) * 1000);
    if (r.status !== 200 || !r.body?.ok) {
      const err = new Error(`telegram getUpdates HTTP ${r.status}: ${r.body?.description || ''}`);
      (err as any).status = r.status;
      (err as any).retryAfter = r.body?.parameters?.retry_after;
      throw err;
    }
    const updates: any[] = r.body.result || [];
    for (const u of updates) {
      // A failing update is logged and skipped: retrying it forever would block every later one.
      try { await this.processUpdate(u); }
      catch (e) { console.error(`chat: telegram update ${u?.update_id} failed, skipped:`, redact((e as Error)?.message || String(e))); }
      this.service.state.setCursor(CURSOR, Number(u.update_id) + 1);
    }
    return updates.length;
  }

  async start(): Promise<void> {
    if ((this.cfg.mode || 'poll') !== 'poll' || this.running) return;
    this.running = true;
    // getUpdates refuses to run while a webhook is set; keep pending updates.
    try { await this.call('deleteWebhook', { drop_pending_updates: false }); }
    catch (e) { console.warn('chat: telegram deleteWebhook failed:', (e as Error).message); }
    this.loop = (async () => {
      let failures = 0;
      while (this.running) {
        this.abort = new AbortController();
        try { await this.pollOnce(this.abort.signal); failures = 0; }
        catch (e: any) {
          if (!this.running) break;
          failures++;
          const wait = e?.retryAfter ? e.retryAfter * 1000 : e?.status === 409 ? 30_000 : Math.min(60_000, 2000 * failures);
          if (failures === 1 || failures % 20 === 0) console.warn(`chat: telegram poll failed (${failures}x): ${e?.message}`);
          await new Promise(r => setTimeout(r, wait).unref?.());
        }
      }
    })();
  }

  stop(): void {
    this.running = false;
    this.abort?.abort();
  }

  async send(dest: Destination, text: string, _item?: Pick<OutboxItem, 'id' | 'retryKey'>, ctx: SendContext = {}): Promise<void> {
    const body: Record<string, unknown> = { chat_id: dest.id, text: truncate(text, TEXT_MAX), link_preview_options: { is_disabled: true } };
    if (dest.extra?.threadId) body.message_thread_id = Number(dest.extra.threadId);
    const r = await this.call('sendMessage', body);
    if (r.status === 200 && r.body?.ok) {
      for (const f of ctx.files || []) await this.sendDocument(dest, f);
      return;
    }
    const desc = `telegram HTTP ${r.status}: ${r.body?.description || ''}`;
    if (r.status === 429) throw new SendError(desc, { retryable: true, retryAfterMs: (Number(r.body?.parameters?.retry_after) || 30) * 1000 });
    if (r.status === 403 || (r.status === 400 && /chat not found/i.test(r.body?.description || ''))) throw new SendError(desc, { retryable: false, gone: true });
    throw new SendError(desc, { retryable: r.status >= 500 });
  }

  /** Upload one file to the chat; failures are logged, not thrown (see the header comment). */
  private async sendDocument(dest: Destination, file: ChatFile): Promise<void> {
    const base = (this.cfg.apiBase || API).replace(/\/+$/, '');
    const form = new FormData();
    form.append('chat_id', dest.id);
    if (dest.extra?.threadId) form.append('message_thread_id', String(dest.extra.threadId));
    form.append('document', new Blob([new Uint8Array(file.data)]), file.name);
    try {
      const r = await requestJson(this.fetchFn, `${base}/bot${this.cfg.botToken}/sendDocument`, { multipart: form, timeoutMs: 60_000 });
      if (!(r.status === 200 && r.body?.ok)) console.warn(`chat: telegram sendDocument ${file.name} HTTP ${r.status}: ${redact(r.body?.description || '')}`);
    } catch (e) { console.warn(`chat: telegram sendDocument ${file.name} failed: ${redact((e as Error).message)}`); }
  }

  /** Register the webhook (webhook mode). */
  async setWebhook(url: string): Promise<HttpResult> {
    return this.call('setWebhook', { url, secret_token: this.cfg.webhookSecret, allowed_updates: ['message'], drop_pending_updates: false });
  }
}
