---
version: 0.8.6
permalink: /security/delegation
layout: default
title: Delegation
description: A delegated agent never holds more capability than the agent that delegated to it, and every refusal names the chain.
nav_order: 89
---

# Delegation

An agent OS makes delegation easy, and delegation is the confused deputy path.
A low-privilege agent asks a helper that holds broader rights to do the work,
and the work runs with the helper's rights. No exploit is needed, only a
plausible request.

## Attenuation

`lib/delegation.js` defines the model:

| Parent value | Meaning |
|---|---|
| `null` | Root, the operator or the process posture |
| `[]` | No capabilities |
| `['canRead', ...]` | An explicit set |

`attenuate(parent, requested)` answers the intersection. It is never the union
and never a default. `childCaps(parentId, requested)` applies the same rule at
spawn time and refuses a grant to an unknown parent with
`E_DELEGATION_PARENT_UNKNOWN`.

An agent with an explicit set loses everything the parent does not hold. An
install that never passes capabilities keeps its current behaviour, by design.
That is why the wall only bites a real chain.

## Authority and the chain

`authorize(actorId, capability)` refuses with `E_DELEGATE_CAPABILITY` when the
actor does not hold the capability. `capabilityFor(task)` maps an operation or
MCP tool to a capability, and unknown values map to `canExecute`.

`chainFor(agentId)` walks parents, is cycle-safe and bounded at 32 links. It
returns a label such as `helper <- reader <- operator`.

`lib/agents/core.js` sets `agent.capabilities` at spawn from
`childCaps`. `lib/agents/work.js` gates `delegate()` and `delegateAsync()`
against the acting agent, then writes a `delegation:granted`,
`delegation:queued` or `delegation:refused` audit row whose `data.chain` names
the chain.

## The shipped door

`agent_spawn` over MCP is the wired door. It accepts `capabilities` and passes
it to `spawn()`, so the child receives parent ∩ request.

The door also refuses a capability set that names NO parent, with
`E_DELEGATION_PARENT_UNKNOWN`. A set with no delegator cannot be attenuated,
and reading a bare request as "the operator asks for this" was the deputy hole
one layer up: any caller could ask the door for a broad deputy.

A granted mint writes a `delegation:granted` audit row with the child, the
parent, the resulting set and the chain. A refusal writes `delegation:refused`
with the reason and the chain it could resolve.

`bin/agents.js spawn --parent <id>` uses the same library path and inherits the
parent's set. It takes no capability flag, so an operator mint keeps the
process posture. `capabilityFor()` maps `agent_spawn`, `agent_delegate`,
`agent_terminate` and `work_assign` to `canSpawn`.

## Named gap

- `delegateAsync` stamps `delegatedBy` with the target's name, not the
  delegator. This is a pre-existing defect and is not fixed here.

## Pins

`tests/delegation-attenuation.test.js` (24 pins). Stubbing attenuation back to
the identity function flips 10 pins red, including the over-grant at mint, the
read-only actor and the queued escalation. Group E grades the MCP door: a set
with no parent is refused, the door attenuates, an unknown parent is refused,
and a mint with no set is unchanged. The crashtest row `delegation-attenuation`
grades the intersection and the chain label.
