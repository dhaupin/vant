---
version: 0.8.6
permalink: /operations/clock
layout: default
title: Clock
description: Wall time, monotonic time, the skew budget, and the freshness sites that still opt out.
nav_order: 74
---

# The clock: wall time, monotonic time, and the trust budget

> Status: the primitives and the guard are landed and pinned (`vant#637`). The
> guard has **no caller yet**: no subsystem samples it and no freshness decision
> refuses through it. The sites to rewire are named at the end, with line numbers.
> Nothing in this page claims those sites are protected today.

## The problem

Vant reads `Date.now()` in **916 executed places across 130 modules** (measured;
`node tests/clock.test.js` prints the live number). Wall time is correct for an
absolute stamp and wrong for a duration, because a wall clock can move:

- an NTP correction steps it;
- a suspended VM resumes with a stale clock;
- an operator with root sets it.

Two failures follow, and neither is logged today:

| Jump | What breaks | How it looks |
|---|---|---|
| backward | every recent signature looks **fresh** again | a replayed envelope is admitted |
| forward | every live hold and token looks **expired** | holds voided at once, tokens dead |

Both are one `settimeofday` away. `lib/clock.js` and `lib/clock-guard.js` exist so
that a freshness answer is a decision, not an arithmetic accident.

## The two readings

`lib/clock.js` is the one place that answers "now":

```js
const clock = require('./clock');
clock.nowWall();            // epoch ms - absolute stamps ONLY
clock.nowMono();            // ms, monotonic - durations ONLY
clock.deadlineIn(30_000);   // a monotonic deadline
clock.remaining(deadline);  // ms left, never negative
clock.nowIso();             // the one legal way to format "now" for a row
```

Rules:

1. **A stored timestamp is wall time.** A ledger row, a file mtime, a token's
   `expiresAt`: these must survive a restart, so they stay wall time.
2. **A duration is monotonic time.** A timeout inside the process, a hold's
   remaining life, a lease: use `deadlineIn()` / `remaining()`. A wall jump then
   cannot move it (pin C2).
3. **A freshness question goes through the guard.** "Is this nonce inside its
   TTL?" and "is this hold still live?" are questions whose answer a clock step
   can invert. Those call `lib/clock-guard.js`.

The source is injectable (`setSource`, `withSource`, `fake`), so a test drives a
1-hour jump in microseconds instead of sleeping. `withSource` restores the real
clock even when the body throws, so a failing test cannot leave the process on a
fake clock.

## The budget

`SKEW_BUDGET_MS = 5000`.

Five seconds is wider than an ordinary NTP correction and narrower than any replay
window this code should trust. It is deliberately **not** read from config: a knob
that widens the trust window at runtime is a way to make the guard quiet, which is
the one thing a guard must not offer.

## The guard

```js
const { createGuard } = require('./clock-guard');
const guard = createGuard({ emit: (row) => bus.emit(row.event, row) });

guard.observe();                      // sample wall + mono
guard.withinWindow(seenAtWall, ttlMs); // replay window: true | false | refuse
guard.isBefore(holdTimeoutWall);       // hold liveness: true | false | refuse
guard.isTrusted();
```

`observe()` compares `wallDelta - monoDelta`. Ordinary time moves both, so the
difference is zero; a step leaves the jump behind, signed. A jump beyond the
budget:

- marks the clock **untrusted**;
- emits one `security:clock` row carrying `jump_ms`, `direction` and `budget_ms`;
- makes every freshness decision **refuse** with `E_CLOCK_UNTRUSTED`, naming the
  decision, the jump and the budget.

Refusing is the point. Answering "still fresh" after a backward jump re-admits a
replay; answering "expired" after a forward jump voids a live hold. Guessing is
not available.

Trust returns after `SETTLE_MS = 60_000` of **monotonic** time with no further
jump. The window is monotonic, so the clock cannot shorten it, and a second jump
restarts it (pin C9b).

