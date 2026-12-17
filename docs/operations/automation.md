---
version: 0.8.6
permalink: /operations/automation
layout: default
title: Automation
description: Automation - triggers and schedules you can hang brain work on, no cron daemon required.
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

// Enqueue work - the queue runs it itself
const job = queue.enqueue('sync', { priority: 'high' });
console.log(queue.get(job.id).state);  // track completion
```

---

## Industrial router object (defined, not built)

The industrial lane (`labs/prd-automation.md`) defines three things that are **not in code and not scheduled**:

- **Router object = horcrux**: one encrypted stone per part-step, content-addressed by sha256 over `{nsc9, seq, prev, step, payload}`, owned by the part, immutable and superseded rather than edited, with typed refusals (`E_ROUTER_ADDRESS` / `E_ROUTER_SHAPE` / `E_ROUTER_VERIFY`).
- **Zero-resource ingest**: a node validates length and checksum only, persists the artifact plus an `ingest.jsonl` receipt, and forwards on its next pass. A refused forward is a visible gap, never a silent drop.
- **Industrial carrier ladder**: GS1-128 and Code128 are DECLARED-ABSENT today; `qr`, `svg`/`stone`, `json` and `nsc9` are the real `lib/carriers.js` lanes the ladder rides.

Gate: nothing in the tree consumes a router object yet, and the owner ruling puts this arc behind the security wave. Do not build on these rows. When it is picked up, the first slice is the PRD's P1 schema, pinned by `tests/router-schema.test.js`.

## Related

See [Cron](/vant/operations/cron) and [Events](/vant/operations/events) for details.