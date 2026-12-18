---
version: 0.8.6
permalink: /security/claims
layout: default
title: Claims Bind to Tests
description: A doc that names a test file and a pin has made two promises. This gate checks that both are true, and prints every reference it has agreed to keep.
nav_order: 86
---

# Claims bind to tests (vant#554)

A sentence like "pinned in `tests/audit-round60-gatenull.test.js` (P8)" makes two promises: the file exists, and the pin it names exists inside that file. When either is false the sentence is a rumour, and a rumour is worse than no sentence: it tells a reader the property is graded when nothing grades it.

`scripts/check-claims-tests.js` reads prose (`*.md`) and fails on an unreviewed broken promise. `node scripts/check-claims-tests.js --json` prints the machine shape (`vant.claims-tests/1`).

## What counts as a claim

Only a path that is **backticked and followed by a parenthesis** binds the ids inside it:

```text
`tests/claims-tests.test.js` (G1, G2)   <- a claim: G1 and G2 must be declared there
See `tests/claims-tests.test.js` now.   <- a reference: the file must exist
```

(The examples name this gate's own suite because a claim is a claim: an example written against a file that does not exist would be exactly the rumour this gate fails on, and it would have to be exempted to survive.)

That narrowness is deliberate. This tree is full of tokens that look like pins and are not: "Wave U6", "H1 of #185", "round R4", "RFC1918". A gate that fails on those cries wolf until someone switches it off. The parenthesis is where a writer deliberately binds an id to a file, so the parenthesis is where the gate looks.

A line that describes an **absence** is exempt: "retired whole to pack rows: `tests/carriers.test.js`" is a true statement about a file that is gone on purpose. The gate skips the line when it says retired, removed, deleted, gone, renamed, replaced or never existed.

## How an id resolves

In order, against the pins the named file declares:

- **exact**: `P8` is declared as `P8`.
- **suffix**: `R5-1` is declared as `R5-1a` (a family split after the fact).
- **prefixed**: `T1` is declared as `R59b-T1` (the doc uses the short form).
- **range**: `P1-P5` resolves only when **both** ends resolve. A range with one missing end is a finding: the reader is told five pins exist.

A pin is a call whose first argument starts with the id (`test('P8 ...')`, `check('S1: ...')`, `pin(...)`, `asyncTest(...)`, `report(...)`).

## The three ledgers

Every row carries a reason, and a row that outlives its claim **fails**:

- `STALE_REFS` (file + path): a path that does not exist, kept on purpose.
- `RETIRED` (path + reason): a test file removed on purpose, with the destination named. A reference prints as a known gap, not a pass.
- `NOT_A_PIN` (id + reason): an id-shaped token that means a work item, a wave or a finding, never a pin.

Known gaps print on every run. Nothing is blessed silently.

## What the gate prints

The gate prints its current census on every run: the prose files scanned, test paths named, bound pin claims, how many resolve directly, and each known gap with its reason. The three ledgers above are the stable part; the counts move as docs and tests change, so this page does not copy them. `node scripts/check-claims-tests.js` is the source of truth for the current numbers.

The bound-claim count is usually small because most docs name a file without a parenthesised pin. That is the honest coverage: this gate grades the sentences that make a checkable promise, not every mention of a test.

## What this gate cannot see

- A pin that exists but is **skipped** at runtime. The file declares it, so the claim resolves; whether it runs is the suite's business, not this scan's.
- A claim whose ids sit on a different line from the path (a table row split, a wrapped sentence). The binding is same-line by design.
- A claim about a property in prose with no path and no id at all. That is `lint:claims` (fiction signatures) and the docs gates.
- Code comments. Only `*.md` is read: a path in a test header comment is a note to the next maintainer, not a promise to a reader.
