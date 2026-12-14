---
version: 0.8.6
permalink: /reference/consensus
layout: default
title: Consensus API
description: The consensus API - create proposals, cast votes, tally outcomes, and fetch results across a mesh.
nav_order: 123
---

# Consensus API

Agent voting system - NOT crypto, just decision making.

## Functions

Topics are identified by a topic name (e.g. `forum-q3-call-abc123`):

| Function | Signature | What |
|----------|-----------|------|
| `create(topic, options)` | sync, lock-protected | Create a topic ledger |
| `createSecured(topic, options, userCtx)` | async | Pipeline-gated create |
| `vote(topic, outcome, agentId, options)` | sync | Cast a vote |
| `voteSecured(topic, outcome, agentId, options, userCtx)` | async | Pipeline-gated vote |
| `tally(topic)` | sync | Re-derive status + counts |
| `get(topic, viewerId?)` | sync | Read the ledger - scoped topics admit members only (pass null for non-members, same as not-found) |
| `list()` | sync | All ledgers |
| `resolve(topic, outcome, { resolver, reason, override })` | sync | Attributed force-resolve: marks the topic `passed` with `outcome`. Requires a named `resolver` (`E_RESOLVER_REQUIRED`), and refuses an outcome the ledger's ballot cannot produce (`E_INVALID_OUTCOME`), a zero-vote settlement (`E_NO_PARTICIPATION`), replacing a decided verdict (`E_ALREADY_RESOLVED`), or a scope the resolver cannot see (`E_NOT_FOUND_OR_SCOPE`) unless `override: true` with a `reason`. Records `ledger.resolution` (resolver, reason, votes at resolution, flags, prior hash) |
| `getStats()` | sync | Voting stats |
| `hasVoted(topic, agentId)` / `verify(...)` / `checksum(topic)` | integrity |
| `peerVerify(...)` | cross-node vote verification |
| `on(event, cb)` / `emit(event, data)` | listener seam for connect events |
| `exportTopic(topic)` / `mergeTopic(topic, { node })` / `reapSynced()` | agora-sync seams. `mergeTopic` refuses `{ merged: false, reason: 'quarantined' }` when `node` is quarantined for the topic |
| `recordRound(topic, node)` | sign this node's current view of the topic as the next dated round |
| `resync(manifests)` | reconcile a peer's signed round-manifest chain; see [Partition and rejoin](#partition-and-rejoin) |
| `resyncStatus(topic)` / `releaseResync(topic, node)` | read the vote gate / lift it by explicit operator act |

## Topic States

| State | Meaning |
|-------|---------|
| `open` | Accepting votes (deadline-gated) |
| `passed` / `rejected` | Re-derived locally by tally - never trusted from the wire |
| `expired` | A vote arrived after the deadline, so the ledger closed and refused it |

## Partition and rejoin

A node that missed rounds cannot answer "what did I miss" from a ledger merge alone. Each node therefore signs a **round manifest** for a topic: `{topic, round, prev, digest, ts, node}`, where `prev` is the previous round's digest. The manifests form a hash chain per topic.

On rejoin, `resync(chain)` finds the common ancestor and returns one verdict:

| Verdict | Meaning | Effect |
|---------|---------|--------|
| `insync` | Same round, same digest | Gate clear |
| `caught-up` | Peer ahead, chain links to our head | Peer rounds adopted, gate clear |
| `ahead` | Peer behind us | Gate unchanged; the peer must pull |
| `diverged` | Same round with a different digest, a broken chain, or no common ancestor | Peer **quarantined** with a typed reason; nothing adopted; voting blocked with `E_RESYNC_REQUIRED` |
| `unverifiable` | A manifest's signature does not verify against the peer's enrolled key, or the peer is not enrolled | Same quarantine path (fail-closed) |

The quarantine record is dated and persisted in `state/round-manifests.json`. Only `releaseResync(topic, node)` lifts it, and that call is audited: a fork is never resolved by waiting.

## Usage

```javascript
const consensus = require('./lib/consensus');

// Create a topic
const ledger = consensus.create('q3-call', {
    ballot: ['yes', 'no', 'abstain'],
    minQuorum: 3
});

// Vote
consensus.vote('q3-call', 'yes', 'agent-1');

// Tally (re-derives status locally)
const result = consensus.tally('q3-call');
```

## Events

| Event | When |
|-------|------|
| `vote:cast` | A vote was recorded (process-wide bus) |
| `vote:quorum` | A vote brought the topic to `minQuorum` (process-wide bus) |
| `vote:consensus` | A tally passed the threshold (process-wide bus) |
| `passed` | The same pass, delivered to `consensus.on('passed')` listeners |

---

## Related

- [Federation](/vant/multi-agent/federation) - how multi-vant consensus extends
- [Agora](/vant/operations/agora) - the local vote layer consensus rides on
- [Resolution](/vant/reference/resolution) - the dispute-resolution module consensus feeds