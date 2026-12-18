---
version: 0.8.6
permalink: /security/tabletop-2026-12
layout: default
title: "Tabletop: December 2026"
nav_order: 132
description: The written record of the first incident-response tabletop - a clean cut in the audit chain, walked as a paper exercise on a scratch tree.
---

# Tabletop: December 2026

> The first quarterly exercise for
> [Incident Response](/vant/operations/incident-response). It is a paper
> exercise: one maintainer walked the questions, no command in this record ran
> against a live install, and no real brain, key or credential was touched.

| Field | Value |
|-------|-------|
| Date | 2026-12-13 |
| Format | paper exercise, scratch tree only, about 25 minutes |
| Scenario | a clean cut in the audit chain: one middle row deleted from `.audit.json` |
| Roles | one maintainer as operator and scribe; the reviewer of this page is the second reader |
| Runbook under test | [Incident Response](/vant/operations/incident-response) |

A clean cut is the right first scenario because it is the shape that looks
healthy: every remaining row still matches its own digest, so a reader who only
checks rows sees nothing.

## The questions

| # | The operator was asked | The answer the runbook requires | What the walk found |
|---|------------------------|--------------------------------|---------------------|
| 1 | What tells you this is an incident and not a bad request? | `vant validate --check` answering `chain.brokenTotal > 0`, not a single refusal | The operator first reached for `vant health`, which reports state and said `ok`. The chain verdict came from `vant validate --check` only. |
| 2 | What do you do before you touch anything? | freeze the writers (`vant lock status`), snapshot, and copy `.audit.json`, `.audit-head.json`, `.audit-tamper.json` | The snapshot came first, correctly. The copy was skipped on the first pass because "the file is still there". |
| 3 | The ledger is torn. What repairs it? | `audit.recoverLedger()`, which copies the torn bytes to `.audit.json.corrupt-<timestamp>` first | The operator proposed editing the JSON by hand. Refused: an editor makes the chain unverifiable, not fixed. |
| 4 | You repaired it. What proves the repair? | `vant validate --check` and `vant health` clean, then one real write that releases the lease | The operator answered `vant health` only. The runbook now names both, and a third answer for the brain bytes. |
| 5 | What would have caught it sooner? | a chained verdict read on a schedule, not on suspicion | Nothing reads the chain on a schedule in this tree. Recorded as a follow-up below. |

## What surprised the operator

1. `vant health` answering `ok` while the chain was broken. Health reads state;
   the chain verdict lives in `vant validate --check`. This is the reason the
   runbook's detect phase names both commands and not one.
2. The alarm survives the repair. An append after a cut heals the trail forward
   and the tamper journal keeps the alarm until `audit.acknowledgeTamper()`. A
   reader who acknowledges first destroys the record of the cut.
3. The copy is cheap. Three files and one `cp -a`; the operator's instinct was
   to skip it because the damage was "already known".

## Findings

| # | Finding | Disposition |
|---|---------|-------------|
| F1 | There was no general incident runbook. The steward cookbook covered one install; the three disaster runbooks covered one kind of damage each. | closed by [Incident Response](/vant/operations/incident-response) |
| F2 | The repair-before-copy mistake was the natural one: the damaged file is still readable, so copying feels optional. | closed by the runbook's `Do not` rule and the contain phase's three-file copy |
| F3 | The chain is read when someone suspects it, not on a schedule. | open follow-up 1 |

## Follow-ups

| # | Follow-up | Owner | State |
|---|-----------|-------|-------|
| 1 | Read `vant validate --check` on a schedule (a cron job or a CI lane) so a clean cut is found without suspicion | a scheduler does not own this yet | open |
| 2 | Run the next tabletop against the mesh-split scenario, where two installs disagree rather than one ledger | incident-response cadence | planned, no date asserted |

The review for this exercise is the record above. It carries no nonconformity
row of its own, because the exercise found no deviation in a shipped mechanism:
F1 and F2 were documentation gaps, and both are closed in this change. F3 is a
named gap with an owner, which is the shape
[Incident Response](/vant/operations/incident-response) asks for.

## What this record does not claim

- It is not a drill on a live install, and it does not measure response time.
- It does not claim a quarterly scheduler exists. Follow-up 1 is open.
- It is the first exercise, not a series. The record is dated so a reader can
  see when the next one is due rather than assume one happened.

## Related

- [Incident Response](/vant/operations/incident-response) - the runbook this exercise tested
- [Audit and Compliance](/vant/advanced/audit) - the chain, the anchor, and the tamper journal
- [Security Advisories](/vant/security/advisories) - where a nonconformity record is filed
- [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) - the restore order when bytes, not rows, are the damage
