# Chat integrations: Microsoft Teams, LINE, Telegram, Discord

Cowork can take tasks from chat and post results back. Each provider supports the same four actions:

| Action | Teams / LINE / Telegram text | Discord |
|---|---|---|
| Create a task | `run <prompt>` (Telegram: `/run <prompt>`) | `/cowork run prompt:<…>` |
| Status | `status [task-id]` — no id lists your recent chat tasks | `/cowork status [task]` |
| Answer an agent's question | `answer <task-id> <text>`; for several questions, `answer <task-id> #1 <text> #2 <text>` | `/cowork answer task:<id> text:<…> [question:n]` |
| Find your user id | `whoami` | `/cowork whoami` |

Task ids can be the 8-character short id. When an agent asks several questions, you can answer them one at a time. Cowork holds partial answers and resumes the task once every required question has an answer. When an agent pauses with questions, only question 1 is required, so answering it resumes the task at once. To answer the optional ones too, send them in the same message (`#1 … #2 …`) or answer them first. Cowork posts **one** message when a task needs your input, and **one** when it finishes (done, failed or rejected). Messages carry no dashboard links, because chat users usually cannot open the dashboard. Where the provider accepts files, the task's deliverables come attached instead (see **Privacy** below).

Code: `server/src/chat/` (shared core in `service.ts`, one adapter per provider). The tests live next to the code (`*.test.ts`).

## How it works

```text
provider webhook ──► /hooks/chat/<provider>  (raw body, signature / JWT checked)
Telegram long-poll ─┘                         │
                                              ▼
                       ChatService.handle: dedupe event → allowlist → command
                                              │
                         Store.createTask / getTask / submitInteraction
                                              │
        reconcile every reconcileMs (+ wake on taskCompleted) → outbox → provider API
```

- **Authority.** The task Store owns task content and status. `chat-state.json` (written atomically, mode 0600) holds only what chat needs: dedupe keys for inbound events (kept 3 days), task→conversation links (kept 30 days), the outbox, the Telegram offset, and suspended destinations.
- **Replay safety.** Every provider retry, redelivery or re-read update has the same event id. The first delivery records its reply, so a retry gets the same answer and never creates a second task or a second answer. A crash between creating the task and recording the reply is also covered: the task carries `context.chatOrigin.eventKey`, and a replay finds it.
- **Notifications.** Reconcile compares each linked task's state with the last state it notified. The outbox row is written before the link advances, so a crash causes neither a missed message nor a duplicate. Retries back off exponentially (honouring `retry_after` / `Retry-After`), for up to 8 attempts. Delivery is at-least-once. If the server crashes after a provider accepts a message but before Cowork records it, the message is sent again. LINE's retry key and Discord's nonce absorb the duplicate; on Teams or Telegram it can appear twice. LINE pushes reuse one `X-Line-Retry-Key`, so a retry never delivers twice. Discord sends carry a `nonce` with `enforce_nonce`.
- **Gone destinations.** A destination is suspended when the bot is uninstalled (Teams), unfollowed or removed (LINE), blocked (Telegram 403) or loses access (Discord 403/404). A suspended destination gets no sends until that user talks to the bot again.
- **Privacy.** Result excerpts (`excerptChars`, default 600) and output filenames go only to 1:1 chats, unless a provider sets `excerptsInGroups: true`. Group and channel messages get only the status. The same rule gates Discord attachments: a finished task's result as `result.md` plus its `outputs/` files are attached to its completion message and to a `/cowork status <task>` reply. Up to 3 files are sent as they are. More than 3 are sent as one `task-<id>-files.zip` (with `result.md` and `outputs/<path>` inside, up to 50 files). Either way the total is capped at 8 MiB before compression. Telegram gets the same files as `sendDocument` uploads right after the text (best effort: a failed upload is logged and does not re-send the text). Teams and LINE get the excerpt and the output filenames, without attachments: Teams bots can send files only through the FileConsentCard flow, and LINE has no file message. Discord messages disable all mentions (`allowed_mentions: {parse: []}`).
- **Who may do what.** Only users on a provider's `allowedUsers` list can run, see or answer tasks. Anyone can use `whoami` and `help`. A user sees and answers only tasks they submitted. Users on the `admins` list can see and answer every task created from chat, but not tasks created on the dashboard or by agents. Tasks land in the configured workspace and are routed by the normal dispatcher. Chat input cannot pin agents or set context.

