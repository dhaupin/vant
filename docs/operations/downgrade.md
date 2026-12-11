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

The check sits at the migration gate, so it covers every caller that runs steps: `vant migrate`, `vant start`, and the MCP migrations tool.

```bash
vant migrate --dry-run   # ❌ refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate             # ❌ refused, exit 1, code E_LAYOUT_DOWNGRADE
vant migrate --status    # prints the blocked row; exit 0 (a report, not a write)
```

A reader that parses brain files directly is not covered. Those readers handle one file at a time and have no layout map to get wrong. The marker is the one statement about the whole tree.

## Named gap

The health report's `migration` row does not yet fail on a downgrade. It reads the pending step ids and treats `upToDate: false` without a legacy import as "ok". `status().downgrade` carries the verdict for that row to use.

## Pins

`tests/brain-layout-downgrade.test.js` (6 pins). A v4 marker is refused by a dry run and a real run, the tree is unchanged (file list, marker bytes and `state.json` bytes), and `status()` names the downgrade.

Controls: the current layout is still up to date, a fresh tree still reports pending work, and an older layout is still an upgrade. They exist so a fail-closed hoist that refuses every tree cannot pass.
