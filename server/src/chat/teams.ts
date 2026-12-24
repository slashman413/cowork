import crypto from 'crypto';
import type { Request, Response } from 'express';
import type { TeamsConfig } from './config.js';
import { SendError, type ChatAdapter, type ChatService } from './service.js';
import type { Destination } from './state.js';
import { requestJson, sendErrorFor, truncate, type FetchFn } from './http.js';
import { HELP_TEXT } from './commands.js';

/**
 * Microsoft Teams via the Bot Framework Connector REST protocol, implemented
 * directly (no SDK dependency):
 *
 * Inbound  POST /hooks/chat/teams — `Authorization: Bearer <JWT>` signed by the
 *          Bot Connector. Validated per "Authenticate requests with the Bot
 *          Connector API": keys from the OpenID metadata, RS256, issuer
 *          https://api.botframework.com, audience = our app id, 5 min skew,
 *          serviceUrl claim = activity.serviceUrl, channel endorsement.
 * Outbound client-credentials token (scope https://api.botframework.com/.default;
 *          tenant-specific endpoint for single-tenant bots) then
 *          POST {serviceUrl}/v3/conversations/{id}/activities.
 *
 * serviceUrl is only ever taken from a verified activity, so the bot token is
 * never sent to a host an attacker chose.
 */

export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
export const BOT_FRAMEWORK_OPENID = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const SKEW_S = 300;
const TEXT_MAX = 24000;

interface Jwk { kid: string; kty: string; n?: string; e?: string; endorsements?: string[]; [k: string]: unknown }

export class TeamsAdapter implements ChatAdapter {
  readonly id = 'teams' as const;
  private keys: { at: number; byKid: Map<string, Jwk> } = { at: 0, byKid: new Map() };
  private lastKeyFetch = 0;
  private token: { value: string; exp: number } | null = null;
  /** Replies still being sent (tests await these). */
  readonly inflight = new Set<Promise<unknown>>();

  constructor(private cfg: TeamsConfig, private service: ChatService, private fetchFn: FetchFn = fetch) {}

  // ── inbound auth ────────────────────────────────────────────────────────
  private async signingKeys(force = false): Promise<Map<string, Jwk>> {
    const fresh = Date.now() - this.keys.at < 24 * 3600_000;
    if (fresh && !force) return this.keys.byKid;
    if (force && Date.now() - this.lastKeyFetch < 5 * 60_000) return this.keys.byKid;   // don't hammer on unknown kids
    this.lastKeyFetch = Date.now();
    try {
      const meta = await requestJson(this.fetchFn, this.cfg.openIdMetadataUrl || BOT_FRAMEWORK_OPENID, {});
      const jwksUri = meta.body?.jwks_uri;
      if (meta.status !== 200 || typeof jwksUri !== 'string') throw new Error(`teams: OpenID metadata HTTP ${meta.status}`);
      const jwks = await requestJson(this.fetchFn, jwksUri, {});
      if (jwks.status !== 200 || !Array.isArray(jwks.body?.keys)) throw new Error(`teams: JWKS HTTP ${jwks.status}`);
      this.keys = { at: Date.now(), byKid: new Map((jwks.body.keys as Jwk[]).filter(k => k.kid).map(k => [k.kid, k])) };
    } catch (e) {
      // Keep serving with the keys we have; only a cold start with no keys fails closed.
      if (!this.keys.byKid.size) throw e;
      this.keys.at = Date.now() - 23 * 3600_000;     // retry the refresh in ~1 h, not on every request
      console.warn('chat: teams signing-key refresh failed, using cached keys:', (e as Error).message);
    }
    return this.keys.byKid;
  }

