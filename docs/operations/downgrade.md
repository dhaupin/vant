---
version: 0.8.6
permalink: /operations/downgrade
layout: default
title: Layout Downgrade
description: A brain tree written by a newer binary is read-only to an older one, and writes or migrations refuse by name.
nav_order: 121
---

# Layout downgrade

The brain layout moves forward. `models/private/.layout-version.json` records the layout that wrote the tree, and each binary supports one layout version (`lib/migrations.js` `LAYOUT_VERSION`).

An older binary must not write to or migrate a newer tree. It knows the older map only. A step would judge the tree by that map and could strand or drop the fields it does not know about.

## Which releases carry this gate

The gate ships with the layout system, so it only protects you against binaries that have it.
Measured on the published **0.8.4** tarball against a current (`v3`) tree: that release has no
`lib/migrations.js` and no `E_LAYOUT_DOWNGRADE`, so it does not refuse  -  it exits 0, prints
`Ready!`, reads only its own package's `models/` tree, and leaves `./models` byte-identical and
unread. A downgrade to 0.8.4 is therefore not "read-only"; it is "blind", and it looks healthy.

Treat a downgrade below 0.8.6 as a data-freeze, not a read-only mode: stop writing, keep the
tree, and go back up. The layout import notes for 0.8.4-era brains are in
[the migration guide](/vant/getting-started/migration#upgrading-from-a-published-release-084-and-earlier).

## The refusal

When the marker names a version above the supported one, the library refuses the write or migration. The current error text also says "read"; reads remain allowed:

```text
brain layout models/private/.layout-version.json is v4, but this binary
supports up to v3: refusing to read or migrate a newer layout (an older
binary would strand what it does not understand) - upgrade the binary to
the version that wrote this tree
```

The code is `E_LAYOUT_DOWNGRADE`. The refusal comes before `--force`, before any step detection and before any write. The marker, `models/state.json` and every file under `models/` stay byte-identical.

`migrations.status()` reports the state as itself, not as pending work:

| Field | Value on a newer layout |
|---|---|
| `markerVersion` | the on-disk version, for example `4` |
| `targetVersion` | the supported version, for example `3` |
| `upToDate` | `false` |
| `pendingKnown` | `false` |
| `downgrade` | `{ onDisk, supported, code, message, remedy }` |
| `pending` | one blocked row, id `layout.downgrade` |

`pendingKnown: false` is the honest part: the pending map belongs to the binary's own steps, and none of them apply to a tree written after it.

## What to do

Upgrade the binary to the version that wrote the tree.

Do not move the marker aside. That is the repair for a corrupt marker, and it makes an older binary treat a newer tree as a fresh install.

Do not run `vant migrate --force`. The refusal is not a repair: there is no older-binary path that owns this layout.

## Which writes are covered

The migration gate covers every caller that runs steps: `vant migrate`, `vant start`, and the MCP migrations tool.

```bash
vant migrate --dry-run   # refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate             # refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate --status    # prints the blocked row; exit 0 (a report, not a write)
```

The WRITE gate covers `models/state.json`, the file every writer rewrites whole (the stack, the current pointer and the neuron map). `lib/brain.js`'s one locked read, merge and write asks `migrations.writeRefusal()` before it takes the lock, and a newer tree answers a refused write with `E_LAYOUT_DOWNGRADE` and a message that names both versions. `saveNeuronState`, `restoreNeuronState` and the evolution-session save all ride that seam.

Code that takes the verdict itself calls `migrations.assertWritable(where)`, which throws the same typed refusal with `details.where` naming the writer.

The FILE writers ask the same question at the store. `lib/storage/file.js` `write()`, `writeJson()`, `delete()` and the snapshot restore that rides them refuse a path under a newer `models/` tree, before the WAL intent and before any bytes land, with the same `E_LAYOUT_DOWNGRADE` and `details.where` naming the operation. The guard measures the tree it is about to write (`<nearest models ancestor>/private/.layout-version.json`), not this process's install, and it costs one `statSync` per mutation. Reads are not refused, a path with no `models` ancestor is never refused, and the explicit `writeRaw`/`deleteRaw` bypasses stay bypasses.

## Read-only mode

A newer layout puts the binary in READ-ONLY mode, not in a broken state. Reads still work: the brain, the neurons and the marker are all readable. Writes refuse, loudly, with the code and the two versions.

`vant doctor` reports the layout on every run, next to the hardening checks, so a green report never implies "writable":

```text
layout: v4  this binary supports up to v3  READ-ONLY
  refusal: brain layout models/private/.layout-version.json is v4, but this binary supports up to v3: ...
READ-ONLY: this binary is older than the brain layout. Upgrade the binary before any write.
```

The same facts are in `--json` under `layout` (`onDisk`, `markerState`, `supported`, `readOnly`, `refusal`). A read-only tree exits 1, the same code as a failed check.

`vant health`'s `migration` row fails on a downgrade and names both versions, because a read-only tree is a finding and not an absence of pending work. The human surface prints the versions and the remedy; `vant migrate` is not offered, because it refuses this tree as well.

## Named gaps

None for this issue. The guard is a per-write `statSync` on a small marker: an install whose marker is on a slow mount pays that stat on every brain write. The marker is memoised on (path, mtime, size), so the parse happens once per marker revision.

## Pins

`tests/brain-layout-downgrade.test.js` (6 pins): a v4 marker is refused by a dry run and a real run, the tree is unchanged (file list, marker bytes and `state.json` bytes), and `status()` names the downgrade.

`tests/layout-write-refusal.test.js` (8 pins): `writeRefusal()`/`assertWritable()` name the downgrade, `saveNeuronState` refuses with `E_LAYOUT_DOWNGRADE` and models/ stays byte-identical, `vant doctor` reports both versions, marks the tree READ-ONLY and exits 1, the health `migration` row fails and names both versions, and a `FileStorage` write and delete of a brain file both refuse while models/ stays byte-identical. Controls: a v3 tree still writes and is called writable, a v4 tree is still readable, a v3 tree still takes a `FileStorage` write and delete, and a store outside `models/` is writable on either tree.

Five pins fail on the pre-fix tree (W1/W2/W3 as described above, W6 with `the migration row is "ok" on a v4 tree`, W7 with `a FileStorage write landed on a newer layout: {"ok":true}`); every control holds on both trees, so a fail-closed hoist that refuses every tree cannot pass this suite.
