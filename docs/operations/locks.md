---
version: 0.8.6
permalink: /operations/locks
layout: default
title: Locks
nav_order: 66
description: The three lock types (authorization lease, cross-process mutex, and install-level writer lock), their roots, failure postures, and how to use each.
---

# Locks

> Three lock types, deliberately separate: the **lease** answers "who may write to this brain", the **mutex** answers "not at the same time", and the **install lock** answers "is another process using this models tree". None substitutes for another.

## The two brain lock types

| | `lib/brain-lock.js` | `lib/lock.js` |
|---|---|---|
| Concept | authorization **lease** | cross-process **mutex** |
| Question | who may write to this brain? | serialize one snapshot write |
| Lifetime | long (TTL default 1h) | short (held across one write) |
| Identity | token + agentId | none (pid-only, advisory) |
| Root | `models/private/.locks/.lock-<brain>.json` | `models/private/<brain>/.locks/<kind>[__<id>].lock` |
| Events | `brain-lock:acquired\|released\|refreshed\|force-released\|corrupt\|writePermissionMissing` | `lock:acquired\|released` |
| CLI | `vant lock` | (library only) |
| MCP | `vant_lock` | (library only) |

Why separate roots: the lease is a **cross-brain registry** (one file per brain), so it lives at the shared parent `models/private/.locks/`. The mutex guards a resource **inside one brain**, so its files live at `models/private/<brain>/.locks/`. Repo-scoped mutex files and the install lock live in `models/.locks-global/`. All three roots are infrastructure dot-dirs: brain loading and migrations ignore them, and they are gitignored. Lease files are mode `0600` in a `0700` `.locks` directory; mutex files are mode `0600`.

## The lease: `lib/brain-lock.js`

An authorization lease with a token and a TTL. Acquire it before an agent takes exclusive write ownership of a brain; release it when done.

```bash
vant lock acquire              # prints the token and saves a per-brain ownership record beside the lease
vant lock status               # current brain + whole-stack view
vant lock release              # token-verified release (refuses a wrong token)
vant lock force                # admin: drop the lock file unconditionally
```

Programmatic use:

```js
const brainLock = require('./lib/brain-lock');

const token = await brainLock.acquireBrainLock('agent-1');
if (token) {
    try {
        // exclusive brain write ownership ...
    } finally {
        await brainLock.releaseBrainLock('agent-1', token);
    }
}
```

Behaviour worth knowing:

- **Same-agent re-acquire refreshes** the TTL in place instead of failing, and keeps the file token stable (outstanding references stay valid).
- **Stale takeover is a create-or-fail CAS** (`O_EXCL`): two agents that both read the same expired lock cannot both win; exactly one create succeeds and the loser backs off. A symlink planted at the lock path refuses `O_EXCL` and is swept.
- **Release is token-verified.** A wrong token is denied and the lock file is kept. `forceReleaseBrainLock` is the admin escape hatch and returns a boolean.
- **Files and events.** Acquire emits `brain-lock:acquired` (or `brain-lock:refreshed` on a same-agent re-acquire), release emits `brain-lock:released`, and force release emits `brain-lock:force-released`. A corrupt lease emits `brain-lock:corrupt`, and a missing write permission emits `brain-lock:writePermissionMissing`.
- **Status is structured and redacted.** `brainLockStatus()` returns `null` only when no lease file exists. Every other result names its `state` and includes `ownerPid` and `ownerAlive`. The raw token is omitted by default (`tokenRedacted: true`); only the holder gets it with `includeToken: true` and its own `agentId`, otherwise the result carries `tokenWithheld`.
- **Rate limiting is deliberately NOT here.** The lease is acquired hot by internal writers (sandbox writes, shell exec, tmp spaces); a per-agent cap would throttle legitimate work. Rate limiting belongs to [QoS](/vant/operations/qos).

The lease is **not** a write serializer. It says nothing about two processes racing to write one file; that is the mutex below.

## The mutex: `lib/lock.js`

