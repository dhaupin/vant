---
version: 0.8.6
permalink: /operations/backups
layout: default
title: Backups
description: Point-in-time restore selects the nearest snapshot at or before a timestamp, names the writes it discards, and retention never prunes the last known-good snapshot.
nav_order: 83
---

# Backups and point-in-time restore (vant#590)

A backup directory is a timeline. `vant backup restore <file>` restores one artifact. `vant backup restore --at <ts>` restores the state at a moment: it picks the nearest snapshot at or before `<ts>` and reports every snapshot newer than that moment, because those are the writes the restore discards.

## Snapshots and content addresses

A snapshot is a full horcrux (`.svg`) or json (`.json`) artifact whose name carries the creation time in epoch milliseconds, for example `backup-daily-1700000000000.json`. A `.delta.json` package is not a snapshot: it holds operations against a base and cannot be restored on its own. A `.svg` snapshot encrypts the outer payload with the stone password; a `.json` snapshot from `vant backup create json` is a plain JSON envelope. On an at-rest encrypted install, both formats carry brain records sealed as `vant-enc:v1:` under the install's `VANT_STORAGE_KEY`; restore needs that same key.

Every listed row carries a `digest`, the sha256 of the artifact's bytes. Two identical artifacts have the same address; one changed byte changes it. The digest is what an operator records in an incident note, not the file name alone.

A row is `verified` when it is a full artifact with bytes and one of these holds:

- an `.svg` horcrux: the file is non-empty (the listing does not decode it, because that needs the password);
- a `.json` artifact: the envelope parses, carries `type: vant-horcrux`, and has a payload.

## Selecting a snapshot

`--at` accepts an ISO 8601 timestamp (`2026-12-01T14:02:00Z`), an epoch in milliseconds, or a ten-digit epoch in seconds. It refuses anything else with `E_BACKUP_AT_INVALID`; the CLI exits 1. A moment with no restorable snapshot at or before it refuses with `E_BACKUP_NO_SNAPSHOT`; the CLI exits 1.

The rule, in order:

1. Keep only full, non-empty snapshots whose creation time is at or before `--at`.
2. Pick the newest of those.
3. List every artifact newer than `--at` as discarded, including deltas.
4. Restore the chosen artifact through the same decode, validate and restore path as a file restore.

`--dry-run` prints the chosen snapshot, its digest and the discard list, and writes nothing. Use it first when the target time is a judgement call:

```bash
vant backup restore --at 2026-12-01T14:02:00Z --dry-run
```

## Retention

Two knobs, both already read by the scheduler:

| Knob | Meaning |
|---|---|
| `schedules[].retention` | how many artifacts of that schedule to keep |
| `maxBackups` | total cap over every artifact in the backup directory; `0` disables the cap |

Pruning runs after a scheduled backup, newest first. **The last known-good snapshot is never pruned.** That row is the newest verified full artifact with bytes; if no full artifact is verified, it is the newest full artifact with bytes. It survives even when it sits past the per-schedule window and past `maxBackups`, because deleting it would leave a directory with no restorable state. A newer delta does not displace it.

Retention counts old artifacts; it does not grant permission to delete the row an operator would restore. The pruning result names the protected row and every removed path.

## Limits

- Snapshots exist only when a scheduled backup or `vant backup create` writes one. This feature does not add an hourly or daily cadence of its own.
- The listing computes a digest for every artifact, so `vant backup list` reads each file once.
- An svg's `verified` flag is shape-and-bytes only; the listing cannot validate the bytes without the password. A restore still decodes and validates the file before writing anything.
- Point-in-time restore restores one snapshot. It does not replay deltas.
