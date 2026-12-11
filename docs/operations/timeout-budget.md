---
version: 0.8.6
permalink: /operations/timeout-budget
layout: default
title: Timeout budgets
nav_order: 83
description: The rule that an inner timeout fires before its envelope, the scan that enforces it, the measured counts, and the one real tie in the tree.
---

# Timeout budgets

> An inner timeout that is not strictly inside its envelope is a lie about the
> reason. The envelope fires first, the caller reads a generic timeout, and the
> subsystem that would have named its own failure never gets the chance. This is
> the P8 lesson, made a gate.

`scripts/scan-timeouts.js` reads every numeric timeout in `lib/` and compares the
ones that sit inside an envelope with the envelope's own budget.

## The rule

An **envelope** is an outer bound in the same construct:

```javascript
Promise.race([work({ timeout: 9000 }), new Promise((_, reject) => {
    setTimeout(() => reject(new Error('envelope')), WORK_BUDGET_MS);
})]);
```

An **inner timeout** is one of:

- `timeout: <expr>` in an options object (child process, `fetch`, socket)
- `AbortSignal.timeout(<expr>)`
- `setTimeout(fn, <expr>)`

The comparison is strict:

| inner vs budget | verdict | why |
| --- | --- | --- |
| `inner < budget` | bounded | the inner timer fires first and its reason survives |
| `inner == budget` | **violation** | a tie means the envelope fires, and the reason is lost |
| `inner > budget` | **violation** | the envelope always wins; the inner number is decoration |
| budget unreadable | **gap** | counted and printed on every run, never blessed |

A **symbolic tie** is a violation too: `timeout: X` inside
`setTimeout(..., X)` fires with the envelope even when the scan cannot read `X`.
Text equality is proof enough.

## What the scan reads, and what it refuses to guess

A value resolves from:

- a literal (`5000`), an arithmetic literal (`5 * 60 * 1000`), `3_000`
- a module constant (`const RELAY_HOP_TIMEOUT_MS = 15000`)
- a property of a config object (`DEFAULT_TIMEOUT_MS: 30000`)
- a parameter default that names one (`function withTimeout(promise, ms = DEFAULT_TIMEOUT_MS)`)
- `parseInt(env, 10) || CONST` (the env override and its default)

Nothing is executed: the arithmetic arm accepts only digits, spaces and
`+ - * / ( ) .`. Anything else is a symbol, and a symbol is a gap rather than a
guess. A parameter with no default (`deadlineMs`) stays unreadable for the same
reason.

## Measured (this tree)

| number | value |
| --- | --- |
| numeric timeout sites in `lib/` | **100** |
| of those, nested under an envelope | **1** |
| bounded | 0 |
| violations | 0 |
| gaps (reviewed, printed every run) | 1 |

The one nested site is a real finding:

**`lib/remote.js:183`** passes `timeout: timeoutMs` to `network.fetch` inside a
`Promise.race` whose arm is `setTimeout(..., timeoutMs)`. Both fire together, so
the provider's own rejection is replaced by the generic envelope rejection. The
fix is one line: drop the inner timeout (the envelope already bounds it) or pass
`timeoutMs - 1`. It is recorded as a reviewed gap because `lib/remote.js` is not
the scanner's file, and a gap prints on every run instead of disappearing.

## Why 99 of 100 sites are not judged

Most numeric timeouts in `lib/` are not nested under an envelope. A `setTimeout`
in a cron loop, a socket idle timeout, a retry delay: these are timers, not inner
budgets, and judging them against an envelope that does not exist would be
invention. The scan prints the honest denominator (`1 of 100`) on every run so
the narrowness is visible rather than implied.

The envelopes that existed before this scan are correct in the places it can
read: `lib/network.js` and `lib/qos.js` build the budget and the timer from one
`ms`, `lib/sudo.js` uses `HEALTH_CHECK_TIMEOUT_MS` for the arm alone, and
`lib/pipeline.js` and `lib/server.js` pass a deadline parameter through without
nesting a second timer inside it.

## What this scan cannot see

- **A prebuilt arm.** `Promise.race([work, timeoutPromise])` where the promise
  was built three lines up: the arm has no numeric text, so the envelope budget
  is a gap, not a comparison.
- **A timeout assigned after the literal.** `opts.timeout = 30000;
  call(next, opts)` is not a site; the scan reads call sites, not data flow.
- **A dynamic `require`.** Out of scope here; `scripts/audit-runtime.js` owns the
  module-level question.
- **Wall clock versus monotonic clock.** `lib/clock.js` owns which clock a
  duration may use; this scan only compares two numbers that both claim to be
  milliseconds.

## Running it

```bash
node scripts/scan-timeouts.js           # human report, exit 1 on an unreviewed violation
node scripts/scan-timeouts.js --json    # vant.timeout-budget/1
```

A new violation fails CI. A reviewed one goes into the `ALLOW` table with a
reason that names the fix, and the row prints on every run. A row that matches
nothing fails as stale, so the table cannot rot.

## Review path

1. Add the inner timeout to `ALLOW` only when the site is bounded another way,
   and say how.
2. When the fix is a lib change, make it and remove the row in the same commit.
3. When a new envelope appears, the scan reads its budget for free; when the arm
   is a prebuilt promise, the gap tells you to name the number.