The event conforms to `vant.security-event/1` (`lib/security-event.js`) and is
built through `create()`, so it is a closed, frozen, bounded row that
`toJSONL()`/`fromJSONL()` round-trips (pin C6). It is deliberately **not** built
through `fromBusEvent()`: that adapter would derive the code
`SECURITY_EVENT_UNCLASSIFIED` from the payload, and a clock jump is exactly the
row an aggregator must be able to count.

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

The 5s budget and the 60s settle are the only two constants; both are in
`lib/clock.js` / `lib/clock-guard.js` with their reasons in prose.

## The opt-out census

Measured on this tree, executed `Date.now()` calls outside `lib/vendor` (comments
and prose are not counted):

**916 sites in 130 modules.** The worst offenders:

| Module | Sites | Why it is not a defect by itself |
|---|---|---|
| `lib/escrow.js` | 68 | mostly `timestamp:` on bus events and store rows (wall stamps - correct) |
| `lib/network.js` | 29 | retry/backoff bookkeeping and `isExpired()` |
| `lib/qos.js` | 28 | rate-limit windows (durations - the real rewiring candidates) |
| `lib/brain.js` | 26 | row stamps |
| `lib/teams.js` | 26 | row stamps |
| `lib/api.js` | 23 | relays, ride nonce TTL |
| `lib/audit.js` | 22 | ledger stamps (must stay wall) |
| `lib/cron.js` | 21 | schedule arithmetic (wall by design) |
| `lib/msg.js` | 21 | row stamps |
| `lib/consensus.js` | 20 | vote windows |
| `lib/lock.js` | 19 | stale-lock age (file mtime - wall by design, see below) |
| `lib/sudo.js` | 18 | grant TTL expiry (the real rewiring candidates) |

Two families are **not** defects and should not be "fixed":

- **Row stamps.** A ledger row, an audit row, a bus payload's `timestamp:` is an
  absolute instant a human reads after a restart. Wall time is the right answer.
- **File-age decisions.** `lib/lock.js` decides staleness from a lockfile's mtime,
  which is wall time on disk. A monotonic clock cannot answer a question about a
  file another process wrote. The grace window (`staleMs + graceMs`) is the
  existing mitigation.

## The sites to rewire (not done)

These answer a **freshness** question from wall time. Each needs
`guard.observe()` at a sampling point (a timer, or the top of the call) and the
decision routed through `guard.withinWindow()` / `guard.isBefore()`:

| Site | Decision |
|---|---|
| `lib/api.js:1182` `_relayNonceTouched()` | ride nonce replay window (`RIDE_NONCE_TTL_MS` = 10 min, cap 4096) |
| `lib/api.js:1363` `rideAnswer()` | the refusal that answers "this nonce was already used" |
| `lib/escrow.js:1649` `_checkHold()` | `Date.now() > hold.timeout` - a forward jump voids a live hold |
| `lib/escrow.js:751` `load()` prune | the same comparison at load, so expired holds do not hydrate |
| `lib/habitat.js:1161` `verifyToken()` | `Date.now() > record.expiresAt` - bearer token expiry |
| `lib/sudo.js:754`, `897`, `1044` | TTL grant expiry and revalidation |
| `lib/persistent-grants.js:265` | `g.expires_at > now` - durable grant listing |
| `lib/memory.js:284` `_isExpired()` | memory row TTL |
| `lib/network.js:475` `isExpired()` | the generic age helper every caller inherits |

Rewiring is a behaviour change with an operator consequence: a process that has
just seen a clock jump will **refuse** these decisions for 60s instead of
answering. That is the intended posture, but it belongs to an operator decision,
not to a silent landing. Until then this page is the honest record: the guard is
proven, the call sites are not protected.

## Not wired

- No timer samples the shared guard (`require('./clock-guard').shared()` is
  built but nobody calls `observe()`).
- No `security:clock` row reaches the audit ledger or `lib/event-wiring.js`.
- `lib/qos.js` rate-limit windows still measure with `Date.now()`: a backward jump
  widens a window, a forward jump empties it. Same class, separate issue.
