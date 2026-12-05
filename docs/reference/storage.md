---
version: 0.8.6
permalink: /reference/storage
layout: default
title: Storage API
description: The storage reference - statuses, stats, WAL, mirrors, and the math that keeps the brain honest.
nav_order: 131
---
# Storage API

Unified storage abstraction layer for Vant.

---

## Overview

Storage provides a unified interface for all persistence in Vant:
- File system operations
- Brain/memory files
- Vector embeddings/databases
- State management
- Schema storage

### Design Principles

1. **Type-specific** - Each storage type has specialized methods
2. **Connector pattern** - External DBs via connectors (like providers/)
3. **GitHub ToS safe** - No auto-sync, opt-in only
4. **Atomic writes** - Safe file operations
5. **Lazy loading** - Connectors loaded on demand

---

## Architecture

```text
Storage (abstract base)
├── FileStorage      (local file I/O)
├── BrainStorage    (brain/memory files)  
├── VectorStorage  (vector embeddings)
├── StateStorage   (state management)
├── ConfigStorage (configuration)
├── LockStorage   (file-based locks)
├── SchemaStorage (JSON schemas)
└── IslandStorage (brain islands)
```

Connectors are a sibling of the storage tier, not a child of it: the shipped
vector-DB connector is `lib/connectors/pinecone.js`. `qdrant.js` and
`weaviate.js` do not exist; `lib/connectors/index.js` registers their factories,
which require the missing files.

---

## Usage

### Factory Access

```js
const Storage = require('./storage');

// Get storage by type
const files = Storage.get('file');
const brain = Storage.get('brain');
const vector = Storage.get('vector');
const state = Storage.get('state');
```

### File Storage

```js
const files = Storage.get('file');

// Read/write text
const content = files.read('/path/to/file.txt');
files.write('/path/to/file.txt', 'Hello world');

// Read/write JSON
const data = files.readJson('/path/to/data.json');
files.writeJson('/path/to/data.json', { key: 'value' });

// Exists/check
files.has('/path/to/file.txt');
files.delete('/path/to/file.txt');

// Search
files.list('/path/to/**/*.txt');
```

### Brain Storage

```js
const brain = Storage.get('brain');

// Get brain content
const content = brain.get('identity', 'lessons.md');
brain.write('identity', 'lessons.md', '# Lessons learnt');
brain.append('identity', 'lessons.md', '\n- New learning');

// Query brain
const results = await brain.query('what did I learn about X?');

// Check exists
brain.has('identity', 'lessons.md');
```

### Vector Storage

```js
const vector = Storage.get('vector');

// Add embedding
vector.add('doc_1', '_document text', { title: 'Doc 1', type: 'notes' });

// Search
const results = await vector.search('search query', { topK: 5 });

// With a connector: the factory attaches an INSTANCE, not a connector name
const { PineconeConnector } = require('./connectors/pinecone');
const pgvector = Storage.get('vector', {
    connector: new PineconeConnector({ apiKey: 'xxx', environment: 'us-east-1' })
});
```

### State Storage

```js
const state = Storage.get('state');

// Get/set state
const current = state.get('current');
state.set('current', { mode: 'agent', agent: 'engineer' });

// Static state (persisted)
const staticData = state.getStatic('identity');
state.setStatic('identity', { name: 'Vant', version: '0.8.6' });

// Clear temp state
state.clearTemp();
```

### Config Storage

```js
const config = Storage.get('config');

// Get/set config
const value = config.get('features.autoSync');
config.set('features.autoSync', true);

// Get all
const all = config.getAll();
```

### Lock Storage

```js
const lock = Storage.get('lock');

// Acquire lock
const token = lock.acquire('resource_id', { ttl: 60000 });

// Check/renew
lock.has('resource_id');
lock.renew('resource_id', { ttl: 60000 });

// Release
lock.release('resource_id', token);
```

---

## Connectors (External Vector DBs)

### Location

`lib/connectors/` - the vector-DB connectors live here, and `lib/connector.js` is
the registry that builds one (`getConnector('pinecone', config)`)

### Connector Interface

```js
class VectorConnector {
    constructor(config = {}) {
        this.config = config;
    }
    
    async connect() { throw new Error('Not implemented'); }
    async add(id, text, metadata) { throw new Error('Not implemented'); }
    async search(query, options) { throw new Error('Not implemented'); }
    async delete(id) { throw new Error('Not implemented'); }
    async close() { throw new Error('Not implemented'); }
}
```

### Using Connectors

```js
// Direct connector (the module exports the classes, not a default export)
const { PineconeConnector } = require('./connectors/pinecone');
const pinecone = new PineconeConnector({ apiKey: 'xxx', environment: 'us-east-1' });
await pinecone.add('id', 'text');
await pinecone.search('query');

// Via Storage factory: attach the INSTANCE. Pinecone's add/search are async, so
// the sync surface refuses them. Reads forward through searchAsync (which accepts
// the connector's own `search` and validates its { results } shape); writes go to
// the connector directly, because the store's addAsync only forwards to a
// connector that itself exposes addAsync.
const vector = Storage.get('vector', { connector: pinecone });
await vector.searchAsync('query');
```

### Built-in Connectors

| Connector | Status |
|-----------|--------|
| local (default) | Built-in |
| pinecone | Available (`lib/connectors/pinecone.js`) |
| qdrant | Planned, factory registered |
| weaviate | Planned, factory registered |

---

## GitHub ToS Protection

**Important**: Vant is designed to work with GitHub. Some storage operations may violate GitHub Terms of Service if used as a database with auto-sync.

