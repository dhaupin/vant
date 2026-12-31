---
version: 0.8.6
permalink: /operations/brain-integrity
layout: default
title: Brain Integrity
description: A per-file sha256 manifest for a brain tree, the five answers verify gives, the skip list, and the one failure it cannot see.
nav_order: 82
---

# Brain integrity: a per-file checksum manifest

A brain file has no digest of its own. If one byte flips (a torn write, a bad sector, a truncated copy), the loader parses whatever is left and the agent believes it. The audit chain proves a decision was recorded; nothing proved the content it decided from is the content that was written. This page describes `lib/brain-checksums.js` and `scripts/brain-checksums.js`, which close that gap for any tree you point them at.

## What it is not

It is **not a signature**. The manifest is a plain JSON file with no key behind it, so an attacker who can write both a corrupt file and the manifest can make them agree, and this tool will answer `MATCH`. What it catches is the failure you actually get from hardware and half-finished restores: bytes that changed after the manifest was written, files that vanished, files that appeared.

Catching the deliberate case needs a key (a signature, or an anchor in the audit chain, or both office copies). That is vant#539 and vant#593, not this.

## The format

`vant.brain-checksums/1`:

```json
{
  "schema": "vant.brain-checksums/1",
  "generatedAt": "2026-12-11T20:00:00.000Z",
  "files": [
    { "relpath": "creed.md", "sha256": "…64 hex…", "bytes": 214 },
    { "relpath": "lessons/one.md", "sha256": "…64 hex…", "bytes": 88 }
  ]
}
```

Three properties matter:

- **Sorted by `relpath`**, with a plain `<` comparison, not a locale collation. Two hosts with different locales produce the same order.
- **Relative paths only**, with `/` separators. No absolute path, no host name, no user name leaks in, so a manifest can travel with a backup and still mean something.
- **`generatedAt` is recorded but is not part of the digest.** `manifestDigest()` hashes the `[relpath, sha256, bytes]` rows alone, so the same content in two trees gives one digest, and the clock is not evidence.

## The skip list

A manifest that lists lock files reports churn on every run and trains the reader to ignore it. These names are skipped at any depth:

| Name | Reason |
| --- | --- |
| `.locks` | lock files, minted and removed by every process |
| `node_modules` | dependencies, not brain content |
| `.git` | version control, not brain content |
| any name starting with `.` | state and scratch markers, including the manifest itself |

`node scripts/brain-checksums.js skip` prints the live list from the code, and `--json` gives the same list as data. The list is a constant in the module, so a change to it shows in a diff.

## The five answers

`verify()` never collapses these into one boolean. The direction matters: after a lossy restore, the manifest is the witness, so a file that is gone is `missing`, not `extra`.

| Answer | Meaning |
| --- | --- |
| `ok` | every row matches and no unlisted file exists |
| `missing` | a manifest row whose file is not on disk |
| `changed` | a digest that moved, with the expected and the actual value |
| `extra` | a file on disk the manifest never saw |
| `unchecked` | a path that could not be read, named with the reason |

An unreadable path is not counted as missing. A path that is no longer a regular file (a directory where a file used to be) is `unchecked` with the reason `not a regular file on disk`. The human summary prints the `unchecked` count as `unread`.

## Use it

```bash
node scripts/brain-checksums.js write  models/private/axolotl
node scripts/brain-checksums.js verify models/private/axolotl
node scripts/brain-checksums.js verify models/private/axolotl --json
node scripts/brain-checksums.js skip
```

`write` is the only command that changes anything, and it only writes `.brain-checksums.json` inside the tree, atomically (temp file, then rename, so a torn manifest never exists on disk). It never touches a brain file, and it has no auto-repair: when `verify` reports `changed`, a human decides whether the new bytes or the old ones were right, then either restores the file or reruns `write`.

Exit codes: `0` match, `1` divergence, `2` usage or an unreadable tree or manifest. `--json` prints the full report with `ok`, `counts`, and every list.

## Measured on this checkout

The shipped brain has 182 files under `models/public/vant` and no skipped directory (the skip rule still applies to dot-files there). `node tests/brain-checksums.test.js` prints the live numbers; the pins cover a corrupted file with both digests, a deleted file as `missing`, an added file as `extra`, an unreadable path as `unchecked`, the explicit rewrite path, and the CLI exit codes.

## Not covered

- **No signature, no key, no anchor.** A coordinated rewrite looks clean. The manifest also does not go into the audit chain by itself.
- **No gate.** Nothing runs this on a schedule or on boot yet. `--json` and the exit codes are ready for one; wiring it is a separate decision, because a manifest that is stale turns every start into a false alarm.
- **The manifest is per tree, per machine write.** Two writers that both regenerate it can interleave; the last `write` wins, which is why `write` is an operator action and not a background task.
- **`generatedAt` is a clock reading**, so it says nothing about ordering between two manifests. Only the digest compares content.
- **Symlinks are neither followed nor hashed.** A link has no content of its own, and following it would let the walk leave the brain.
