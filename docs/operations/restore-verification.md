---
version: 0.8.6
permalink: /operations/restore-verification
layout: default
title: Restore Verification
description: A backup is graded by restoring it - digests reassemble, every JSON parses, the manifest counts agree, and the audit chain still chains over the restored rows.
nav_order: 82
---

# Restore verification (vant#589)

A backup used to be graded by two things: the file exists, and it decodes. Both are true of a backup that cannot restore you. Round 21 measured the shape: a JSON body clipped at 100 000 bytes opened, listed and could not be read back by its own reader.

`lib/restore-verify.js` asks the question that matters. It takes an artifact the real code produced, decodes it, reassembles every file it claims to hold, writes the tree to a temp directory, reads it back, and verifies the audit chain over the restored rows. It never writes into the live brain.

## What is checked

| Check | What a pass means |
|---|---|
| decode | the artifact opens: an svg or encrypted json stone with its password, or a legacy plain json backup |
| validation | the payload passes `transform.validateHorcruxData` |
| reassembly | every chunked file joins to the bytes its own `sha256` names, in order |
| JSON parse | every `.json` file it holds parses (the reader that would fail later) |
| manifest | per-brain `count` and `totalFiles` match the files actually held |
| paths | no absolute path, no `..` segment, no null byte in a held path |
| materialise | every file lands on a filesystem and reads back at the same length |
| audit chain | row digests match their own bytes, `prev` names the previous row's digest, `seq` climbs by one |

A JSON artifact from an at-rest encrypted install carries `vant-enc:v1:` brain records. The verifier copies the artifact to a temp file, unseals the sealed records in the copy with `VANT_STORAGE_KEY` (or the cwd `.env` loader), and checks the copy. The live artifact is never changed. A missing key refuses with `E_ARTIFACT_UNDECODABLE`, and a successful check carries an `AT_REST_SEALED` warning with the count of unsealed records.

An SVG artifact from an at-rest encrypted install is not unsealed yet: its sealed `config.json` record fails JSON parse with `E_RESTORED_JSON_UNPARSEABLE`. That is a limit of the verifier for this format, not a damaged backup.

The verdict is never a bare boolean:

```json
{ "schema": "vant.restore-verify/1", "ok": true, "verdict": "restorable",
  "artifact": { "path": "...", "bytes": 812345, "format": "steganography", "encrypted": true },
  "restored": { "brains": [], "files": 41, "bytes": 690112 },
  "checked": { "decode": true, "validation": true, "manifest": true, "json": 12, "chunks": 1,
               "chain": { "ledgers": 0, "rows": 0, "digests": 0, "linked": 0, "broken": 0 },
               "materialised": 41 },
  "failures": [], "warnings": [] }
```

## Run it

```bash
node scripts/verify-backup.js models/backup/latest.svg --password "$VANT_BRAIN_PASSWORD"
node scripts/verify-backup.js --latest --dir models/backup --json
```

Give either one artifact or `--latest`, not both: combining them is a usage error (exit 2). `--latest` picks the newest regular `.svg` or `.json` file by modification time in `--dir` (default `models/backup`).

Exit 0 only for `restorable`. Exit 1 refuses, and every `failures[]` entry names a code, a place and a message. Exit 2 is a usage error. The temp copy is removed after every run.

## What this does not cover

- **Applying the restore.** `transform.restore` is the applier. This answers whether it has anything whole to apply; it does not prove the applier's own behaviour, which `tests/backup-restore.test.js` covers on a real round trip.
- **An encrypted artifact with no password.** A wrong or missing password is a refusal (`E_ARTIFACT_UNDECODABLE`), never a pass. The verifier cannot say "corrupt" and "wrong password" apart for an encrypted stone, and it says so.
- **The head anchor's signature.** `.audit-head.json` is checked for existence and shape only when held; its HMAC needs `VANT_TOKEN_SECRET`, which a backup never carries. A ledger that was cut BEFORE the backup is a question for `vant audit`, not for a restore.
- **`.keep` markers.** Empty directories are held as zero-byte `.keep` records; the verifier counts and writes them, and does not prove the directory came back empty.
- **The stone's `complete` and `omitted` flags.** The verifier checks the per-brain `count` and `totalFiles` against the files it holds. A count mismatch is `E_FILE_COUNT_MISMATCH`. The verifier does not read `omitted` or `complete`. Only `transform.restore()` reports an incomplete stone, as `stone incomplete: N file(s), X bytes not held` in `errors[]`.
