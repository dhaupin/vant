# Vant Unification — Measure, Then Remove — Product Requirements Document

**Version:** 1.0 **Branch:** `axolotl-0.9.0` **Date:** 2026-12-13 **Status:** PROPOSED — planning only. Depends on `labs/prd-os-0.9.md` (release gate R0).

---

## 1. Problem

Vant was skeletoned for a scope that changed. Modules were built for a society of agents that the product moved away from, wired partially, superseded in place, and left. The result is a tree where nobody can answer "what is live?" without reading every file.

That is not a style complaint. It is a correctness problem with three faces:

1. **Dead weight with live-looking names.** A module that no longer has a consumer still shows up in censuses, still gets refactored, still confuses the next agent that greps for its subject.
2. **Two names for one job.** When a verb is shadowed or a module is superseded in place, the docs and the CLI disagree about which is real, and the reader has to guess.
3. **Comments that describe deleted systems.** A comment naming a module as "until this round" is archaeology the reader must date themselves.

Before 0.9.0 adds a runtime, it should be able to say what it already contains.

## 2. Evidence (measured on `axolotl@08bd9eb0`, 2026-12-13)

A static-require census of `lib/` found **21 of 246 modules with no `require()` user** outside themselves. Not one of the seven rows below means what a grep says:

| Module | A `lib/`-only grep says | What is actually true |
|---|---|---|
| `lib/connectors/*.js` (11 files), `lib/embedders/index.js` | dead | **DYNAMIC** - loaded by name (`require('./connectors/' + name)`), the intended plugin pattern |
| `lib/geometry/index.js`, `fold.js`, `raid.js` | dead | **LIVE** - `lib/memory.js` requires `./geometry`, which resolves to `index.js`, which requires `fold` and `raid` |
| `lib/adapters/github-fragmenter.js` (193 lines) | dead | **DYNAMIC** - loaded by a crashtest pack (`packs/public/vant-spine/index.mjs` `loadAll([...])`); mentioned in `lib/` only as prose |
| `lib/state/cellstore.js` (88 lines) | dead | **DYNAMIC** - exercised by three `vant-spine` pack rows, documented in `docs/memory/state-spine.md` (#150); no `lib/` caller at all |
| `lib/pass-ledger.js` (174 lines) | dead | **LIVE** - required from a `package.json` script string (`ledger:snapshot`) and by `tests/pass-ledger.test.js` through a computed path |
| `lib/brain-checksums.js` (293 lines) | dead | **LIVE** - required by `scripts/brain-checksums.js` through a computed path (`path.join(ROOT, 'lib', ...)`) |
| `lib/security/gates.js` (390 lines) | dead | **TEST-ONLY** - no runtime consumer anywhere; kept alive by its own tests (`tests/audit-lib-net.test.js`, `tests/audit-round52-trust.test.js`) and a comment in `lib/trust.js` |

And two more, outside `lib/`:

- **A shadowed verb.** `bin/vant.js` documents that `vant git-branch` "was unroutable for months because `branch` shadows it in this table". Two branch systems exist - brain branching (`bin/branch-manager.js`, 306 lines) and repo-code branching (`bin/branch.js` + `lib/branch.js`, 546 lines, MCP-exposed) - and for a while one of them could not be reached at all.
- **A stale comment.** `lib/kernel-ledger.js` says "no pass-ledger module exists in `lib/`" while `lib/pass-ledger.js` sits next to it and is wired into an npm script.

The lesson: **a grep is not a census.** Every row above would be misjudged by a naive scan - in both directions, and in six different ways.

### The six loader classes a real census must know

1. **Static require** - `require('../foo')`, including directory resolution to `index.js`.
2. **Computed path** - `require(path.join(ROOT, 'lib', 'foo'))` (scripts and tests do this).
3. **Name-based dynamic** - `require('./connectors/' + name)` (the plugin pattern).
4. **Package script** - a module named in a `package.json` script string.
5. **Routing table** - a module reached only through `bin/vant.js`'s command map.
6. **Crashtest pack loader** - `loadAll(['lib/state/fold.js', ...])` inside `packs/`.

Plus tests, which are a consumer but not a *runtime* consumer - and the difference between `LIVE` and `TEST-ONLY` is the difference between a module and a zombie.


## 3. R1 - The reachability census (build this first)

A new `scripts/lib-census.js` classifies every module in `lib/` into exactly one verdict, resolving all six loader classes from §2:

| Verdict | Meaning |
|---|---|
| `LIVE` | a static or computed-path `require()` from `lib/`, `bin/` or `scripts/` |
| `DYNAMIC` | loaded by name, by a crashtest pack `loadAll`, or through the bin routing table - with the loader named |
| `TEST-ONLY` | required only by `tests/`; a zombie with a pulse |
| `SUPERSEDED` | named by another module as absorbed, with the successor recorded |
| `ORPHAN` | no consumer of any kind |

Output: a JSON census and a human table. Gate mode fails on any `ORPHAN` and on any module whose verdict is `UNCLASSIFIED`.

**Acceptance:** the census runs in CI; 100% of `lib/` modules carry a verdict; the seven rows of §2 are encoded as fixtures - each one asserting the verdict that a grep would have gotten wrong - so the census cannot silently regress into a grep.

**Why it is first:** every other requirement in this PRD needs the census to be honest about what it is removing.

## 4. R2 - The de-skeleton policy

A skeleton may exist in the tree only with (a) an open issue, (b) a named consumer that will call it, and (c) a date after which it is removed. A module that fails any of the three is deleted in the same pass that finds it.

**Acceptance:** an `ORPHAN` module with no issue fails the census gate. Deleting a module ships with a pin that proves the name stays gone (the no-legacy pattern already used for `relay.js` in `labs/prd-vant-os.md` Wave 4).

## 5. R3 - One name, one job

- Every alias and every shadowed verb is resolved to one name. The bin routing table is checked for shadowing by a pin, not by a comment.
- Superseded modules are deleted, not left as tombstones. The successor is named in the deletion record.
- If a name is kept for compatibility, it is a documented alias with a deprecation row and a removal date - never an undocumented second door.

**Acceptance:** a pin walks the bin routing table and fails on a duplicate route key; `grep` for each deleted name returns only its removal record; `lint:docs` resolves every verb the docs claim.

## 6. R4 - Comments must be true

A comment that names a module, a verb or a system must resolve to something that exists. The stale patterns are specific and greppable: "until this round", "no X module exists", "was unroutable", "TODO", "skeleton", "placeholder".

**Acceptance:** a scan over `lib/` and `bin/` flags a comment naming a module that does not exist and a comment naming a verb that is not routed; the seven §2 examples are fixed, not exempted.

## 7. R5 - Branch support becomes baseline

Branching exists twice and has never been designed as one thing:

| Scope | Where | State |
|---|---|---|
| **Brain** branching | `bin/branch-manager.js`, `lib/branch.js` consumers | git-backed brain checkouts; `vant branch` |
| **Code** branching | `bin/branch.js`, `lib/branch.js` | provider-abstracted repo branches (GitHub/GitLab/Bitbucket/self-hosted), MCP-exposed; `vant git-branch` |

0.9.0 treats branching as **baseline support**, not a feature: one concept, two scopes, one verb family, one provider layer.

Requirements:

- **One vocabulary:** `vant branch` covers both scopes explicitly (`vant branch brain ...`, `vant branch code ...`) with the old spellings kept as documented aliases for one release.
- **One provider layer:** the code scope keeps `lib/remote.js`; the brain scope keeps its git-backed store; both report the same status shape (current, ahead/behind, dirty, conflict).
- **Durable and auditable:** branch operations are recorded in the audit chain like any other mutation, and a branch switch that would discard uncommitted brain state is refused, not warned.
- **Fleet-ready:** the runtime (Track A) allocates one code worktree per agent through this layer - the fleet's isolation is the branch layer's job, not a second mechanism invented for agents.

**Acceptance:** a pin per scope; a shadowing pin (R3); a refused-destructive-switch pin; a fleet pin proving two agents' worktrees do not collide.

## 8. R6 - The surface tells the truth (three onboarding lanes)

Three lanes, each a script that runs on a clean clone:

| Lane | Who | The journey |
|---|---|---|
| **1 - Solo** | a weekend builder | install -> `vant setup` -> first brain write -> first wake -> `vant health` green |
| **2 - Agent** | an agent, or a human onboarding one | wake -> read the brain -> call a tool through the MCP door -> receive a refusal that explains itself -> write a lesson |
| **3 - Team / mesh** | an operator of more than one | org, habitat, sync, a peer that diverges and reconciles |

Rules:

- A lane script is the source of truth. A doc page in a lane cites the step of the script that proves it.
- A claim that no script executes is removed, not softened.
- Every lane completes in under five minutes on a clean clone, with no manual step the script cannot perform.

**Acceptance:** three scripts, three green runs from a clean tree; `lint:docs` cites them; a lane that regresses fails CI.

## 9. Slices

| Slice | Scope | Proves |
|---|---|---|
| **U1** | `scripts/lib-census.js` + fixtures for the seven §2 modules | The tree can say what is live |
| **U2** | Remove the `ORPHAN` verdicts; fix the seven stale comments | Deletion is safe and recorded |
| **U3** | Bin routing shadowing pin + alias policy | One name, one job |
| **U4** | Branch unification (R5): one verb family, one status shape, destructive-switch refusal | Branching is baseline |
| **S1** | Lane 1 and lane 2 scripts | Onboarding is executable |
| **S2** | Lane 3 script + docs rewritten from the scripts | The surface is honest |

U1-U3 are cheap and land first; U4 is the design work; S1-S2 run in parallel and feed Track A's eval corpus.

## 10. Success criteria

1. The census classifies 100% of `lib/` modules and runs in CI.
2. Zero `ORPHAN` modules; every deletion carries a pin and a removal record.
3. Zero shadowed verbs; every documented verb resolves.
4. Every comment naming a module or verb resolves to something that exists.
5. `vant branch` covers brain and code scopes with one status shape, one provider layer and an audited refusal for a destructive switch.
6. Three onboarding lanes pass as scripts from a clean clone.

## 11. Non-goals

- Rewriting modules that are live and pass their gates.
- A new plugin architecture (the connectors' name-based loader is the pattern; document it, do not replace it).
- A UI for branching.
- Chasing Freebuff's lanes: this PRD removes what nobody owns, and touches what the census proves is ours.