## Configuration

Chat settings live in **`~/.cowork/chat.json`** (beside `config.json`; override the path with `COWORK_CHAT_CONFIG`). They are kept out of `config.json` because the dashboard reads `config.json` through `GET /api/config`. Secrets can come from environment variables instead (these win over the file): `COWORK_TEAMS_APP_ID`, `COWORK_TEAMS_APP_PASSWORD`, `COWORK_TEAMS_TENANT_ID`, `COWORK_LINE_CHANNEL_SECRET`, `COWORK_LINE_CHANNEL_ACCESS_TOKEN`, `COWORK_TELEGRAM_BOT_TOKEN`, `COWORK_TELEGRAM_WEBHOOK_SECRET`, `COWORK_DISCORD_APPLICATION_ID`, `COWORK_DISCORD_PUBLIC_KEY`, `COWORK_DISCORD_BOT_TOKEN`. Or name a file that holds the secret with `<field>File`, for example `"appPasswordFile": "~/.priv/teams-cred"`. The file is read at startup, so `chat.json` holds only the path and the secret never enters the environment that agent processes inherit. A value set directly or by environment variable wins over the file.

```json
{
  "dashboardUrl": "https://cowork.example.com:6868",
  "workspaceId": "<default workspace id for chat tasks>",
  "reconcileMs": 15000,
  "excerptChars": 600,
  "providers": {
    "teams":    { "enabled": true, "appId": "…", "appPassword": "…", "tenantId": "<single-tenant bots>",
                  "allowedTenants": ["<your Entra tenant id>"], "allowedUsers": ["<aadObjectId>"] },
    "line":     { "enabled": true, "channelSecret": "…", "channelAccessToken": "…", "allowedUsers": ["U…"] },
    "telegram": { "enabled": true, "botToken": "123:…", "mode": "poll", "allowedUsers": ["<numeric user id>"],
                  "allowPrompts": false },
    "discord":  { "enabled": true, "applicationId": "…", "publicKey": "<hex>", "botToken": "…",
                  "guildId": "<test guild>", "allowedUsers": ["<snowflake>"] }
  }
}
```

Per-provider options: `allowedUsers` (`"*"` allows anyone), `admins`, `workspaceId`, `excerptsInGroups`, `allowPrompts`, and `apiBase` (used only by tests). A provider starts only when `enabled` is true **and** its required credentials are present. Startup logs a warning naming any missing fields. Restart the server after changing `chat.json`.

**Telegram `allowPrompts` defaults to false.** Status checks and notifications work, but `run` and `answer` are refused until an operator has confirmed how prompts are handled under Telegram's Bot Platform Developer Terms and content-licensing terms. The other providers default to true.

### Public HTTPS ingress

Teams, LINE and Discord call **`https://<public host>/hooks/chat/<provider>`** and need a certificate that browsers trust. The self-signed cert on `:6868` will not work. Put a reverse proxy or tunnel in front (Caddy, nginx, Cloudflare Tunnel or Tailscale Funnel). Forward only `POST /hooks/chat/*`, and forward the body unmodified, because signatures cover the raw bytes. Keep `/api`, `/mcp` and the dashboard private. Telegram's default `poll` mode needs no ingress.

The `/hooks/chat/*` routes sit outside `/api`, so the Cowork API key does not apply to them. Each one authenticates with its provider's signature, JWT or secret token. A route for a provider that is not enabled returns 404.

## Provider setup

### 1. Microsoft Teams

