---
version: 0.8.6
permalink: /adr/0009-fail-closed-clock
layout: default
title: "ADR 0009: A freshness decision that cannot be trusted refuses"
description: The guard samples wall against monotonic time before it answers, a backward step refuses, and a stamp from the future is not fresh.
nav_order: 150
---

# ADR 0009: A freshness decision that cannot be trusted refuses

## Status

Accepted. The guard is built and pinned, and most expiry and TTL callers now use it; webhook replay and seal-age checks are the remaining gap this record states rather than hides.

## Context

Freshness, replay windows and hold expiry all compare two wall-clock readings. That is safe only while the clock moves forward at the rate it claims. A backward step makes a stamp look newer than it is, so a replayed message lands inside its window again. A forward step expires honest traffic early. A stamp taken on another host can be ahead of this clock by a small amount, which is normal, or by a large amount, which is not.

The guard existed and answered from an in-memory flag. Nothing set the flag, so every decision passed through any jump, and `now - atWall <= maxAgeMs` read a future stamp as fresh because the age went negative.

## Decision

- A decision **samples for itself**. `assertTrusted()` takes a reading before it answers, so a caller that only asks `withinWindow()` or `isBefore()` is still covered, and a caller can no longer forget the sample.
- A jump past the tolerance makes the clock **untrusted**, and a decision on an untrusted clock refuses with `E_CLOCK_UNTRUSTED` instead of guessing. The refusal names the decision and carries the measured step.
- A stamp more than the budget ahead of this clock refuses with `E_CLOCK_STAMP_FUTURE`. A stamp inside the budget still answers, so ordinary rounding between hosts is not a red build.
- Waiting out the settle window **does not launder a replay**: a stamp recorded before a backward step stays future-dated against the corrected clock.
- A bad argument (a negative age, an inverted pair) is `E_CLOCK_DURATION`, not a silent comparison.

## Consequences

Every decision now costs one pair of clock readings, and a host that steps its clock stops serving freshness-dependent work until the clock is trusted again. That is the trade: a stopped door during a clock fault, instead of an open door during one. The guard does not fix the clock and does not judge an absolute time; it says whether this process may compare two readings right now.

The guard is now called by the expiry and TTL seams in escrow, sudo, QoS, network, memory, persistent grants, habitat tokens, and the REST relay ride. The remaining named gap is webhook freshness: the replay window and seal-age check in `lib/webhooks.js` still compare `Date.now()` directly, as stated in [Known Gaps](/vant/security/known-gaps).

## Alternatives rejected

- Trust `Date.now()` and clamp a negative age to zero. It hides the backward step and keeps the replay working.
- Use `process.hrtime` alone. It cannot date a stamp that arrived from another host, because it has no relation to wall time.
- Refuse a stamp from the future always. Two healthy hosts differ by a second or two, so that rule would refuse honest traffic.

## Evidence

- `lib/clock-guard.js` line 54: `E_CLOCK_UNTRUSTED`; line 55 `E_CLOCK_STAMP_FUTURE`; line 169 `assertTrusted`, which calls `observe()` at line 170 before it answers.
- `lib/clock-guard.js` line 185 and line 210: `withinWindow` and the hold check (`isBefore`) call `assertTrusted`, so the decision cannot skip the sample.
- `lib/clock-guard.js` line 236: the shared guard a caller adopts.
- `tests/clock-window.test.js`: the pins, six of which fail against the pre-fix guard, with one labelled control.
- `docs/security/known-gaps.md` line 24 (row "Webhook freshness trusts the wall clock"): the remaining wall-clock gap beside the decision.
- `lib/escrow.js` lines 110 to 113: one caller seam that requires the guard and creates it, and line 117 asserts trust before the expiry decision.
