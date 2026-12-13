---
version: 0.8.6
permalink: /security/nonconformity
layout: default
title: Nonconformity Workflow
nav_order: 137
description: The durable record a refusal leaves, the four states a row moves through, and the shortcuts the register refuses.
---

# Nonconformity workflow

> A gate that refuses must leave a row, not a memory. ISO 27001 clause 8.7 asks for a record of the nonconformity and the action taken; clause 10.2 asks for correction, root-cause action and a check that it worked. A register that lets you close a row with no action satisfies neither.

## The gap this closes, measured

On this tree, before the register existed, a refusal left nothing behind. Measured:

```bash
node scripts/clause-registry.js --registry /tmp/nope.json   # exit 2
find labs docs -newermt '-60 seconds' -type f | wc -l       # 0
```

The gate did its job and the evidence of it was gone. `labs/` held three registers (`clause-registry.json`, `licenses.json`, `open-items.snapshot.json`) and none of them recorded a control failure with an owner and a closure.

## What a row holds

| field | meaning |
|---|---|
| `id` | `NC-0001`, assigned in order, never reused, not freed by a close |
| `opened` | ISO timestamp, set by the open step |
| `source` | where the nonconformity was seen: a script, a test, a report |
| `clause` | the clause it bears on (`A.5.15`) or `manual` |
| `severity` | `minor`, `major` or `critical` |
| `summary` | what failed, in one sentence |
| `owner` | who carries the fix; a row with no owner is refused |
| `code` | optional typed refusal code (`E_EVIDENCE_BUNDLE_STRICT`), null for a manual row |
| `corrective` | `{ action, movedAt }`, null until the corrective step |
| `evidence` | the artefacts that show the action worked |
| `status` | `open`, then `corrective`, then `verified`, then `closed` |
| `closedAt` | set once, by the close step |

## The states, and the shortcuts refused

```bash
node scripts/nonconformity.js open --summary "clause registry exits 2 on a missing file" \
     --owner ops --source scripts/clause-registry.js --severity major --clause A.5.35
node scripts/nonconformity.js corrective NC-0001 --action "read the registry path before parse"
node scripts/nonconformity.js verify NC-0001 --evidence tests/clause-registry.test.js
node scripts/nonconformity.js close NC-0001
node scripts/nonconformity.js list --open
```

A row moves forward one state at a time. A row already `verified` may be verified AGAIN with better evidence, and the new list replaces the old one; the state does not move backwards. The register refuses:

| refusal | when | why it matters |
|---|---|---|
| `E_NC_NO_CORRECTIVE` | close a row that named no action | "we closed it" with no action is the failure 10.2 is written against |
| `E_NC_EVIDENCE` | verify or close with no evidence | a closure with no artefact is a claim |
| `E_NC_TEST_REQUIRED` | close cites no `*.test.js` | a page says the fix was described; a test says it was checked. Re-verify with the test, then close |
| `E_NC_CLOSED` | close the same row twice | a second close would rewrite `closedAt` and hide it |
| `E_NC_STATE` | skip a state, or move backwards | a row that was never corrected cannot be verified |
| `E_NC_ID` | an unknown or empty id | a typo must not create a shadow row |
| `E_NC_INPUT` | missing summary or owner, unknown severity | the row is unreviewable without them |
| `E_NC_STORE` | the register exists but cannot be read | "cannot measure" is not "all clear": the CLI exits 2, and an open refuses rather than overwrite |

The store is `labs/nonconformities.json` by default, written atomically with mode `0600` because a row can name a path or a person. Use `--store <path>` or `VANT_NC_STORE` to point at another register, which is how the pins keep a throwaway one.

## What this is not

- It is not a ticketing system. There is no mail, no assignee notification and no SLA clock; the CVE clock is `scripts/cve-clock.js`.
- It does not watch every gate. One seam is wired: `evidence-bundle verify --strict` opens a dated row with the code `E_EVIDENCE_BUNDLE_STRICT` when the bundle has an integrity finding (turn it off with `--no-auto-nc`), and fails on any row that is not closed. Other gates still wait for an operator to record them; each new automatic seam gets its own pin.
- It does not prove the corrective action worked. It records which artefact the operator named, and a reviewer reads that artefact.

The pins are in `tests/nonconformity.test.js`: 18 of them, all running against throwaway stores, so the committed register is never a test fixture. N17 is the test-citation rule; N18 is the optional typed code.
