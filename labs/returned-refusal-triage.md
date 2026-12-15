# Returned refusal triage (Round 120)

A returned refusal is a refusal a tool or function puts in its result (`{ error, ... }`) instead of throwing. It keeps HTTP 200, so a client can map it to the status table only if the result carries a `code`. This record lists the code-less returns in `lib/` that the Round 120 walk found, how they split between real refusals and degraded successes, what was fixed, and what remains.

## Method and limits

The walk reads every `.js` file under `lib/` (recursive, `lib/vendor` skipped), finds `return { ... }` object literals that contain `error:` and no `code:` in the literal, and keeps multiline and nested objects. A single-line pattern (`return { error:` on one line) reported 197 sites; the literal walk reported 371 candidates in 59 files. The walk over-counts by design: it also sees shorthand `code` fields (where `/\bcode\s*:/` does not match), `error: result.error` pass-throughs, nested objects that belong to a helper, and degraded successes. Triage was done by reading each candidate in its function.

- Candidates at the start: **371** (single-line pattern: 197).
- `code:` lines added in Round 120: **161** across 24 `lib/` files (includes `code: source.code` carries).
- Candidates after Round 120 (same walk): **213**, nearly all degraded/probe shapes or pass-throughs.
- Pins added in Round 120: **65** across five new suites (listed below).
- After Round 121: **200** candidates by the same walk (it counts shorthand `code,` fields and nested objects as uncoded, e.g. the MCP traveler catch). All real refusals named as open in Round 120 are now coded; Round 121 added **25** pins in three suites.

## Fixed in Round 120

| Area | Files | Pins |
|------|-------|------|
| Market, trust, messages, settlement, memory | `lib/market.js`, `lib/trust.js`, `lib/msg.js`, `lib/settlement.js`, `lib/memory.js` | `tests/returned-refusal-carry-market.test.js` M1-M15 |
| Agents, lifecycle, skills, pipeline, recursion, context | `lib/agents/core.js`, `lib/agents/work.js`, `lib/vant.js`, `lib/skills.js`, `lib/pipeline.js`, `lib/recursion.js`, `lib/context.js` | `tests/returned-refusal-carry-agents.test.js` (8 pins) |
| Stream queue, gate, brain storage, cron, sync | `lib/stream.js`, `lib/gate.js`, `lib/storage/brain.js`, `lib/cron.js`, `lib/sync.js` | `tests/returned-refusal-carry-queue.test.js` Q1-Q10 |
| Consensus, teams, forum, islands, brain | `lib/consensus.js`, `lib/teams.js`, `lib/forum.js`, `lib/islands.js`, `lib/brain.js` | `tests/returned-refusal-carry-social.test.js` C1-C6, T1-T3, F1-F3, I1-I2, B1-B3 |
| MCP returned refusals | `lib/mcp.js` | `tests/returned-refusal-carry-mcp.test.js` M1-M15 |

Rules held across all five areas:

