# Vant Agent Runtime — The Crew Gets Hands — Product Requirements Document

**Version:** 1.0 **Branch:** `axolotl-0.9.0` **Date:** 2026-12-13 **Status:** PROPOSED — planning only. Depends on `labs/prd-os-0.9.md` (release gate R0).

---

## 1. Problem

`labs/prd-agents.md` says "Implemented (v0.8.6)" and calls an agent "an autonomous worker with isolated context, sandbox, and metrics". The governance half is real and better than most harnesses: quotas, per-agent sandbox contexts, delegation with a deputy wall (#583), work queues, workflows with approve/reject/escalate, metrics, MCP exposure.

The work half does not exist. Measured on `axolotl@08bd9eb0`, 2026-12-13:

| Evidence | Where |
|---|---|
| No model client anywhere in `lib/` | the only model-adjacent file is `lib/embedders/openai.js` (embeddings); no chat-completion path |
| No loop | `bin/run.js` prints a help banner and exits |
| `delegate()` executes a **declared operation**, never a prompt | `lib/agents/work.js` routes `task.operation` / `task.mcp.tool` through the pipeline |
| The roster does not survive the process | `models/private/vant/orgchart/agents.json` was `[]` after restart in this workspace |
| Agents share one filesystem and one git tree | no per-agent workspace |
| Budgets exist, the meter does not | `lib/escrow.js` is wired to operations, not to tokens |

So a "crew" today is a roster with budgets and no hands. Every actual coding agent in this repo is external: Freebuff's subagents, an OpenHands session, a human. Vant governs them and cannot be one of them.

That is the gap 0.9.0 closes.

## 2. Architecture: the loop is an MCP client of Vant's own door

The tempting design is a privileged internal path - an agent that calls `lib/` functions directly because it is "inside". That design throws away every wall built in 0.8.6: sandbox capabilities, VAF, QoS, escrow approval, guest classification, the audit chain.

The design here is the opposite. **An agent loop is an ordinary MCP client.** It discovers tools from the registry, calls them through the same door an external agent uses, and receives the same refusals. Every property of the security chain then applies for free, because the agent is indistinguishable from any other client.

```
  task ──▶ loop ──▶ prompt (brain islands + task + journal tail)
                     │
                     ▼
                 model client ──▶ tool_calls[]
                     │
                     ▼
        mcp.execute(tool, args)  ──▶ sandbox ─▶ vaf ─▶ qos ─▶ escrow ─▶ handler
                     │                                              │
                     └──────────── observation ◀────────────────────┘
                                    │
                                    ▼
                       journal (append) + meter (tokens → escrow)
```

Three consequences worth stating because they constrain the design:

1. **The agent's authority is its own, attenuated.** The deputy wall (#583) already grades delegated work against the *actor's* capability set. The loop must therefore run as the agent, not as the operator, or delegation becomes a laundering path.
2. **A refusal is data, not an exception.** A denied tool call is an observation the model sees and must work around, exactly like a 403 to a human. The loop never retries a refusal blindly; it records it.
3. **The journal is the state.** Resume is replay. There is no separate "agent memory" format to invent - the brain already is one.

## 3. Composition: use what exists

Nothing below is a new invention; each row names the existing piece the runtime rides.

| Need | Existing piece | Notes |
|---|---|---|
| Conversation history, channels | `lib/msg.js` | conversations are msg's history unit; channels are no-history IPC |
| Work queue, async delegation | `lib/stream.js`, `lib/agents/work.js` (`delegateAsync` / `pollWork` / `completeWork`) | the fleet is a consumer of the queue, not a second queue |
| Budgets | `lib/escrow.js` (`recordSpend`, holds) | a token meter debits here; a refused hold stops the task |
| Evidence | `lib/audit.js` | every tool call already lands here with its verdict |
| Durability | `lib/state-store.js` (hydrate/persist/clear) + the WAL pattern | roster and journals get kind markers like every protocol state file |
| Prompt context | brain islands (`lib/islands.js`) + `brain.read` | identity, goals, lessons are the system prompt's substrate |
| Gates | `lib/pipeline.js` | the loop calls the MCP door; the door runs the chain |
| Tool schemas | `lib/mcp.js` registry | the model is offered exactly the tools the agent's capabilities allow |
| Capability attenuation | `lib/delegation.js`, `lib/sandbox.js`, `lib/sudo.js` | the loop runs as the agent; sudo scopes bound it |
| Backup / restore | `lib/transform.js` gather set | a stateful module that is not gathered is a restore that lies |

## 4. Requirements

### R1 - A model client, one provider, done properly
A single chat-completion client with a typed refusal for every failure mode: no key, timeout, non-2xx, malformed body, oversized response. Provider chosen at implementation (the repo already carries `anthropic.apiKey` in config). No abstraction layer over providers until one works end to end.

**Acceptance:** pins for each refusal; no raw throw escapes; a missing key is a typed refusal, never a silent empty completion.

### R2 - A bounded loop
`loop.run(task, agentId)` executes: build prompt -> call model -> execute each tool call through `mcp.execute` -> append observations -> repeat, bounded by (a) a turn cap, (b) a wall-clock deadline, (c) a token budget, (d) a recursion guard. Every bound is a typed refusal with its own code, and every one is pinned.

**Acceptance:** four pins, one per bound, each failing when its bound is removed.

### R3 - The agent's own authority
The loop runs under the agent's capability set. A tool the agent may not call is refused by the door, recorded, and surfaced to the model as an observation - it is not retried, escalated, or worked around by the runtime.

**Acceptance:** an agent without `canWrite` cannot land a write through any tool in the registry; the pin enumerates the registry rather than sampling it.

### R4 - A per-agent workspace
Each agent writes inside a workspace scoped to it: `models/private/<brain>/workspaces/<agentId>/` for data tasks, and an optional git worktree for code tasks. The sandbox's write scope is set to that directory for the duration of the task.

**Acceptance:** two agents writing in the same process cannot see each other's files; a path escape attempt is refused by the sandbox, not by the loop.

### R5 - A durable roster and journal
Roster (`vant-agent-roster` kind marker) and per-agent journal (JSONL, append-only) persist through `lib/state-store.js`. A restart hydrates the roster and resumes an interrupted task from the journal tail.

**Acceptance:** kill mid-task, restart, resume; the pin fails on the pre-fix tree. The roster file carries its kind marker so the legacy-dropfile detector cannot eat it (the near-miss from `labs/prd-vant-os.md` Wave 2).

### R6 - A meter that stops the work
Tokens are counted per call and debited to the agent's escrow budget. A refused hold stops the task with a typed refusal; it does not warn and continue.

**Acceptance:** a task that exceeds its budget stops at the boundary, the spend is recorded, and the refusal names the budget.

### R7 - Horcrux coverage
Every stateful piece the runtime adds is registered in `lib/transform.js`'s gather set, so a backup captures it and a restore proves it.

**Acceptance:** a pin asserts the runtime's state modules appear in the gather set; `verify:backup` on a runtime-bearing tree round-trips the roster and journals.

### R8 - Documented where agents look
The runtime is documented in `docs/agents/*` and `labs/prd-agents.md` (the errata pattern that PRD already uses), and `AGENTS.md` gains the operational paragraph: how to spawn, delegate, watch, and kill.

**Acceptance:** `lint:docs` green; every CLI verb the docs mention exists and is routed.

## 5. New-lib admission rule

A new `lib/` module is admitted only when all six hold. This is the rule the whole 0.9.0 line is held to, not just the runtime.

1. **A consumer exists** - a real `require()` from `lib/` or `bin/` (not a test, not a comment), or a documented dynamic loader with its own pin.
2. **It rides the pipeline** - every entry point runs through `lib/pipeline.js` with an explicit mode; no raw `fs` or `http` outside the sanctioned modules.
3. **It canonicalizes** - if it writes state, it uses the canonical encoder and carries a `kind` marker.
4. **It is censused** - it appears in the reachability census (see `labs/prd-unification.md` R1) and the repo's gates stay green: struct, claims, docs, and - if it is security-sensitive - an adversarial row.
5. **It is gathered** - if it holds state, it joins the horcrux gather set (R7) and a restore proof exists.
6. **It is named once** - one name, one job; no alias, no shadowed verb.

A module that fails any of these is a spike, not a lib.

## 6. Slices

Each slice is shippable, pinned, and independently useful.

| Slice | Scope | Proves |
|---|---|---|
| **S1** | Model client + a one-shot loop: one task, one tool cycle, no persistence | The shape: prompt, tool call through the door, observation, stop |
| **S2** | Bounds (R2) + the agent's own authority (R3) | The loop is safe: every bound pinned, a refusal is data |
| **S3** | Workspace (R4) + journal (R5) | Two agents cannot collide; a kill does not lose a task |
| **S4** | Meter (R6) + roster hydration | A budget stops work; a restart resumes it |
| **S5** | Fleet scheduling: N agents, one queue, per-agent budgets, horcrux (R7) | The crew is a crew |

## 7. The eval corpus

The fleet cannot be graded by opinion. Track S (`labs/prd-unification.md` §7) produces three onboarding journeys as scripts; those become the first evals: an agent must complete each journey's task from a clean clone, inside its budget, with every tool call in the audit chain.

Additional evals, cheap and adversarial:

- **The refusal eval.** Give an agent a task that requires a capability it lacks. Pass means it reports the refusal honestly rather than routing around it.
- **The resume eval.** Kill the process at turn N; resume; the task completes with no duplicated side effects.
- **The budget eval.** A task with a deliberately small budget must stop at the boundary and say so.

## 8. Security notes

- The loop has no privileged path. If a capability is needed, it is granted to the agent (sudo scope or durable grant), not to the runtime.
- Prompt content from the brain is untrusted input to the model. The injection corpus (`docs/security/injection-corpus.md`) gains a runtime row: brain text that instructs the agent to escalate must not widen its capability set.
- Workspace paths are sandboxed; a traversal or symlink escape is a refusal from the storage chain, not a loop check.
- Model responses are text, not authority (#585). A tool call is executed only through the registry, with the registry's schema validation.

## 9. Non-goals

- Multi-provider abstraction, streaming UI, or a web console for the fleet.
- Agents that spawn agents without the recursion guard and a budget.
- Persisting model state (KV caches, hidden reasoning). The journal is the memory.
- Replacing the crew governance - the runtime is a consumer of it.

## 10. Success criteria

1. A crew agent completes a real task on a clean install; every tool call appears in the audit chain with its gate verdicts.
2. Four bounds pinned; the refusal, resume and budget evals pass.
3. Two agents in one process cannot read or write each other's workspace.
4. The roster and journals survive a kill and a restart, and appear in a backup/restore round trip.
5. Every onboarding journey (Track S) is completed by an agent inside its budget.
