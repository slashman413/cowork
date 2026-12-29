import fs from 'fs';
import os from 'os';
import path from 'path';
import { activeConfigPath } from '../config.js';

/**
 * Chat-platform integration config (Teams, LINE, Telegram, Discord).
 *
 * Lives in its own file — `chat.json` beside the server config, or the path in
 * COWORK_CHAT_CONFIG — never in config.json, because GET /api/config returns
 * config.json to the dashboard and these files hold bot credentials. Each
 * secret can also come from an environment variable (see SECRET_ENV), which
 * wins over the file, or from a file named by `<field>File` (for example
 * `"appPasswordFile": "~/.priv/teams-cred"`), so chat.json can hold only a
 * path and the secret is never copied into it or into the process environment.
 *
 * Nothing is enabled by default: a provider runs only when `enabled: true` AND
 * its credentials are present. Missing credentials are reported by
 * /api/chat/status rather than crashing the server.
 */

export type ChatProviderId = 'teams' | 'line' | 'telegram' | 'discord';
export const CHAT_PROVIDERS: ChatProviderId[] = ['teams', 'line', 'telegram', 'discord'];

export interface ProviderCommon {
  enabled?: boolean;
  /** Provider user ids allowed to use the bot. "*" allows anyone who can reach
   *  the bot (not recommended). Unlisted users can only run `whoami`/`help`. */
  allowedUsers?: string[];
  /** Users who may also see and answer tasks they did not submit. */
  admins?: string[];
  /** Workspace new tasks land in (overrides the top-level workspaceId). */
  workspaceId?: string;
  /** Include a result excerpt in notifications to group/channel destinations.
   *  Private (1:1) destinations always get the excerpt. Default false. */
  excerptsInGroups?: boolean;
  /** Accept `run` (new prompts) and `answer`. Default true, except Telegram
   *  (false until the operator confirms prompt handling under Telegram's
   *  Bot Platform terms — status and notifications still work). */
  allowPrompts?: boolean;
  /** Override the provider API base URL (tests / sovereign clouds). */
  apiBase?: string;
}

export interface TeamsConfig extends ProviderCommon {
  appId?: string;
  appPassword?: string;
  /** Set for a single-tenant bot registration: token requests go to this tenant. */
  tenantId?: string;
  /** Only accept activities from these Microsoft Entra tenant ids (recommended). */
  allowedTenants?: string[];
  /** OpenID metadata for incoming JWTs (override in tests). */
  openIdMetadataUrl?: string;
  /** Token endpoint override (tests). */
  tokenUrl?: string;
}

export interface LineConfig extends ProviderCommon {
  channelSecret?: string;
  channelAccessToken?: string;
}

export interface TelegramConfig extends ProviderCommon {
  botToken?: string;
  /** `poll` (default, needs no inbound HTTPS) or `webhook`. */
  mode?: 'poll' | 'webhook';
  /** Required in webhook mode: compared with X-Telegram-Bot-Api-Secret-Token. */
  webhookSecret?: string;
  /** Long-poll timeout in seconds (default 25). */
  pollTimeoutSec?: number;
}

export interface DiscordConfig extends ProviderCommon {
  applicationId?: string;
  /** Hex Ed25519 public key from the Developer Portal (General Information). */
  publicKey?: string;
  botToken?: string;
  /** Guild to register the /cowork command in (instant); omit for global. */
  guildId?: string;
}

export interface ChatConfig {
  /** Master switch. Default true when the file exists (providers still opt in). */
  enabled?: boolean;
  /** Dashboard origin, shown in /api/chat/status. Chat messages never carry dashboard links: chat users usually cannot reach the dashboard, so finished tasks attach their files instead. */
  dashboardUrl?: string;
  /** Default workspace for tasks created from chat. */
  workspaceId?: string;
  /** Where links, dedupe keys and the outbox persist. Default chat-state.json beside chat.json. */
  stateFile?: string;
  /** How often linked tasks are re-checked for notifications (ms, default 15000). */
  reconcileMs?: number;
  /** Max characters of result excerpt in a notification (default 600, 0 = none). */
  excerptChars?: number;
  providers?: {
    teams?: TeamsConfig;
    line?: LineConfig;
    telegram?: TelegramConfig;
    discord?: DiscordConfig;
  };
}

