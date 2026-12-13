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

`scripts/lib-census.js` (`npm run census`) answers what a grep cannot: what is actually live in `lib/`. It resolves **eight loader classes** plus tests as a distinct consumer:

1. static require (including directory -> `index.js`)
2. computed `path.join(ROOT, 'lib', ...)` (scripts, tests, child templates)
3. name-based dynamic `` require(`./connectors/${name}`) ``
4. `package.json` script strings
5. the bin routing table
6. crashtest `loadAll([...])`
7. **lane-table loaders** — `const ADAPTER_DIR = 'lib/adapters'` fed into a computed require; only the lanes the table names are reachable
8. **local lazy requires** — `_lazyRequire('./trust')` and `{ module: './trust' }` registry tables

Comments are stripped first: a path named in prose is a mention, not a loader.

Snapshot on the current base (`axolotl@6cde4ee7`, 247 modules):

| Verdict | Count | Meaning |
|---|---|---|
| `LIVE` | 219 | reached from a runtime entry by a static or computed path |
| `DYNAMIC` | 20 | reached only by name, by a pack, or through a script string |
| `TEST-ONLY` | 7 | its own tests are the only consumer - a zombie with a pulse |
| `ORPHAN` | 1 | no consumer of any kind |

**The lesson of the first draft:** the census called `lib/adapters/mycelium.js` an orphan. It is not - `lib/vector-modes.js` loads it through a lane table (`adapter: 'mycelium'`) and a computed `require` built from `ADAPTER_DIR`. A census that would have justified deleting the Mycelium DB adapter was itself wrong, twice: it missed the lane loader and it read a comment as code. Both are now pins (C12, C14).

**The one true orphan:** `lib/adapters/sidecar.js` - a parity seam for adapter-side sidecars (one shared `lib/sidecar.js` runtime, transform + stop) that nothing calls yet.

**The seven test-only modules:** `lib/security/gates.js` (390 lines; `lib/trust.js` absorbed its logic and says so), `lib/plates.js`, `lib/boost.js` (only reached through `plates`), `lib/ledger.js`, `lib/bulkhead.js`, `lib/geometry/engine.js`, `lib/adapters/synmergia-leisure.js`.

Pins: `tests/lib-census.test.js` - 14 pins. C2-C8 assert verdicts a static scan gets **wrong**; C10-C14 pin the parser forms invisible to a grep; C13 pins that `sidecar` is the only orphan and will flip the day it is wired.

## Frontier 2 — wire the claims (never delete)

**Owner ruling (2026-12-13):** the unwired modules are claims to wire, not code to delete. `Dhaupin/Mycelium` is the new database; `Dhaupin/Synmergia` is the game agents play. Both are in active development, so the wiring has to be a stable seam against a moving upstream.

| Module | What it is | The wiring it needs | Release |
|---|---|---|---|
| `lib/adapters/sidecar.js` | adapter-side sidecar parity seam (`transform`, `stop`) | a caller: compute routing or an MCP verb that uses adapter-side transforms | 0.9.0 |
| `lib/adapters/synmergia-leisure.js` | points the leisure want-list at a gamestruct world | `lib/leisure.js` `pursue()` -> gamestruct `pursueOne` through `lib/network.fetch` | 0.9.0 |
| `lib/adapters/mycelium.js` | Mycelium DB adapter (vendored, hash-pinned) | already wired through the vector lane; needs an end-to-end pin against a live sidecar | 0.9.0 |
| `lib/plates.js` + `lib/boost.js` | publication primitive + organic rank lane | a channel producer that renders plates; boost ranks within it | 0.9.0 |
| `lib/ledger.js` | credit side of the economy (earnings, holds) | `lib/settlement.js` writes; ledger reads and answers | 0.9.0 |
| `lib/geometry/engine.js` | engine selection (Julia / Node) | `lib/geometry/index.js` delegates the choice instead of hardcoding JS | 0.9.0 |
| `lib/bulkhead.js` | bounded queue + typed shed per surface | webhooks wired (PR #723); provider/mesh/storage call sites still pending | **0.8.6 (webhooks)** / 0.9.0 (rest) |
| `lib/security/gates.js` | stateful security tracking | measured: `_recordTrust()` already delegates to `lib/trust.js` and refuses an async answer. Not divergent, just unused - a header note in the 0.9.0 cleanup | 0.9.0 |

**Why `bulkhead` gets one surface in 0.8.6:** the first reading was wrong. `docs/operations/bulkheads.md` is honest - it says "Not wired yet" and lists every measured call site. So nothing is false at release; the gap is documented. The 0.8.6 slice is therefore the one leaf seam where a single wrapper covers the surface (`lib/webhooks.js`, both senders), shipped as PR #723 with four discriminating pins. The provider, mesh and storage sites stay 0.9.0.

**Why the rest wait:** they are new surface (publication, ranking, economy credit, game play, DB lanes) against upstreams that are still moving. Putting them in 0.8.6 would add untested surface to a release whose job is to be the first honest npm + Docker publication.

## Frontier 3 — candidates

| Frontier | Scope | Why |
|---|---|---|
| **U4** | Branch baseline: `vant branch brain/code`, one status shape, destructive-switch refusal, audited | The fleet's isolation is this layer's job |
| **A-S1** | Model client + one-shot loop: one task, one tool cycle through the MCP door | The smallest proof that the runtime can work |
| **S1** | Onboarding lane 1 + 2 as runnable scripts on a clean clone | Produces the eval corpus the runtime is graded by |

## Open questions

- Model provider for A-S1: Anthropic (`anthropic.apiKey` is already in config) unless the owner says local-first.
- Does the 0.8.6 cut carry the two claim fixes (`bulkhead` wiring, `gates` shim), or does the release ship with the bulkheads doc scoped down instead?