1. In the Azure portal, create an **Azure Bot** resource. New bots should be **single-tenant**: put the tenant id in `tenantId`. Copy the app (client) id into `appId`, and create a client secret for `appPassword`.
   - **No Azure subscription?** Register the bot in Teams Developer Portal instead (https://dev.teams.microsoft.com/bots → **New Bot**). Its **Bot ID** is `appId`, and **Client secrets** gives `appPassword`.
   - Teams has no socket or polling mode. Microsoft delivers every message as an HTTPS POST, so the messaging endpoint must be a public HTTPS URL that reaches `/hooks/chat/teams`.
2. Under **Channels**, enable Microsoft Teams. Set the **messaging endpoint** to `https://<public host>/hooks/chat/teams`.
3. Create a Teams app manifest with this bot id and the `personal` scope (add `team` and `groupChat` after testing personal chats). Upload it as a custom app; your tenant's policy must allow custom app upload.
4. Send the bot `whoami`, add the `aadObjectId` it reports to `allowedUsers`, and add your tenant id to `allowedTenants`.

Inbound checks follow Microsoft's "Authenticate requests with the Bot Connector API":
- signing keys come from `https://login.botframework.com/v1/.well-known/openidconfiguration`
- RS256, issuer `https://api.botframework.com`, audience = `appId`, 5-minute clock skew
- the `serviceurl` claim must equal `activity.serviceUrl`
- the signing key must endorse the activity's channel

Outbound calls get a client-credentials token for scope `https://api.botframework.com/.default` and post to `{serviceUrl}/v3/conversations/{id}/activities`. Only a verified `serviceUrl` is ever used. A 401 refreshes the token once. A 403 or 404 suspends the conversation.

### 2. LINE

1. In LINE Official Account Manager, create an Official Account and enable the Messaging API. In LINE Developers Console, copy the **channel secret** and issue a **channel access token**. A v2.1 token you can rotate is preferred.
2. Set the webhook URL to `https://<public host>/hooks/chat/line`, turn on **Use webhook**, and click **Verify** (an empty batch returns 200). Turn off the auto-reply and greeting messages so users don't get two replies. Turn on **webhook redelivery**.
3. Message the account `whoami` and add the `U…` id to `allowedUsers`. To use the bot in groups, enable "Allow bot to join group chats". LINE delivers every group message, so in groups and rooms the bot handles only messages that @mention it or start with `/` or `cowork` (for example `cowork run …`). Everything else is ignored silently. Events older than two days are dropped as replays.

Things that commonly go wrong:
- **Verify fails with 404 `chat provider not enabled`:** Cowork has not loaded the LINE block yet. Both `channelSecret` and `channelAccessToken` (or their `…File` entries) must be present, then restart. Verify only works after that restart.
- **Verify fails with 401 `bad signature`:** the channel secret is wrong. Copy it with the console's copy button instead of retyping it.
- **Every message gets a second, canned reply:** in Official Account Manager, open 設定 → 回應設定 (Settings → Response settings). Set Webhook to on and turn off 自動回應訊息 (auto-response) and 加入好友的歡迎訊息 (greeting message).
- **Restarting:** use `systemd-run --user --collect deploy/redeploy-server-when-idle.sh --no-build`, not `systemctl --user restart cowork-mcp`. A plain restart kills any task that is running, because local agents run inside the service.

Receipts use the free reply token. Completion messages are **push messages, which count against the monthly quota.** Check the account plan before enabling a busy group. A 429 (rate limit or quota) backs off for 15 minutes.

### 3. Telegram

1. In @BotFather, run `/newbot` and copy the token. Leave privacy mode **on**, so in groups the bot only sees `/commands`.
2. With `mode: "poll"` (the default) you are done. On start the server calls `deleteWebhook` (keeping pending updates) and long-polls `getUpdates`. The offset checkpoint advances only after an update has been handled. Updates wait for at most 24 hours, so a server that is down longer than that loses them.
3. Webhook mode instead: set `mode: "webhook"` and `webhookSecret`, restart, then call `POST /api/chat/telegram/webhook` with `{"url":"https://<public host>/hooks/chat/telegram"}`.
4. Send `/whoami` and add the numeric id to `allowedUsers`. Set `allowPrompts: true` once prompt handling is approved.

### 4. Discord

1. In the Developer Portal, create an application and add a bot. Copy the **application id**, **public key** (hex) and **bot token**.
2. Set the **Interactions Endpoint URL** to `https://<public host>/hooks/chat/discord`. The portal sends a signed PING, and an invalid signature must get 401; the endpoint handles both. Requests whose `X-Signature-Timestamp` is more than 5 minutes off are rejected as replays.
3. Install the bot to a test guild with the `applications.commands` and `bot` scopes and the **Send Messages** permission in the bound channel. Then register the command with `POST /api/chat/discord/register-commands`. With `guildId` set the command appears at once; without it, the command is global.
4. Run `/cowork whoami` and add the id to `allowedUsers`.

Commands are answered inline (interaction response type 4). Creating a task is a local file write, so the reply fits well within Discord's 3-second window. Later notifications use the bot token in the same channel, so they keep working after the 15-minute interaction token has expired. If the app was added to a server with only the `applications.commands` scope, `/cowork` still works there but no bot user joined, so posting in the channel fails with 403 `Missing Access` (50001) or `Missing Permissions` (50013). The notification then goes to the requester's DMs, which works as long as they share another server with the bot, and the log says `chat: discord cannot post in channel … delivered to the requester's DM instead`. To post in the channel, add the bot to that server with the `bot` scope (step 3).

## Operating

- `GET /api/chat/status` (needs the API key) shows, per provider: configured, enabled, running, missing fields, `allowPrompts` and allowlist size. It also shows link, dedupe and outbox counts and the last 20 dead deliveries (with secrets redacted). It never returns secrets.
- `POST /api/chat/outbox/<id>/retry` re-queues a dead delivery and clears the destination's suspension.
- **Roll back one provider:** set `enabled: false` and restart. Its webhook returns 404 and its outbox rows stay pending, untouched, until it is re-enabled.
- Logs never include tokens. `redact()` strips bot tokens and `Bearer`/`Bot` credentials from error text.

## Move chat to another Cowork server

`deploy/chat-config-migrate.sh` copies the chat setup, including the secret files it names, from one server to another:

```bash
# One step over ssh. The target does not need this script; it is sent over ssh.
deploy/chat-config-migrate.sh push user@other-host --workspace <workspace id on the target> --restart

# Or in two steps, moving the bundle yourself:
deploy/chat-config-migrate.sh export /tmp/chat.tgz --providers line,discord   # on this server
deploy/chat-config-migrate.sh import /tmp/chat.tgz --workspace <id> --dry-run  # on the target: preview
deploy/chat-config-migrate.sh import /tmp/chat.tgz --workspace <id> --restart  # on the target: apply
```

What travels: each selected provider's block from `chat.json` (allowlists, admins, options) and every file it names with `<field>File`. The target stores those files as `~/.priv/<name>`, mode 0600. What stays behind: `chat-state.json`, because its links, outbox and dedupe keys point at this server's tasks, plus `stateFile` and `dashboardUrl`. Secrets supplied through `COWORK_*` environment variables are not exported, so set them on the target yourself.

Import safety:
- **Backups.** The target's `chat.json` is backed up before it changes, and any secret file being replaced is too.
- **Other providers.** Provider blocks that are not in the bundle stay as they are.
- **Conflicts.** A provider block or secret file that differs from the bundle stops the import unless you pass `--force`.
- **Workspaces.** Each imported `workspaceId` is checked against the target's `/api/workspaces`. Workspace ids differ between servers, so pass `--workspace` to choose one the target has. If the target server is not running, or refuses the API key (set `COWORK_API_KEY`), the import warns and does not check.
- **Restart.** `--restart` waits until the target is idle before restarting it.

The bundle holds live credentials. `push` deletes it on both sides. After `export`/`import`, delete it yourself.

**One server per bot.** Teams, LINE and Discord each send a bot's webhooks to exactly one URL, so copying the configuration does not make the bot answer on the new server. Either move the bot: repoint its webhook URL to the new server's public host (the import prints where each setting is), then set `enabled: false` for it on the old server. Or register a separate bot for the second server and edit its block after importing. Two servers must never poll the same Telegram bot.

## Acceptance checklist (live, per provider)

1. `whoami` answers. An unlisted user gets "not authorized" and no task is created.
2. `run <prompt>` returns a task id. The dashboard link opens that task.
3. A task that parks on `wait-input` posts its questions once. `answer <id> <text>` resumes it.
4. A finished task posts ✅ (or ❌) once, with the excerpt in a 1:1 chat and without it in a group.
5. Restart the server while a task is running. The completion arrives once after the restart.
6. Remove or block the bot. The next delivery is marked dead and the destination is suspended. When the user messages the bot again, sends resume.

`server/src/chat/*.test.ts` covers each of these with fake provider APIs. A full out-of-process run against the built server (all four providers, including restart recovery) is in the PR description.
