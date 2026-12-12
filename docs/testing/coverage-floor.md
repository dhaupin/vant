---
version: 0.8.6
permalink: /testing/coverage-floor
layout: default
title: Coverage floor
description: A module with a security claim at 20 percent coverage is a liability dressed as a feature. This page states how coverage is measured, the floors the tree holds, and why a drop fails.
nav_order: 124
---

# Coverage floor

A suite count says how much work happened. It does not say how deep the tests went. A module that carries a security claim at 20 percent function coverage is a liability dressed as a feature, and nothing in this tree said so out loud.

`scripts/coverage-floor.js` is that statement. It measures function coverage for a declared list of security-critical modules, holds a floor for each one, and fails when a module drops under its floor.

## What it measures

The metric is **function coverage**, read from V8 process coverage. Node writes one JSON report per process to the directory named by `NODE_V8_COVERAGE`. Each module names the suites that exercise it. The gate runs those suites as child processes with that variable set, reads the reports back, and counts functions:

- a function is **covered** when its outermost V8 range has a non-zero count
- the total is the number of distinct functions the process tree reported for that file
- the percentage is `covered / total`, rounded to one decimal

Function coverage is crude on purpose. It does not claim that every branch ran. It does make "this module was never called" impossible to hide behind an aggregate suite count, and it needs no dependency, so the gate cannot rot when a tool version moves.

The child environment drops `VANT_BRAIN`, so a run never reads or writes the operator's brain.

A bare checkout needs the seed first. The driver suites read state that other doors create (a brain lock, a roster, a config), and on an unseeded tree they answer `DRIVER_FAILED` and the gate refuses. Run `node tests/ci.js --seed` before the gate, as the sweep shards do. The CI step runs both in one command, so the gate never depends on the order of the steps around it.

## The table

The floors were measured on this tree on 2026-12-12 on Node 24 and are set 20 percent under the measurement. The margin is a ratio rather than two points because a re-measurement on Node 22, the CI node, moved `lib/network.js` by 6.9 points: 50.8 percent here, 43.9 percent there. The function count V8 reports for a file is not the same on every major, so a two-point allowance read an honest number as a regression. Each row also names its driver suites, so the number is reproducible.

| Module | Covered / functions | Measured | Floor |
|---|---|---|---|
| `lib/delegation.js` | 14 / 14 | 100.0% | 80% |
| `lib/taint.js` | 27 / 28 | 96.4% | 77% |
| `lib/memory.js` | 54 / 64 | 84.4% | 67% |
| `lib/escrow.js` | 77 / 143 | 53.8% | 43% |
| `lib/network.js` | 31 / 61 on Node 24, 25 / 57 on Node 22 | 50.8% | 40% |
| `lib/audit.js` | 31 / 78 | 39.7% | 31% |
| `lib/server.js` | 26 / 99 | 26.3% | 21% |
| `lib/sandbox.js` | 21 / 97 | 21.6% | 17% |
| `lib/mcp.js` | 41 / 431 | 9.5% | 7% |

The low row is the honest one. A 9.5 percent floor does not bless `lib/mcp.js`. It puts a number on a known gap and stops the number from falling while the gap is closed.

## The ratchet

The ratchet turns one way. A floor is raised when the measurement improves, in the same change that improves it. A floor is never lowered to make a red build green: a floor that has to fall is a finding to write down, not an edit to make quietly.

Adding a suite to a driver list can only raise the number. Removing one is a coverage change too, and the gate will say so.

## Running it

```bash
node scripts/coverage-floor.js                   # report, exit 0 or 1
node scripts/coverage-floor.js --json            # machine report
node scripts/coverage-floor.js --modules lib/taint.js,lib/memory.js
node scripts/coverage-floor.js --floor 90        # one floor for every module
node scripts/coverage-floor.js --root DIR        # measure another tree
node scripts/coverage-floor.js --config FILE     # another module table
```

The full table takes about nine seconds. A tree may carry its own `coverage-floor.json` at its root; when it does, that file replaces the built-in table. The pin suite uses that door to measure fixture modules.

Exit 2 is a usage error. Exit 1 is a floor missed or a measurement refused. Exit 0 means every module is at or above its floor.

## Problem codes

| Code | Meaning |
|---|---|
| `BELOW_FLOOR` | The module measured under its floor, and the message names both numbers |
| `NOT_LOADED` | No driver loaded the module, so the coverage is unknown, not zero |
| `DRIVER_FAILED` | A driver suite exited non-zero, so the number is refused |
| `DRIVER_MISSING` | A declared driver suite does not exist |
| `MODULE_MISSING` | A declared module does not exist |
| `NO_COVERAGE_REPORT` | The node did not write a coverage report |
| `INVALID_ENTRY` | A table row breaks the field rules |
| `CONFIG_UNREADABLE` | The table file is not valid JSON, or has no modules array |
| `NO_SUCH_MODULE` | `--modules` named nothing in the table |

`DRIVER_FAILED` and `NOT_LOADED` are the two refusals that keep the gate honest. A suite that fails halfway reports fewer functions, which reads as better coverage. A module that no suite loads would read as zero, which is a different lie. Both refuse instead of grading.

## Limits

- coverage measures what ran in the child tree this gate spawns. A module exercised only through a daemon that is already running elsewhere is not measured.
- function coverage is not branch coverage. A function whose error path never runs still counts as covered.
- the driver list is a choice, not a proof. A module can sit at its floor and still have a large uncovered surface.

`tests/coverage-floor.test.js` holds ten pins against fixture trees it builds itself. P1 and P2 are a pair: the same fully covered fixture passes, and fails at a 90 percent floor once one function is uncalled (66.7 percent). P2 and P6 are a pair on the floor rule: the same 66.7 percent measurement fails at 90 and passes at `--floor 50`. P4 refuses a module no driver loads, P5 refuses a driver that exits 1, and P9 keeps the built-in table pointing at modules and suites that exist.
