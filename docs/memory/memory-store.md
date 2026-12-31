---
version: 0.8.6
permalink: /memory/memory-store
layout: default
title: Memory Store
nav_order: 22
description: Key-value state and document memory with TTL, sandbox gating, and geometric addressing.
---

# Memory Store

> Key-value state and documents, written during the session and read back by
> the next process that asks. A write lands on disk at once and is visible to
> every reader on its next read, including a process that already read the key.

The brain files are for the things every session must know. The memory store is for everything else: intermediate state, cached facts, documents worth keeping, values with a shelf life.

## CLI

All store operations run through the memory command:

```bash
vant memory state <key> <value>
```

Sets a key-value pair. The value is cached in memory and written to the brain as `state/<key>.json.md`, so it survives a restart. The default TTL is 7 days; durable rows never expire. The cache is per process, and it validates itself against the file's change signature, so another process's write to the same key is visible on the next read (see [Who sees a write, and when](#who-sees-a-write-and-when)).
A state key is opaque. It is stored as one file name derived from the key: a plain key keeps `state/<key>.json.md`, and a key with other characters, or one longer than 100 characters, keeps a readable prefix plus `~<hash>` (for example `shift/status` becomes `state/shiftstatus.json~223f…md`). The slash is part of the key, not a directory, and `vant memory recall` reads the same name back.

```bash
vant memory state shift/status amber   # key is "shift/status"
vant memory recall shift/status        # -> amber
```

Two key shapes are refused with an error rather than rewritten: a `.` or `..` path segment (keys have no directory meaning, so it is a traversal signal) and a key over 512 characters. `vant memory state` exits non-zero when the write is refused, and prints the reason on stderr.

```bash
vant memory recall <key>
```

Reads a key back. Learning a document instead of a scalar:

```bash
vant memory learn <category>/<name> <content>
vant memory query <category>/<name>
```

The key is a `category/name` pair, and it writes `<category>/<name>.md` under the active brain root, not the core root brain files. A bare key works too: `vant memory learn notes "text"` writes `notes/default.md` and `vant memory query notes` reads it back.

Show memory statistics:

```bash
vant memory list
```

Clear the local memory stores:

```bash
vant memory clear
```

`vant memory clear` removes the semantic experiences, the persisted state
rows (including workspace-scoped rows and checked-learn revision rows), the
learned documents and the in-process semantic/state/learn caches. It reports
the counts it cleared and exits 1 if any store could not be persisted. System
brain folders such as `boot/`, `skills/` and `geometry/` stay untouched.
`clearType('state')` in code is narrower: it drops the state cache only and
keeps the persisted state row; `clearType('semantic')` drops the semantic rows.

## Who sees a write, and when

A memory write is durable at once and visible to every reader on its next read, whichever process made it.

- The bytes land on disk immediately, as `state/<key>.json.md` or `<category>/<name>.md`.
- A read is served from this process's cache only while the file is unchanged. The cache carries the file's change signature (mtime in nanoseconds, size, inode) and re-checks it before serving a hit, so another process's write is a miss and the next read goes to disk. `recall`, `query` and `state` all follow this rule.
- Concurrent writers still race: the last completed write wins, and a reader always sees one whole row, never a mixture. No lock is taken on the read path, so a read that starts before a write lands can still answer the previous row - it never answers a row that was never written.
- `recall(key, { fresh: true })` still forces a state re-read; it is no longer required to see another process's change.
- A row that cannot be stat-checked (a `remote`-mode brain) keeps the older TTL-only behaviour, where this process does not see a peer's write until the row is written here or the process restarts.

## Code

The same surface in code (all calls are async):

```javascript
const { memory } = require('./lib/memory');
await memory.learn('deploy-notes/r2', 'R2 needs path-style addressing.');
const doc = await memory.query('deploy-notes/r2');
```

Key-value state:

```javascript
const { state, recall } = require('./lib/memory');
await state('build-count', 42);
await recall('build-count');   // 42
```

TTL is an options object on the lib side. `vant learn` and `vant remember` accept `--ttl <ms>`; the `vant memory` command has no `--ttl` flag:

```javascript
await state('session-token', 'abc', { ttl: 3600000 });
```

## Geometric addressing

The store exposes geometry-backed addressing for spatially organized retrieval. Store at an address and locate it later:

```javascript
const { address, locate } = require('./lib/memory');
await address('The quasicrystal spreads keys without collisions.');
const hit = await locate('the barcode you got back');
```

The addressing scheme itself is documented in [Geometry](/vant/memory/geometry).

## Gating

Store operations run through the sandbox capability gate. A denied session gets coded refusals instead of silent failures, and every write is atomic: a crash mid-write never leaves a torn document.

## Write failures and corrupt stores

A failed save does not hide the failure. A semantic remember or state write answers with `persisted: false` and the failure detail, and the old store file stays intact. A retry merges both rows. `vant remember --json` exits 1 on a failed state write and prints the error with its `What to do:` hint.

If `memory/experiences.md` cannot be parsed, `vant health` reports `memory-integrity` as `fail` and names the repair. `vant health --sweep` moves the bad bytes to `experiences.md.corrupt-<ts>`, and the next remember starts a clean store. A direct write also keeps the corrupt bytes as evidence before it rebuilds the file. See [Health](/vant/operations/health).

Successful `memory_state` and `memory_remember` audit receipts are batched per process: `audit.batch()` flushes them every 5 seconds, at 128 rows, or when the process exits. They stay in chain order. A refused write is logged at once. See [Audit](/vant/advanced/audit).

## Related

- [The Brain](/vant/memory/brain) - the markdown files this store backs
- [State Spine](/vant/memory/state-spine) - the content-addressed state tree
- [Memory](/vant/memory/) - the section overview
