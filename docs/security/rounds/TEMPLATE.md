---
version: 0.8.6
permalink: /security/rounds/template
layout: default
title: Round receipt template
nav_order: 134
description: The receipt every quarterly adversarial round publishes - scope, findings, fix commits, pins, rows, and the gaps left open with a date.
---

# Round receipt template

> Copy this page to `docs/security/rounds/YYYY-QN.md`, fill every field, and
> delete the instructions. A field with no answer is written "none" with the
> reason; it is never left blank.

## How to use this template

- One round attacks one frontier. Name it, and name what was out of scope.
- Every finding gets a row. A finding that is still open gets a target date and
  an issue number, not a blank status.
- The pin must fail without the fix. If you did not watch it fail, you cannot
  claim it.
- The crashtest row is the outside grade. If the surface has no pack row, say so
  and open the issue to add one.

## Header

```text
Round: R<number>
Date: YYYY-MM-DD
Frontier: <the surface attacked>
Owner: <who ran it>
Tree: <commit the attacks ran against>
Out of scope: <what was deliberately not attacked, and why>
```

## Method

State how the round ran: the packs, the probes, the fuzzer seeds, the manual
probes. A reader must be able to repeat the round from this section.

## Findings

| ID | Finding | Issue | Status | Fix commit | Pin | Crashtest row |
|---|---|---|---|---|---|---|
| R<N>-1 | What broke, in one sentence | #NNN | fixed | abc1234 | `tests/claims-tests.test.js` G1 | `pack-row-name` |

Status is one of `fixed`, `accepted gap`, `open issue`. A `fixed` row names a
commit and a pin. An `accepted gap` row names the reason it stays open. An
`open issue` row names the issue and the target date.

## Gaps left open

List every finding that is not fixed, with the date it is due and the issue
that tracks it. The [Known Gaps](/vant/security/known-gaps) page gets the same
row, so the two records cannot drift apart silently.

## What the round did not cover

State the surface, the posture or the input class that was not attacked. This
section is the difference between a receipt and an advertisement.

## Receipt

- Attacks run: <count>
- Findings: <count fixed> fixed, <count open> open, <count accepted> accepted
- Pins added: <list of test files>
- Rows added: <list of crashtest rows>
- Published: <date> by <owner>

## Related

- [Adversarial rounds](/vant/security/rounds) - the schedule and the rule
- [Red-team log](/vant/security/red-team-log) - the last published rounds
- [Charter](/vant/security/red-team-charter) - scope and rules of engagement
