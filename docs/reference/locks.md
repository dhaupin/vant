---
version: 0.8.6
permalink: /reference/locks
layout: default
title: Locks API
nav_order: 136
description: API reference for lib/brain-lock.js (authorization lease) and lib/lock.js (cross-process mutex), plus the vant lock CLI and vant_lock MCP tool.
---

# Locks API

> Exact signatures for both lock modules. Concepts and operations guidance:
> [Locks](/vant/operations/locks).

## lib/brain-lock.js - authorization lease

Token- and agent-scoped lease answering "who may write to this brain". TTL default `DEFAULT_TIMEOUT_MS` (1 hour). The lease file is mode `0600` in a `0700` `.locks` directory. Emits `brain-lock:*` events (`acquired`, `released`, `refreshed`, `force-released`, `corrupt`, `writePermissionMissing`).

| Export | Signature | Returns |
|--------|-----------|---------|
| `acquireBrainLock` | `async (agentId?, timeout?, { brain }?)` | token string, or null if not acquired |
| `releaseBrainLock` | `async (agentId?, token?, { brain }?)` | `{ success, state, message }` (`state` in `released \| vanished \| delete-failed \| token-mismatch \| wrong-agent \| absent \| unreadable \| refused \| corrupt \| lease-busy` or `error`) |
| `acquireBrainLockResult` | `async (agentId?, timeout?, { brain }?)` | `{ token, state, reason?, agentId?, brain? }` with `state` in `acquired \| refreshed \| held \| unreadable \| refused \| corrupt \| absent`; `acquireBrainLock` is the token-or-null wrapper over it |
| `brainLockStatus` | `({ brain?, includeToken?, agentId? }?)` | named object `{ state, present, readable, valid, stale, reason, agentId, age, timeout, ownerPid, ownerAlive, brain, tokenRedacted, token?, tokenWithheld? }` with `state` in `valid \| stale \| invalid \| corrupt \| unreadable \| refused`, or null ONLY when no lease file exists; `token` is present only for the holder with `includeToken: true` and its own `agentId`, otherwise `tokenWithheld` is `not-holder` or `agent-id-required` |
| `forceReleaseBrainLock` | `({ brain }?)` | boolean (true = a lock file was deleted) |
| `forceReleaseBrainLockResult` | `({ brain }?)` | `{ removed, state, reason }`; also removes a planted symlink (never its target) |
| `getAgentId` | `()` | agent id (`VANT_AGENT_ID` or `agent-<pid>`) |
| `getBrainLock` | `(brain?)` | brain-scoped internal state |
| `getLayerStatus` | `()` | `{ name, type: 'authorization_lease', enabled, trackedBrains, defaultTtlMs }` |
| `getStackLockStatus` | `({ ... }?)` | `{ source: 'stack', brains, byBrain }` |
| `listStackLocks` | `({ ... }?)` | valid lease rows in `brainLockStatus()` shape, with the token redacted (`tokenRedacted: true`; no raw token) |
| `DEFAULT_TIMEOUT_MS` | `3600000` | the 1h TTL constant |
| `BRAIN_LOCK_CONFIG` | object | attempts, backoff and check-interval tuning |

Notes:

- Same-agent re-acquire **refreshes** the lease (TTL extended, file token kept stable) and emits `brain-lock:refreshed` instead of failing.
- Events: `brain-lock:acquired`, `brain-lock:released`, `brain-lock:refreshed`, `brain-lock:force-released`, `brain-lock:corrupt`, and `brain-lock:writePermissionMissing`.
- Release verifies agent AND token; a wrong token returns `{ success: false, state: 'token-mismatch', message: 'Invalid token - release denied' }` and keeps the lock file. A delete that removed nothing is `state: 'vanished'` or `'delete-failed'`, never a success.
- `brainLockStatus()` answers WHICH fact it found, not a bare null: an unreadable, corrupt or symlink-refused lease is a named `state` with `readable: false` and a `reason`. Read `state` before treating the brain as free; `null` means absent only.
- Acquire with exponential backoff (`BRAIN_LOCK_CONFIG`), stale takeover via create-or-fail CAS (O_EXCL), symlink sweep on takeover.
- Stack helpers read per-brain status explicitly; they never mutate the process-active brain.

## lib/lock.js - cross-process mutex

Short-lived advisory lockfile serializing one whole-snapshot write across processes. No identity, no TTL semantics; stale takeover is mtime-based. Files are mode `0600`. `acquire` emits `lock:acquired` and `release` emits `lock:released` on the event bus.

