import crypto from 'crypto';
import type { Request, Response } from 'express';
import type { DiscordConfig } from './config.js';
import type { ChatAdapter, ChatService } from './service.js';
import type { Destination, OutboxItem } from './state.js';
import { requestJson, sendErrorFor, truncate, type FetchFn, type HttpResult } from './http.js';
import { redact } from './service.js';

/**
 * Discord via HTTP interactions (no Gateway connection).
 *
 * Inbound  POST /hooks/chat/discord — Ed25519 over `X-Signature-Timestamp` +
 *          raw body with the application's public key; 401 when invalid (the
 *          Developer Portal probes this when the endpoint URL is saved). PING
 *          → PONG. `/cowork <run|status|answer|whoami|help>` is answered
 *          inline (type 4) — task creation is a local file write, well inside
 *          the 3 s window, so no deferral is needed.
 * Later    bot-token REST POST /channels/{id}/messages with allowed_mentions
 *          empty (agent output can't ping anyone) and a nonce + enforce_nonce
 *          so a retried send within Discord's dedupe window isn't duplicated.
 */

const API = 'https://discord.com/api/v10';
const TEXT_MAX = 2000;
const EPHEMERAL = 64;
const MAX_SKEW_S = 300;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface DiscordPortalCheck {
  ok: boolean;
  at: string;
  interactionsEndpointUrl?: string | null;
  problems: string[];
}

export const COWORK_COMMAND = {
  name: 'cowork',
  description: 'Work with Cowork tasks',
  type: 1,
  options: [
    { type: 1, name: 'run', description: 'Create a task', options: [
      { type: 3, name: 'prompt', description: 'What you want done', required: true, max_length: 6000 }] },
    { type: 1, name: 'status', description: 'Task status (blank = your recent tasks)', options: [
      { type: 3, name: 'task', description: 'Task id', required: false }] },
    { type: 1, name: 'answer', description: "Answer an agent's question", options: [
      { type: 3, name: 'task', description: 'Task id', required: true },
      { type: 3, name: 'text', description: 'Your answer', required: true },
      { type: 4, name: 'question', description: 'Question number (default: first open one)', required: false, min_value: 1 }] },
    { type: 1, name: 'whoami', description: 'Show your Discord user id' },
    { type: 1, name: 'help', description: 'Show the commands' },
  ],
};

/** Flatten a /cowork interaction into the shared text grammar. */
export function interactionText(data: any): string {
  const sub = data?.options?.[0];
  if (!sub) return 'help';
  const opt = (n: string) => sub.options?.find((o: any) => o.name === n)?.value;
  switch (sub.name) {
    case 'run': return `run ${opt('prompt') ?? ''}`;
    case 'status': return `status ${opt('task') ?? ''}`.trim();
    case 'answer': return `answer ${opt('task') ?? ''} ${opt('question') ? `#${opt('question')} ` : ''}${opt('text') ?? ''}`;
    default: return String(sub.name);
  }
}

export class DiscordAdapter implements ChatAdapter {
  readonly id = 'discord' as const;
  private key: crypto.KeyObject | null = null;

  constructor(private cfg: DiscordConfig, private service: ChatService, private fetchFn: FetchFn = fetch) {
    try {
      const raw = Buffer.from(String(cfg.publicKey || ''), 'hex');
      if (raw.length === 32) this.key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    } catch { this.key = null; }
    if (!this.key) console.error('chat: discord publicKey is not a 32-byte hex Ed25519 key — every interaction will be rejected');
  }

  private api(): string { return (this.cfg.apiBase || API).replace(/\/+$/, ''); }

  verify(raw: Buffer, sigHex: string | undefined, timestamp: string | undefined, nowS = Date.now() / 1000): boolean {
    if (!this.key || !sigHex || !timestamp || !/^[0-9a-f]{128}$/i.test(sigHex)) return false;
    // Signed bytes stay valid forever; bound replay to a few minutes (dedupe covers the rest).
    if (!/^\d+$/.test(timestamp) || Math.abs(nowS - Number(timestamp)) > MAX_SKEW_S) return false;
    try { return crypto.verify(null, Buffer.concat([Buffer.from(timestamp), raw]), this.key, Buffer.from(sigHex, 'hex')); }
    catch { return false; }
  }

