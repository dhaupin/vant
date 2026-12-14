---
version: 0.8.6
permalink: /security/rounds
layout: default
title: Adversarial rounds
nav_order: 133
description: The quarterly adversarial round - what it attacks, who owns it, and the receipt it must publish.
---

# Adversarial rounds

> Security is a cadence, not an event. One round per quarter, one receipt per
> round, and every finding that is not fixed is published with a target date.

A round is one focused attack on one frontier of this tree. The result is not a
summary letter: it is a receipt in this directory that lists every finding, the
commit that fixed it, the test that pins it, and the crashtest row that grades
the refusal from outside the suite.

## The schedule

| Round | Quarter | Frontier | Owner | Receipt |
|---|---|---|---|---|
| R87 | 2027-Q1 | the mesh transport and the traveler route, after the 0.9 identity work | dhaupin | due 2027-03-31 |

The next round is chosen at the end of the previous one. The frontier is a
surface, not a whole program: a round that attacks everything grades nothing.
Frontiers already covered are recorded in the [Red-team log](/vant/security/red-team-log),
and the [Known Gaps](/vant/security/known-gaps) page is where an unfixed
finding stays visible.

## The receipt

Start from [the template](/vant/security/rounds/template), copy it to
`docs/security/rounds/YYYY-QN.md`, and fill every row. A receipt that names no
commit or no pin is not a receipt; the template's own fields are the minimum.

The rule for an unfixed finding is honesty over polish: publish it with a
target date and the issue that tracks it. A quiet gap is the failure this
program exists to prevent.

## What a round does not claim

- A green round is not a proof of safety. It is a statement of what was
  attacked and what held.
- A round run by the maintainers is a self-review. The outside review is a
  separate item (issue #576), and nothing here replaces it.
- Findings from external reports follow the [charter](/vant/security/red-team-charter)
  and land in the same log, with credit when the reporter agrees.
