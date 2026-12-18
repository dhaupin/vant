---
version: 0.8.6
permalink: /adr/0010-quarantine-with-a-clock
layout: default
title: "ADR 0010: A skipped test carries a name, a reason and a clock"
description: A quarantined suite needs an owner and an expiry, the register may not outlive the skip, and the gate that checks both runs in CI.
nav_order: 151
---

# ADR 0010: A skipped test carries a name, a reason and a clock

## Status

Accepted. The register, the gate and the CI step are in place; the flake-rate half of the issue is still open.

## Context

The usual answer to a flaky security test is a skip. A skip is invisible in a summary, indistinguishable from a pass, and permanent in practice: the suite keeps its name, stops looking, and the wall stays green. The house already paid for this twice, with a suite that needed `ss` and a suite that lost a port race.

A register with no clock is the same defect one layer up. It records that a gap exists, then never asks anyone to close it.

## Decision

- Every literal skip in `tests/` must be named in **`tests/quarantine.json`** with an owner, a reason of at least ten characters, an opened date and an expiry date.
- The default window is **31 days**, which is a 30-day policy with one day of allowance so a laptop and CI cannot disagree about midnight. A maintainer may extend an entry once, to 90 days, by naming themselves in `extendedBy`. A longer window is refused.
- The gate refuses with a **typed code**: `UNREGISTERED_SKIP` for a skip with no entry, `STALE_ENTRY` for an entry whose skip is gone, `EXPIRED` for an entry past its date, `INVALID_ENTRY` for a broken row, and `REGISTER_UNREADABLE` when the register is not valid JSON or not an array.
- The scan is **static and read-only**. It reads bytes, never runs a suite, and never edits or removes an entry, so the gate cannot hide the gap it grades.
- The gate runs **in CI**, as `npm run lint:quarantine` in the `ci` job, so an expired entry fails the wall. A pin reads the workflow and the script name and fails if either half of that wiring disappears.

## Consequences

A quarantined suite still runs on every push, so the failure stays visible. The register says a gap exists; it does not silence the gap. Closing an entry has one shape: fix the suite, delete the entry, and let the gate confirm the skip is gone. Deleting the entry while the skip remains turns the build red with `UNREGISTERED_SKIP`, which is the intended reading.

The cost is discipline: a skip costs a person's name and a date, so a small investigation is cheaper than a remark. The static scan does not see a suite that skips itself by control flow (an early return under an environment guard, a runner filter, a skip inside a required helper), and the honest cover for that shape is the pin itself.

## Alternatives rejected

- Allow a skip with no register. That is the state this decision replaces.
- A register with no expiry. It records the gap and never asks anyone to close it.
- Quarantine by removing the suite from the shard set. The failure would leave the summary, and the gap would then be hidden by the mechanism that claims to record it.
- Warn instead of fail. A warning is a skip with extra steps.

## Evidence

- `scripts/test-quarantine.js` line 53: the 31-day default window; line 55 the ten-character reason floor; line 323 `EXPIRED`; line 337 `UNREGISTERED_SKIP`; line 350 `STALE_ENTRY`; line 207 `INVALID_ENTRY`.
- `tests/quarantine.json`: the register, which is an empty array on this tree.
- `.github/workflows/test.yml` line 156: the "Test quarantine gate" step, which runs `npm run lint:quarantine` at line 163.
- `tests/quarantine-policy.test.js` pin Q12 at line 259: reads the workflow and the script name, so the wiring itself is graded.
- `docs/testing/quarantine.md`: the review clock and the CI section, for an operator who has to open an entry.
