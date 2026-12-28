---
version: 0.8.6
permalink: /security/clock
layout: default
title: Clock windows
description: A freshness answer needs a look at the clocks, not a flag a caller set. This page states when a replay window or a hold liveness check refuses.
nav_order: 92
---

# Clock windows and the decision law

`lib/clock.js` gives the two readings. `lib/clock-guard.js` decides whether a
freshness answer may be given at all. The primitives and the budget are described
in [Clock](/vant/operations/clock). This page states the rule a caller depends on.

## The law

A decision samples. `withinWindow()` and `isBefore()` take their own reading of
the wall clock and the monotonic clock before they answer. A caller does not have
to remember to sample, and a caller that does not sample cannot get an answer
through a jump.

The first shape of the guard left the sample to the caller. A consumer that only
asked `withinWindow()` answered "still fresh" after a backward step, because no
reading had ever compared the two clocks. The guard was trusting a flag that
nobody set.

## When a decision refuses

| Situation | Answer |
|---|---|
| no jump, stamp inside the window | `true` or `false`, as arithmetic says |
| a jump beyond the budget, inside the settle window | refuse `E_CLOCK_UNTRUSTED` |
| a stamp ahead of the clock by more than the budget | refuse `E_CLOCK_STAMP_FUTURE` |
| a jump, after the monotonic settle window | answers again, and the jump is still in the record |

`E_CLOCK_UNTRUSTED` names the decision, the size of the jump and the budget. The
guard raises one `security:clock` row with code `CLOCK_SKEW_EXCEEDED` and the
signed jump in milliseconds. A jump found by a decision is reported the same way
as a jump found by a sample. The shared sampler's periodic timer emits
`CLOCK_SAMPLE_FAILED` when a sample throws or a guard row is malformed, so a
broken clock source is a visible refusal rather than a silent gap in the ledger.

## A stamp from the future

`now - atWall` is negative when the stamp is ahead of the clock. The earlier
comparison read a negative age as "inside the window", so a future stamp was the
freshest answer available. A backward step produces the same reading for every
stamp recorded before it.

The budget is the tolerance. A stamp up to 5 seconds ahead still answers, which
covers ordinary rounding between two processes. A stamp further ahead refuses
`E_CLOCK_STAMP_FUTURE` with `aheadMs` and the budget in the details.

Waiting out the settle window does not launder a replay. A stamp recorded before
a backward step stays in the future of the corrected clock, so the window
refuses it as future-dated even when the clock is trusted again.

## The callers

Nine modules ask the guard now. Three shipped first; the five sites from wave
2 (`vant#637`) followed; the webhook lane joined next (T1126-VANT-8ZHVF). Each
one is an answer whose wrong direction is a security promise.

### Authority, rate and relay

