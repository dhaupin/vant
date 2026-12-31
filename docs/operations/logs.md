---
version: 0.8.6
permalink: /operations/logs
layout: default
title: Log bounds
description: The audit ledger trims itself and archives the overflow, so the archive directory is a second ledger that needed its own ceiling. This page states both ceilings, the prune policy and the report.
nav_order: 121
---

# Log bounds

A log that grows without a limit is a slow outage. The audit ledger was already bounded: `LEDGER_MAX_ENTRIES` keeps the live file at 10,000 rows, and at 20,000 rows the overflow is archived into `models/audit-rotate/`. That fixed the live file and moved the problem one directory over. The archive directory had no ceiling at all.

Measured before this change: 40 rotations of an 8-row ledger left 40 archive files and 66,340 bytes resident. Nothing counted them, nothing removed one, and no surface said the family was growing.

## The two ceilings

`lib/audit.js` now holds the archive family to two numbers, applied together:

| Ceiling | Constant | Default | Unit |
|---|---|---|---|
| Retained archives | `ARCHIVE_MAX_FILES` | 24 | files |
| Retained bytes | `ARCHIVE_MAX_BYTES` | 67108864 (64 MiB) | bytes on disk |

`pruneArchives()` removes archives from the OLDEST first and stops as soon as both ceilings hold. A file is removed through the shared `FileStorage`, so the delete carries the same path containment, capability gate and write-ahead journal as every other write in the tree. A delete that fails is reported, not swallowed, and the file stays counted.

## The receipt: no record, no delete

A prune removes history, and a removal by policy looks exactly like a cut: the rows are gone either way. The bus event alone is not evidence, because it has no consumer and no file. Every prune therefore writes `models/audit-rotate/.audit-pruned.json` first, and the record names every file it is about to remove:

```json
{ "version": "1.0", "records": [
  { "at": "2026-12-12T02:13:45.253Z", "phase": "planned", "trigger": "rotate",
    "maxFiles": 24, "maxBytes": 67108864,
    "remove": [{ "name": "audit-1797041625123.json", "bytes": 1101 }],
    "removeCount": 1, "removeBytes": 1101 },
  { "at": "2026-12-12T02:13:45.288Z", "phase": "done", "trigger": "rotate",
    "removed": 1, "removedBytes": 1101, "files": 24, "failed": [] }
] }
```

The guard is the rule behind it: a prune that cannot write the receipt deletes nothing. It answers `refused: 'receipt-unwritable'`, names the reason, and leaves the family over its ceiling for health to report. A history is not lost to a full disk or a refused write.

The receipt is a dotfile on purpose. Every reader accepts only `audit-<digits>.json`, so the receipt is never a prune candidate and never appears in the archive list. The list keeps the newest 24 records, which is 12 prunes of history.

Two more facts about the same family:

- an archive name is a millisecond. Two rotations inside one millisecond used to write the same file, and the second replaced the first. Rotation now steps to the first free name, so an archive is never overwritten.
- the seam survives. The newest archive holds the row the live ledger's first row names as its predecessor, so the one link across the boundary is intact even at a ceiling of one file.

The LIVE ledger is never a candidate. It is `<brain>/.audit.json` under the brain directory, while the family is `models/audit-rotate/audit-<timestamp>.json`; the name filter only accepts the second shape.

## When it runs

- `rotate()` prunes after it archives and saves, and returns the state as `archive`.
- The write-site cap, the path that archives at twice `LEDGER_MAX_ENTRIES`, prunes after its own archive write. A caller that never calls `rotate()` is covered too. A prune failure there is reported as `audit:archive-prune-failed` and never fails the audit write.

A prune emits `audit:archives-pruned` with the count and the bytes it took.

## The report

```js
const audit = require('./lib/audit');

audit.archiveBounds();
// { files, bytes, maxFiles, maxBytes, oldest, newest, overCeiling,
//   lastPrune, receiptUnreadable }

audit.pruneArchives({ maxFiles: 12, maxBytes: 8 * 1024 * 1024 });
// { files, bytes, pruned, prunedBytes, maxFiles, maxBytes, oldest, failed }
```

`archiveBounds()` is read-only: two calls in a row agree and touch no file. `oldest` is the oldest retained archive, so an operator can see the depth of the history that is left.

`pruneArchives()` takes the same two options and an optional `trigger` tag (`rotate`, `ledger-cap`, `manual`) that the receipt records. A ceiling of `0` is honoured and prunes everything, which is a deliberate operator act, never a default. With no receipt write available, it prunes nothing and says so.

## The health row

`vant health` carries an `audit-archives` row from the same read-only `archiveBounds()` call. The row measures the tree the report was asked about: the models root is derived from the resolved brain path, so a report on a copied, restored or inspected tree counts that tree's family. A brain path that is not under a `models/` root has no archive family, and the row says so. `collect({ brainPath })` and `archiveBounds({ modelRoot })` take the tree, never the current directory.

- `ok`: the family is inside both ceilings, and the detail names the files, the bytes, the ceilings, the oldest archive and the last prune (or that no prune has run).
- `warn`: the family is over a ceiling, or the receipt cannot be read. An unreadable receipt is a warn, not an ok: a removal that cannot be told from a cut is a finding.
- `fail`: the family is over a ceiling AND the last prune left files in place, so the ceiling cannot be enforced while the family grows.

## What a prune does not break

The chain check walks the live ledger, not the archive family, and its first row is exempt from the predecessor rule because the ledger cap can drop the row that came before it. A prune therefore cannot turn `verify()` red: the retained live rows still match their digests and still follow each other. `tests/log-bounds.test.js` grades that after 16 prunes.

`verify()` needs nothing from the archives, so a prune cannot break it. An operator needs one thing from them: the link across the boundary. That link is kept, because the prune takes the oldest first and the tightest ceiling that keeps one file keeps the newest one, which holds the row the live ledger names as its predecessor. L10 measures that link after 40 rotations and a prune to one file.

## What is still unbounded

- The request and stream events are held by the event sink in `lib/event.js`, which is a 5 MB ring: bounded by memory, not by count, and it keeps no file.
- `lib/server.js` writes no request log file. A deployment that puts a reverse proxy in front of the pod owns that log, and its rotation is not this tree's to guarantee.

The honest reading: the LEDGER family is now bounded end to end, and the real log files an operator runs are named above with their owner.
