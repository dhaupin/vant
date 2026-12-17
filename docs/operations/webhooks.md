---
version: 0.8.6
permalink: /operations/webhooks
layout: default
title: Webhooks
description: Webhooks - outbound and inbound hooks, transports, and retry behavior.
nav_order: 55
---

# Tutorial: Webhook Automation

> 10-minute tutorial to automate Vant with webhooks

## What You'll Build

Two real automation surfaces:
- **Webhook server** - `lib/webhooks.js`: an inbound HTTP receiver for HMAC-signed custom routes. `vant webhooks list` explains the in-process registry
- **Scheduled jobs** - interval timers via `lib/cron.js` (brain prune, sync)

No prebuilt GitHub-push route ships - the server takes routes YOU register. To sync on GitHub activity, use `vant watch` (polling) or the scheduler below.

## Why Webhooks?

- Notify external tools when brain events happen
- Schedule brain cleanup on a timer
- Keep GitHub in sync without manual pushes

## Webhook Server (Vant's)

Vant ships its own webhook system (`bin/webhooks.js` + `lib/webhooks.js`), serving on port 3467 by default. It is an INTAKE: custom routes register via the library (`register({ name, source, secret, dispatch, ... })`), requests POST to `<url>/<name>` (the route name you registered; `source` is the filter label carried into events) with an HMAC signature header, and the ack honestly reports `{ received, event, source, handlers, handlersFailed, delivered, dispatched }` (`received` means the envelope verified and was dispatched; `delivered` is false when every subscriber threw, so a route handler that swallowed its own throw cannot make a failed delivery read as a clean one)
- identical signed bytes replay as 409 (the dedupe is DURABLE: a fleet-grade JSON ledger per brain - `VANT_WEBHOOK_REPLAY_LEDGER` override; retention TTL default 24h via `webhookReplayTtlMs`, one-week ceiling), stale envelopes refuse 401 (5-minute ts window on timed sources).
- `GET /info/<name>` returns NON-SECRET route metadata only, and CORS echoes an origin only from the explicit opt-in list (`VANT_WEBHOOK_CORS_ORIGINS`; default empty = no browser cross-origin access).
- a route may pin its senders with `register({ allowSources: ['10.0.0.0/8', '127.0.0.1'] })` (IPv4 literal, IPv4 CIDR, or an exact IPv6 literal): a peer outside the list gets 403 before the body is read, and a malformed, non-array or empty list refuses at registration, because an empty allowlist would be a wall that lets nothing through.
- `webhooks.rotate(name, { windowMs })` mints a new secret and keeps the old one verifiable for the overlap window (default 24h, `previousValidUntil`), so a sender can switch without a dark period; `/info` publishes `allowSources`, `rotatedAt` and `previousValidUntil`, and still never the secret.

Routes are registered in process by `lib/webhooks.js`. There is no on-disk route registry. `vant webhooks list` explains this. `vant webhooks add`, `remove`, and `test` exit 2 with the same explanation. Registration and outbound sends are library calls:

```javascript
const webhooks = require('./lib/webhooks');

webhooks.register({ name: 'ci', source: 'github', secret: process.env.VANT_WEBHOOK_SECRET });
await webhooks.send('https://example.com/hook', { event: 'brain.update' });
```

Required env:

```bash
VANT_WEBHOOK_SECRET=xxx   # route secret fallback; each route may pass secret: instead
VANT_WEBHOOK_PORT=3467    # optional (default 3467)
VANT_WEBHOOK_BIND=127.0.0.1  # default loopback; set deliberately to widen
```

A route whose signed payload has no numeric timestamp is refused with 401 unless its route name is listed in `VANT_WEBHOOK_TSLESS_ALLOW`. Declare `timestampHeader` on a route when the sender puts a timestamp in a header. See [Replay Watermark](/vant/operations/replay-watermark).

The r/2 relay mounts `POST /relay` on this same receiver when `relay.enabled` is true. See [Relay](/vant/operations/relay) and [Relay Playbook](/vant/operations/relay-playbook).

