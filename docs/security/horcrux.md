---
version: 0.8.6
permalink: /security/horcrux
layout: default
title: Horcrux Shards
nav_order: 79
description: Verify and reconstruct split horcrux shards - content hashes, quorum, and typed refusals.
---

# Horcrux shards

A horcrux stone can be split into shards and kept in more than one place. A shard is not trusted because it exists. Each shard carries its own content hash, its index, the set total, the quorum threshold, and the hash of the whole payload. Every read proves the shard or names it corrupt.

The functions live in `lib/horcrux-census.js`.

## Split

```js
const shards = require('./lib/horcrux-census');  // or require('vant-os/lib/horcrux-census') when installed

const set = shards.writeShardSet('/mnt/backup/brain-shards', payload, {
  total: 5,
  threshold: 3,
  setId: 'brain-2026-12'
});
// set.files -> five shard-01.shard.json ... shard-05.shard.json
```

Any three of the five shards rebuild the payload. Fewer than three reveals nothing about it. The split is Shamir over GF(256), byte by byte. Shard files are written mode `0600`, and the split does not encrypt the payload: protect the shard directory and keep the shares apart. The directory must hold no shard files, or you must pass `overwrite: true`; a mixed directory is two sets pretending to be one.

## Verify

```js
const census = shards.censusShards('/mnt/backup/brain-shards');

census.valid;            // number of unique valid shards (duplicates are corrupt)
census.corrupt;          // [{ file, index, reason }] - named, never counted
census.reconstructable;  // true when every set still has its threshold
```

A corrupt shard is excluded from the quorum. One rotted copy does not block a restore when enough good copies remain. It is always named, so an operator can replace it.

## Reconstruct

```js
const out = shards.reconstructShards('/mnt/backup/brain-shards');
out.payload;   // the original string
out.used;      // the shard indices that rebuilt it
out.excluded;  // the corrupt shards that were refused
```

The rebuilt bytes must match the payload hash. A mismatch throws `E_HORCRUX_SHARD_PAYLOAD`; the function never returns plausible garbage.

| Condition | Code |
| --- | --- |
| A shard's content hash does not match | `E_HORCRUX_SHARD_CORRUPT` (in `corrupt[]`; `strict` throws) |
| Fewer valid shards than the threshold | `E_HORCRUX_SHARD_QUORUM` |
| Rebuilt bytes do not match the payload hash | `E_HORCRUX_SHARD_PAYLOAD` |
| No valid shard at all | `E_HORCRUX_SHARD_NO_VALID` |
| Shards from more than one set in one call | `E_HORCRUX_SHARD_SET_AMBIGUOUS` |
| Duplicate index, or fields out of range | named in `corrupt[]` |
| Shard directory cannot be read | `E_HORCRUX_SHARD_NOT_FOUND` |
| Invalid total or threshold, empty payload, or length mismatch | `E_HORCRUX_SHARD_SHAPE` |
| Shard directory already holds shard files | `E_HORCRUX_SHARD_DIR_NOT_EMPTY` (unless `overwrite: true`) |

## Strict mode

`reconstructShards(dir, { strict: true })` refuses the whole read when any shard is corrupt. Use it when a partial set is not acceptable, such as a compliance restore. The default excludes the corrupt shard and rebuilds from the rest.

## Verify a backup

1. Run `censusShards` on the shard directory.
2. Require `reconstructable: true`.
3. Replace every file in `corrupt`.
4. Run `reconstructShards` and compare the payload hash with the value recorded when the set was written.

The census is a read. It never deletes, repairs, or rewrites a shard.
