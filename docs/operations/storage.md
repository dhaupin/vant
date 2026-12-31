---
version: 0.8.6
permalink: /operations/storage
layout: default
title: Storage
description: Storage - statuses, stats, WAL, mirrors, and debris sweeping for the brain.
nav_order: 52
---

# Storage

The storage module (lib/storage.js) - Vant's brain storage abstraction and the operations surface around it (statuses, stats, WAL, mirrors). The factory-level API reference is [Storage](/vant/reference/storage).

## What

The storage layer handles all brain read/write operations:

- File system operations
- GitHub sync via connectors
- Atomic writes
- Brain version management
- Vector store integration
- Island storage

## Quick Start

Import storage:

```javascript
const Storage = require('vant-os').storage;
```

`vant.storage` is the lib/storage.js module itself. `Storage.get(type)` returns factory instances; most APIs below take a `basePath` or use the brain path by default.

## Getting Storage

Get different storage types:

```javascript
// Brain (primary)
const brain = Storage.get('brain');

// Island storage
const islands = Storage.get('island');

// Vector store
const vector = Storage.get('vector');

// State storage
const state = Storage.get('state');

// Also: 'file', 'config', 'schema', 'repos', 'remote'
```

## Brain Operations

BrainStorage keys files by (category, key). `write` and `append` add `.md` to a bare key, while `get` and `has` look up the stored name, so include the extension when reading back:

```javascript
// Get file content
const content = brain.get('learnings', 'lesson-1.md');

// List a category (returns stored file names, with .md)
const files = brain.list('learnings');
```

Write to brain:

```javascript
// Write file (atomic)
brain.write('learnings', 'lesson-1', '# New Learning\n\nContent here');

// Append to file
brain.append('learnings', 'lesson-1', '- New lesson\n');
```

The `BrainStorage` class has no `getIdentity()` or `getVersion()` methods. Identity lives in the brain files: read it with `lib/brain.js` `read('identity')` or `getIdentity()`. `lib/brain.js` `getVersion()` answers the runtime version, not a brain format version.

### Get Version

```javascript
const schema = Storage.get('schema');  // brain.json/_core.json handling
```

## File Operations

Atomic writes ensure data integrity:

```javascript
// Write goes through atomicWrite internally
brain.write('learnings', 'new', 'content');

// Read with error handling: sandbox denials return { error }
const content = brain.get('learnings', 'new.md');
if (content && content.error) {
    console.log(content.error);
}
```

A refused write keeps the old bytes. A filesystem failure adds a `What to do:` hint to the error; see "Write failures and file modes" below for the codes and the mode rules.

## Write failures and file modes

Every write is a temp file in the same folder, then fsync, then an atomic rename. A failed write removes its temp and leaves the old file and unrelated files untouched. A crash can leave a write temp behind; `vant health` reports it and `vant health --sweep` removes it.

`primitives.atomicWriteFile`, `FileStorage.write` and `BrainStorage.write` keep the filesystem error code and add a `What to do:` hint:

| Code | What to do |
|---|---|
| `ENOSPC`, `EDQUOT` | Free disk space or raise the quota, then retry. |
| `EROFS` | Mount the filesystem read-write or use a writable folder, then retry. |
| `EACCES`, `EPERM` | Check permissions (`chmod u+rw <file>`, `chmod u+w <folder>`), then retry. |
| `ENOENT` | Check that the parent folder exists, then retry. |
| `EIO` | Check the disk, then retry. |
| `EMFILE`, `ENFILE` | Close files or raise the open-file limit, then retry. |

The error keeps its `code` and adds `hint`. A write over an existing file refuses when the process cannot read and write that file, so a chmod-000 target is never replaced by rename and loses its bytes. That refusal names `chmod u+rw`. An existing file keeps its mode unless the caller passes `{ mode }`; secret files such as `config.json` are written `0600`.

A failed semantic memory save is reported, not hidden: see [Memory Store](/vant/memory/memory-store). Health's repair path is on [Health](/vant/operations/health).

## Models Path

The default brain location is the brain path (`models/private/<brain>` under the multibrain layout); FileStorage instances take an explicit `basePath` option.

## GitHub Sync

Sync is its own module - `lib/sync.js` with the provider connectors in `lib/connectors/` (github, gitlab, bitbucket, gitea, selfhosted):

```javascript
const sync = require('./lib/sync');
await sync.pushAll({ commitMessage: 'Vant sync update' });
```

See [Multi-Provider RAID Sync](/vant/operations/sync) for the multi-provider surface.

## Islands

Storage includes island support:

```javascript
const islands = Storage.get('island');

// Get island manifest
const manifest = islands.getManifest();
```

Note: `IslandStorage.getManifest()` is sync in the storage class; the lib/islands.js module's `getManifest()` is async (use `getManifestSync()` there). See [Islands](/vant/essential/islands).

## Vector Store

Store embeddings for semantic search:

```javascript
const vector = Storage.get('vector');

// Add an entry (id, text, metadata) - embedding is derived or delegated
vector.add('doc-1', 'content text', { title: 'Doc 1' });

// Search (topK defaults to 5)
const results = vector.search('query text', { topK: 5 });
```

The doc's old `vector.add(id, content, [0.1, 0.2, 0.3])` signature was fiction: the third parameter is a metadata object, not a vector.

## CLI

```bash
vant storage status                 # Active brain, path, files, and bytes
vant storage stats                  # Status plus the storage module version
vant storage list                   # Backends that lib/storage exports
vant storage snapshot <label>       # Capture the active models tree (prints an id)
vant storage snapshots              # List snapshots
vant storage restore <id>           # Restore the models tree to a snapshot
vant storage unsnapshot <id>        # Delete a snapshot
```

The key-value verbs (`get`, `set`, `delete`, `keys`, `clear`) are refused by this CLI with exit 2. There is no configured default store base, and the library factory defaults to `process.cwd()`. Use `FileStorage` with an explicit `basePath` for key-value storage.

WAL recovery and mirror replication have their own CLIs: `vant wal` and `vant mirror`.

## Configuration

Storage options (FileStorage constructor):

```javascript
const { FileStorage } = require('./lib/storage');

const store = new FileStorage({
    basePath: 'models/private',       // store location
    encrypt: true,                    // or VANT_STORAGE_ENCRYPT=1
    wal: true,                        // write-ahead journal
    mirrors: ['/backup/path']         // passive replicas
});
```

There is no `new Storage({ path, sync, atomic, sandbox })` constructor - `sandbox` integration is automatic (capability checks inside get/write, not an option).

---

## Related

- [Brain](/vant/memory/brain) - Brain file structure
- [Islands](/vant/essential/islands) - Lazy brain components
- [Search](/vant/memory/search) - keyword and semantic search
- [Multi-Provider RAID Sync](/vant/operations/sync) - Provider connectors
- [State Spine](/vant/memory/state-spine) - Protocol-state persistence, tree tier, anchors