Crew-bus events are also emitted as `webhook:crew.<type>` events you can subscribe to in-process.

## Scheduled Jobs

Use cron - schedules are interval timers in milliseconds (1000-86400000), not cron expressions:

```javascript
const cron = require('./lib/cron');

// Hourly sync
const sync = require('./lib/sync');
cron.schedule({
    id: 'hourly-push',
    interval: 3600000,
    handler: async () => {
        await sync.pushAll();
        console.log('Synced to GitHub');
    }
});
```

For pruning, use the real prune CLI on a schedule outside the process (cron tab or your scheduler of choice):

```bash
# Daily prune at 2am (system crontab)
0 2 * * * cd /path/to/vant && vant prune --stale-days=14 --force
```

(flags are `=`-joined, and `--force` is what takes it out of the default dry run)

## Call Vant from your own service

### Express example

The following route belongs in your own service. Vant does not ship an Express app or a `/webhook/trigger` endpoint.

```javascript
const vant = require('vant-os');
const sync = require('./lib/sync');
const { commit } = require('./lib/branch');

app.post('/webhook/trigger', async (req, res) => {
    const { action, params } = req.body;
    
    switch (action) {
        case 'learn':
            await vant.learn(params.key, params.content);
            break;
        case 'search':
            const results = await vant.think(params.query);
            return res.json(results);
        case 'commit':
            await commit('MyAgent', params.message);
            break;
        case 'sync':
            await sync.pushAll();
            break;
    }
    
    res.json({ success: true });
});
```

### Usage

```bash
# Learn something
curl -X POST https://your-domain.com/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{"action": "learn", "params": {"key": "test", "content": "Learned something!"}}'

# Search brain
curl -X POST https://your-domain.com/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{"action": "search", "params": {"query": "python"}}'
```

## Security

### Verify GitHub Signature

```javascript
const crypto = require('crypto');

const WEBHOOK_SECRET = process.env.VANT_WEBHOOK_SECRET;

function verifyGitHubSignature(payload, signature) {
    if (!signature) return false;
    const hmac = crypto.createHmac('sha256', WEBHOOK_SECRET);
    const digest = 'sha256=' + hmac.update(payload).digest('hex');
    const given = Buffer.from(signature);
    const expected = Buffer.from(digest);
    // timingSafeEqual throws on a length mismatch, and Buffer.from(undefined)
    // throws too: check both first, or a malformed header becomes a 500
    // instead of a 401.
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

app.post('/webhook', (req, res) => {
    const signature = req.headers['x-hub-signature-256'];
    
    if (!verifyGitHubSignature(JSON.stringify(req.body), signature)) {
        return res.status(401).json({ error: 'Invalid signature' });
    }
    
    // Process webhook
});
```

### API Key

```javascript
const API_KEY = process.env.MY_HOOK_API_KEY;

app.post('/webhook/trigger', (req, res) => {
    const key = req.headers['x-api-key'];
    
    if (key !== API_KEY) {
        return res.status(401).json({ error: 'Invalid API key' });
    }
    
    // Process request
});
```

---

## Use Cases

### GitHub Push -> Sync

Vant polls GitHub itself - run the watcher rather than a receiver:

```bash
vant watch --interval 30   # poll for changes every 30s
```

### Linear Issue -> Learn

```javascript
// On issue created, learn from it
app.post('/webhook/linear', async (req, res) => {
    const { issue } = req.body;
    await vant.learn('issues/' + issue.id, issue.description);
});
```

### Cron -> Prune

```bash
# Daily brain cleanup (system crontab)
0 2 * * * cd /path/to/vant && vant prune --force
```

---

## Related

- [CLI](/vant/reference/cli)
- [Sync](/vant/operations/sync)
- [Search](/vant/memory/search)
- [Relay](/vant/operations/relay)
- [Relay Playbook](/vant/operations/relay-playbook)
- [Replay Watermark](/vant/operations/replay-watermark)