  handler = async (req: Request, res: Response): Promise<void> => {
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));
    if (!this.verify(raw, req.headers['x-signature-ed25519'] as string, req.headers['x-signature-timestamp'] as string)) {
      res.status(401).json({ error: 'invalid request signature' });
      return;
    }
    let ix: any;
    try { ix = JSON.parse(raw.toString('utf-8')); } catch { res.status(400).json({ error: 'invalid JSON' }); return; }
    if (ix.type === 1) { res.json({ type: 1 }); return; }
    if (ix.type !== 2 || ix.data?.name !== COWORK_COMMAND.name) {
      res.json({ type: 4, data: { content: 'Unsupported interaction.', flags: EPHEMERAL } });
      return;
    }
    const user = ix.member?.user || ix.user;
    const channelId = ix.channel_id || ix.channel?.id;
    if (!user?.id || !channelId) { res.json({ type: 4, data: { content: 'Cannot identify you or this channel.', flags: EPHEMERAL } }); return; }
    const text = interactionText(ix.data);
    const dest: Destination = { provider: 'discord', id: String(channelId), private: !ix.guild_id, extra: ix.guild_id ? { guildId: ix.guild_id } : undefined };
    const reply = await this.service.handle({ provider: 'discord', eventId: String(ix.id), userId: String(user.id), userName: user.username, text, dest });
    const privateReply = /^(whoami|help)\b/.test(text) || /^You are not authorized/.test(reply);
    res.json({ type: 4, data: { content: truncate(reply || 'OK', TEXT_MAX), allowed_mentions: { parse: [] }, ...(privateReply ? { flags: EPHEMERAL } : {}) } });
  };

  async send(dest: Destination, text: string, item: Pick<OutboxItem, 'retryKey'>): Promise<void> {
    const r = await requestJson(this.fetchFn, `${this.api()}/channels/${encodeURIComponent(dest.id)}/messages`, {
      headers: { Authorization: `Bot ${this.cfg.botToken}` },
      body: { content: truncate(text, TEXT_MAX), allowed_mentions: { parse: [] }, nonce: item.retryKey.replace(/-/g, '').slice(0, 25), enforce_nonce: true },
    });
    if (r.status === 200 || r.status === 201) return;
    const retryAfter = r.status === 429 ? Math.ceil((Number(r.body?.retry_after) || Number(r.headers.get('retry-after')) || 5) * 1000) : undefined;
    throw sendErrorFor('discord', r, { goneOn: [403, 404], retryAfterMs: retryAfter });
  }

  /** Last portal check (see checkPortal); surfaced by GET /api/chat/status. */
  lastPortalCheck: DiscordPortalCheck | null = null;
  private portalSeq = 0;

  /**
   * Compare the Developer Portal's settings with this config. A wrong portal
   * setting never reaches this server — Discord just shows "The application
   * did not respond" — so this is the only place it can be seen.
   */
  async checkPortal(): Promise<DiscordPortalCheck> {
    const seq = ++this.portalSeq;
    const at = new Date().toISOString();
    // Only the newest check is kept, so a slow older one can't overwrite it.
    const done = (c: DiscordPortalCheck) => { if (seq === this.portalSeq) this.lastPortalCheck = c; return c; };
    let r: HttpResult;
    try {
      r = await requestJson(this.fetchFn, `${this.api()}/applications/@me`, { headers: { Authorization: `Bot ${this.cfg.botToken}` } });
    } catch (e) {
      // fetch can echo the Authorization header (e.g. a token with a stray newline), and redact() stops at control characters.
      const token = String(this.cfg.botToken || '');
      const msg = token ? String((e as Error).message).split(token).join('<redacted>') : String((e as Error).message);
      return done({ ok: false, at, problems: [`could not reach Discord: ${redact(msg)}`] });
    }
    if (r.status !== 200) {
      const hint = r.status === 401 || r.status === 403 ? ' — check botToken' : '';
      return done({ ok: false, at, problems: [`GET /applications/@me returned HTTP ${r.status}${hint}`] });
    }
    const app = r.body || {};
    const endpoint: string | null = app.interactions_endpoint_url || null;
    const problems: string[] = [];
    if (this.cfg.applicationId && String(app.id) !== String(this.cfg.applicationId)) {
      problems.push(`botToken belongs to application ${app.id}, but applicationId is ${this.cfg.applicationId}`);
    }
    if (String(app.verify_key || '').toLowerCase() !== String(this.cfg.publicKey || '').toLowerCase()) {
      problems.push('publicKey does not match the application\'s Public Key — every interaction will get 401');
    }
    if (!endpoint) {
      const misplaced = /\/hooks\/chat\/discord\/?$/.test(String(app.event_webhooks_url || ''));
      problems.push('Interactions Endpoint URL is not set (Developer Portal → General Information), so /cowork gets "The application did not respond"' +
        (misplaced ? '. The URL is in the Webhooks (event webhooks) page instead, which Discord does not use for slash commands' : ''));
    } else if (!/\/hooks\/chat\/discord\/?$/.test(endpoint)) {
      problems.push(`Interactions Endpoint URL is ${endpoint}, which is not a /hooks/chat/discord route`);
    }
    return done({ ok: problems.length === 0, at, interactionsEndpointUrl: endpoint, problems });
  }

  /** Bulk-overwrite this app's commands (guild-scoped when guildId is set). */
  async registerCommands(): Promise<HttpResult> {
    const url = this.cfg.guildId
      ? `${this.api()}/applications/${this.cfg.applicationId}/guilds/${this.cfg.guildId}/commands`
      : `${this.api()}/applications/${this.cfg.applicationId}/commands`;
    return requestJson(this.fetchFn, url, { method: 'PUT', headers: { Authorization: `Bot ${this.cfg.botToken}` }, body: [COWORK_COMMAND] });
  }
}
