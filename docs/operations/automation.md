---
version: 0.8.6
permalink: /operations/automation
layout: default
title: Automation
description: Automation - scheduled jobs, event triggers, and the signed webhook receiver.
nav_order: 54
---

# Tutorial: Automation Setup

> Set up scheduled automation for your Vant brain

## What You'll Build

Automated workflows:
- Scheduled brain sync
- Periodic brain prune
- Health monitoring

## Scheduling Model

Vant's scheduler (`lib/cron.js`) is interval-based, not cron-expression based: `schedule({ id, interval, handler })` with interval in milliseconds (1000-86400000, 1 day max). Jobs are in-process slots and are not persisted across restarts. For day-of-week style schedules or persistence, use your system crontab and invoke the CLI.

## Basic Setup

### Schedule Sync

```javascript
const cron = require('./lib/cron');
const sync = require('./lib/sync');

// Sync brain every hour
cron.schedule({
    id: 'hourly-push',
    interval: 3600000,
    handler: async () => {
        await sync.pushAll();
        console.log('Brain synced');
    }
});
```

### Schedule Prune

Prune is a CLI verb - put it in your system crontab:

```bash
# Prune brain daily at 2am (a plain run is a preview; --force runs for real,
# and the threshold takes the '=' form - a bare '--stale-days 14' reads as the
# default, and --no-fluff only shapes a --list pass)
cd /path/to/vant && vant prune --force --stale-days=14
```

(If you must schedule it in-process, `cron.schedule` a handler that spawns `vant prune`.)

## Event Triggers

### On GitHub Push

Vant polls GitHub rather than receiving webhooks - run the watcher:

```bash
vant watch --interval 30
```

### On Schedule

```javascript
// Daily report
const cron = require('./lib/cron');
const vant = require('vant-os');

cron.schedule({
    id: 'daily-report',
    interval: 86400000,
    handler: async () => {
        const summary = await vant.think('What did I work on yesterday?');
        console.log('Summary:', summary);
        // Delivery is yours: the Telegram bot or vant webhooks can carry it
    }
});
```

## Advanced

### Queue Jobs

```javascript
const { Queue } = require('./lib/event');

const queue = new Queue({ concurrency: 2 });

// Register a processor first: a job with no processor fails by name.
queue.register('sync', async (data) => ({ synced: true, scope: data.scope }));

// Enqueue work - the queue runs it itself
const job = queue.enqueue('sync', { scope: 'incremental' });
console.log(queue.get(job.id).state);  // running, then completed or failed
```

---

## Webhooks

Vant ships an inbound webhook receiver (`lib/webhooks.js`) and an outbound sender. The receiver serves on port 3467 by default and accepts HMAC-signed custom routes.

- The CLI does not persist routes: `vant webhooks list` explains the in-process registry, and `vant webhooks add`, `remove`, and `test` exit 2 with the same explanation.
- Register routes in process with `webhooks.register({ name, source, secret, dispatch, ... })`; send with `await webhooks.send(url, payload)`.
- Requests POST to `<url>/<name>` with an HMAC signature. The ack reports `received`, `event`, `source`, `handlers`, `handlersFailed`, `delivered`, and `dispatched`; `delivered` is false when every subscriber throws.
- Identical signed bytes replay as 409. The dedupe ledger is durable per brain (`VANT_WEBHOOK_REPLAY_LEDGER` overrides the path; default TTL is 24h with a one-week ceiling). Stale envelopes refuse 401. Routes can pin senders with `allowSources` and rotate secrets with `webhooks.rotate(name, { windowMs })`.
- `GET /info/<name>` publishes non-secret route metadata only. CORS echoes an explicit origin allowlist from `VANT_WEBHOOK_CORS_ORIGINS`; the default is empty.
- Environment: `VANT_WEBHOOK_SECRET` (route fallback), `VANT_WEBHOOK_PORT` (default 3467), `VANT_WEBHOOK_BIND` (default 127.0.0.1), and `VANT_WEBHOOK_TSLESS_ALLOW` for signed payloads without a numeric timestamp. See [Replay Watermark](/vant/operations/replay-watermark).
- The r/2 relay mounts `POST /relay` on this receiver when `relay.enabled` is true. See [Relay](/vant/operations/relay) and [Relay Playbook](/vant/operations/relay-playbook).
- Crew-bus events are also emitted as `webhook:crew.<type>` events.

---

## Industrial router object (not built)

The industrial router object and its phase plan are recorded in [labs/prd-automation.md](https://github.com/dhaupin/vant/blob/axolotl/labs/prd-automation.md). Nothing in the tree consumes it yet, and no scheduled job uses it. The first planned slice is the P1 schema; `labs/prd-automation.md` names `tests/router-schema.test.js` as its future pin, but that test is not written yet.

## Related

See [Cron](/vant/operations/cron) and [Events](/vant/operations/events) for details.