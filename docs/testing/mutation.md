---
version: 0.8.6
permalink: /testing/mutation
layout: default
title: Mutation gate
description: A green suite proves the code answers something. The mutation gate proves the suite would notice a wrong answer, and names every line it cannot see.
nav_order: 126
---

# Mutation gate

A suite that passes proves the code answers something. It does not prove the suite would notice a wrong answer. A pin can stay green for months while the line it names was refactored away, or while the assertion is so loose that any answer satisfies it.

`scripts/mutation-gate.js` tests that question directly. It changes one line of a security module, runs that module's own suite against the changed code, and reads the result.

## The verdicts

| Verdict | Meaning |
|---|---|
| `KILLED` | The suite failed. This change is covered. |
| `SURVIVED` | The suite passed. The pins cannot see this change. |
| `NOT_REACHED` | The suite never loaded the module, so it graded nothing. |
| `TREE_MUTATED` | The source changed on disk during the run. The gate refuses. |
| `TIMEOUT` | The suite did not finish inside the deadline. |
| `ERROR` | The gate could not start or run the suite, so no verdict was reached. |

Exit 0 means every declared mutation is `KILLED`. Exit 1 means a survivor or a gap. Exit 2 means a usage error, or a stale or ambiguous mutation.

## How the mutation is applied without writing the source

The suite is a child process, so the gate cannot patch its module cache from outside. It installs a `--require` hook through `NODE_OPTIONS` instead. The hook wraps `Module._extensions['.js']`, and only for the real path of the target file. It reads the bytes, applies the find and replace in memory, and compiles the changed source.

Nothing is written to the tree. There is no restore step to get wrong, no moment where the file on disk is wrong, and a throw, a timeout or a hard kill in the suite cannot leave a change behind. The hook and its hit log live in a temporary directory that is removed on every exit path. `tests/mutation-gate.test.js` pin P4 hashes the module before and after a suite that crashes on purpose, and checks that no file was added.

## The declared set

Every mutation is declared by hand, with the law it breaks. There is no random search and no operator generation.

| Id | Module | What the change breaks |
|---|---|---|
| `T-FETCH` | `lib/taint.js` | A fetched body is marked `verified`, so the ingest door clears its own taint |
| `T-DEFAULT` | `lib/taint.js` | An unrecognised trust value reads as `verified`, so an unreadable marker fails open |
| `T-WEAKSET` | `lib/taint.js` | Deleting the marker in place launders the value, because the identity set is not read |
| `T-ASSERT` | `lib/taint.js` | `assertAuthority` never refuses, so the runtime law is a comment |
| `D-INTERSECT` | `lib/delegation.js` | Attenuation returns the request instead of the intersection, so a deputy can widen |
| `D-PARENT` | `lib/delegation.js` | A capability grant to the child of an unknown parent is made instead of refused |

A mutation is a claim about a line. A `find` text that is no longer in the module is `STALE`, not survived, and the gate exits 2 with the id. A `find` text that matches more than once is `AMBIGUOUS`, and the gate also exits 2, because a verdict would not say which line it graded.

## Usage

```bash
node scripts/mutation-gate.js                 # run the declared set
node scripts/mutation-gate.js --list          # print the ids and what they prove
node scripts/mutation-gate.js --only D-PARENT # run one mutation
node scripts/mutation-gate.js --json          # machine-readable report
```

`--root DIR` and `--manifest FILE` point the gate at another tree, which is how the pins grade it against fixture trees that the test builds itself.

## What a survivor means

A survivor is a finding, not a failure of the gate. It says the module still behaves correctly in the product and no pin would have said so. The fix is a new pin in the suite that owns the module, or a note that the line is unreachable and should be deleted. Deleting the mutation to get a green run is the one wrong answer, because the line stays ungraded.

## Limits

The set is small and hand-written. It is not a coverage measurement, it does not prove a module is fully graded, and it does not touch a line that no pin and no mutation name together. It also cannot see a mutation that changes timing rather than a value, and it does not grade the doors that a suite reaches through another module.

## Pins

`tests/mutation-gate.test.js` holds 10 pins. One runs the declared set against this tree, so the gate is red the day a security suite stops discriminating a line the set names. The rest grade the gate itself against fixture trees: a killed mutation, a survivor, a crashing suite that must leave the tree byte-identical, a suite that never loads the module, a stale `find`, an ambiguous `find`, `--list`, an unknown id, and the JSON report.
