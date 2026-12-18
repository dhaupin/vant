---
version: 0.8.6
permalink: /adr/0005-audit-head-mac-and-anchor
layout: default
title: "ADR 0005: The audit head is chained, signed and anchored"
description: Audit rows chain by sequence and previous hash, the head carries an HMAC keyed on the secret, and an offsite sink holds the head where a brain writer cannot lower it.
nav_order: 146
---

# ADR 0005: The audit head is chained, signed and anchored

## Status

Accepted. `lib/audit.js` writes and verifies, and `lib/audit-anchor.js` publishes the head offsite when the operator configures a directory.

## Context

An append-only file is only append-only if a reader can detect a cut. A local ledger can be edited by anyone who can write the brain directory: cut two rows from the end, rewrite the head record to match, and the trail launders itself.

Two separate defects made this worse. The head MAC call passed its two arguments in the wrong order, so the tag was keyed on the public payload with the secret as the message. And the head record sat in the same directory as the ledger, so the same writer could lower it.

## Decision

- Rows chain: each row carries `seq` and the hash of the previous row, so a cut in the middle breaks the chain.
- The head record carries `seq`, `hash`, `count` and `at`, plus an HMAC over that payload keyed with `VANT_TOKEN_SECRET` when the operator sets one.
- A reader that holds the secret verifies the tag. A record written under the pre-fix argument order is still accepted, so an upgrade does not report a forgery that is not there.
- An optional sink writes the same head to a directory outside the brain. A configured directory inside the brain is refused (`E_AUDIT_ANCHOR_INSIDE`), because anchoring next to the attacker is the defect, not the fix.
- A sink failure never fails the append. The rows are the evidence, and the publish refusal is emitted so it is visible.

## Consequences

The chained form costs one hash per row and one HMAC per head. Without a secret the head record reports `verified: null` (unverifiable), while `verify()` still reports row and chain state as valid; an install with no secret gets no MAC forgery detection. The offsite sink is opt-in: with no directory configured the posture is exactly the local one, and a local writer can still truncate. Rotation keeps the same file prefix so a rotated sink cannot lower the highest visible head.

## Alternatives rejected

- Sign every row. The cost is a MAC per append on a hot path, and the chain already detects interior edits.
- Store the head on a peer by default. The mesh transport is not wired for it yet, and the sink interface reports `not-wired` rather than pretending.
- Trust the local head because it is in a hidden file. Hidden is not protected.

## Evidence

- `lib/audit.js` line 647: `_headPayload` is the exact bytes the MAC covers, and line 660 `_writeHead` signs them (the `hmacSign` call is at line 670).
- `lib/audit.js` line 753: `readHead` verifies the tag and still accepts the legacy argument order.
- `lib/audit.js` line 1239: `verify()` walks the chain and compares the head.
- `lib/audit-anchor.js` line 131: `_sign` keys the HMAC on the secret, and line 201 `_verifyMac` accepts a legacy record.
- `lib/audit-anchor.js` line 261: `verifyAgainst` answers `truncated` and `forged` against the published head.
- `tests/audit-anchor.test.js` line 105: the A1 pin; the offsite sink pins run through A1 to A10.
