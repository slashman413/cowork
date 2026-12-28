import express from 'express';
import type { Store } from '../core/store.js';
import type { EventBus } from '../core/events.js';
import type { Task } from '../types.js';
import { CHAT_PROVIDERS, allowPrompts, chatConfigPath, loadChatConfig, missingFields, providerEnabled, type ChatConfig, type ChatProviderId } from './config.js';
import { ChatService, redact } from './service.js';
import { ChatState } from './state.js';
import { TeamsAdapter } from './teams.js';
import { LineAdapter } from './line.js';
import { TelegramAdapter } from './telegram.js';
import { DiscordAdapter } from './discord.js';
import type { FetchFn } from './http.js';

/**
 * Chat integrations entry point (Microsoft Teams, LINE, Telegram, Discord).
 *
 *   hooks  — mounted at /hooks/chat BEFORE express.json() so each provider's
 *            signature is checked over the exact request bytes. Not behind the
 *            Cowork API key: each route authenticates with its provider's
 *            signature/JWT/secret, and a provider that is not enabled 404s.
 *   api    — mounted under /api (API-key protected): status, outbox retry,
 *            Discord command registration, Telegram webhook registration.
 *
 * Setup and the end-to-end checklist: docs/chat-integrations.md.
 */

export interface ChatRuntime {
  config: ChatConfig;
  service: ChatService;
  hooks: express.Router;
  api: express.Router;
  start(eventBus?: EventBus): void;
  stop(): void;
}

export function createChat(opts: { store: Store; config?: ChatConfig; configFile?: string; fetchFn?: FetchFn; onTaskCreated?: (task: Task) => void }): ChatRuntime {
  const configFile = opts.configFile || chatConfigPath();
  const config = opts.config || loadChatConfig(configFile);
  const state = new ChatState(config.stateFile!);
  const service = new ChatService(config, opts.store, state);
  service.onTaskCreated = opts.onTaskCreated;
  const f = opts.fetchFn || fetch;
  const p = config.providers || {};

  const teams = providerEnabled(config, 'teams') ? new TeamsAdapter(p.teams!, service, f) : null;
  const line = providerEnabled(config, 'line') ? new LineAdapter(p.line!, service, f) : null;
  const telegram = providerEnabled(config, 'telegram') ? new TelegramAdapter(p.telegram!, service, f) : null;
  const discord = providerEnabled(config, 'discord') ? new DiscordAdapter(p.discord!, service, f) : null;
  for (const a of [teams, line, telegram, discord]) if (a) service.registerAdapter(a);

  const guard = (fn: express.RequestHandler): express.RequestHandler => async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (e) {
      console.error(`chat: ${req.path} handler failed:`, redact((e as Error).message));
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
  };
  const off: express.RequestHandler = (_req, res) => { res.status(404).json({ error: 'chat provider not enabled' }); };

  const hooks = express.Router();
  hooks.post('/teams', teams ? guard(teams.handler) : off);
  hooks.post('/line', line ? guard(line.handler) : off);
  hooks.post('/telegram', telegram && p.telegram?.mode === 'webhook' ? guard(telegram.handler) : off);
  hooks.post('/discord', discord ? guard(discord.handler) : off);

  const api = express.Router();
  api.get('/chat/status', (_req, res) => {
    const providers: Record<string, unknown> = {};
    for (const id of CHAT_PROVIDERS) {
      const pc: any = (p as any)[id] || {};
      providers[id] = {
        configured: !!(p as any)[id], enabled: !!pc.enabled, running: !!service.adapter(id),
        missing: pc.enabled ? missingFields(config, id) : [],
        allowPrompts: allowPrompts(config, id), allowedUsers: (pc.allowedUsers || []).length,
        ...(id === 'telegram' ? { mode: pc.mode || 'poll' } : {}),
        ...(id === 'discord' && discord ? { portal: discord.lastPortalCheck } : {}),
        webhook: id === 'telegram' && (pc.mode || 'poll') === 'poll' ? null : `/hooks/chat/${id}`,
      };
    }
    const dead = state.outbox().filter(o => o.status === 'dead').slice(-20)
      .map(o => ({ id: o.id, provider: o.dest.provider, key: o.key, attempts: o.attempts, lastError: o.lastError, createdAt: new Date(o.createdAt).toISOString() }));
    res.json({ configFile, enabled: config.enabled !== false, dashboardUrl: config.dashboardUrl || null, providers, counts: state.counts(), dead });
  });
  api.post('/chat/outbox/:id/retry', (req, res) => {
    if (!service.retry(req.params.id)) { res.status(404).json({ error: 'no dead outbox item with that id' }); return; }
    void service.deliver();
    res.json({ ok: true });
  });
  api.post('/chat/discord/register-commands', guard(async (_req, res) => {
    if (!discord) { res.status(404).json({ error: 'discord not enabled' }); return; }
    const r = await discord.registerCommands();
    res.status(r.status >= 200 && r.status < 300 ? 200 : 502).json({ status: r.status, body: r.body });
  }));
  api.post('/chat/discord/check', guard(async (_req, res) => {
    if (!discord) { res.status(404).json({ error: 'discord not enabled' }); return; }
    res.json(await discord.checkPortal());
  }));
  api.post('/chat/telegram/webhook', guard(async (req, res) => {
    if (!telegram || p.telegram?.mode !== 'webhook') { res.status(404).json({ error: 'telegram webhook mode not enabled' }); return; }
    const url = String(req.body?.url || '');
    if (!/^https:\/\/\S+\/hooks\/chat\/telegram$/.test(url)) { res.status(400).json({ error: 'url must be https://<public host>/hooks/chat/telegram' }); return; }
    const r = await telegram.setWebhook(url);
    res.status(r.status === 200 ? 200 : 502).json({ status: r.status, body: { ok: r.body?.ok, description: r.body?.description } });
  }));

  let started = false;
  return {
    config, service, hooks, api,
    start(eventBus) {
      if (started || !service.adapterIds().length) return;
      started = true;
      service.start(eventBus);
      console.log(`Chat integrations: ${service.adapterIds().join(', ')} (config ${configFile})`);
      if (discord) {
        void discord.checkPortal().then(c => {
          if (c.ok) console.log(`chat: discord portal OK (interactions → ${c.interactionsEndpointUrl})`);
          else for (const problem of c.problems) console.error(`chat: discord portal: ${redact(problem)}`);
        }, e => console.error('chat: discord portal check failed:', redact((e as Error).message)));
      }
    },
    stop() { if (started) service.stop(); started = false; },
  };
}

export type { ChatProviderId };
