---
version: 0.8.6
permalink: /operations/clock
layout: default
title: Clock
description: Wall time, monotonic time, the skew budget, and the freshness decisions that refuse while the clock is untrusted.
nav_order: 74
---

# The clock: wall time, monotonic time, and the trust budget

> Status: the primitives and the guard are landed and pinned (`vant#637`). Nine modules now ask the guard before answering a freshness question: `sudo`, `qos`, `api`, `escrow`, `persistent-grants`, `habitat`, `memory`, `network` and `webhooks`. A decision refuses with `E_CLOCK_UNTRUSTED` while the clock is untrusted.

## The problem

Vant reads `Date.now()` in **975 executed places across 146 modules** (measured on 2026-12-28; `node tests/clock.test.js` prints the live number). Wall time is correct for an absolute stamp and wrong for a duration, because a wall clock can move:

- an NTP correction steps it;
- a suspended VM resumes with a stale clock;
- an operator with root sets it.

Two failures follow if a freshness answer trusts wall time alone:

| Jump | What breaks | How it looks |
|---|---|---|
| backward | every recent signature looks **fresh** again | a replayed envelope is admitted |
| forward | every live hold and token looks **expired** | holds voided at once, tokens dead |

Both are one `settimeofday` away. `lib/clock.js` and `lib/clock-guard.js` exist so that a freshness answer is a decision, not an arithmetic accident.

## The two readings

`lib/clock.js` is the one place that answers "now":

```js
const clock = require('./lib/clock');
clock.nowWall();            // epoch ms - absolute stamps ONLY
clock.nowMono();            // ms, monotonic - durations ONLY
clock.deadlineIn(30_000);   // a monotonic deadline
clock.remaining(deadline);  // ms left, never negative
clock.nowIso();             // the one legal way to format "now" for a row
```

Rules:

1. **A stored timestamp is wall time.** A ledger row, a file mtime, a token's `expiresAt`: these must survive a restart, so they stay wall time.
2. **A duration is monotonic time.** A timeout inside the process, a hold's remaining life, a lease: use `deadlineIn()` / `remaining()`. A wall jump then cannot move it (pin C2).
3. **A freshness question goes through the guard.** "Is this nonce inside its TTL?" and "is this hold still live?" are questions whose answer a clock step can invert. Those call `lib/clock-guard.js`.

The source is injectable (`setSource`, `withSource`, `fake`), so a test drives a 1-hour jump in microseconds instead of sleeping. `withSource` restores the real clock even when the body throws, so a failing test cannot leave the process on a fake clock.

## The budget

`SKEW_BUDGET_MS = 5000`.

Five seconds is wider than an ordinary NTP correction and narrower than any replay window this code should trust. It is deliberately **not** read from config: a knob that widens the trust window at runtime is a way to make the guard quiet, which is the one thing a guard must not offer.

## The guard

```js
const { createGuard } = require('./lib/clock-guard');
const guard = createGuard({ emit: (row) => bus.emit(row.event, row) });

guard.observe();                      // sample wall + mono
guard.withinWindow(seenAtWall, ttlMs); // replay window: true | false | refuse
guard.isBefore(holdTimeoutWall);       // hold liveness: true | false | refuse
guard.isTrusted();
```

`assertTrusted()` samples the clocks on every call, so a decision cannot answer through a jump and a caller does not have to remember to sample first. `observe()` compares `wallDelta - monoDelta`. Ordinary time moves both, so the difference is zero; a step leaves the jump behind, signed. A jump beyond the budget:

- marks the clock **untrusted**;
- builds one conforming `security:clock` row carrying `jump_ms`, `direction` and `budget_ms` and passes it to the caller's `emit` when one was supplied;
- makes every freshness decision **refuse** with `E_CLOCK_UNTRUSTED`, naming the decision, the jump and the budget.

Refusing is the point. Answering "still fresh" after a backward jump re-admits a replay; answering "expired" after a forward jump voids a live hold. Guessing is not available.

Trust returns after `SETTLE_MS = 60_000` of **monotonic** time with no further jump. The window is monotonic, so the clock cannot shorten it, and a second jump restarts it (pin C9b).

The event conforms to `vant.security-event/1` (`lib/security-event.js`) and is built through `create()`, so it is a closed, frozen, bounded row that `toJSONL()`/`fromJSONL()` round-trips (pin C6). It is deliberately **not** built through `fromBusEvent()`: that adapter would derive the code `SECURITY_EVENT_UNCLASSIFIED` from the payload, and a clock jump is exactly the row an aggregator must be able to count.

`createSampler()` wraps the shared guard (or an injected guard) in a periodic sampler: an immediate baseline sample, then an unref'd timer every 1 s by default (bounded 1 ms to 60 s, injectable for tests). Healthy samples emit nothing. A trip emits one conforming `security:clock` row, deduplicated per untrusted episode and rate-limited to one row per 60 s of monotonic time; a thrown source or malformed verdict becomes one `CLOCK_SAMPLE_FAILED` row instead of escaping the timer. `start()`, `stop()` and the shared singleton (`startSharedSampler()` / `stopSharedSampler()`) are idempotent and leave no timer behind.

`lib/event-wiring.js` owns the persistence side: `wire()` calls `startClockSampler()`, which listens for `security:clock` and writes the already-conforming row through `audit.log` (and emits it on the bus). `isWired('security:clock')` is true once wired, and `stopClockSampler()` detaches the shared sampler cleanly.

