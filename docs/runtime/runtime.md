---
version: 0.8.6
permalink: /runtime/runtime
layout: default
title: Runtime API
nav_order: 32
description: The programmatic API - init, think, learn, remember, act, memory, events, discovery, and the module surface.
---

# Runtime API

> Programmatic Vant usage. For exact signatures and options, see [API Reference](/vant/reference/api-runtime).

## Loading the runtime

From a packed package or a linked checkout:

```javascript
const pkg = require('vant-os');
const vant = pkg.vant;  // the full runtime object from lib/vant
```

From a source checkout without `npm link`:

```javascript
const pkg = require('./index');
const vant = pkg.vant;
```

The package root also exports `init`, `think`, `learn`, `remember`, `start`, `shutdown`, `getStatus`, and the main module objects (`brain`, `search`, `islands`, `agents`, `mcp`, `storage`, `memory`, `sandbox`, `qos`, `escrow`, and others). `pkg.vant` carries the full `lib/vant` surface, including `act`, `getState`, `discover`, `buildRegistry`, and the lazy module accessors.

## Quick Start

```javascript
await vant.init({ name: 'MyAgent' });

// Query the brain. The default return is a readable string.
const answer = await vant.think('What should I do?');

// Ask for the structured object.
const detail = await vant.think('What should I do?', { verbose: true, topK: 10 });

// Store a learning document in the brain. The key is category/file.
// Use memory.learn for a working audited write; vant.learn currently
// throws E_AUDIT_ACTION_INVALID after its write.
await pkg.memory.learn('learnings/notes', 'A durable note');

// Store and recall a memory across sessions.
await vant.remember('last-task', 'Check the tests');
const recalled = await vant.remember('last-task');
```

## Core Functions

All functions below live on `pkg.vant` (`lib/vant.js`).

| Function | What it does |
|----------|--------------|
| `vant.init(options)` | Initialize the runtime, boot the security layers, and load identity |
| `vant.think(query, opts)` | Query brain context. Returns a string by default, or an object with `{ verbose: true }` |
| `vant.learn(key, content, opts)` | Write to the brain and cache a copy. Its audit call currently throws `E_AUDIT_ACTION_INVALID` after the write; use `pkg.memory.learn()` or handle that error |
| `vant.remember(key, content?, opts)` | Store a memory (`memory/<key>.md` plus cache) or recall it. Returns the stored result, the value, or `undefined` on a miss |
| `vant.act(operation, opts)` | Run an operation through validation, rate limit, escrow, and the brain lease; returns `{ success, result, duration }` or `{ error, code }` |
| `vant.getState()` | Current agent state |
| `vant.getStatus()` | Runtime status summary |
| `vant.discover(filter)` | List modules discovered under `lib/`, optionally filtered by capability or status |
| `vant.findByCapability(cap)` | Names of discovered modules tagged with one capability |
| `vant.buildRegistry()` | Build and return the discovery registry |
| `vant.shutdown(opts)` | Graceful shutdown |

`learn()` and `remember()` accept `{ ttl }` or `{ expiresAt }` options. The default TTL comes from the brain config (`learn.ttl`, `memory.ttl`), with the runtime bounds applied. A missing `remember()` key returns `undefined`, not a thrown error.

## Memory API (NSC9)

The unified memory API lives in `lib/api.js`:

```javascript
const api = require('vant-os/lib/api');  // or require('./lib/api') from a checkout

// State (key-value with optional TTL)
await api.memoryState('key', 'value', { ttl: 60000 });
const value = await api.memoryRecall('key');

// Documents (markdown)
const content = ['# Title', '', 'Content'].join('\n');
await api.memoryLearn('doc-key', content, { ttl: 3600000 });
const doc = await api.memoryQuery('doc-key');

// NSC9 geometric addressing
const barcode = await api.memoryAddress({ test: 'data' });
const located = await api.memoryLocate(barcode);

// Stats and clear
const stats = api.memoryStats();
await api.memoryClear();
```

| Method | Description |
|--------|-------------|
| `memoryState(key, value, opts)` | Store key-value data with an optional TTL |
| `memoryRecall(key)` | Retrieve a value by key |
| `memoryLearn(key, content, opts)` | Store a markdown document |
| `memoryQuery(key)` | Retrieve a document by key |
| `memoryAddress(data, opts)` | Generate an NSC9 barcode for data |
| `memoryLocate(barcode)` | Retrieve data from a barcode |
| `memoryStats()` | Get memory statistics |
| `memoryClear()` | Clear all memory |

