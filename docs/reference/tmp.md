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

## Constructor

```javascript
const Tmp = require('vant/lib/tmp');
const tmp = new Tmp(options);
```

## Methods

All file methods are async:

| Method | What |
|--------|------|
| `put(name, content)` | Write a scratch file (same-name put replaces atomically) |
| `get(name)` | Read one back |
| `list()` | List scratch files |
| `delete(name)` | Delete one |
| `clear()` | Clear the space |
| `rules(space)` | Return the space limits, overwrite rule, and retention policy |
| `sweep(space, options)` | Delete old shared files; dry-run by default |

The file methods take a leading `space` name when spaces are used: `put(space, name, content)` etc. Only `workspace` and `shared` exist. `shared` is the pod-wide handoff space.

## Shared handoff rules

- Each file is limited to 1 MB and each space to 100 flat files.
- A same-name put replaces the file atomically. The new bytes win; no partial file is visible.
- `shared` files older than 7 days are sweep candidates. `sweep` defaults to a dry-run; pass `{ dryRun: false }` to delete them.
- Symlinked space directories, symlinked entries, and path escapes refuse with typed errors. `clear` leaves symlinked entries in place and counts them as refused.
- Put, delete, clear, and sweep write metadata-only audit rows (`tmp:put`, `tmp:delete`, `tmp:clear`, `tmp:sweep`) and events. File contents are never logged.
- Run `node scripts/legacy-tmp-report.js` for a dry-run report of old `myStuff`/`yourStuff`/`dropbox`/`tmp` directories. Add `--clean` to move eligible regular files into `shared` without replacing existing files.

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `name` | 'default' | Space name |
| `maxFileSize` | 1MB | Per-file size cap |
| `maxFiles` | 100 | Per-space file cap |
| `secured` | true | VAF/sandbox gates + audit logging |

(There is no automatic TTL on scratch files - `sweep` is explicit. The TTL surface for key-value cache data is lib/cache.js.)

## Usage

```javascript
const tmp = new Tmp();

// Write / read / drop
await tmp.put('session-cache', JSON.stringify(data));
const raw = await tmp.get('session-cache');
await tmp.delete('session-cache');

// Key-value in-memory helper (TTL'd, backed by lib/cache)
tmp.cacheSet('session', data, 3600000);
const val = tmp.cacheGet('session');
```

---

## Related

- [Cache](/vant/operations/cache) - the persistent cache tmp.js wraps
- [Storage](/vant/operations/storage) - durable alternatives to tmp paths
- [CLI](/vant/reference/cli) - the `vant tmp` commands