| Export | Signature | Returns |
|--------|-----------|---------|
| `acquire` | `(lockPath, { staleMs?, waitMs?, graceMs? }?)` | `{ ok, reason, takeover? }`, reason in `acquired \| held \| unavailable`; `takeover: 'stale-empty'` names recovery of a zero-byte lockfile |
| `acquireShared` | `(lockPath, { staleMs?, waitMs?, graceMs? }?)` | `{ ok, reason, readerPath? }`, reason in `acquired \| held \| unavailable`; `readerPath` is the marker to release |
| `release` | `(lockPath)` | void; only unlinks when the file's pid is this process |
| `releaseShared` | `(readerPath)` | void; best effort, never throws |
| `withLock` | `(lockPath, fn, { failMode?, staleMs?, waitMs?, graceMs?, sharedAware? }?)` | Promise; body result, or `{ ok: false, reason, aborted: true }` in fail-closed mode; `sharedAware` waits for reader markers to drain |
| `withSharedLock` | `(lockPath, fn, { failMode?, staleMs?, waitMs?, graceMs? }?)` | Promise; body result, or `{ ok: false, reason, aborted: true }` in fail-closed mode; refreshes its reader marker while the body runs |
| `withLockSync` | `(lockPath, fn, { failMode?, staleMs?, waitMs?, graceMs? }?)` | fn's return value, or `{ ok: false, reason, aborted: true }` in fail-closed mode; sync `fn` required (pass 115) |
| `mutex` | `()` | `{ run(fn): Promise, pending: number }` in-process chain |
| `stats` | `()` | observability counters for THIS process (pass 117): `acquires, held, unavailable, takeovers, releases, bodiesRun, bodyErrors, aborted, holdMsTotal, holdMsMax, heldNow` |
| `files` | `()` | `{ dir, entries: [{ name, id, path, st }] }` for this brain's lockfiles (a scanner's seam) |
| `pathFor` | `(kind, id?, { brain }?)` | `models/private/<brain>/.locks/<kind>[__<id>].lock` |
| `pathForGlobal` | `(kind, id?)` | `models/.locks-global/<kind>[__<id>].lock` |
| `pathBeside` | `(dir, name)` | `<dir>/<name>.lock` for a caller-owned directory (WAL journal, checkpoint log) |
| `LOCK_DIR` | `.locks` | the per-brain mutex directory name |
| `EMPTY_CORRUPT_MS` | `1000` | a zero-byte lockfile older than this is treated as ownerless and recoverable |
| `DEFAULT_STALE_MS` | `5000` | the stale window; takeover needs an mtime older than `staleMs + graceMs` |
| `DEFAULT_GRACE_MS` | `2000` | extra age a stale-looking lockfile must reach before takeover; `graceMs: 0` restores instant takeover |
| `DEFAULT_WAIT_MS` | `500` | bounded wait before reporting `held` |

Notes:

- Shared locks write a reader marker at `<lockPath>.reader-<pid>-<ts>-<rand>` and succeed only while no exclusive lockfile exists. Several readers can hold it at once. An exclusive `withLock` with `sharedAware: true` waits for reader markers to drain before its body runs. `withSharedLock` heartbeats its marker while the body runs, and a marker older than `staleMs + graceMs` (at least 1s) is treated as stale. Shared acquire and release count in `stats()` (`acquires`, `releases`, `bodiesRun`, `aborted`, hold times); `heldNow` counts exclusive lockfiles this process holds.
- `acquire()` pre-checks an existing lockfile before creating one: a live holder is answered with a poll sleep, not a temp lockfile create and fsync.
- Creation writes a unique temp file in the same directory and hard-links it into place (`linkSync`, EEXIST arbitrates), so readers never see a bodyless lock; a filesystem without hard links falls back to exclusive create (`wx`). A zero-byte lockfile older than `EMPTY_CORRUPT_MS` is ownerless and recoverable.
- `withLock` ALWAYS returns a Promise. A synchronous `fn` runs and is released synchronously; an async `fn` is released on settle (the exit hook also covers process death between them).
- `withLockSync` (pass 115) is the sync twin: the outcome comes back as a plain value instead of a Promise, so callers that must stay synchronous read the fail-closed refusal directly instead of through a wrapper that can hide it. A thrown `fn` error is re-thrown after release; use `withLock` for async bodies.
- `failMode: 'closed'` (default) never runs `fn` without the lock. `failMode: 'open'` runs `fn(result)` anyway and passes the return through.
- `held` = a fresh lockfile is in the way (its age is below `staleMs + graceMs`; the mutex cannot tell whether that owner is still alive, which is why takeover is age-based), `unavailable` = the filesystem is unusable (for example a regular file sits at the lock root). Posture guidance: [Locks](/vant/operations/locks).
- Takeover retries are bounded (>100 attempts reports `held`) so a hostile symlink replant loop cannot spin forever.
- `mutex()` serializes within one process only (cache, canvas, consensus use it) and never lets a rejection poison the chain.
- `stats()` (pass 117) is process-local by design: cross-process aggregation would need a shared sink (the audit ledger is the durable trail). Read deltas between polls; there is no reset API. The lease side exposes the same idea via `brain-lock.leaseStats()` (granted, refreshed, denied, released, releaseDenied, forced). Both are surfaced in `vant health`, `health.getStackHealthStatus()`, and MCP `vant_lock action="stats"`.

