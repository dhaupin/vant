---
version: 0.8.6
permalink: /legal/subject-access
layout: default
title: Data subject access
description: Export everything held about one person, delete it through the eraser, and hand a receipt that verifies offline
nav_order: 127
---

# Data subject access

A brain holds a person's context: notes, messages, traveler rows, and the audit
trail of what was done with them. A data subject access request (DSAR) asks for
two things, and this page covers both: take it out, and delete it with proof.

```bash
vant subject export --id alice@example.com --out alice.json
vant subject delete --id alice@example.com            # plan, deletes nothing
vant subject delete --id alice@example.com --apply --receipt alice-receipt.json
vant subject verify --receipt alice-receipt.json      # offline, same key
```

## The four categories

Every category below is a store that exists on this tree. The export names each
one with its own count, and a store that is absent is reported as an empty
category with a note, never dropped: an export that answers "nothing" because it
could not look is the failure this command exists to prevent.

| Category | Where it comes from | What counts as the subject |
|----------|---------------------|----------------------------|
| `brain` | every file under the brain root except `legal/`, `state/`, `tmp-space/`, `.locks/` and `.audit*` | the subject string in the file's path or text (files over 512 KiB are matched by path only) |
| `audit` | the live ledger at `.audit.json` in the brain root (`models/private/<brain>/.audit.json`) | a row whose payload names the subject |
| `travelers` | `state/traveler-ledger.json` | a row that names the subject |
| `messages` | `state/msg-conversations.json` | a row that names the subject |

The export file is JSON, not a zip. That is a deliberate trade: the repo does not
add a dependency for an archive format, and a JSON file is readable by any tool a
reviewer has. The shape is `{version, kind: "subject-access-export", at,
subjectRef, categories, brain, audit, travelers, messages, counts, notes}`.

## Delete

Deletion is not implemented here. `lib/subject.js` hands the brain files it found
to `lib/erasure.js`, so a subject delete carries every guarantee an erasure
already has:

1. A receipt is written under `legal/erasures/` **before** the first file leaves.
   If the receipt cannot be written, nothing is deleted.
2. The files are removed through the shared `FileStorage`, with its containment
   check, capability gate and WAL.
3. One `legal:erase` tombstone is appended to the audit chain last, naming each
   erased file by its pre-erase digest.

The audit ledger itself is never rewritten. A payload that already sits inside an
audit row stays there: rewriting the chain would destroy the evidence the same
operator needs. See [Erasure](/vant/security/erasure) for that policy and the two
ways out.

The command keeps `--apply`. Without it you get the plan and the target list, and
nothing is deleted.

## The receipt

`--apply` signs one receipt under `<brain>/legal/subject-receipts/`, and
`--receipt <file>` writes a copy where you can take it. The receipt carries:

- a one-way subject reference (`sha256:...`, salted with `VANT_ERASE_SALT` when
  set), never the subject string: a receipt that carries what it records is a
  second copy;
- the count per category, the erased file count;
- the erasure receipt path and the tombstone (`seq`, `hash`, `prev`, `at`);
- the chain facts before and after the erasure;
- an HMAC-SHA256 signature over the canonical JSON of everything above.

`vant subject verify --receipt <file>` recomputes it offline: no network, no
brain read, no token. It needs the same key the install signed with
(`VANT_TOKEN_SECRET`, or the install's generated secret). Without that key the
verdict is `E_SUBJECT_NO_KEY`, not a pass.

## What this page does not claim

- **The receipt is not a public signature.** A third party can check it only
  with the key you give them. There is no certificate and no transparency log.
- **No zip.** See the shape note above.
- **A delete without a key is refused, not done.** That is the CLIs' "no receipt,
  no delete": an unprovable delete is not an answer to a legal request.
- **The messages and traveler stores are read by name.** A store this page does
  not list, added later, is invisible to the export until a category is added
  here and in `lib/subject.js`.
