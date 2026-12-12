---
version: 0.8.6
permalink: /operations/downgrade
layout: default
title: Layout Downgrade
description: A brain tree written by a newer binary is refused by name, not migrated by an older one.
nav_order: 121
---

# Layout downgrade

The brain layout moves forward. `models/private/.layout-version.json` records the layout that wrote the tree, and each binary supports one layout version (`lib/migrations.js` `LAYOUT_VERSION`).

An older binary must not read or migrate a newer tree. It knows the older map only. A step would judge the tree by that map and could strand or drop the fields it does not know about.

## The refusal

When the marker names a version above the supported one, the library refuses:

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
vant migrate --dry-run   # ❌ refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate             # ❌ refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate --status    # prints the blocked row; exit 0 (a report, not a write)
```

The WRITE gate covers `models/state.json`, the file every writer rewrites whole (the stack, the current pointer and the neuron map). `lib/brain.js`'s one locked read, merge and write asks `migrations.writeRefusal()` before it takes the lock, and a newer tree answers a refused write with `E_LAYOUT_DOWNGRADE` and a message that names both versions. `saveNeuronState`, `restoreNeuronState` and the evolution-session save all ride that seam.

Code that takes the verdict itself calls `migrations.assertWritable(where)`, which throws the same typed refusal with `details.where` naming the writer.

## Read-only mode

A newer layout puts the binary in READ-ONLY mode, not in a broken state. Reads still work: the brain, the neurons and the marker are all readable. Writes refuse, loudly, with the code and the two versions.

`vant doctor` reports the layout on every run, next to the hardening checks, so a green report never implies "writable":

```text
layout: v4  this binary supports up to v3  READ-ONLY
  refusal: brain layout models/private/.layout-version.json is v4, but this binary supports up to v3: ...
READ-ONLY: this binary is older than the brain layout. Upgrade the binary before any write.
```

The same facts are in `--json` under `layout` (`onDisk`, `markerState`, `supported`, `readOnly`, `refusal`). A read-only tree exits 1, the same code as a failed check.

## Named gaps

- The health report's `migration` row does not yet fail on a downgrade. It reads the pending step ids and treats `upToDate: false` without a legacy import as "ok". `status().downgrade` and `writeRefusal()` carry the verdict for that row to use.
- Direct brain-content writers (`lib/storage/file.js`) are not guarded. Those handle one file at a time and have no layout map to get wrong; `models/state.json` and the migration gate are the two whole-tree seams. Wiring the file writer is a separate change with a measured cost per write.

## Pins

`tests/brain-layout-downgrade.test.js` (6 pins): a v4 marker is refused by a dry run and a real run, the tree is unchanged (file list, marker bytes and `state.json` bytes), and `status()` names the downgrade.

`tests/layout-write-refusal.test.js` (5 pins): `writeRefusal()`/`assertWritable()` name the downgrade, `saveNeuronState` refuses with `E_LAYOUT_DOWNGRADE` and models/ stays byte-identical, and `vant doctor` reports both versions, marks the tree READ-ONLY and exits 1. Controls: a v3 tree still writes and is called writable, and a v4 tree is still readable.

The three W1/W2/W3 pins fail on the pre-fix tree (the exports do not exist, the write lands, doctor has no layout field); the two controls hold on both trees, so a fail-closed hoist that refuses every tree cannot pass this suite.
