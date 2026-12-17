---
version: 0.8.6
permalink: /security/erasure
layout: default
title: Erasure and the audit chain
description: A right to erasure asks for deletion and the audit chain asks for immutability. This page states how vant resolves the conflict, what an erasure receipt proves, and what it cannot prove.
nav_order: 94
---

# Erasure and the audit chain

The brain holds personal data. The audit ledger (`.audit.json`) is append-only and hash-chained: `verify()` recomputes every row's digest from `{timestamp, action, data, seq, prev}`, and each row names its predecessor's hash. Edit a row and the link breaks. Delete a row and the chain answers `chain.brokenTotal` and the head anchor answers `truncated`. That is the evidence the conformance lane depends on.

A right to erasure asks for deletion. The two requests do not cancel each other, so the policy chooses per artefact instead of pretending they agree.

## The policy

| Artefact | Erasable | Mechanism |
|----------|----------|-----------|
| A brain file that holds personal data | Yes | deleted through the shared `FileStorage` (containment, capability gate, write-ahead journal) |
| A whole brain, with its ledger | Yes | `vant brain delete <name> --yes`: plan first, refuses the active brain, and prints `residue: none` only after a re-check. The ledger goes with the brain, so the record is the operator's git history (`tests/brain-delete.test.js`) |
| An audit row's digest and link | No | the chain is never rewritten; rewriting it destroys the evidence the same operator needs |
| A reference to the subject | Yes | one `legal:erase` tombstone row, carrying a one-way subject reference, never the plaintext |
| A record of what was erased | Yes | the receipt in `<brain>/legal/erasures/`, outside the archive prune family |
| A credit-card token or API key inside a row | masked before the row is hashed | `lib/audit.js` `_gradePayload()` |
| The ledger, the head anchor, the tamper journal, the receipts | No | refused as targets with `E_ERASE_EVIDENCE` |

## What `vant erase` does

```bash
vant erase alice@example.com --file notes/alice.md --file state/contacts.json
# PLAN: nothing deleted, no receipt, no ledger row

vant erase alice@example.com --file notes/alice.md --file state/contacts.json --apply
```

Order of operations, in `lib/erasure.js`:

1. **Validate.** Every target must resolve inside the brain root (`E_ERASE_PATH`), must not be an evidence file (`E_ERASE_EVIDENCE`), and the named tree must be the tree this process writes (`E_ERASE_TREE_MISMATCH`). An erasure that deletes in one brain and records in another leaves a receipt for the wrong brain.
2. **Write the receipt first.** No receipt, no delete, the same law the archive prune follows. A receipt that cannot be written refuses the whole erasure (`refused: 'receipt-unwritable'`) and deletes nothing.
3. **Delete.** Each target goes through the shared `FileStorage`. A delete that fails is named and counted, never hidden.
4. **Append the tombstone.** One `legal:erase` row names the subject by a digest and each erased file by its pre-erase SHA-256 and byte count. A tombstone that cannot be appended answers `recorded: false`: the data is already gone, so the fact is reported instead of swallowed.
5. **Rewrite the receipt** with the tombstone's `seq` and `hash` and the chain verdict before and after.

The subject reference is `sha256("vant/erase/v1:" + salt + ":" + subject)`. It is unsalted by default, so a low-entropy subject such as an email address can be recovered by guessing. Set `VANT_ERASE_SALT` to make it a keyed digest, and the receipt names the mode it used (`unsalted` or `hmac-domain`).

## What the receipt proves, and what it cannot

The receipt proves:

- which files were erased, by digest and size, so the removed bytes can be identified without being kept;
- that the tombstone exists, at a named `seq` and `hash` in a chain that still verifies;
- that the erasure was requested and completed, by the name the operator can hand to a regulator.

The receipt cannot prove silence. **A tombstone proves that a record existed. Erasure is not silence**, and no design that keeps evidence can offer silence. The page states this because an operator who promises more than the system can show is the party exposed when the request comes.

## Audit rows are graded, not copied

Acceptance for this policy also asks that audit rows carry references, not personal payloads. Measured before this landed, they did not: `audit.log(action, data)` wrote `data` whole, so a token, an API key or a whole envelope dump reached the one file this tree never rewrites, while the same bytes were already redacted on their way to stderr.

`lib/audit.js` grades the payload before the row digest covers it (`_gradePayload`, called by both `log()` and `batch()`). The redaction is the log layer's own (`lib/redact.js`): known credential shapes from the egress pattern table, a secret-named key masking its whole value, and a home path masked. A masked value is stored as `[REDACTED:<category>]` or `[REDACTED:secret-key]`, and because the grade happens before the digest, `verify()` stays honest about the bytes the file holds. Nothing opts in: a new module that appends a row inherits the grade, and no module outside `lib/audit.js` writes the ledger.

One shape is deliberately NOT masked in a row: the entropy heuristic (`high-entropy-token`). It is right for a log line, where nothing proves what a 32+ character blob is; a row names its own action and the blob sits under a field the module chose. Measured, masking it turned a delegation row's `actor`, `agent` and `chain` into `[REDACTED:high-entropy-token]`, and a row that cannot say who acted or over which chain is not evidence. So a value the heuristic masked whole is restored, while every exact credential shape, every secret-named key and every home path stay masked. E14 carries the control for it.

**The residual, stated plainly.** The table holds credential SHAPES, not personal data. An email address, a name, a sentence about a person or a long opaque secret that matches no exact shape still lands in the row, and an erasure cannot take it back without breaking the chain. Three ways to bound that, in order of preference:

1. Name the subject by a reference at the call site: log `subjectRef` (see `lib/erasure.js` `subjectRef()`) instead of the identity itself.
2. Keep personal detail in the brain, not in a row: the row names the file and its digest, and the file is erasable.
3. Rotate and retain: a row that holds a payload ages out of the live ledger into the archive family, and the archive family has a ceiling of its own (`docs/operations/logs.md`). Rotation bounds retention; it does not erase a row on request.

The pins are in `tests/erasure-chain.test.js`: E14 grades the writer against a credential corpus (it fails on the pre-fix tree, where the plaintext landed), E12 names the payload writers and refuses a ledger write outside `lib/audit.js`, and E15 pins the residual so a later personal-data classifier cannot make this page wrong without failing a test.

## What is refused, on purpose

- Rewriting or deleting an audit row to remove a payload: it breaks `verify()` and the head anchor, and a chain that can be edited is not evidence.
- Erasing `.audit.json`, `.audit-head.json`, the tamper journal, the prune receipt or any file under `legal/`: the proof outlives the data.
- A target outside the brain root, an absolute path, or a directory: name the files, not a tree.
