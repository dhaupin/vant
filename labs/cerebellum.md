# Cerebellum — the 0.9.0 home

**Codename:** Cerebellum **Version:** 0.9.0 **Branch:** `cerebellum` **Cut from:** `axolotl@08bd9eb0` **Date opened:** 2026-12-13

> The cortex remembers; the cerebellum makes the movement precise. Vant already remembers: the brain, the journal, the horcrux, the branch stack. 0.9.0 is the coordination layer that turns that memory into action and keeps the action smooth under load.

## The rules of this branch

- **This is the only branch we push.** Until 0.8.6 is published to npm and Docker Hub, `cerebellum` is the sole destination for 0.9.0 work (`labs/prd-os-0.9.md` R0). No PRs to `axolotl`, no direct commits anywhere else.
- **Absorb `axolotl` with a merge, never rewrite.** The branch is protected (`deletion` + `non_fast_forward`), so published history is immutable: `git fetch origin axolotl && git merge origin/axolotl`. A rebase here would need a force-push the ruleset refuses. Conflicts on `web/home/src/generated/*` are resolved by regenerating, never by hand.
- **New files over edits.** `axolotl` moves under several writers; a new file cannot conflict.
- **Every claim gets a pin.** A census verdict, a refusal, a bound - if it cannot fail, it is not a test.

## The PRDs

| PRD | Track | Status |
|---|---|---|
| `labs/prd-os-0.9.md` | umbrella: five OS claims, R0-R5, branch policy | proposed |
| `labs/prd-agent-runtime.md` | A: the crew gets hands (model client, loop, workspace, durability, meter) | proposed |
| `labs/prd-unification.md` | U + S: census, de-skeleton, one name, branch baseline, three lanes | proposed |

## Frontier 1 — the census (shipped)

`scripts/lib-census.js` (`npm run census`) answers what a grep cannot: what is actually live in `lib/`. It resolves **six loader classes** - static require, computed `path.join(ROOT, 'lib', ...)`, name-based dynamic (`require(\`./connectors/${name}\`)`), `package.json` script strings, the bin routing table, and crashtest `loadAll([...])` - plus tests as a distinct consumer.

Snapshot on the current base (`axolotl@6cde4ee7`, 247 modules):

| Verdict | Count | Meaning |
|---|---|---|
| `LIVE` | 217 | reached from a runtime entry by a static or computed path |
| `DYNAMIC` | 20 | reached only by name, by a pack, or through a script string |
| `TEST-ONLY` | 8 | its own tests are the only consumer - a zombie with a pulse |
| `ORPHAN` | 2 | no consumer of any kind |

**The two orphans:** `lib/adapters/mycelium.js` and `lib/adapters/sidecar.js`. Notably `lib/vector-modes.js` names a `mycelium` adapter for the `vector` mode and nothing loads it - a mode that promises a boundary nobody wires. That is Frontier 2's first decision: wire it or delete it.

**The eight test-only modules:** `lib/security/gates.js` (390 lines, no runtime consumer), `lib/plates.js`, `lib/boost.js` (only reached through `plates`), `lib/ledger.js`, `lib/bulkhead.js`, `lib/geometry/engine.js`, `lib/adapters/git-vector.js`, `lib/adapters/synmergia-leisure.js`. Each is either a module waiting for its consumer or a module that should go; the census makes the question askable.

Pins: `tests/lib-census.test.js` - 11 pins, each asserting a verdict a static-require scan would get **wrong** (C2-C8) plus the two parser forms invisible to a grep (C10-C11).

## Frontier 2 — candidates

| Frontier | Scope | Why now |
|---|---|---|
| **U2** | Resolve the 2 orphans and the 8 test-only modules: wire, document, or delete (with a pin that the name stays gone) | The census is only worth building if it changes decisions |
| **U4** | Branch baseline: `vant branch brain/code`, one status shape, destructive-switch refusal, audited | The fleet's isolation is this layer's job |
| **A-S1** | Model client + one-shot loop: one task, one tool cycle through the MCP door | The smallest proof that the runtime can work |
| **S1** | Onboarding lane 1 + 2 as runnable scripts on a clean clone | Produces the eval corpus the runtime is graded by |

## Open questions

- Model provider for A-S1: Anthropic (`anthropic.apiKey` is already in config) unless the owner says local-first.
- Whether U2 deletes `lib/security/gates.js` or gives it a consumer.
