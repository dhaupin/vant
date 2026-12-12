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

The floors were measured on this tree on 2026-12-12 and each row records the number it was set from (`measured`). The allowance is two POINTS, not a ratio. Round 79 used a 20 percent ratio because one earlier run read `lib/network.js` at 43.9 percent on Node 22 against 50.8 percent on Node 24. That run did not reproduce: Node 20.20.2, 22.24.0 and 24.22.1 measured every module to the same tenth on this tree, and a ratio was the wrong shape in any case, because it is widest exactly where coverage is thin (at 9.5 percent, 20 percent of the module could vanish and the gate would pass).

One row is set from the CI runner, not from a local run. `lib/network.js` measured 36 of 65 functions (55.4 percent) here and 30 of 61 (49.2 percent) on the CI runner of the same commit: the runner loads four fewer functions and covers one fewer. That is an environment difference, not a drop, and the floor is set from the LOWER number because that is the number CI grades. The allowance stays two points.

| Module | Covered / functions | Measured | Floor | Allowance |
|---|---|---|---|---|
| `lib/delegation.js` | 14 / 14 | 100.0% | 98% | 2.0 |
| `lib/taint.js` | 27 / 28 | 96.4% | 94.4% | 2.0 |
| `lib/memory.js` | 54 / 64 | 84.4% | 82.4% | 2.0 |
| `lib/escrow.js` | 77 / 143 | 53.8% | 51.8% | 2.0 |
| `lib/network.js` | 36 / 65 local, 30 / 61 on the CI runner | 49.2% | 47.2% | 2.0 |
| `lib/audit.js` | 31 / 84 | 36.9% | 34.9% | 2.0 |
| `lib/server.js` | 26 / 99 | 26.3% | 24.3% | 2.0 |
| `lib/sandbox.js` | 21 / 97 | 21.6% | 19.6% | 2.0 |
| `lib/mcp.js` | 41 / 431 | 9.5% | 7.5% | 2.0 |

The low row is the honest one. A 9.5 percent floor does not bless `lib/mcp.js`. It puts a number on a known gap and stops the number from falling while the gap is closed, and two points there is 0.8 of a covered function, not a quarter of the module.

A row whose floor sits more than two points under its own `measured` is refused with `FLOOR_TOO_LOOSE`, so the table cannot drift back open. A row whose floor sits above its `measured` is refused with `FLOOR_ABOVE_MEASUREMENT`, because it fails on the first run. A row with no `measured` is refused: a floor with no recorded measurement is an assertion nobody can check.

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
| `FLOOR_TOO_LOOSE` | The floor sits more than two points under its own recorded measurement |
| `FLOOR_ABOVE_MEASUREMENT` | The floor is above the measurement it claims to sit under |
| `INVALID_ENTRY` | A table row breaks the field rules, including a row with no `measured` |
| `CONFIG_UNREADABLE` | The table file is not valid JSON, or has no modules array |
| `NO_SUCH_MODULE` | `--modules` named nothing in the table |

`DRIVER_FAILED` and `NOT_LOADED` are the two refusals that keep the gate honest. A suite that fails halfway reports fewer functions, which reads as better coverage. A module that no suite loads would read as zero, which is a different lie. Both refuse instead of grading.

## Limits

- coverage measures what ran in the child tree this gate spawns. A module exercised only through a daemon that is already running elsewhere is not measured.
- function coverage is not branch coverage. A function whose error path never runs still counts as covered.
- the driver list is a choice, not a proof. A module can sit at its floor and still have a large uncovered surface.

`tests/coverage-floor.test.js` holds thirteen pins against fixture trees it builds itself. P1 and P2 are a pair: the same fully covered fixture passes, and fails at a 90 percent floor once one function is uncalled (66.7 percent). P2 and P6 are a pair on the floor rule: the same 66.7 percent measurement fails at 90 and passes at `--floor 50`. P4 refuses a module no driver loads, P5 refuses a driver that exits 1, and P9 keeps the built-in table pointing at modules and suites that exist. P9b checks every built-in row carries its measurement within the two-point allowance. P11 and P12 are the pair for that rule: a floor 40 points under its measurement is refused as `FLOOR_TOO_LOOSE`, and the same shape at 1.3 points of slack passes.