## CLI: `vant lock`

Drives the **lease** (`lib/brain-lock.js`). The token from `acquire` is saved to `models/private/.locks/.lock-token-<brain>` for cross-process release. The legacy repo-root `.lock-brain-token` is still read as a fallback.

| Command | Description |
|---------|-------------|
| `vant lock acquire [--agent <id>]` | Acquire the lease; prints and saves the token (identity: `--agent <id>`, `VANT_AGENT_ID`, or `agent-<pid>`; a positional argument is refused) |
| `vant lock release [token]` | Token-verified release; exits non-zero and keeps the token file when denied |
| `vant lock status` | Current brain + whole-stack lease status |
| `vant lock force` | Force release (admin): deletes the lock file unconditionally |
| `vant lock install` | Show the install lock the write entry points take |
| `vant lock install --force` | Take a live install lock and record the takeover |
| `vant lock install --release` | Remove this process's own install lock |

(Short forms `acq`, `rel`, `stat` work. The MCP tool has a separate `stack` action returning the same whole-stack view `status` prints.)

## MCP tool: `vant_lock`

| Param | Type | What |
|-------|------|------|
| action | string | `acquire`, `release`, `status`, `stack`, `force`, `stats` |
| token | string | Release token from `acquire` |
| agentId | string | Optional, and only this process's identity (`getAgentId()`); any other value returns `{ error, code: 'E_LOCK_IDENTITY', agentId, hint }` |

```bash
vant_lock(action="acquire")
vant_lock(action="release", token="<token>")
vant_lock(action="status")
vant_lock(action="stack")
vant_lock(action="force")
vant_lock(action="stats")
```

Returns:

- `acquire`: `{ action, acquired, token, agentId }`.
- `release`: `{ action, success, state, message }`.
- `status`: `{ action, status, stack, held }`, where `stack` is the whole-stack object and `held` is the list of held lease rows.
- `stack`: `{ action, source: 'stack', brains, byBrain, held }`.
- `force`: `{ action, forceReleased }` (boolean).
- `stats`: `{ action, mutex, lease }`; the mutex counters come from `lib/lock.js` and the lease counters from `lib/brain-lock.js`.

Every lease row in a status, stack, or held answer has its `token` stripped and `tokenRedacted: true` set. This tool manages the lease; the mutex is a library-level primitive with no direct MCP surface outside `stats`.

## Where locks live on disk

| Path | Owner | Gitignored |
|------|-------|------------|
| `models/private/.locks/.lock-<brain>.json` | lease (mode 0600 in a 0700 directory) | yes (`.locks/`) |
| `models/private/.locks/.lock-token-<brain>` | CLI release token (mode 0600) | yes (`.locks/`) |
| `models/private/<brain>/.locks/<kind>[__<id>].lock` | mutex (per-brain, mode 0600) | yes |
| `models/.locks-global/install-root.lock` | install lock (`lib/install-lock.js`) | yes |
| `models/.locks-global/<kind>[__<id>].lock` | mutex (repo-scoped) | yes |

Leaked lockfiles are scanned by `npm run lint:locks` (`scripts/audit-locks.js`), which also asserts the lock roots, the no cross-require rule between the modules, and the fail-closed wiring of the guarded writers.

---

## Related

- [Locks Concepts](/vant/operations/locks) - the operating guidance behind both modules
