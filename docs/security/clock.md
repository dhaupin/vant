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
in [Clock](/operations/clock). This page states the rule a caller depends on.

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
as a jump found by a sample.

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

## What this does not change

The guard has no caller in the tree yet. `lib/api.js`, `lib/escrow.js`,
`lib/sudo.js` and the rest still answer freshness questions from `Date.now()`
directly, and [Clock](/operations/clock) lists those sites. This page does not
claim that they are protected. It states what the guard does when a caller does
use it.

## Pins

`tests/clock-window.test.js` holds seven pins on a fake clock, so a one hour jump
costs no wall time. Six of them fail against the pre-fix decision path.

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
