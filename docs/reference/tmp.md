---
version: 0.8.6
permalink: /reference/tmp
layout: default
title: Tmp API
description: The tmp API - scratch-space reads and writes that never touch the brain tree.
nav_order: 135
---

# Tmp API

Scratch-file spaces for an agent install: files under the models root (optional per-space namespaces), optionally secured (VAF-checked names, sandbox-gated, audit-logged).

## Constructor and module surface

```javascript
const tmp = require('vant-os/lib/tmp');

// Per-space instance
const space = new tmp.TmpSpace(options);
```

The module export is an object, not a constructor (`new (require('vant-os/lib/tmp'))()` throws). Use `tmp.TmpSpace` for an instance, or the module-level helpers below.

## Methods

All file methods are async. The module-level helpers take the space first:

| Method | What |
|--------|------|
| `put(space, name, content)` | Write a scratch file (same-name put replaces atomically) |
| `get(space, name)` | Read one back |
| `list(space)` | List scratch files |
| `delete(space, name)` | Delete one |
| `clear(space)` | Clear the space |
| `rules(space)` | Return the space limits, overwrite rule, and retention policy |
| `sweep(space, options)` | Delete old files past the retention window; dry-run by default |

A `new tmp.TmpSpace(options)` instance exposes the file methods without the leading space: `put(name, content)`, `get(name)`, `list()`, `delete(name)`, `clear()`, and `sweep(options)`. Only `workspace` and `shared` exist. `shared` is the pod-wide handoff space.

## Shared handoff rules

- Each file is limited to 1 MB and each space to 100 flat files.
- A same-name put replaces the file atomically. The new bytes win; no partial file is visible.
- Files older than 7 days are sweep candidates by default (pass `{ days }` or `{ maxAgeMs }` to change the window). `sweep` defaults to a dry-run; pass `{ dryRun: false }` to delete them.
- Symlinked space directories, symlinked entries, and path escapes refuse with typed errors. `clear` leaves symlinked entries in place and counts them as refused.
- Read, put, delete, clear, and sweep write metadata-only audit rows (`tmp:get`, `tmp:put`, `tmp:delete`, `tmp:clear`, `tmp:sweep`); the write paths also emit events. File contents are never logged.
- Run `node scripts/legacy-tmp-report.js` for a dry-run report of old `myStuff`/`yourStuff`/`dropbox`/`tmp` directories. Add `--clean` to move eligible regular files into `shared` without replacing existing files.

## Options (`TmpSpace`)

| Option | Default | Description |
|--------|---------|-------------|
| `name` | 'default' | Space name. Only `workspace` and `shared` pass the space gate, so pass one of those. |
| `maxFileSize` | 1MB | Per-file size cap |
| `maxFiles` | 100 | Per-space file cap |
| `secured` | true | VAF/sandbox gates + audit logging |

(There is no automatic TTL on scratch files - `sweep` is explicit. The TTL surface for key-value cache data is lib/cache.js.)

## Usage

```javascript
const tmp = require('vant-os/lib/tmp');

// Write / read / drop in the shared handoff space
await tmp.put('shared', 'session-cache', JSON.stringify(data));
const raw = await tmp.get('shared', 'session-cache');
await tmp.delete('shared', 'session-cache');

// Key-value in-memory helper (TTL'd, backed by lib/cache)
await tmp.cacheSet('session', data, 3600000);   // { cached: 'session' }
const val = tmp.cacheGet('session');            // { key: 'session', value: data } or { error: 'not found', code: 'NOT_FOUND' }
```

---

## Related

- [Cache](/vant/operations/cache) - the persistent cache tmp.js wraps
- [Storage](/vant/operations/storage) - durable alternatives to tmp paths
- [CLI](/vant/reference/cli) - the `vant tmp` commands