---
version: 0.8.6
permalink: /operations/logs
layout: default
title: Log bounds
description: The audit ledger trims itself and archives the overflow, so the archive directory is a second ledger that needed its own ceiling. This page states both ceilings, the prune policy and the report.
nav_order: 121
---

# Log bounds

A log that grows without a limit is a slow outage. The audit ledger was already bounded: `LEDGER_MAX_ENTRIES` keeps the live file at 10,000 rows and archives the overflow into `models/audit-rotate/`. That fixed the live file and moved the problem one directory over. The archive directory had no ceiling at all.

Measured before this change: 40 rotations of an 8-row ledger left 40 archive files and 66,340 bytes resident. Nothing counted them, nothing removed one, and no surface said the family was growing.

## The two ceilings

`lib/audit.js` now holds the archive family to two numbers, applied together:

| Ceiling | Constant | Default | Unit |
|---|---|---|---|
| Retained archives | `ARCHIVE_MAX_FILES` | 24 | files |
| Retained bytes | `ARCHIVE_MAX_BYTES` | 67108864 (64 MiB) | bytes on disk |

`pruneArchives()` removes archives from the OLDEST first and stops as soon as both ceilings hold. A file is removed through the shared `FileStorage`, so the delete carries the same path containment, capability gate and write-ahead journal as every other write in the tree. A delete that fails is reported, not swallowed, and the file stays counted.

The LIVE ledger is never a candidate. It is `<brain>/.audit.json` under the brain directory, while the family is `models/audit-rotate/audit-<timestamp>.json`; the name filter only accepts the second shape.

## When it runs

- `rotate()` prunes after it archives and saves, and returns the state as `archive`.
- The write-site cap, the path that archives at twice `LEDGER_MAX_ENTRIES`, prunes after its own archive write. A caller that never calls `rotate()` is covered too. A prune failure there is reported as `audit:archive-prune-failed` and never fails the audit write.

A prune emits `audit:archives-pruned` with the count and the bytes it took.

## The report

```js
const audit = require('./lib/audit');

audit.archiveBounds();
// { files, bytes, maxFiles, maxBytes, oldest, newest, overCeiling }

audit.pruneArchives({ maxFiles: 12, maxBytes: 8 * 1024 * 1024 });
// { files, bytes, pruned, prunedBytes, maxFiles, maxBytes, oldest, failed }
```

`archiveBounds()` is read-only: two calls in a row agree and touch no file. `oldest` is the oldest retained archive, so an operator can see the depth of the history that is left.

`pruneArchives()` takes the same two options. A ceiling of `0` is honoured and prunes everything, which is a deliberate operator act, never a default.

## What a prune does not break

The chain check walks the live ledger, not the archive family, and its first row is exempt from the predecessor rule because the ledger cap can drop the row that came before it. A prune therefore cannot turn `verify()` red: the retained live rows still match their digests and still follow each other. `tests/log-bounds.test.js` grades that after 16 prunes.

## What is still unbounded

- The request and stream events are held by the event sink in `lib/event.js`, which is a 5 MB ring: bounded by memory, not by count, and it keeps no file.
- `lib/server.js` writes no request log file. A deployment that puts a reverse proxy in front of the pod owns that log, and its rotation is not this tree's to guarantee.

The honest reading: the LEDGER family is now bounded end to end, and the real log files an operator runs are named above with their owner.
