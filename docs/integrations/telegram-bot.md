---
version: 0.8.6
permalink: /integrations/telegram-bot
layout: default
title: Telegram Bot Integration
description: The Telegram bot - command your install from chat and extend it with custom handlers.
nav_order: 85
---

# Tutorial: Telegram Bot with Vant

> Control your Vant install from Telegram using a polling bot.

## What you get

`vant bot` (and `node bin/bot.js`) starts a Telegram long-polling bot with five commands:

| Command | Behavior |
|---------|----------|
| `/start` | Sends a welcome message |
| `/status` | Sends the Vant version, Node version, current time, and configured GitHub repo |
| `/brain` | Sends a placeholder that tells you to use `/sync`. It does not read the brain |
| `/health` | Runs `lib/health.runChecks()` and sends each check name and status |
| `/sync` | Sends a "syncing" message and a "sync complete" message. It is currently a stub and does not call `lib/sync` |

The bot uses `TELEGRAM_BOT_TOKEN` from the environment. Without a token, `bin/bot.js` prints usage and exits 1.

## Prerequisites

1. A Telegram bot token from [@BotFather](https://t.me/BotFather).
2. Vant installed and configured.
3. `GITHUB_TOKEN` and `GITHUB_REPO` only if you use the GitHub sync doors from the same environment.

## Step 1: Create your bot

1. Open Telegram and chat with [@BotFather](https://t.me/BotFather).
2. Send `/newbot`.
3. Follow the prompts to name the bot.
4. Copy the bot token.

## Step 2: Configure Vant

Set the token in the environment. There is no config.ini reader for this value, so putting it in `config.ini` does nothing.

```bash
export TELEGRAM_BOT_TOKEN=123456789:ABCdef...
```

## Step 3: Start the bot

```bash
# Routed CLI command
vant bot

# Or run the file directly
node bin/bot.js

# With a custom token
TELEGRAM_BOT_TOKEN=xxx vant bot
```

The bot registers its command list with Telegram and then starts polling. If registration fails, it logs a warning and continues polling.

## Step 4: Test your bot

Open Telegram, find the bot's username, and send `/status`, `/health`, or `/brain`.

The source in v0.8.6 has two known limits:

- The `/start` and `/status` message templates use a literal `' + version + '` inside backtick strings, so the version text is not interpolated. This is a code bug in `bin/bot.js`, not a configuration issue.
- `/brain` and `/sync` are placeholders. Use the CLI or MCP tools for real brain reads and syncs until those handlers are wired.

## Commands reference

| Command | Description |
|---------|-------------|
| `/start` | Welcome message |
| `/status` | Version, Node version, time, and repo |
| `/brain` | Placeholder message |
| `/health` | Run health checks |
| `/sync` | Placeholder sync message |

There are no `/help` or `/stats` command handlers in this build.

## Custom handlers and keyboards

The `lib/telegram.js` module exposes the polling client. You can build a custom bot script on top of it:

```javascript
const telegram = require('./lib/telegram');

telegram.onCommand('hello', async (msg) => {
    await telegram.send(msg.chat, 'Hello from Vant.');
});

telegram.onMessage(async (msg) => {
    console.log('Received:', msg.text);
});

await telegram.startPolling(60);
```

`startPolling(timeout)` takes the long-poll timeout in seconds and defaults to 60. `send(chatId, text, options)` sends a message. `sendHTML` and `sendMarkdown` are also exported.

Inline keyboards use the `inlineKeyboard` builder:

```javascript
const keyboard = telegram.inlineKeyboard([
    [{ text: 'Status', callback: 'status' }],
    [{ text: 'Vant site', url: 'https://vant.creadev.org' }]
]);

await telegram.send(chatId, 'Choose an option:', {
    reply_markup: keyboard
});
```

Callback buttons dispatch to the command handler whose name matches `callback_data`. For example, a button with `callback: 'status'` calls the `onCommand('status', ...)` handler. `answerCallback` is used internally and is not exported.

## Access control and security

Keep the token secret. Use an environment variable or a secret manager and never commit the token.

The stock `bin/bot.js` does not restrict users. If you need an allowlist, run your own script and check `msg.from.id` before acting:

```javascript
const ALLOWED_USERS = new Set(['user_id_1', 'user_id_2']);

telegram.onMessage(async (msg) => {
    if (!ALLOWED_USERS.has(String(msg.from.id))) {
        await telegram.send(msg.chat, 'Access denied');
        return;
    }
    // Process the message.
});
```

Treat every inbound message as untrusted input. Do not pass message text directly to shell commands or to a privileged tool without a validation layer.

## Deployment options

### Local or foreground

```bash
TELEGRAM_BOT_TOKEN=xxx node bin/bot.js
```

### PM2

```bash
npm install -g pm2
pm2 start bin/bot.js --name vant-bot
pm2 save
pm2 logs vant-bot
```

### Docker

Use the Vant image with the bot command. The repository `docker-compose.yml` includes a `bot` service for this shape.

```bash
docker run -d \
  -e TELEGRAM_BOT_TOKEN=xxx \
  -e GITHUB_TOKEN=xxx \
  -e GITHUB_REPO=owner/repo \
  -v vant-models:/app/models \
  dhaupin/vant:latest \
  node bin/bot.js
```

`vant telegram` is a separate, small CLI wrapper. In this build its `status`, `send`, `list`, and `hook` verbs print placeholders and do not control a running bot. Use `vant bot` for the polling bot.

## Troubleshooting

### Bot does not respond

1. Check that `TELEGRAM_BOT_TOKEN` is set in the process environment.
2. Confirm the bot process is running: `vant bot` or `node bin/bot.js`.
3. Read the process logs for `[Telegram]` errors.

### Polling errors

```bash
# Check network access to the Telegram API
curl -I https://api.telegram.org
```

A polling error logs the error and waits 5 seconds before retrying. There is no `TELEGRAM_TIMEOUT` environment variable; pass the timeout to `startPolling(timeout)` in a custom script.

## Related

- [MCP Server](/vant/runtime/mcp) - expose tools over HTTP
- [Automation](/vant/operations/automation#webhooks) - signed event delivery
- [Events](/vant/operations/events) - outbound webhook events from Vant
- [Docker](/vant/integrations/docker) - image and Compose setup