## The callers

Nine modules ask the guard before answering a freshness question. All nine now compute their live durations with monotonic deadlines and ask the guard for the freshness decision; persisted row stamps stay wall time. Each decision names itself in the call, so a refusal names the check that refused.

| Module | Decision that asks the guard |
|---|---|
| `lib/sudo.js` `can()` | is a TTL escalation grant still live? |
| `lib/qos.js` `RateLimiter.check()` | is this client inside its rate window? |
| `lib/api.js` `_rideReplayDecision()` | was this ride nonce seen inside its TTL? |
| `lib/escrow.js` | hold timeout, load-time hold prune, approval window, spend-rate window |
| `lib/persistent-grants.js` `list({ activeOnly })` | is a durable grant still live? |
| `lib/habitat.js` `verifyToken()` and `context()` | is a token or cached identity still live? |
| `lib/memory.js` `_isExpired()` | has a TTL row expired? |
| `lib/network.js` `isExpired()` | is this stamp older than its window? |
| `lib/webhooks.js` | replay window, replay sweep/hydrate/flush, watermark advance, request/seal freshness and rotation overlap |

The guard is created lazily per module and re-created when the clock source changes, so a test that installs `clock.fake()` takes a fresh baseline instead of seeing an apparent jump on its first decision. Caller suites are `tests/clock-callers.test.js`, `tests/clock-callers-wave2.test.js` and `tests/open-gap-webhook-clock.test.js`.

## What is proven

`tests/clock.test.js`, 13 pins, every one on a fake clock (no sleeps):

| Pin | Claim |
|---|---|
| C2 | a 1h wall jump does not move a deadline |
| C4 | (a) a backward jump does **not** re-admit a replayed envelope - it refuses |
| C5 | (b) a forward jump does **not** silently void a live hold - it refuses |
| C6 | (c) the jump raises the conforming row, with its size and direction |
| C7 | (d) a drift **inside** the budget refuses nothing |
| C8 | ordinary time passing never trips the guard |
| C9 / C9b | trust returns after the monotonic settle window; a second jump restarts it |
| C10 | bad input is a typed refusal, not a raw throw |
| C12 | neither new module reads `Date.now()` itself |

The 5s budget (`SKEW_BUDGET_MS`) and the 60s settle (`SETTLE_MS`) are the core window constants in `lib/clock.js` / `lib/clock-guard.js` with their reasons in prose. The sampler also defines `SAMPLE_INTERVAL_MS=1000`, `MAX_SAMPLE_INTERVAL_MS=60000` and `SAMPLE_DEDUPE_MS=60000`.

## The opt-out census

Measured on 2026-12-28, executed `Date.now()` calls outside `lib/vendor` (comments and prose are not counted):

**975 sites in 146 modules.** The worst offenders:

| Module | Sites | Why it is not a defect by itself |
|---|---|---|
| `lib/escrow.js` | 63 | wall stamps and UTC day boundaries (live windows are monotonic) |
| `lib/cron.js` | 35 | schedule arithmetic (wall by design) |
| `lib/brain.js` | 29 | row stamps |
| `lib/teams.js` | 27 | row stamps |
| `lib/audit.js` | 25 | ledger stamps (must stay wall) |
| `lib/consensus.js` | 25 | vote windows and row stamps |
| `lib/agents/work.js` | 24 | work-item timestamps |
| `lib/msg.js` | 22 | row stamps |
| `lib/mcp.js` | 20 | row stamps and request timestamps |
| `lib/lock.js` | 19 | stale-lock age (file mtime - wall by design, see below) |
| `lib/vaf.js` | 19 | persisted `until` wall stamps and Retry-After display |
| `lib/network.js` | 18 | retry/backoff bookkeeping and wall stamps (expiry is monotonic) |
| `lib/sudo.js` | 13 | grant wall stamps and audit rows (TTL deadline is monotonic) |
| `lib/api.js` | 10 | relay and row stamps (ride nonce TTL is monotonic) |
| `lib/memory.js` | 9 | persisted row stamps (TTL deadlines are monotonic) |
| `lib/qos.js` | 0 | moved to `clock.nowMono()` for every duration in vant#810 - the census row is kept at zero so a new wall-clock duration shows up as a diff |

Two families are **not** defects and should not be "fixed":

- **Row stamps.** A ledger row, an audit row, a bus payload's `timestamp:` is an absolute instant a human reads after a restart. Wall time is the right answer.
- **File-age decisions.** `lib/lock.js` decides staleness from a lockfile's mtime, which is wall time on disk. A monotonic clock cannot answer a question about a file another process wrote. The grace window (`staleMs + graceMs`) is the existing mitigation.

## What remains

- **Caller-local guards still detect at decision time.** Each module keeps its own guard, so a decision after a jump refuses immediately even before a timer tick; the shared sampler records trips in the ledger within one sampling interval and is the only emitter.
- **Cross-process and legacy rows fall back to wall expiry.** A monotonic origin cannot survive a process boundary, so persisted or foreign rows use their wall `expiresAt`/`expires_at` stamp (escrow and memory keep monotonic deadlines for rows minted in this process; loaded rows fall back). Audit/event timestamps and `lib/lock.js` file mtimes stay wall time by design.
- **The opt-out census above is a baseline measure.** It counts every executed `Date.now()` call, including the wall stamps above; a duration left on wall arithmetic is a defect, not a census entry to preserve.
