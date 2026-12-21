---
version: 0.8.6
permalink: /operations/bounds
layout: default
title: Cache bounds
description: The cache has two ceilings, entries and stored bytes, and it reports the evictions it makes. This page names each number and the metric to watch.
nav_order: 122
---

# Cache bounds

`lib/cache.js` holds in-memory values for the brain, the network layer and the temp bridge. A cache with no ceiling is a slow crash: the process grows until it dies, and every counter still reads healthy. The cache had one ceiling, the entry count. This page states the two ceilings, the eviction policy and the metric an operator watches.

## The two ceilings

| Ceiling | Option | Default | Unit |
|---|---|---|---|
| Entry count | `maxSize` | 1000 | keys |
| Stored bytes | `maxBytes` | 33554432 (32 MiB) | characters, as the per-value check measures them |

A write is admitted only when both ceilings accept it. Whichever trips first evicts.

In the constructor, `maxBytes` and `maxPools` use `??`, not `||`. An explicit `0` is a value and is not replaced by the default: a zero `maxBytes` refuses every write, and a zero `maxPools` keeps no buffer. Both are fail-closed readings of an operator who asked for nothing, never a silent fall back to the default. The entry ceiling and `defaultTTL` still use `||`, so an explicit `0` there becomes the default.

The unit is the length of the string that sits in memory, or the length of the JSON text for a value that is not a string. That is the same unit the 10 MB per-value check uses. For ASCII this is also the byte count. For text with wide characters it undercounts, so treat it as a lower bound on memory, not a byte meter.

A value that arrives compressed is measured after compression, because the compressed string is what is resident.

## The per-value ceiling

One value may not exceed 10 MB. A larger value is refused with `EFBIG`, before the byte ceiling is consulted. A caller that reaches this refusal has to send less data, not a faster disk.

The same refusal covers a value that is larger than `maxBytes`. Storing it would either break the ceiling or evict every other entry to make room for one value, and still sit over the ceiling.

## The eviction policy

A ceiling of **0 is a value, not an absence**: `new Cache({ maxSize: 0 })` caches nothing (a write returns `{ stored: false, reason: 'size' }` and emits `cache:refused`), and a per-set `ttl: 0` or `defaultTTL: 0` keeps nothing - an entry expires at the instant it is written. The same rule runs through `lib/tmp.js` (`maxFiles: 0` keeps no files) and the watch budgets (`maxFailures: 0` tolerates none, `maxRetries: 0` does not retry). Every one of those was `x || DEFAULT` until vant#815, which read the strictest setting as "unset" and answered the permissive default.

**The vaf request log is coalesced, not written per row.** `lib/vaf.js` appends failed-attempt rows to `.audit.log`; a read-modify-write per row made a login flood quadratic (12ms per attempt, growing with the file). Rows buffer up to 200 and flush as one write - when the buffer fills, when an address is blocked (the block's context is durable with the block), or on demand via `flushAudit()`. The file has a 1MB ceiling and keeps its tail. This file is diagnostics; the tamper-evident evidence chain is `lib/audit.js`.

**A ring is chosen from its reader, and it reports its drops.** The delegation history's reader takes the last 100 rows, so the ring keeps 1000 (`delegationHistoryStats()`); the evolution record keeps 500 per session and `getEvolutionSession()` carries `dropped`/`max`; the escrow spend-rate table releases an id whose window has aged out and holds a 5,000-agent ceiling for a burst of fresh ids (`spendHistoryStats()`); the consensus audit fallback keeps 500 rows and reports the loss in `getStats().auditFallback`. Two containers stay unbounded on purpose: the encrypt nonce counter (a forgotten count is a reused nonce) and the kernel journal (the chain is the record; its bound belongs in a compaction the module does not have).

Eviction is least-recently-used. The cache keeps a recency order (`lib/cache.js` `_recency`, an insertion-ordered `Map`), and every read and every write moves its key to the most-recent end. When a write does not fit, the cache removes entries from the front of that order - the keys that have gone longest without being used - until both ceilings accept the new value, then stores it.

A presence check is not a use: `has()` and `size()` never reorder, because a query must not decide what gets evicted next.

A write never evicts the key it is writing, and it counts as a use, so a write-through caller's key does not become the next victim. A stale slot frees nothing and is not counted as an eviction. Pinned by `tests/cache-lru.test.js` (L1-L8).

## The metric

`cache.bounds()` is the report:

```js
const b = cache.bounds();
// { entries, maxSize, sizeUtilization, bytes, maxBytes, bytesUtilization,
//   peakBytes, evictions, evictedBytes, evictionsBy: { size, bytes },
//   pools, maxPools, poolEvictions }
```

- `bytes` and `maxBytes` answer "how full is the memory ceiling".
- `bytesUtilization` is that ratio, to four decimal places.
- `peakBytes` is the high-water mark since the instance was made. It never goes down, so a spike stays visible after the cache drains.
- `evictions` counts entries removed to make room. `evictedBytes` is what they held.
- `evictionsBy` splits the count by the ceiling that caused it, `size` or `bytes`. A cache that evicts on `bytes` is holding values that are too large; one that evicts on `size` is holding too many keys.
- `pools`, `maxPools` and `poolEvictions` do the same for the buffer pool map.

`cache.stats()` keeps its old shape and answers the hit and miss census. It is not the memory metric, and a memory report must not be read from it.

## The buffer pool map

`acquire(name)` creates a pool for any name it is given, so the pool map was unbounded even though each pool is capped. The map holds at most `maxPools` (default 64) names. Past that, the oldest name is dropped and `poolEvictions` counts it. A dropped pool is re-created empty on the next `acquire()` for that name.

## Changing a ceiling

`configure({ maxBytes: n })` and `configure({ maxSize: n })` take effect at once for a positive value. A tighter ceiling evicts down to the new limit in the same call, so a caller that lowers the ceiling for a low-memory lane does not keep the old bytes until the next write. The current `configure()` path checks truthiness, so `0` is ignored there; pass `0` to the constructor to refuse every write or pool.

## What this page does not bound

- The per-brain store `_brainCaches` has one key per brain name. The number of brains is the bound, and it is small by construction.
- The event sink has its own 5 MB ring bound (`lib/event.js`), and the write-ahead log compacts itself when every record is done (`lib/wal.js`). Neither is part of the cache.
- A caller that builds its own arrays or maps outside the cache is outside this page.

## Pins

`tests/cache-bounds.test.js` holds the pins. B1 and B2 measure the ceiling and the eviction census, B3 the refusal, B4 the accounting on remove, expiry and clear, B5 the compressed size, B6 the live `configure`, and B7 the pool map. B8 and B9 are controls: the entry ceiling with its FIFO order, and the 10 MB per-value refusal, both unchanged.
