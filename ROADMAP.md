# Vant Roadmap

> VANT = Versatile Autonomous Networked Tool
>
> Current release line: **v0.8.6**. Vant is the memory-first agent OS: a brain of plain files in your repository, wrapped in boot discipline, crash-safe storage, a fail-closed security chain, agent crews, transports, and MCP, REST, and web doors.

This page states direction, not commitments. Shipped behavior is defined by [CHANGELOG.md](CHANGELOG.md), the [docs](docs/index.md), and the code. Active design work lives in the PRDs indexed by [labs/README.md](labs/README.md); a PRD status line says what is built and what is still a draft. Older detailed design sketches remain in git history.

## Current line (v0.8.6)

The current line ships and maintains:

- **The brain**: multi-brain layout under `models/public/<brain>/` and `models/private/<brain>/`, a persisted stack in `models/state.json`, automatic legacy import with snapshot and rollback, and markdown, JSON, YAML, INI, and text formats.
- **Memory and retrieval**: key-value and document memory with TTL, geometric addressing, keyword and semantic search, rerank, citations, and memory pruning.
- **Context assembly**: prompt-cache-aware layers (`context_build`, `context_layers`, `context_cache`) with deterministic ordering and a cache heartbeat.
- **Boot and continuity**: `vant start`, wake and sleep loops, succession trust levels, eras, and Horcrux backup and restore.
- **Security and storage**: sandbox capabilities, input validation, rate limits, escrow, an HMAC-anchored audit chain, a write-ahead journal, atomic writes, locks, encryption, guest identities, and operator seats.
- **Doors**: the MCP door, the REST sidecar, the webhook and relay surface, the headless pod, and the traveler and carrier lanes.
- **Web frontends**: the public site (`web/home`), the operator dashboard (`web/dashboard`), and the solo relay (`web/relay`).
- **Release integrity**: provenance, SBOM, signed artifacts, reproducible builds, and documented docs and surface gates.

## Active work

Status moves faster than a roadmap page. Use these sources:

- [labs/README.md](labs/README.md) - index of active PRDs, drafts, snapshots, and archives.
- [labs/prd-provider-mode.md](labs/prd-provider-mode.md) - the community provider face. The capability block is live; registration, vouchers, slots, and the Purelymail connector are defined and not built.
- [labs/prd-kernel.md](labs/prd-kernel.md) - kernel wiring and extension work.
- [labs/prd-web.md](labs/prd-web.md) - the dashboard frame, modules, and enterprise controls.
- [labs/prd-relay.md](labs/prd-relay.md) - relay postures and the sealed ride lane.
- [labs/TASKS.md](labs/TASKS.md) - the live work ledger and open items.

A PRD marked **Draft**, **planning**, or **not built** is not a shipped feature.

## Future candidates (not scheduled)

These are ideas with no committed release date. Open an issue or a discussion before building one.

### Memory and context

- Parallel brain stacking with explicit per-operation brain selection and graph routing.
- Category or semantic-address storage for brain files.
- Embeddable default seed for airgapped boot when `models/` is missing.

### Agent behavior and safety

- Per-brain mood with risk guards and conditional behavior rules.
- A unified node model across brains, agents, teams, and registries.
- Further registry and sync/async API consolidation.

### Transports and media

- Video, audio, and container steganography for larger carrier payloads.
- Versioned Horcrux migration.
- Full-corpus public and private Horcrux backups.

### Integrations and operations

- More chat and issue-tracker connectors.
- Distributed lock backends for multi-host deployments.
- More deployment recipes and observability dashboards.

## Near-term documentation and quality work

- Keep the mechanical docs gates green as behavior changes.
- Refresh CLI and MCP help text whenever a route, flag, default, or tool schema changes.
- Keep the dashboard module coverage map and generated status tables in sync with the registry.
- Resolve the open gaps named in [docs/security/known-gaps.md](docs/security/known-gaps.md) and [labs/TASKS.md](labs/TASKS.md).

## Released history

Release history lives in [CHANGELOG.md](CHANGELOG.md). Highlights of the v0.8.x series include MCP and node support, steganography and multi-image encoding, security hardening, multi-arch Docker images, Cloudflare connectors, multi-brain memory, guest auth, the traveler and carrier lanes, the web frontends, and release provenance.
