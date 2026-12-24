---
version: 0.8.6
permalink: /essential/architecture
layout: default
title: Architecture
description: "The architecture map - the memory-first agent OS: kernel, processes, transports, governance, and doors, with the lib modules that make each layer real."
nav_order: 37
---

# Architecture

Vant is the memory-first agent OS, built on Git for the soul. Memory stays first: everything the OS does exists so the brain survives and agents live well inside it. The layers, each mapped to real modules below:

| Layer | What it does | Modules |
|------|--------------|---------|
| **Kernel** | boot discipline, disk truth, the fail-closed wall | boot, storage (file + WAL), sandbox, vaf, qos, auth, escrow, gate |
| **Processes** | agents as first-class records with grants | agents, guests, teams, server (sessions) |
| **Transports** | agents talking across processes and machines | crew-bus, relay webhooks, carriers, traveler, MCP + REST doors |
| **Governance** | who may act, in what order, with what approvals | consensus, forum, governance, trust, succession, escrow, market |
| **Surfaces** | the ways humans and agents touch it all | bin/ CLI, web/ dashboard and relays, docs |

Memory is layer zero: the brain files every other layer reads when a session opens and writes before it closes.

```text
┌─────────────────────────────────────────────────────────────────┐
│                        Vant Architecture                          │
│                                                                   │
│  ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────────┐   │
│  │   AI     │───▶│ bin/    │───▶│ lib/    │───▶│  GitHub    │   │
│  │(Claude) │    │ vant.js  │    │ brain.js│    │ (Storage) │   │
│  └─────────┘    └─────────┘    └─────────┘    └─────────────┘   │
│       │              │              │              │            │
│       │              ▼              ▼              ▼            │
│       │         ┌─────────────────────────────────────────┐    │
│       │         │ models/public/<brain>/ and              │    │
│       │         │ models/private/<brain>/ (Brain)          │    │
│       │         │ identity.md goals.md lessons.md ...     │    │
│       │         └─────────────────────────────────────────┘    │
│       │                                                   │
│       ◀───────────────────────────────────────────────────   │
│                  Session N+1: Read brain                      │
└─────────────────────────────────────────────────────────────────┘
```

## Core Design

Vant uses **Git for persistence**, **islands for lazy loading**, and **branches for isolation**.

### Data Flow

`vant start` runs layout migration, the first-run seed, and health checks but does not sync automatically. Sync is explicit (`vant sync --pull` or `vant sync --push`).

```text
Start → Check layout + health → Load brain → Think/Learn → Commit → Push when asked
  │             │                   │            │            │            │
  ▼             ▼                   ▼            ▼            ▼            ▼
[Agent]     [Storage]           [Storage]     [Search]     [Git]       [Network]
```

## Components

### bin/ - CLI Entry Points

| File | What | Used By |
|------|------|---------|
| vant.js | Main CLI | Users |
| sync.js | GitHub sync | Internal |
| load.js | Brain loader | vant.js |
| health.js | Diagnostics | vant health |
| mcp.js | MCP server | MCP clients |
| webhooks.js | Webhooks | External |

### lib/ - Core Modules