  /** Returns null when valid, else [http status, reason]. */
  async verify(authHeader: string | undefined, activity: any, nowS = Math.floor(Date.now() / 1000)): Promise<[number, string] | null> {
    const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(authHeader || '');
    if (!m) return [401, 'missing bearer token'];
    let header: any, claims: any;
    try {
      header = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf-8'));
      claims = JSON.parse(Buffer.from(m[2], 'base64url').toString('utf-8'));
    } catch { return [401, 'malformed token']; }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return [401, 'unsupported token algorithm'];
    let key = (await this.signingKeys()).get(header.kid);
    if (!key) key = (await this.signingKeys(true)).get(header.kid);
    if (!key) return [401, 'unknown signing key'];
    let ok = false;
    try {
      const pub = crypto.createPublicKey({ key: key as any, format: 'jwk' });
      ok = crypto.verify('RSA-SHA256', Buffer.from(`${m[1]}.${m[2]}`), pub, Buffer.from(m[3], 'base64url'));
    } catch { ok = false; }
    if (!ok) return [401, 'bad signature'];
    if (claims.iss !== BOT_FRAMEWORK_ISSUER) return [401, 'wrong issuer'];
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.appId)) return [401, 'wrong audience'];
    if (typeof claims.exp !== 'number' || nowS > claims.exp + SKEW_S) return [401, 'token expired'];
    if (typeof claims.nbf === 'number' && nowS + SKEW_S < claims.nbf) return [401, 'token not yet valid'];
    const claimUrl = claims.serviceurl ?? claims.serviceUrl;
    if (!claimUrl || claimUrl !== activity?.serviceUrl) return [401, 'serviceUrl mismatch'];
    if (Array.isArray(key.endorsements) && !key.endorsements.includes(activity?.channelId)) return [403, 'channel not endorsed'];
    return null;
  }

  // ── inbound activities ──────────────────────────────────────────────────
  handler = async (req: Request, res: Response): Promise<void> => {
    let activity: any;
    try { activity = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf-8') : String(req.body || '')); }
    catch { res.status(400).json({ error: 'invalid JSON' }); return; }
    let bad: [number, string] | null;
    try { bad = await this.verify(req.headers.authorization, activity); }
    catch (e) { console.error('chat: teams key fetch failed:', (e as Error).message); res.status(503).end(); return; }
    if (bad) { res.status(bad[0]).json({ error: bad[1] }); return; }
    if (!/^https:\/\//.test(String(activity.serviceUrl || '')) && !this.cfg.apiBase) { res.status(400).json({ error: 'serviceUrl must be https' }); return; }

    const tenantId: string | undefined = activity.channelData?.tenant?.id || activity.conversation?.tenantId;
    if (this.cfg.allowedTenants?.length && (!tenantId || !this.cfg.allowedTenants.includes(tenantId))) {
      console.warn(`chat: teams activity from non-allowed tenant ${tenantId || '(none)'} ignored`);
      res.status(200).end();
      return;
    }
    const dest: Destination = {
      provider: 'teams',
      id: String(activity.conversation?.id || ''),
      private: activity.conversation?.conversationType === 'personal' || (!activity.conversation?.isGroup && !activity.conversation?.conversationType),
      extra: { serviceUrl: activity.serviceUrl, tenantId, botId: activity.recipient?.id },
    };
    if (!dest.id) { res.status(400).json({ error: 'no conversation' }); return; }

    const botId = activity.recipient?.id;
    const removed = (activity.type === 'installationUpdate' && /^remove/.test(activity.action || ''))
      || (activity.type === 'conversationUpdate' && (activity.membersRemoved || []).some((mm: any) => mm.id === botId));
    const added = (activity.type === 'installationUpdate' && /^add/.test(activity.action || ''))
      || (activity.type === 'conversationUpdate' && (activity.membersAdded || []).some((mm: any) => mm.id === botId));
    if (removed) { this.service.state.suspend(dest, 'bot uninstalled'); res.status(200).end(); return; }
    if (added) {
      this.service.state.unsuspend(dest);
      res.status(200).end();
      this.track(this.reply(activity, dest, `Hi — I'm the Cowork bot.\n${HELP_TEXT}`));
      return;
    }
    if (activity.type !== 'message' || activity.from?.role === 'bot' || (botId && activity.from?.id === botId)) {
      res.status(200).end();
      return;
    }
    const userId = String(activity.from?.aadObjectId || activity.from?.id || '');
    if (!userId) { res.status(200).end(); return; }
    const text = await this.service.handle({
      provider: 'teams', eventId: String(activity.id || crypto.randomUUID()), userId,
      userName: activity.from?.name, text: String(activity.text || ''), dest,
    });
    res.status(200).end();
    if (text) this.track(this.reply(activity, dest, text));
  };

  private track(p: Promise<unknown>): void {
    const q = p.catch(e => console.warn('chat: teams reply failed:', (e as Error).message)).finally(() => this.inflight.delete(q));
    this.inflight.add(q);
  }

  // ── outbound ────────────────────────────────────────────────────────────
  private async accessToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.token.exp) return this.token.value;
    const url = this.cfg.tokenUrl || `https://login.microsoftonline.com/${encodeURIComponent(this.cfg.tenantId || 'botframework.com')}/oauth2/v2.0/token`;
    const r = await requestJson(this.fetchFn, url, { form: {
      grant_type: 'client_credentials', client_id: this.cfg.appId || '', client_secret: this.cfg.appPassword || '',
      scope: 'https://api.botframework.com/.default',
    } });
    if (r.status !== 200 || typeof r.body?.access_token !== 'string') {
      throw new SendError(`teams token HTTP ${r.status}: ${r.body?.error || ''}`, { retryable: r.status >= 500 || r.status === 429 });
    }
    this.token = { value: r.body.access_token, exp: Date.now() + Math.max(60, (Number(r.body.expires_in) || 3600) - 300) * 1000 };
    return this.token.value;
  }

  private async post(serviceUrl: string, pathPart: string, activity: Record<string, unknown>): Promise<void> {
    const url = `${String(serviceUrl).replace(/\/+$/, '')}/v3/conversations/${pathPart}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken(attempt > 0);
      const r = await requestJson(this.fetchFn, url, { headers: { Authorization: `Bearer ${token}` }, body: activity });
      if (r.status >= 200 && r.status < 300) return;
      if (r.status === 401 && attempt === 0) continue;          // token rotated: refresh once
      throw sendErrorFor('teams', r, { goneOn: [403, 404] });
    }
  }

  private reply(activity: any, dest: Destination, text: string): Promise<void> {
    const conv = encodeURIComponent(dest.id);
    const body = { type: 'message', text: truncate(text, TEXT_MAX), textFormat: 'plain', ...(activity.id ? { replyToId: activity.id } : {}) };
    return this.post(String(dest.extra?.serviceUrl), activity.id ? `${conv}/activities/${encodeURIComponent(activity.id)}` : `${conv}/activities`, body);
  }

  async send(dest: Destination, text: string): Promise<void> {
    if (!dest.extra?.serviceUrl) throw new SendError('teams destination has no serviceUrl', { retryable: false });
    await this.post(String(dest.extra.serviceUrl), `${encodeURIComponent(dest.id)}/activities`, { type: 'message', text: truncate(text, TEXT_MAX), textFormat: 'plain' });
  }
}
