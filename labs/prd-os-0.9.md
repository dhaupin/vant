# Vant OS 0.9.0 — The Runtime Takes the Wheel — Product Requirements Document

**Version:** 1.0 **Branch:** `cerebellum` **Date:** 2026-12-13 **Status:** PROPOSED — planning only. Nothing in this PRD ships before 0.8.6 lands on npm and Docker Hub.

**Sibling PRDs:** `labs/prd-agent-runtime.md` (the fleet), `labs/prd-unification.md` (archeology, branch baseline, surface truth).

**Codename: Cerebellum** — the brain's motor coordinator. The cortex remembers; the cerebellum makes the movement precise. Vant already remembers: the brain, the journal, the horcrux, the branch stack. 0.9.0 is the coordination layer that turns that memory into action and keeps the action smooth under load. `axolotl` regenerates; `cerebellum` moves. (Rejected along the way: `talos` — the single-vein automaton was the right metaphor, but Talos Linux already owns the word for an OS.)

---

## 1. Overview

0.8.6 is the release where the walls finish: a fail-closed chain on every tool call, an escrow that holds and releases, an audit trail that is a chain, a crashtest matrix that attacks the real modules, a red-team lane with a corpus and a log. What 0.8.6 does not do is **work**. Vant governs execution it does not perform: the crew is a roster with budgets and no hands, `vant run` prints a banner, and the only thing that writes code in this repo is an agent from outside it.

0.9.0 closes that gap and takes Vant to **OS levels** in the only sense that survives contact: the operating system is the thing that runs the programs, not the thing that describes how programs should be run.

### What "OS levels" means here, as five testable claims

| Claim | What proves it |
|---|---|
| **Memory is the filesystem** | A brain survives a kill -9, a branch checkout, a restore, and a cross-node move, with the same content and a verifiable manifest |
| **Every action is governed** | No path to a tool, a file or a network call exists that skips sandbox -> VAF -> QoS -> escrow; the chain is measured on every call, not assumed |
| **The runtime does work** | A crew agent completes a task end to end - read the brain, call tools, change files, verify, report - inside the same gates as any external MCP client |
| **One vocabulary** | One name per job. No aliases, no shadowed verbs, no module that no longer has a consumer, no comment describing a system that was deleted |
| **An honest surface** | Every onboarding lane and every documented claim is executed by a script on a clean clone; a claim that does not run is a bug with a pin |

The first two are largely done and are the reason the other three are now cheap. This PRD is about spending that capital instead of adding to it.

## 2. Why now

