---
version: 0.8.6
permalink: /adr/0002-delegation-attenuation
layout: default
title: "ADR 0002: A delegated capability set never exceeds its parent"
description: Delegation is an intersection with a named parent set, a spawn without a verifiable parent is refused, and the chain is written to the audit ledger.
nav_order: 143
---

# ADR 0002: A delegated capability set never exceeds its parent

## Status

Accepted. `lib/delegation.js` holds the law, `lib/mcp.js` applies it at the `agent_spawn` door, and `lib/agents/core.js` applies it at mint time.

## Context

Capability checks used to run per process against the sandbox, the sudo scopes and the durable grants. An agent could not hold a set of its own, so a low-privilege agent that asked a broader helper to do the work got the helper's rights. That is the confused deputy: no exploit is needed, only a request.

The door made it worse. A door call that named `capabilities` with no `parent` was read as the operator asking for that set, so the request passed through unchanged.

## Decision

A capability set is a set, not a switch:

- `null` is the operator posture. The gates decide, exactly as before.
- `[]` denies every capability-gated delegation.
- `['canRead']` is an explicit set, and membership is the verdict.

The attenuation law is the intersection:

- parent is the operator: the request is the child set.
- request is absent: the child inherits the parent set, never wider.
- both are sets: the result is parent intersect request.

A spawn that names a capability set and no parent is REFUSED with `E_DELEGATION_PARENT_UNKNOWN`. A grant that cannot be verified is not made. A grant and a refusal both write an audit row, and work rows carry the chain (`actor <- delegator <- operator`) so the evidence names who asked.

Minting or handing off work requires `canSpawn`, not the generic execute power.

## Consequences

A caller that holds a set must name a real parent to widen it, so a deputy cannot mint a broader deputy. The cost: the parent id must be in the crew registry, and a stale or misspelled parent is a refusal, not a fallback to the operator. A chain walk is bounded at 32 links, so a corrupted roster refuses instead of looping.

## Alternatives rejected

- A union. It is what the old code did in effect, and it widens on every hop.
- A boolean "can spawn" flag. It cannot express a read-only deputy.
- Trust an unknown parent as the operator. That is the exact hole this record closes.
- Attenuate an unknown parent against the operator posture. It looks safe, but it grants the request in full, because the operator posture holds everything.

## Evidence

- `lib/delegation.js` line 124: `attenuate` is the intersection, and it never returns a union.
- `lib/delegation.js` line 217: `childCaps` refuses an explicit request whose parent is not in the registry (the refusal code is at line 225).
- `lib/mcp.js` line 2739: the `agent_spawn` door; lines 2774 to 2786 record the refusal and answer `E_DELEGATION_PARENT_UNKNOWN` (the code is at line 2784).
- `tests/delegation-attenuation.test.js` line 67: the suite's first attenuation pin (A1); the door refusal pins follow in groups B and E.
