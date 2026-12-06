---
version: 0.8.6
permalink: /operations/cron
layout: default
title: Cron
description: Cron - scheduled jobs inside Vant, their state, and how the scheduler degrades.
nav_order: 56
---

# Cron

Scheduled job execution.

## What

Run tasks on a repeating interval:

- Interval jobs ("every 30s" / 1000..86400000 ms)
- Compute and vectorization schedulers
- Event emitter hooks (on/once/off for bus events)

There is no cron-expression scheduler; for fixed system-time schedules ("daily at midnight"), drive the CLI below from a real crontab entry.

## Schedule

`lib/cron.js` exposes a scheduler backed by interval timers (not cron expressions). `vant.cron` returns it:

```javascript
const cron = require('vant-os').cron;

// Interval scheduling: interval is milliseconds (1000 - 86400000, 1 day max)
const id = cron.schedule({
    id: 'hourly-task',
    interval: 3600000,           // every hour
    handler: () => console.log('Hourly task')
});
```

There is no cron-expression parser - schedules are interval-based, and intervals outside 1s..1day are rejected (VAF-validated).

## Event Hooks

The module also exposes the shared event bus (this is `once('<event>')`, an EVENT listener - not a scheduler):

```javascript
cron.once('task:completed', (data) => {
    console.log('Fired once when a task completes');
});
```

## Stop

Cancel a scheduled task by id:

```javascript
cron.schedule({ id: 'hourly', interval: 3600000, handler: doWork });
cron.cancel('hourly');
```

## Status

List and inspect tasks:

```javascript
cron.list();            // all scheduled tasks
cron.status('hourly');  // one task's status
```

Every field answers a question a bare counter cannot: `runs` counts fires that actually RAN, while a command that could not spawn, a compute/embed refusal or a handler throw is `failures` (with `lastError` and `lastOutcome: 'error'`), never a run. `timeouts` counts the subset settled by a deadline and `lastTimedOut` is its timestamp. A tick that arrives while the previous fire is still running is SKIPPED, not run concurrently: `overlaps` counts the skips, `lastSkip` names the reason (`'overlap'`), a `task:skipped` event fires, and `inFlight` says a fire is running right now - `lastOutcome` keeps the last real fire's outcome, so a skip cannot disguise a success. A manual `cron.run(id)` settles the same fields (`lastRun`, `lastOutcome`, `nextRun`) as a timer fire, and `brain` names the brain the task is pinned to.

## Deadlines and retention

`lib/cron.js` exports `JobWorker` for in-process work queues (dream consolidation uses it). Each job has a deadline - 5 minutes by default, overridable per worker (`new JobWorker({ timeoutMs })`) or per job (`add(name, handler, payload, { timeoutMs })`; `0`/`Infinity` means no deadline). A hung job settles as `failed` with `timedOut: true` and `E_JOB_TIMEOUT`, the queue moves on, and `stats()` reports `timedOut`. Settled rows are pruned to `maxCompleted` (default 100), so a long-lived worker does not grow without bound; `stats()` reports how many were pruned.

Cron commands themselves run through `execFile` (never a shell) with a bounded child: 60s by default, overridable up to 600s. A timeout kills the child, settles the fire as failed and frees the slot, so a hung command cannot hold the queue forever. The argv is split quote-aware, so a quoted argument with spaces stays one argument; an unterminated quote or an empty command is refused when the job is added, not when it fires.

## Specialized Schedulers

```javascript
cron.scheduleCompute('nightly-embed', code, options);  // compute intervals
cron.scheduleEmbed('reindex', options);                // vectorization
```

## CLI

`vant cron` is also a routed command (see `vant cron --help`): `list` / `add <spec> <cmd>` / `remove <id>` / `run <id>` / `status`. Specs are interval-style ("30s", "10m", "2h", or ms integer). Jobs are scheduler slots in the invoking process - they are not persisted across restarts; for durable system-time schedules use a real crontab entry. `status` names runs, failures, timeouts, refusals, overlaps, `inFlight`, `lastRun`/`lastOutcome`/`lastError`/`lastSkip`, so "never ran" and "ran and failed" are different answers.

---

## Related

- [Events](/vant/operations/events) - Event system
- [Multi-Agent](/vant/multi-agent/agents) - Agent system