---
version: 0.8.6
permalink: /legal/subject-access
layout: default
title: Data subject access
description: Export everything held about one person, delete it through the eraser, and hand a receipt that verifies offline
nav_order: 127
---

# Data subject access

A brain holds a person's context: notes, messages, traveler rows, and the audit trail of what was done with them. A data subject access request (DSAR) asks for two things, and this page covers both: take it out, and delete it with proof.

```bash
vant subject export --id alice@example.com --out alice.json
vant subject delete --id alice@example.com            # plan, deletes nothing
vant subject delete --id alice@example.com --apply --receipt alice-receipt.json
vant subject verify --receipt alice-receipt.json      # offline, same key
```

## The four categories

Every category below is a store that exists on this tree. The export names each one with its own count, and a store that is absent is reported as an empty category with a note, never dropped: an export that answers "nothing" because it could not look is the failure this command exists to prevent.

| Category | Where it comes from | What counts as the subject |
|----------|---------------------|----------------------------|
| `brain` | every file under the brain root except `legal/`, `state/`, `tmp-space/`, `node_modules/`, dot files and dot directories (including `.locks/` and `.audit*`) | the subject string in the file's path or text (files over 512 KiB are matched by path only) |
| `audit` | the live ledger at `.audit.json` in the brain root (`models/private/<brain>/.audit.json`) | a row whose payload names the subject |
| `travelers` | the index rows of `state/traveler-ledger.json` (`{id, tr, from, seq, ts}`), plus every JSON packet body under `state/travelers/` | the index row, or the body file's text, names the subject |
| `messages` | one row per message inside `state/msg-conversations.json` (`{conversations:[{id, messages:[…], participants:[…]}]}`) | that message row names the subject |

The unit is the ROW, not the store. A conversation shared with a third party puts only the subject's messages in the export; a sibling's messages and a sibling's traveler stay out. Version 1.1 of the module fixed this: the first cut matched whole store files, so one matching byte returned every conversation.

The export file is JSON, not a zip. That is a deliberate trade: the repo does not add a dependency for an archive format, and a JSON file is readable by any tool a reviewer has. The shape is `{version, kind: "subject-access-export", at, subjectRef, subjectRefMode, brainRoot, categories, brain, audit, travelers, messages, counts, notes, residual}`.

## Delete

`lib/subject.js` hands the files it found (the brain files and the traveler bodies) to `lib/erasure.js`, so a subject delete carries every guarantee an erasure already has:

1. A receipt is written under `legal/erasures/` **before** the first file leaves. If the receipt cannot be written, nothing is deleted.
2. The files are removed through the shared `FileStorage`, with its containment check, capability gate and WAL.
3. One `legal:erase` tombstone is appended to the audit chain last, naming each erased file by its pre-erase digest.

The subject's messages are removed from `state/msg-conversations.json` by a rewrite through `lib/state-store.js` (brain lock, kind marker, anchor, audit row), and participant entries that name the subject are removed too. Only messages whose own text names the subject go; the other party's messages and the conversation stay.

The audit ledger itself is never rewritten. A payload that already sits inside an audit row stays there: rewriting the chain would destroy the evidence the same operator needs. The traveler INDEX rows stay for the same reason: they hold `{id, tr, from, seq, ts}` and no personal prose, and they are the proof that a hop happened. The receipt lists both retentions under `retained`. See [Erasure](/vant/security/erasure) for that policy and the two ways out.

A category that is absent, or a row store that does not parse, is named in the export's `notes`; the delete plan carries the same `notes`. The signed receipt records the counts and targets it acted on.

The command keeps `--apply`. Without it you get the plan and the target list, and nothing is deleted.

## The receipt

`--apply` signs one receipt under `<brain>/legal/subject-receipts/`, and `--receipt <file>` writes a copy where you can take it. The receipt carries:

- a one-way subject reference (`sha256:...`, salted with `VANT_ERASE_SALT` when set), never the subject string: a receipt that carries what it records is a second copy;
- the count per category, the erased file count, and `rows` (`messages`, `travelerBodies`);
- the exact file targets, and `retained` (the audit rows and traveler index rows that stay, with the reason);
- the erasure receipt path and the tombstone (`seq`, `hash`, `prev`, `at`);
- the chain facts before and after the erasure;
- an HMAC-SHA256 signature over the canonical JSON of everything above.

`vant subject verify --receipt <file>` recomputes it offline: no network, no brain read, no token. It needs the same `VANT_TOKEN_SECRET` the install signed with. Without that key the verdict is `E_SUBJECT_NO_KEY`, not a pass.

## What this page does not claim

- **The receipt is not a public signature.** A third party can check it only with the key you give them. There is no certificate and no transparency log.
- **No zip.** See the shape note above.
- **A delete without a key is refused, not done.** That is the CLIs' "no receipt, no delete": an unprovable delete is not an answer to a legal request.
- **The messages and traveler stores are read by name.** A store this page does not list, added later, is invisible to the export until a category is added here and in `lib/subject.js`.
- **The traveler index rows are retained.** The packet bodies are erased; the index row that proves a hop landed stays, and the receipt says so.
- **A row rewrite is not a chain rewrite.** The audit chain is untouched, so the `legal:erase` tombstone names the act and the old rows still prove it happened.
