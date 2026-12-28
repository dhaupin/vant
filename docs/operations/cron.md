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

`lib/cron.js` exposes a scheduler backed by interval timers (not cron expressions). The package root does not export `cron` in v0.8.6; require the module directly:

```javascript
const cron = require('./lib/cron');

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

## Single flight

Two processes that share a brain each hold their own task table, so the `inFlight` flag above cannot see the other one: both timers fired and both handlers ran. Every run now takes a durable per-job CLAIM before the handler is called (`lib/single-flight.js`), stored in the brain's state directory at `state/cron-leases/`. The claim is created atomically, so exactly one contender wins it.

- a second runner is refused with `E_JOB_LEASED` and told who holds the claim (`holder.pid`, `host`, `at`, `expiresAt`); the refused fire runs nothing, counts on `skips`, and sets `lastSkip: 'leased'`
- a claim is a LEASE with a TTL (60s by default, `leaseTtlMs` per job). A running job renews it by heartbeat, so a long fire is not taken over
- a claim left by a dead holder expires. The next runner takes it over through an atomic rename and verifies its own token landed, so two takers cannot both win, and the takeover is written to the audit ledger as `cron:lease:takeover` with the previous holder and the reason
- a claim that cannot be read is not free: it blocks until its file is older than the TTL, then is taken over through the same audited path, so a torn claim cannot wedge a job forever
- a claim that cannot be written fails CLOSED: the job does not run without one, because an unclaimed run is the duplicate side effect this exists to stop

The lease is visible: `cron.list()` and `cron.status(id)` carry `lease` (`held`, `holder`, `expiresAt`, `remainingMs`, `expired`) or `null`, `skips` counts refused fires, and `cron.inspectLease(id)` reads the claim file directly. `vant cron list` prints the holder and the skip count.

The honest limit: a claim coordinates processes that share a brain directory. Two installs with separate brain directories share no file, so this is not a mesh-wide election.

## Scheduled authority

A timer is unattended authority: the handler runs later, with whatever the process holds then, and nobody is present to authorise it. So a schedule record carries four facts, and two verdicts use them.

The record:

- `creator` - who minted the job (an explicit `authority.creator`, else the current agent, else the operator)
- `capabilities` - the set it was granted. `null` is ROOT: the operator / the process posture, exactly as before. An array is an explicit set
- `capability` - what the job needs. An undeclared job runs code, so the honest default is `canExecute`
- `expiresAt` - when the grant lapses

```javascript
cron.schedule({
    id: 'nightly-reindex',
    interval: 3600000,
    handler: reindex,
    authority: { creator: agentId, capability: 'canWrite', expiresAt: '30d' }
});
```

The verdicts:

- `schedule()` refuses a capability the creator does not hold (`E_CRON_AUTHORITY_DENIED`), and nothing is armed. A `['canRead']` agent can arm a job that DECLARES `canRead`, not one that runs code.
- A fire is graded against the INTERSECTION of the creation-time snapshot and the creator's current set, so a revoked capability stops firing and a widened one never widens the job. A lapsed grant refuses with `E_CRON_AUTHORITY_EXPIRED`. Either refusal is counted on `refusals`, emitted as `task:authority-refused`, and written to the ledger as `cron:authority-refused`; `lastRefusal` and `lastRefusalRecorded` carry the verdict and whether its evidence landed.
- A manual `cron.run(id)` takes the same verdict. `vant cron grant <id> --for 30d --by <you>` renews it, and a renewal can only NARROW the set.

Defaults and compatibility:

- an agent-minted grant lapses after 30 days unless it is renewed. An operator job (ROOT) has no default expiry: the operator is the process that owns the timer.
- an agent-minted grant that cannot be written to the ledger is NOT armed (`E_CRON_AUTHORITY_UNAUDITED`). An operator job still schedules, and `recorded: false` says the row is missing.
- a record with NO authority block - one minted by an older binary, or restored by horcrux - keeps firing as it always did and `list()` marks it `legacy: true`. Refusing them would stop every backup a stock install already armed.
- an expiry a restored record cannot read is treated as EXPIRED, not as "never": a tampered record cannot buy itself a free grant.

The honest limit: the verdict grades the JOB's declared capability. A handler's own lib calls are still gated by the process posture and the sandbox, because an in-process identity held across an `await` is the attribution bug `brain.withActiveBrain` refuses. A job is graded at the boundary; it does not get a per-call capability context.

`cron.status(id)` and `cron.list()` carry the whole block as `authority`, and `vant cron list` prints the creator, the set, the needed capability and the expiry per job.

## Deadlines and retention

`lib/cron.js` exports `JobWorker` for in-process work queues (dream consolidation uses it). Each job has a deadline - 5 minutes by default, overridable per worker (`new JobWorker({ timeoutMs })`) or per job (`add(name, handler, payload, { timeoutMs })`; `0`/`Infinity` means no deadline). A hung job settles as `failed` with `timedOut: true` and `E_JOB_TIMEOUT`, the queue moves on, and `stats()` reports `timedOut`. Settled rows are pruned to `maxCompleted` (default 100), so a long-lived worker does not grow without bound; `stats()` reports how many were pruned.

Cron commands themselves run through `execFile` (never a shell) with a bounded child: 60s by default, overridable up to 600s. A timeout kills the child, settles the fire as failed and frees the slot, so a hung command cannot hold the queue forever. The argv is split quote-aware, so a quoted argument with spaces stays one argument; an unterminated quote or an empty command is refused when the job is added, not when it fires.

## Specialized Schedulers

```javascript
cron.scheduleCompute('nightly-embed', code, options);  // compute intervals
cron.scheduleEmbed('reindex', options);                // vectorization
```

## CLI

`vant cron` is also a routed command (see `vant cron --help`): `list` / `add <spec> <cmd>` / `remove <id>` / `run <id>` / `grant <id> --for 30d --by <you>` / `status`. `list` prints each job's authority and expiry (`grant` takes `30d` / `12h` / `45m` / `90s`, and only ever narrows the set). Specs are interval-style ("30s", "10m", "2h", or ms integer). Jobs are scheduler slots in the invoking process - they are not persisted across restarts; for durable system-time schedules use a real crontab entry. Because each CLI invocation is its own process, a job added by `vant cron add` is gone when that command exits; use `cron.schedule()` inside a long-lived process for jobs that `list`, `remove`, `run` or `grant` must see. `cron.status(id)` names runs, failures, timeouts, refusals, overlaps, skips, `inFlight`, the `lease`, `lastRun`/`lastOutcome`/`lastError`/`lastSkip`, so "never ran", "ran and failed" and "refused because another process held the claim" are different answers. The `vant cron status` CLI prints the process task count, and `vant cron list` prints each job's lease, skip count, and authority.

---

## Related

- [Events](/vant/operations/events) - Event system
- [Multi-Agent](/vant/multi-agent/agents) - Agent system