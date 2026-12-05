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
| `exportTopic(topic)` / `mergeTopic(topic, data)` / `reapSynced()` | agora-sync seams |

## Topic States

| State | Meaning |
|-------|---------|
| `open` | Accepting votes (deadline-gated) |
| `passed` / `rejected` | Re-derived locally by tally - never trusted from the wire |
| `expired` | A vote arrived after the deadline, so the ledger closed and refused it |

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