A short-lived advisory lockfile that makes one whole-snapshot write atomic across processes. Atomic create (a unique temp file hard-linked into place with `linkSync`, falling back to exclusive `wx` where hard links are unsupported), stale takeover for crashed writers (the default window plus grace is listed in the [Locks API](/vant/reference/locks)), symlink guard, and release only by the owning pid (a stale takeover never clobbers the successor's fresh lock).

```js
const lock = require('./lib/lock');

const p = lock.pathFor('teams');              // models/private/<brain>/.locks/teams.lock
const res = await lock.withLock(p, () => {
    // re-read the disk under the lock, merge, write the whole snapshot
}, { failMode: 'closed', staleMs: 10000, waitMs: 8000 });
```

Key facts:

- `acquire(path, opts)` returns `{ ok, reason }` with `reason` in `acquired | held | unavailable`: **held** means a fresh lockfile is in the way (contention; the mutex cannot know whether that owner is still alive, which is why takeover is age-based), **unavailable** means the filesystem is unusable. Callers can fail closed precisely.
- `acquire()` looks at an existing lockfile before it writes one: a live holder is answered by sleeping, not by creating and fsyncing a temp lockfile. A stale or symlink shape still falls through to the verified takeover.
- Events: `acquire` emits `lock:acquired` and `release` emits `lock:released` on the event bus. A zero-byte lockfile older than 1s is treated as ownerless and recoverable.
- `withLock(path, fn, opts)` ALWAYS returns a Promise; the body runs synchronously when the lock is available. `failMode: 'closed'` (default) never runs `fn` without the lock and returns `{ ok: false, reason, aborted: true }`. `failMode: 'open'` runs `fn` anyway and passes its return through. When the holder is ANOTHER process it waits the way `acquire` does (synchronously, bounded by `waitMs`); when the holder is THIS process it polls on a 25ms timer so the holder's own async body can finish and release - and it waits for that holder instead of ever taking over a live lock. A busy `withLock` records ONE contention refusal, not one per poll.
- `withLockSync(path, fn, opts)` (pass 115) is the sync twin for callers that must stay synchronous (teams create*/restoreState): the outcome is a plain value, so a fail-closed refusal is read directly instead of being hidden behind a promise wrapper. Read the honest outcome and surface it: a refused save must roll back and return an error, never a success.
- Observability: `lock.stats()` and `brain-lock.leaseStats()` return process-local counters, surfaced in `vant health` and MCP `vant_lock action="stats"`. Read deltas; there is no reset API. The fields and defaults are listed once in the [Locks API](/vant/reference/locks).
- Write-debris janitor (pass 117): SIGKILL mid-`writeFileSync` can strand a `<file>.<uuid>` temp. `vant health` reports stranded temps (read-only); `vant health --sweep` removes them (age-guarded, never touches fresh in-flight temps, bystanders, or symlinks). The passive per-target sweep in `atomicWrite` still reclaims a target's temps on its next write.
- Wait posture: a contended `acquire` (and `withLockSync`) SLEEPS between polls (5ms granularity via `Atomics.wait`) instead of busy-waiting in 25ms full-CPU bursts - takeover latency is unaffected and a long `waitMs` does not burn a core, but the wait is synchronous, so an in-process async caller must go through `withLock`, whose contended wait yields on a timer (25ms) rather than freezing the loop. The lease (`brain-lock`) already slept via exponential backoff with jitter. Keep `waitMs` longer than `staleMs + grace` when a caller must survive a killed holder: a wait shorter than the stale window can only ever time out. (lib/audit.js learned that the hard way: 8s wait against a 12s stale window could never reclaim a SIGKILLed writer.)
- `mutex()` is the in-process promise-chain helper (cache, canvas, consensus use it). It is **not** cross-process safe.
- `pathFor(kind, id, { brain })` builds paths under the per-brain root.
- `pathForGlobal(kind, id)` builds paths under `models/.locks-global/` for **repo-scoped resources** that live outside any brain.

### Which path helper?

| Resource lives at | Helper | Lock root |
|---|---|---|
| Inside one brain (`<brain>/state/...`, orgchart, habitat) | `pathFor(kind, id)` | `models/private/<brain>/.locks/` |
| Repo root, shared across brains (`.circuit-auth.json`, `.circuit-vaf.json`, `models/public/insights.json`) | `pathForGlobal(kind, id)` | `models/.locks-global/` |
| A caller-owned directory outside any brain (WAL journal, checkpoint log) | `pathBeside(dir, name)` | `<dir>/<name>.lock` |

A per-brain lock on a repo-root file would split-brain two processes pinned to different brains, hence the global root. The lock roots are gitignored and scanned for leaked files by `npm run lint:locks`.

### Shared readers and memory write locks (0.8.6)

`acquireShared(path)` / `releaseShared(readerPath)` and `withSharedLock(path, fn, opts)` let several readers hold marker files (`<lockPath>.reader-<pid>-...`) while no exclusive holder exists. An exclusive lock with `sharedAware: true` waits for those markers to drain before its body runs. `withSharedLock` refreshes its marker while the body runs; a marker older than `staleMs + graceMs` (at least 1s) is treated as dead. Shared locks fail closed like the exclusive mutex.

`lib/memory.js` uses this layering so independent state rows do not serialize behind one brain-wide lock:

| Operation | Gate | Per-key lock |
|---|---|---|
| State row (`state`, with or without `expectRev`) | shared reader on `memory-write__write.lock` | exclusive `memory-cas__<hash>.lock` |
| Semantic `remember`, plain `learn` or `forget`, `clear`, `distrust`, `importRows` | exclusive `memory-write__write.lock`, waits for readers | none |
| Checked `learn` or `forget` (`expectRev`) and `resolveConflict` | exclusive `memory-write__write.lock` | exclusive `memory-cas__<hash>.lock` |

All three fail closed. A refused lock becomes a typed `LOCK_TIMEOUT` or `LOCK_FAILED`, and the write does not run unlocked.

## The install lock: `lib/install-lock.js`

The install lock guards the shared `models/` tree itself. It answers "is another process using this models directory", which neither the lease nor the mutex answers. Every write-class MCP tool (`lib/mcp.js` `_executeTool`), `lib/migrations.js` apply/rollback, and `bin/erase.js --apply` take it before they mutate.

- The lockfile is `models/.locks-global/install-root.lock` (mode `0600`), one per models root.
- `acquire()` waits about 1.5 seconds for a peer's short write. If the claim is still held, it returns `{ ok: false, reason: 'held', holder, detail }`; the detail names the pid, the age, and the override.
- The stale window is 5 minutes. A long holder calls `heartbeat()` (about every 30 seconds) to keep its claim fresh.
- A takeover from a dead holder writes `install-lock:stale-reclaimed` to the audit ledger. `forceReclaim()` is the deliberate override for a live-but-wrong holder and writes `install-lock:forced`.
- The lock is re-entrant in one process and strict across processes. `withInstallLock(() => mutate())` takes and releases it for one call.
- Operator door: `vant lock install` shows the lock, `--force` reclaims a live one, and `--release` removes this process's own lock.

## Failure postures

Every mutex call site declares its posture explicitly:

- **Fail closed** (default): if the lock cannot be taken, the write is refused and the caller returns/throws a clear error. Data is not written unlocked. Used by everything that would corrupt or lose state silently: state-store, teams, agents, habitat, market trades, and the guarded security/provenance writers (auth lockout, vaf blocklist, brain config, citations, mcp insights).
- **Fail open** (`failMode: 'open'`): the caller opted into unlocked degradation. Only for writes where a lost update is provably harmless (regenerable caches, self-healing status rows).

If you see `Orgchart lock unavailable` or a similar fail-closed refusal, the system protected your data: fix the filesystem issue (or the stale peer) and retry. `vant health` shows lock state under its Lock section.

## What is NOT a lock

Three serializers sit in the same conceptual space and are classified so nobody mistakes them:

| Thing | What it is | Why it is not a lock |
|---|---|---|
| `lock.mutex()` | in-process promise chain | no cross-process guarantee |
| `teams._teamsSaveChain`, `agents._saveChain` | in-process write ordering | same-process only |
| `lib/recursion.js` `guard` | depth/reentrancy guard | never requires either lock module |

## Diagnostics

```bash
vant health          # Lock section: layer status + per-brain lease rows
vant lock status     # lease status for the active brain and the whole stack
npm run lint:locks   # audit: lock roots, no cross-require, zero leaked lockfiles
```

Related pages: [QoS](/vant/operations/qos) for rate limiting, [Storage](/vant/operations/storage) for the storage layer the lease rides on, [Multi-agent crews](/vant/multi-agent/agents) for why write ownership exists. The full invariant list lives in `labs/archives/audits/LOCKS.md` (PRD section 8).

---

## Related

- [Locks API](/vant/reference/locks) - the exact function signatures
- [QoS](/vant/operations/qos) - the rate limiter whose in-flight registry the lock rides on
- [Multi-agent crews](/vant/multi-agent/agents) - the agent crew runtime this protects
- [Storage](/vant/operations/storage) - the storage layer lease state persists through