| Module | Purpose | Key Functions |
|--------|---------|-------------|
| vant.js | Runtime facade | init(), think(), learn(), remember(), act() |
| brain.js | Brain read and corpus | read(), loadCorpus(), invalidateCorpusCache() |
| storage.js | Storage facade | get(), FileStorage, BrainStorage |
| islands.js | Lazy-load | load(), hydrate(), getAvailable() |
| branch.js | Isolation | checkout(), commit(), status() |
| brain-lock.js | Coordination | acquireBrainLock(), releaseBrainLock() |
| sync.js | GitHub sync | pushAll(), pullAny() |
| sandbox.js | Security | canRead(), canWrite(), setCapabilities() |
| qos.js | Rate limit and breaker | rate limiter and circuit breaker state |
| search.js | Search | queryBrain(), hybrid(), semantic(), rerank() |
| state-store.js | Protocol-state persistence | hydrate(), persist(), persistMerged() |
| state/tree.js | Content-addressed state tree (#145) | StateTree methods: get(), put(), rootHash(), diff(), snapshot(), apply() |

### Models Structure

The multi-brain layout (the axolotl line, v0.8.6): per-brain directories plus the active stack in `models/state.json`. Legacy flat trees are imported by `vant migrate --apply` (see the [Migration Guide](/vant/getting-started/migration)).

```text
models/
├── public/<brain>/    # Public brain (syncs to GitHub)
│   ├── identity.md    # Who you are
│   ├── goals.md       # What you're doing
│   ├── lessons.md     # What you learned
│   └── ...
├── private/<brain>/   # Private tree the agent owns
└── state.json         # The active brain stack
```

## Execution Flow

### New Session

```javascript
// 1. Pull from GitHub when this session should sync (lib/sync.js)
const sync = require('./lib/sync');
await sync.pullAny();

// 2. Initialize the runtime (loads the brain and security layers)
const vant = require('./lib/vant');
await vant.init();

// 3. Read identity (private-first with public fallback)
const identity = await vant.brain.read('identity');

// 4. Think with context
const result = await vant.think('What should I do?');

// 5. Learn new things through the memory surface
const { memory } = require('./lib/memory');
await memory.learn('learnings/key', 'content');

// 6. Commit (via branch module)
const { commit } = require('./lib/branch');
await commit('MyAgent', 'Did work');

// 7. Push to GitHub
await sync.pushAll();
```

### MCP Flow

```text
HTTP Request (MCP)
    │
    ▼
┌──────────────┐
│  lib/mcp.js  │───▶ Validate request and tool payload
└──────────────┘
    │
    ▼
┌──────────────────────────────┐
│ sandbox → vaf → qos → escrow │───▶ capability and policy gates
└──────────────────────────────┘
    │
    ▼
┌──────────────┐
│ tool handler │───▶ Execute and return plain JSON
└──────────────┘
```

## Security Layers

```text
Request → Sandbox (capabilities) → VAF (filter) → QoS (rate limit) → Escrow (budget) → Execute
            │                        │              │                  │               │
       [permission]              [block]        [throttle]         [budget]          [run]
```

See [Sandbox](/vant/security/sandbox) and [VAF](/vant/security/vaf) for details.

## State Management

| State | Where | Purpose |
|-------|-------|---------|
| Agent ID | runtime state | Current agent |
| Session | runtime | Context for this process |
| Brain | models/private/<brain>/ | Persistent memory |
| Lock | models/private/.locks/ (lease) and models/private/<brain>/.locks/ (write mutex) | Coordination (see [Locks](/vant/operations/locks)) |

---

## The API surface

Everything above is served through one source of truth, `lib/vant.js`, with thin interfaces on top:

```text
lib/vant.js  <- runtime facade for common calls
    |
    +-- Lazy accessors: brain, storage, search, islands, mcp, agents, msg,
    |                   config, audit, lock
    +-- Core calls: init(), think(), learn(), remember(), act(), shutdown()
    +-- Tool calls: getTools(), executeTool()
    |
    +-> lib/mcp.js   (tool door for agents and the dashboard)
    +-> lib/api.js   (REST routes for embedders)
    +-> bin/vant.js  (CLI)
```

### Ownership model

The tool surface is split by ownership - shared calls live in `lib/vant.js` and are delegated to; interface-specific calls live at the edge:

- **Vant-owned (source of truth):** brain, branches, islands, citations, connectors, config, audit, search, storage, stream, network, tmp, boot, backup, embed.
- **MCP-unique (agent tools):** agent spawn/list/kill, agent and skill protos, delegation, sudo, shell, stego, resolution tracking.
- **REST-unique (web tools):** thin route proxies onto MCP tools, plus the server built-ins (`/health`, `/call`).

### Spec alignment

| Interface | Spec | Notes |
|-----------|------|-------|
| MCP | Flat `{ tool, args }` or JSON-RPC-style `{ method, params }` | Plain JSON responses; the full tool catalog |
| REST | OpenAPI 3.x | Subset for embedders |
| Embed | Provider-backed embeddings | Provider selected by config |
| Search | RAG-ready | Hybrid + rerank |
| Auth | HMAC-signed tokens + API keys | Guest tokens for the MCP door |
| Streaming | SSE | `/mcp/events` event tap |

### Implementation pattern

Each subsystem is accessed through the runtime object or its module directly:

```javascript
const vant = require('./lib/vant');

const brain = vant.brain;
await brain.read('identity');

const islands = vant.islands;
const available = islands.getAvailable();
```

MCP and REST handlers currently import modules directly; the runtime object is the intended delegation target as the surface consolidates.

## Related

- [Agent Branch Workflow](/vant/multi-agent/agents#branch-api) - Git branch isolation
- [Locks](/vant/operations/locks) - Lease + mutex coordination
- [VAF](/vant/security/vaf) - Input filtering
- [Sandbox](/vant/security/sandbox) - Security sandbox

## Next

- [Runtime](/vant/runtime/runtime) - Runtime API
- [Boot](/vant/essential/boot) - Startup sequence