### Guidelines

1. **No auto-sync** - Always opt-in via config
2. **Warn in docs** - Document ToS risks
3. **Comment warnings** - Code comments about ToS

### Config Options

```js
// Opt-in to auto-sync (disabled by default)
const config = Storage.get('config');
config.set('storage.autoSync', false);  // Default: false

// Warn before enabling
// WARNING: Enabling auto-sync may violate GitHub ToS
```

### ToS Reference

See [GitHub Terms of Service](https://docs.github.com/en/github/site-policy/github-terms-for-additional-products-and-features#packages) for more info.

---

## Migration from v0.8.4

**Warning**: This is a clean-slate refactor. No backward compatibility provided.

### Files Merged into the Factory

- `lib/vector-store.js` -> `Storage.get('vector')` (VectorStorage)
- `lib/repos.js` -> `Storage.get('repos')` (ReposStorage)
- `lib/state.js` -> `Storage.get('state')` (StateStorage)

`lib/brain.js` was NOT deleted - it remains the core brain router.

### Migration Example

```js
// OLD (v0.8.4)
const brain = require('./brain');
const content = await brain.get('identity', 'lessons.md');

// NEW (v0.8.6)
const Storage = require('./storage');
const brain = Storage.get('brain');
const content = brain.get('identity', 'lessons.md');
```

---

## API Reference

### Storage.get(type, options)

Factory method to get storage instance.

| Parameter | Type | Description |
|-----------|------|-------------|
| type | string | Storage type: 'file', 'brain', 'vector', 'state', 'config', 'lock', 'schema', 'island' |
| options | object | Connector config, etc |

Returns: Storage instance

### FileStorage

| Method | Description |
|--------|-------------|
| read(path) | Read file content |
| write(path, content) | Write file |
| readJson(path) | Read JSON file |
| writeJson(path, data) | Write JSON file |
| has(path) | Check file exists |
| delete(path) | Delete file |
| list(pattern) | List files by glob |

### BrainStorage

| Method | Description |
|--------|-------------|
| get(category, key) | Get brain content |
| write(category, key, content) | Write brain file |
| append(category, key, content) | Append to brain |
| has(category, key) | Check exists |
| query(query) | Query brain |
| list(category) | List brain files |

### VectorStorage

| Method | Description |
|--------|-------------|
| add(id, text, metadata) | Add embedding |
| search(query, options) | Search embeddings |
| delete(id) | Delete embedding |
| connect(connector) | Connect to external DB |

### StateStorage

| Method | Description |
|--------|-------------|
| get(key) | Get state |
| set(key, value) | Set state |
| getStatic(key) | Get static state |
| setStatic(key, value) | Set static state |
| getTemp(key) | Get temp state |
| setTemp(key, value) | Set temp state |
| clearTemp() | Clear temp state |

### ConfigStorage

| Method | Description |
|--------|-------------|
| get(key) | Get config value |
| set(key, value) | Set config value |
| getAll() | Get all config |
| save() | Save to disk |
| load() | Load from disk |

### LockStorage

| Method | Description |
|--------|-------------|
| acquire(id, options) | Acquire lock |
| has(id) | Check lock exists |
| renew(id, options) | Renew lock |
| release(id, token) | Release lock |

---

## Storage Split (pass 181)

The 2,391-line, 8-class monolith is split into `lib/storage/` per-class files with security plumbing (sandbox/VAF/gates, metrics, events, WAL, atomic write) single-sourced in `lib/storage/shared.js`. **`lib/storage.js` remains the import surface** - every `require('./storage')` keeps its exact shape. Zero consumer churn.

### Protocol state vs StateStorage

Two different things share the word "state":

- **`StateStorage`** (`Storage.get('state')`) - general key-value with static/temp sections. Legacy role, documented above.
- **The state spine** (`lib/state-store.js` + `lib/state/`) - protocol state persistence with the content-addressed tier: hydrate/persist/ persistMerged with fail-closed cross-process locks, a WAL-backed store, root-hash anchoring, and verify. See [State Spine](/vant/memory/state-spine).

---

## list() contract

`list()` answers the same *set* of files on both stores, but not the same *path shape*. Neither default is an accident, and neither changed in round 19:

| store | default | shape |
|---|---|---|
| `FileStorage.list(pattern)` | absolute paths | `<basePath>/<rel>` |
| `RemoteStorage.list(pattern)` | store-relative keys | `<rel>` (the remote prefix has no filesystem dirname) |

Opt-in parity:

- `RemoteStorage.list(pattern, {absolute: true})` answers `<basePath>/<key>`, where `basePath` is the notional `remote://<provider>/<bucket>[/<prefix>]`. Filtering (`base`/`recursive`) still runs on the relative keys; only the returned strings change.
- `FileStorage.list(pattern, {absolute: false})` answers store-relative keys (`rel`, POSIX separators), the same shape `RemoteStorage.list()` gives by default. Pass it when you want one shape from both stores instead of post-processing absolute paths with `path.relative`.

Also note `RemoteStorage.list` defaults to `recursive: true` (the whole key tree under the pattern's directory) while `FileStorage.list` is shallow; pass `{recursive: false}` for one-level parity.

---

## Version

- v0.8.6

---

## Related

- [Storage Operations](/vant/operations/storage) - statuses, stats, WAL, mirrors
- [Prune](/vant/memory/prune) - retention over the brain storage
- [Remote Push/Pull](/vant/operations/sync) - how storage snapshots travel