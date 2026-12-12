---
version: 0.8.6
permalink: /testing/quarantine
layout: default
title: Test quarantine
description: A skipped security test is a check that answers fine without looking. This page states the register, the review clock and the gate that enforces them.
nav_order: 123
---

# Test quarantine

A skipped test is a check that answers "fine" without looking. For a security suite that answer is dangerous: the skip hides the gap the suite was written to catch, and a green wall then says the gap is closed. The house needs a record of which suite was skipped, by whom, and until when.

`tests/quarantine.json` is that record. `scripts/test-quarantine.js` enforces it.

## The register

The register is a JSON array. Each entry names one suite, the person who owns the gap, the reason, and the dates.

```json
[
  {
    "file": "tests/<your-suite>.test.js",
    "owner": "dhaupin",
    "reason": "the fixture needs a TLS listener the CI runner does not have",
    "opened": "2026-12-11",
    "expires": "2027-01-09",
    "extendedBy": "dhaupin"
  }
]
```

| Field | Required | Meaning |
|---|---|---|
| `file` | yes | A path under `tests/` ending in `.test.js`, `.test.mjs` or `.test.cjs` |
| `owner` | yes | The person who answers for the gap while it is open |
| `reason` | yes | What is skipped and why, at least 10 characters |
| `opened` | yes | The day the skip landed, `YYYY-MM-DD` |
| `expires` | yes | The day the entry must be closed or re-opened |
| `extendedBy` | no | The maintainer who granted the one extension |

An entry that breaks these rules is an `INVALID_ENTRY`. It does not count as cover for the skip it names.

## The gate

```bash
node scripts/test-quarantine.js          # human report, exit 0 or 1
node scripts/test-quarantine.js --json   # machine report
node scripts/test-quarantine.js --root DIR
```

The gate reads `tests/**/*.test.js` and looks for literal skip forms:

- `describe.skip(`, `suite.skip(`, `context.skip(` (`SUITE_SKIP`)
- `it.skip(`, `test.skip(`, `spec.skip(` (`TEST_SKIP`)
- `xdescribe(`, `xit(`, `xtest(` (`XDESCRIBE`, `XIT`, `XTEST`)
- a `skip: true` option (`SKIP_OPTION`)
- a `SKIP` comment marker (`SKIP_COMMENT`)

It then refuses, with exit 1, on any of four problems:

| Code | Meaning |
|---|---|
| `UNREGISTERED_SKIP` | A skip exists that the register does not name |
| `STALE_ENTRY` | A register entry names a suite that no longer skips |
| `EXPIRED` | The entry is past its `expires` date |
| `INVALID_ENTRY` | The entry breaks the field rules above |

Exit 2 is a usage error. Exit 0 means every skip in the tree is lodged and inside its clock.

The scan is read-only. It never runs a suite, never edits one and never removes an entry.

## In CI

The gate runs in the `ci` job of every push and pull request:

```yaml
- name: Test quarantine gate (vant#654 - a skip needs a name and a clock)
  run: npm run lint:quarantine
```

A register entry past its `expires` date fails that job. So does a skip with no entry, an entry with no skip, and an entry that breaks the field rules. The gate is static and read-only, so it costs about a tenth of a second and never touches a suite.

Run it locally before a push: `npm run lint:quarantine`.

## The review clock

The default window is 30 days. The gate allows 31, so a one-day clock difference between a laptop and CI is not a red build.

A maintainer may extend an entry once, to 90 days, by naming themselves in `extendedBy`. A longer window is refused as an `INVALID_ENTRY`. The point of the clock is that the gap comes back to a person on a date, not that the register grows.

## What a quarantine does not do

It does not remove the suite from the shard set. A quarantined suite still runs on every push, so the failure stays visible in the CI summary. The register records that a known gap exists. It does not hide the gap.

Closing an entry has one correct shape: fix the suite, delete the entry, and let the gate confirm the skip is gone. Deleting the entry while the skip remains turns the build red with `UNREGISTERED_SKIP`, which is the intended reading.

## Limits

The scan is static and literal. It does not detect a skip that is chosen at run time:

- an early `return` before the pins under an environment guard
- a filter passed to the runner, such as `--grep` or a shard list
- a skip inside a helper file that a suite requires

A suite that skips itself by control flow still answers "fine" without looking. The register cannot see it. The honest cover for that shape is the pin itself: a security suite must fail when its dependency is absent, not exit early.

`tests/fixtures/` is skipped by the scan, so fixture suites that exist to prove a gate are not counted.

## Pins

`tests/quarantine-policy.test.js` holds 11 pins against fixture trees the test builds itself. It never reads or modifies the real repository's suites.

| Pins | What the pair proves |
|---|---|
| Q1, Q2 | A clean tree passes, and one unnamed skip fails |
| Q3, Q4 | A lodged skip passes, and the same entry past its date fails |
| Q3, Q5 | A live entry passes, and an entry with no skip is stale |
| Q8 | A 40-day window fails without `extendedBy` and passes with it |

Q7 is the control that keeps the gate honest: `process.exit(0)` ends in `xit(`, so a naive rule flags every suite in the tree. The marker patterns use word boundaries and Q7 fails if that guard is removed.