- Only `code` was added. Every existing `error` text and field is unchanged.
- A known source code is carried, never replaced: `holdResult.code`, `budget.code`, `verdict.code`, `limitResult.code`, a caught `e.code`, or a gate's capability code.
- A generic code is used only when no source code exists: `VALIDATION_FAILED` (400), `PERMISSION_DENIED` (403), `NOT_FOUND` / `E_NOT_FOUND` / `E_ISLAND_NOT_FOUND` (404), `CONFLICT` / `E_DUPLICATE` (409), `E_QUOTA` (429 hard cap, no header), `ESCROW_DENIED` / `ESCROW_LIMIT` (429 with the rule's hint), `STORAGE_ERROR` / `BRAIN_LOAD_FAIL` / `BRAIN_SAVE_FAIL` / `CONFIG_MISSING` / `NOT_IMPLEMENTED` (500 allowlisted), `GATE_SANDBOX_UNAVAILABLE` (500).
- One new table row: `CONFLICT: 409` in `lib/status-literals.js`, for state conflicts (`Already running`, `Vote closed`, `Already voted`, `Listing sold out`, `Trade already completed`, `Not paused`). It appears in the generated status table and the Retry-After table is unaffected (409 is not 429).

## Left alone: degraded successes, probes, pass-throughs

These are not refusals of a whole call, so they got no code:

- **Dashboard/data gatherers**: `lib/transform.js` (47), `lib/subject.js` (21), `lib/mesh-status.js` (3), `lib/health-report.js`, `lib/node-registry.js`, `lib/agent-isolation.js`, `lib/audit-anchor.js` (4), `lib/boot.js` status getters (4), `lib/sandbox.js` status, `lib/storage/state.js` (3), `lib/state-store.js` (2), `lib/audit.js` verify-unreadable result.
- **State and lock probes**: `lib/orphan-reaper.js` (6), `lib/escrow.js` store probes (5), `lib/single-flight.js` lock reads (7), `lib/cron.js` lease view, `lib/stream.js` `loadAll`, `lib/sync.js` `_corpusSnapshotStrict` (callers carry `BRAIN_LOAD_FAIL`).
- **Connector and network probes**: `lib/connectors/pinecone.js` (7), `lib/connectors/s3.js` (7), `lib/connectors/git-vector.js` probe (1 of 3), `lib/connectors/mycelium.js`, `lib/network.js` certificate probes (7), `lib/webhooks.js` delivery grade, `lib/geometry/quasicrystal.js` (2).
- **Partial results with data**: `lib/mcp.js` search/citation/tracker catches (13 remaining), `lib/brain.js` geo/format/decrypt/load catch results, `lib/market.js` `_checkBudget`/`_holdBudget`/`_releaseBudget`/`_validateInput`/`_readStore` probes, `lib/msg.js` decrypt partial content, `lib/memory.js` `remember` persistence note and `locate` pass-through, `lib/consensus.js` `peerVerify` "No peers", `lib/skills.js` load catches, `lib/backup.js`, `lib/config.js`, `lib/prune.js`, `lib/canvas.js`, `lib/era.js`, `lib/watch.js`.
- **Helper validity answers**: `lib/schema.js` (4) and `lib/format.js` (5) return `{ valid: false, error }` about a file or schema, not a refused operation.

## Round 121: the rest of the real refusals

| Area | Fix | Pins |
|------|-----|------|
| Forum save/load | `lib/forum.js` `save()`/`load()` called an undefined `vant.islands` binding and used an invalid island key (`forum:<name>` has `:`). Now a lazy `lib/islands.js` slot keyed `forum-<safe>` is created on first save; `load()` reads it and restores intersections/publications | `tests/forum-save-persist.test.js` P1-P5 |
| Stego | `lib/stego.js`: missing password -> `VAF_REQUIRED_FIELD` (400); manifest invalid format -> `FORMAT_INVALID` (400), missing version / invalid type -> `VALIDATION_FAILED` (400); wrong-password catch carries `e.code` (`E_DECRYPT_FAILED`, 500 fallback) or `DECRYPT_FAIL`; plaintext payload -> `FORMAT_INVALID` (400) | `tests/returned-refusal-carry-helper.test.js` S1-S7 |
| Sudo | `lib/sudo.js`: unknown template / task -> `NOT_FOUND` (404) | D1-D2 |
| Tmp | `lib/tmp.js`: `get` miss and `cacheGet` miss -> `NOT_FOUND` (404) | T1-T2 |
| Legal | `lib/legal.js`: missing `LEGAL.md` -> `FILE_NOT_FOUND` (404); unknown section -> `NOT_FOUND` (404) | L1-L2 |
| Git-vector | `lib/connectors/git-vector.js`: `delete`/`deleteAsync` unknown id -> `NOT_FOUND` (404) | G1-G2 |
| Stream pending approval | `lib/stream.js`: `escrow_pending` carries `E_ESCROW_PENDING`; new `lib/status-literals.js` row `E_ESCROW_PENDING: 409` (state conflict, not a timed wait: no Retry-After rule) | `tests/returned-refusal-carry-pending.test.js` P1-P3 |
| Traveler step | new `lib/status-literals.js` row `E_TRAVELER_STEP: 400` (same class as `E_TRAVELER_ADDRESS`); `lib/mcp.js` `brain_write` traveler catch carries the thrown code or `E_TRAVELER_STEP` (was `STORAGE_ERROR`) | P4-P5 |

The generated status table (`docs/reference/errors.md`) is regenerated; the retry table is unchanged because neither new row is 429.

## Still open

- `E_DECRYPT_FAILED` (carried from `lib/encrypt.js` on a wrong key) has no row in `lib/status-literals.js`; it reaches the 500 fallback. `DECRYPT_FAIL` is the named 500 code. Add a row only if the encrypt family should be first-class.
- The remaining candidates are degraded catches, dashboard gatherers, probes and validity answers (see the Round 120 lists). The walk also counts shorthand `code,` fields and nested objects as uncoded, so the raw count is an upper bound.
- `E_ESCROW_PENDING` has no header behavior on purpose: an approval is a human action, so no Retry-After is sent.