The same memory surface is available over MCP as `vant_memory_state`, `vant_memory_recall`, `vant_memory_learn`, and the rest of the `vant_memory_*` family. Those tools are in the extended tier and need `vant tools enable <name>` before the MCP HTTP door exposes them.

## Submodules

These accessors live on `pkg.vant`. Some return a module object directly; others are factory functions and need `()`.

| Accessor | Returns | Key methods |
|----------|---------|-------------|
| `vant.brain` | Brain module | `read()`, `write()`, `loadCorpus()` |
| `vant.storage` | Storage facade | `get()`, `read()`, `write()`, `delete()` |
| `vant.search` | Search module | `queryBrain()`, `hybrid()`, `semantic()`, `indexDocument()` |
| `vant.islands` | Islands module | `load()`, `hydrate()`, `status()` |
| `vant.agents` | Agents module | `spawn()`, `list()`, `kill()`, `delegate()` |
| `vant.msg` | Messaging module | `send()`, `list()`, `channelMessages()` |
| `vant.mcp` | MCP door module | `start()`, `stop()`, `listTools()`, `toolSurface()` |
| `vant.audit` | Audit module | `log()`, `getLedger()`, `verify()`, `healthCheck()` |
| `vant.event` | Event bus | `on()`, `emit()` |
| `vant.citations()` | Citations module | `addSource()`, `getAll()`, `verify()` |
| `vant.lock()` | Brain lock module | `acquireBrainLock()`, `releaseBrainLock()`, `brainLockStatus()` |
| `vant.embed()` | Embedding module | `generate()`, `cosineSimilarity()` |
| `vant.compute()` | Compute module | `invoke()`, `evaluate()`, `status()` |
| `vant.config()` | Config module | `get()`, `set()`, `getAll()` |
| `vant.nodeRegistry()` | Node registry module | `register()`, `discover()`, `list()` |
| `vant.system()` | System module | `status()`, `healthy()` |
| `vant.metrics()` | Metrics module | `inc()`, `setGauge()`, `observe()`, `snapshot()` |

The root package also exports `brain`, `search`, `islands`, `agents`, `mcp`, `storage`, `sandbox`, `qos`, `escrow`, `network`, `server`, `stream`, `memory`, `api`, `boot`, `pipeline`, `format`, and `legal` directly.

## Event System and Discovery

### Event System

Vant emits events during operations. Subscribe with the runtime's `event` object:

```javascript
const event = vant.event;

event.on('agent:initialized', (agent) => { /* agent started */ });
event.on('think:complete', (result) => { /* thought completed */ });
```

| Event | When | Data |
|-------|------|------|
| `agent:initialized` | `vant.init()` completes | `{ id, name, role }` |
| `think:complete` | `vant.think()` completes | `{ query, insights, memories }` where `insights` and `memories` are counts |
| `learn:saved` | Intended for `vant.learn()` completion; not emitted while its audit call throws | `{ key, category, contentLength }` |
| `module:discovered` | Registry built | `{ count, capabilities }` |
| `act:executing`, `act:completed`, `act:failed`, `act:blocked` | Operation lifecycle | `{ opKey, ... }` plus `duration` or `error` where applicable |

The event bus works across modules. Many security and storage modules also emit their own families such as `vaf:*`, `sandbox:*`, `storage:*`, `network:*`, and `mcp:*`.

### Discovery Registry

`buildRegistry()` scans `lib/*.js` and tags each module by filename for discovery and tooling:

```javascript
const reg = vant.buildRegistry();
// { version, built, modules: Map, byCapability: Map }

const memMods = vant.discover({ capability: 'memory' });
const secNames = vant.findByCapability('security');
```

The registry indexes module names and capability tags. It does not import or execute the modules it lists, and it is not a plugin loader.

### User Extensibility

| Way | What happens |
|-----|--------------|
| Add a module under `lib/` | `buildRegistry()` lists it and derives capability tags from its filename |
| Add a language connector under `lib/connectors/` | The compute module auto-loads supported connectors |
| Subscribe to events | React to runtime, security, and storage events without adding a core module |

## Full Reference

See [API Reference](/vant/reference/api-runtime) for the full method list, options, and error codes.

---

## Related

- [CLI Reference](/vant/reference/cli) - Command-line interface
- [MCP Server](/vant/runtime/mcp) - HTTP tool door and tool tiers
- [Islands](/vant/essential/islands) - Lazy-loading integrations

## Next

- [Boot](/vant/essential/boot) - Startup sequence
- [Knowledge Base Browser](/vant/essential/onboard) - the `vant onboard` brain browser