/** Environment variables that override secrets/ids in chat.json. */
export const SECRET_ENV: Record<string, [ChatProviderId, string]> = {
  COWORK_TEAMS_APP_ID: ['teams', 'appId'],
  COWORK_TEAMS_APP_PASSWORD: ['teams', 'appPassword'],
  COWORK_TEAMS_TENANT_ID: ['teams', 'tenantId'],
  COWORK_LINE_CHANNEL_SECRET: ['line', 'channelSecret'],
  COWORK_LINE_CHANNEL_ACCESS_TOKEN: ['line', 'channelAccessToken'],
  COWORK_TELEGRAM_BOT_TOKEN: ['telegram', 'botToken'],
  COWORK_TELEGRAM_WEBHOOK_SECRET: ['telegram', 'webhookSecret'],
  COWORK_DISCORD_APPLICATION_ID: ['discord', 'applicationId'],
  COWORK_DISCORD_PUBLIC_KEY: ['discord', 'publicKey'],
  COWORK_DISCORD_BOT_TOKEN: ['discord', 'botToken'],
};

/** Fields each provider needs before it can start. */
export const REQUIRED_FIELDS: Record<ChatProviderId, string[]> = {
  teams: ['appId', 'appPassword'],
  line: ['channelSecret', 'channelAccessToken'],
  telegram: ['botToken'],
  discord: ['applicationId', 'publicKey', 'botToken'],
};

export function chatConfigPath(): string {
  if (process.env.COWORK_CHAT_CONFIG) return process.env.COWORK_CHAT_CONFIG;
  return path.join(path.dirname(activeConfigPath()), 'chat.json');
}

export function loadChatConfig(file = chatConfigPath(), env: NodeJS.ProcessEnv = process.env): ChatConfig {
  let cfg: ChatConfig = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf-8')); }
    catch (e) { console.error(`chat: cannot parse ${file}:`, (e as Error).message); cfg = { enabled: false }; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      console.error(`chat: ${file} must hold a JSON object — chat integrations disabled`);
      cfg = { enabled: false };
    }
  }
  if (!cfg.providers || typeof cfg.providers !== 'object') cfg.providers = {};
  resolveSecretFiles(cfg);
  for (const [name, [provider, field]] of Object.entries(SECRET_ENV)) {
    const v = env[name];
    if (typeof v === 'string' && v.trim()) {
      const p = ((cfg.providers as any)[provider] = (cfg.providers as any)[provider] || {});
      p[field] = v.trim();
    }
  }
  if (!cfg.stateFile) cfg.stateFile = path.join(path.dirname(file), 'chat-state.json');
  return cfg;
}

/** Fields that may be read from a file named by `<field>File`. */
export const SECRET_FILE_FIELDS: Record<ChatProviderId, string[]> = {
  teams: ['appId', 'appPassword', 'tenantId'],
  line: ['channelSecret', 'channelAccessToken'],
  telegram: ['botToken', 'webhookSecret'],
  discord: ['applicationId', 'publicKey', 'botToken'],
};

/** Fill `<field>` from the file at `<field>File` when the field itself is
 *  empty. A leading `~/` means the home directory. An unreadable or empty file
 *  leaves the field unset, so the provider reports it missing instead of
 *  starting with a bad credential. The error names the path, never the content. */
function resolveSecretFiles(cfg: ChatConfig): void {
  for (const id of CHAT_PROVIDERS) {
    const p = (cfg.providers as any)[id];
    if (!p || typeof p !== 'object') continue;
    for (const field of SECRET_FILE_FIELDS[id]) {
      const ref = p[`${field}File`];
      if (typeof ref !== 'string' || !ref.trim()) continue;
      if (typeof p[field] === 'string' && p[field].trim()) continue;
      const file = ref.trim().replace(/^~(?=\/|$)/, os.homedir());
      try {
        const v = fs.readFileSync(file, 'utf-8').trim();
        if (v) p[field] = v;
        else console.error(`chat: ${id}.${field}File ${file} is empty`);
      } catch (e) {
        console.error(`chat: cannot read ${id}.${field}File ${file}:`, (e as NodeJS.ErrnoException).code || (e as Error).message);
      }
    }
  }
}

/** Missing required fields for a provider (empty = ready). */
export function missingFields(cfg: ChatConfig, id: ChatProviderId): string[] {
  const p = (cfg.providers as any)?.[id] || {};
  const missing = REQUIRED_FIELDS[id].filter(f => typeof p[f] !== 'string' || !p[f].trim());
  if (id === 'telegram' && p.mode === 'webhook' && !p.webhookSecret) missing.push('webhookSecret');
  return missing;
}

export function providerEnabled(cfg: ChatConfig, id: ChatProviderId): boolean {
  if (cfg.enabled === false) return false;
  const p = (cfg.providers as any)?.[id];
  return !!p?.enabled && missingFields(cfg, id).length === 0;
}

export function allowPrompts(cfg: ChatConfig, id: ChatProviderId): boolean {
  const p = (cfg.providers as any)?.[id] || {};
  if (typeof p.allowPrompts === 'boolean') return p.allowPrompts;
  return id !== 'telegram';
}
