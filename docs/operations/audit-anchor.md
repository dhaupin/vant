---
version: 0.8.6
permalink: /operations/audit-anchor
layout: default
title: Audit Anchor
description: Publish the audit head outside the ledger directory so a truncated chain cannot be re-anchored and hidden.
nav_order: 92
---

# Audit anchor

The audit ledger chains rows with `seq` and `prev`, and signs a local head file. An attacker with write access can still truncate the chain and let the recovery path treat the surviving prefix as real. An anchor stored outside the ledger turns "we think nothing was deleted" into "we can prove it".

## Sinks

`lib/audit-anchor.js` publishes the head (`version`, `seq`, `hash`, `count`, `at`, plus a MAC when `VANT_TOKEN_SECRET` is set) to each configured sink.

| Sink | State |
|---|---|
| `file` | Shipped. Append-only signed JSONL in `VANT_AUDIT_ANCHOR_DIR` |
| `peer` | Named, not wired. Reports `skipped: 'not-wired'` |
| `timestamp` | Named, not wired. Reports `skipped: 'not-wired'` |

Configure sinks with `VANT_AUDIT_ANCHOR_SINKS`. The file sink rotates a file past `VANT_AUDIT_ANCHOR_MAX_BYTES` (1 MiB) and `latest()` reads every anchor file, so deleting the active file cannot lower the head.

A sink directory inside the guarded brain is refused with `E_AUDIT_ANCHOR_INSIDE`. An anchor the attacker can rewrite is not an anchor.

## What verification reports

`verify()` now answers `offsite`, `offsiteTruncated`, `offsiteForged` and `offsiteMissing`, and all four feed `valid`. `healthCheck()` names each failure, so `vant validate --check` reports a divergence. There is no separate `vant audit verify` verb.

Round 59 laws are unchanged. An append after a cut records the alarm before it moves the anchor, and health stays degraded until `acknowledgeTamper()`.

## The alarm

A disagreement between the local trail and the offsite head is a tamper, not only a health status. `verify()` records it in the tamper journal and emits `security:tamper` at critical severity. The reason names both heads: the seq the ledger ends at and the seq the offsite head holds. A second verification of the same disagreement does not append a second row. An acknowledged alarm that persists raises a new row on the next verification.

The local anchor and the offsite copy are written on the same append. The sink directory is `VANT_AUDIT_ANCHOR_DIR`. It is declared in `PER_DOMAIN_ENV`, so `vant health` knows the name, and it is not settable with `vant config set`.

## Rotation

`lib/audit.js` `rotate()` returns a seam: `lastArchivedSeq`, `lastArchivedHash`, `firstKeptSeq`, `firstKeptPrev` and `linked`. Sequence numbers continue across the seam, so the archived file and the live file verify as one chain.

## Posture

No sink configured means the round-59 behaviour, unchanged. With a sink configured, a chained trail that has never published degrades health as `offsiteMissing` until the next append publishes the head.

## Pins

`tests/audit-anchor.test.js` (10 pins). Stubbing `verifyAgainst` to answer `configured: false` flips five pins red. The publish, containment, sink rotation, seam and unconfigured pins grade separate behaviours and hold both ways.

`tests/audit-anchor-offsite.test.js` (3 pins): the alarm, the no-duplicate rule and the airgapped control. O1 and O2 fail on the pre-fix tree, where no event and no journal row existed. O3 holds both ways.