| Site | The decision | The wrong direction | Refusal on an untrusted clock |
|---|---|---|---|
| `lib/sudo.js` `can()` | is a TTL escalation grant still live? | a backward step re-admits a grant that ended | the check answers `false` and writes a `grant_clock_untrusted` row; the grant is neither honoured nor revoked, so a live task keeps it |
| `lib/qos.js` `RateLimiter.check()` | is this client inside its window? | a forward step empties the window and a flood is admitted | the check answers `false` (not admitted, the limiter's existing refusal path), warns once per window, and emits `qos:clock-untrusted` |
| `lib/api.js` `_rideReplayDecision()` | was this ride nonce seen inside its TTL? | a forward step expires every nonce and a captured ride rides again | the ride is refused with `E_RIDE_CLOCK_UNTRUSTED`, and `_relayStats.rideClockRefused` counts it |

### Network, memory, escrow, grants and habitat

| Site | The decision | The wrong direction | Refusal on an untrusted clock |
|---|---|---|---|
| `lib/network.js` `isExpired()` | is a cached response or freshness stamp still live? | a forward step makes a stale stamp look fresh | throws `E_CLOCK_UNTRUSTED`; `network.clockRefusals()` counts it |
| `lib/memory.js` `_isExpired()` | is a TTL row or cache entry still live? | a forward step empties a live row | throws `E_CLOCK_UNTRUSTED`; `recall()` propagates the refusal instead of reporting a miss; `memory.clockRefusals()` counts it |
| `lib/escrow.js` hold, approval, prune and spend-rate checks | is a hold live, an approval still valid, the load-time prune safe, and the spend-rate window inside its span? | a forward step voids a live hold or approval; a backward step re-admits an approval or window | throws `E_CLOCK_UNTRUSTED`; the load-time prune deletes nothing; the approval mint and check read the same clock surface; `escrow.clockRefusals()` counts it |
| `lib/persistent-grants.js` `allows()` and `list({ activeOnly })` | has a durable grant expired? | a backward step revives an expired grant | throws `E_CLOCK_UNTRUSTED`; `grants.clockRefusals()` counts it |
| `lib/habitat.js` `verifyToken()` and `context()` | has a token or cached identity expired? | a backward step re-admits an expired token; a forward step serves a cached identity past its token | throws `E_CLOCK_UNTRUSTED`; `Habitat.clockRefusals()` counts it |

### Webhooks

| Site | The decision | The wrong direction | Refusal on an untrusted clock |
|---|---|---|---|
| `lib/webhooks.js` replay, freshness, watermark, sweep and rotation checks | is a signed request or seal inside its window, is a replay mark still inside its TTL, and is the rotation overlap still open? | a forward step widens a replay window or makes a stale seal look fresh; a backward step re-admits a seen signature | a door refusal answers HTTP 401 with `code: "E_CLOCK_UNTRUSTED"`; `webhooks.clockRefusals()` counts it and `webhooks._resetWebhookClockGuard()` resets the guard |

Each site keeps one guard and makes a new one when the clock source changes. A
pin that installs `clock.fake()` therefore gets a new baseline instead of an
apparent jump on its first decision. The reset seams are
`sudo._resetClockGuard()`, `qos._resetRateLimiterClockGuard()`,
`api._resetRideClockGuard()`, `network._resetNetworkClockGuard()`,
`memory._resetMemoryClockGuard()`, `escrow._resetEscrowClockGuard()`,
`grants._resetGrantsClockGuard()`, `Habitat._resetHabitatClockGuard()` and
`webhooks._resetWebhookClockGuard()`. The matching refusal counts are
`clockRefusals()` on each module or class (including `webhooks.clockRefusals()`),
and `_relayStats.rideClockRefused` for the relay ride.

The ordinary clock is unchanged. A live grant authorises, a client inside its
window is admitted, and a fresh nonce is accepted. The refusal appears only
while the wall reading and the monotonic reading disagree past the budget, and
it ends when the clock settles.

## What this does not change

Wall clock reads stay for absolute stamps and file ages (see
[Clock](/vant/operations/clock)). All nine callers above ask the guard now. The
webhook lane was the last freshness path named as uncovered in Known Gaps and
is closed (T1126-VANT-8ZHVF, pinned by `tests/open-gap-webhook-clock.test.js`).

## Pins

`tests/clock-window.test.js` holds seven pins on a fake clock, so a one hour jump
costs no wall time. Six of them fail against the pre-fix decision path.

`tests/clock-callers.test.js` holds ten pins over the three callers. Four are
discriminating (a grant honoured through a backward step, a grant ended by a
forward step, a flood admitted after a forward step, a ride admitted after a
forward step); the other six are controls that grade the ordinary path and the
return of trust after the settle. Every jump is injected, so the suite costs no
wall time.

`tests/clock-callers-wave2.test.js` holds 15 pins over the five wave-2 callers,
including controls and the approval-stamp pairing pin E10. Every jump is
injected, so this suite also costs no wall time.

`tests/open-gap-webhook-clock.test.js` holds seven pins over the webhook lane:
replay, declared-header and seal freshness, the HTTP sealed intake and the
rotation overlap all refuse typed after a jump, with one trusted-clock control.

| Pin | Claim |
|---|---|
| W1 | a replay-window decision samples by itself and refuses after a backward jump |
| W2 | a hold-liveness decision samples by itself and refuses after a forward jump |
| W3 | a stamp from the future refuses instead of reading as fresh |
| W4 | control: a stamp inside the budget or inside the window still answers |
| W5 | trust returns through the decision path after the monotonic settle |
| W6 | a jump found by a decision raises the row and the skew record |
| W7 | a pre-jump stamp stays unusable after the settle |

`tests/clock.test.js` holds the 13 pins for the readings, the budget, the settle
and the event shape.