- **The building blocks are finished.** 356 MCP tools with schemas, a four-stage pipeline, escrow budgets, an audit chain, streams with work queues, per-agent contexts and the deputy wall (#583), a state-store with write-ahead journaling, canonical encoding, and a crashtest engine. The hard part of an agent runtime - doing it safely - exists.
- **The fleet is the missing primitive, not the missing safety.** What is absent is a model client, a loop, durable rosters and per-agent workspaces. None of those are research problems; all of them are composition problems.
- **The tree has accumulated archaeology.** Modules were skeletoned for a scope that changed, wired partially, and left. A grep census in this tree (2026-12-13) finds 21 lib modules with no static `require()` user: some are dynamic (the connectors, loaded by name), some are exercised only from crashtest packs (`lib/state/cellstore.js`, `lib/adapters/github-fragmenter.js`), one is kept alive only by its own tests (`lib/security/gates.js`), and the verdicts for the rest need reading, not grepping. Nobody can currently tell which is which - and one of the two branch verbs was unroutable for months because another shadowed it. That is the definition of a system that has outgrown its own wiring.
- **0.9.0 is a branch, not a scramble.** Work happens on `cerebellum`, which absorbs `axolotl` continuously by merge and lands only after 0.8.6 ships.

## 3. Scope: three tracks

| Track | PRD | Job |
|---|---|---|
| **A — Runtime** | `labs/prd-agent-runtime.md` | A crew that does work: model client, loop, workspace, durability, metering - each agent an MCP client of Vant's own door |
| **U — Unification** | `labs/prd-unification.md` | Reachability census, dead wiring removed, alias policy enforced, branch support made baseline, comments made true |
| **S — Surface** | `labs/prd-unification.md` §7 | Three onboarding lanes, each a runnable journey on a clean clone; docs rewritten from what the journeys prove |

Tracks U and S run first because they are cheap, they shrink the surface A has to compose against, and S produces the eval corpus A is graded by. Track A is the long pole and starts with a spec plus one vertical slice.

## 4. Requirements

### R0 - Release gate
Nothing in 0.9.0 merges to `axolotl` before 0.8.6 is published to npm and Docker Hub. The branch may carry CI, PRDs and spikes; it does not carry risk into the release.

**Acceptance:** `npm view vant version` and the Docker Hub tag both read 0.8.6 before the first 0.9.0 code merge to `axolotl`.

### R1 - One runtime, one door
Every capability the fleet uses is reached through the MCP registry or a lib API that already has a consumer. No agent-only back door, no parallel path around the pipeline.

**Acceptance:** a pin proves an agent's tool call runs the same four-stage chain as an external client's, by measuring the chain on the call rather than asserting it.

### R2 - Use what exists before inventing
The fleet is composed from: `lib/msg.js` (conversations), `lib/stream.js` + `lib/agents/work.js` (queue, poll, complete), `lib/escrow.js` (budget), `lib/audit.js` (evidence), `lib/state-store.js` (durability), brain islands (prompt context), `lib/pipeline.js` (gates). A new lib is admitted only under the rule in `labs/prd-agent-runtime.md` §5.

**Acceptance:** the runtime PRD's composition table names a consumer for every piece; no piece is a rewrite of a module that passes its gates today.

### R3 - Durability is a property of the runtime, not a hope
A roster, a work item and an agent's journal survive a process restart and a branch switch, with the same content.

**Acceptance:** kill the process mid-task, restart, resume the task; the pin fails on the pre-fix tree.

### R4 - One vocabulary
Every module has a consumer or a removal; every verb has one name; every stateful module appears in the horcrux gather set.

**Acceptance:** the census reports zero unclassified modules; `grep` for each deleted name returns only its removal record; a stateful module missing from `lib/transform.js` fails a pin.

### R5 - Honest surface
Each onboarding lane is a script that runs on a clean clone and fails loudly.

**Acceptance:** three lane scripts, three green runs from a clean tree, and every doc claim in the lane cited by the script that proves it.

## 5. Branch and release strategy

- **`cerebellum`** absorbs `axolotl` by **merge**, at least daily while Freebuff is committing there. The branch is protected against deletion and non-fast-forward pushes, so published history is never rewritten; a rebase would require a force-push the ruleset refuses. Merge conflicts on `web/home/src/generated/*` are resolved by regenerating, never by hand.
- **Landing is a merge too.** When 0.8.6 ships, `cerebellum` absorbs the released `axolotl`, CI runs the full matrix on the branch head, and the frontier series lands as one merge (or a squash at the owner's discretion). The 0.8.6 line never sees 0.9.0 code.
- **Spikes live on the branch.** A spike that touches `lib/agents/*` (which Freebuff is actively rewriting for #587) waits until that lands rather than fighting it.
- **The fleet is not a release blocker for 0.9.0's docs.** Track S ships independently of Track A.

## 6. Success criteria

1. A crew agent completes a real task end to end on a clean install, and every one of its tool calls is visible in the audit chain with its gate verdicts.
2. The same task, run twice from a fresh process, resumes after a mid-task kill instead of restarting from nothing.
3. The census classifies 100% of `lib/` modules (live, dynamic, superseded, removed) and the classification is machine-checked.
4. Three onboarding lanes pass as scripts from a clean clone, in under five minutes each, with no manual step that the script cannot do.
5. No 0.9.0 code on `axolotl` before the 0.8.6 tag.

## 7. Non-goals

- A hosted service, a control plane, or a web UI for the fleet.
- A new crypto primitive, a new transport, or a second security chain.
- A multi-provider model abstraction before one provider works end to end.
- Rewriting modules that pass their gates today (the census decides what is dead; tests decide what is alive).
- Fixing Freebuff's lanes. We compose with them; we do not compete for the same files.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Branch drift while `axolotl` moves 10 commits/day | daily rebase; new files over edits; regenerate generated feeds rather than merge them |
| The fleet becomes a rabbit hole | vertical slices, each shippable, each with a pin; slice 1 is one agent, one tool cycle, no persistence |
| "Unification" becomes a rewrite | the census decides by consumer, not by taste; deletion ships with a pin that proves the name stays gone |
| Docs drift again | R5 makes every claim executable; a claim without a script is removed rather than softened |
