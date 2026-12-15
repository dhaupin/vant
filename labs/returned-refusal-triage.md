# Returned refusal triage (Round 120)

A returned refusal is a refusal a tool or function puts in its result (`{ error, ... }`) instead of throwing. It keeps HTTP 200, so a client can map it to the status table only if the result carries a `code`. This record lists the code-less returns in `lib/` that the Round 120 walk found, how they split between real refusals and degraded successes, what was fixed, and what remains.

## Method and limits

The walk reads every `.js` file under `lib/` (recursive, `lib/vendor` skipped), finds `return { ... }` object literals that contain `error:` and no `code:` in the literal, and keeps multiline and nested objects. A single-line pattern (`return { error:` on one line) reported 197 sites; the literal walk reported 371 candidates in 59 files. The walk over-counts by design: it also sees shorthand `code` fields (where `/\bcode\s*:/` does not match), `error: result.error` pass-throughs, nested objects that belong to a helper, and degraded successes. Triage was done by reading each candidate in its function.

- Candidates at the start: **371** (single-line pattern: 197).
- `code:` lines added in Round 120: **161** across 24 `lib/` files (includes `code: source.code` carries).
- Candidates after the fixes (same walk): **213**, nearly all degraded/probe shapes or pass-throughs.
- Pins added: **65** across five new suites (listed below).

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

## Still open: real refusals with no code

Ranked for the next round:

1. `lib/stego.js` (7): password required, invalid manifest, version/type checks, decryption format.
2. `lib/sudo.js` (2): template not found, task not found.
3. `lib/tmp.js` (`get` not found) and `lib/legal.js` (`LEGAL.md` not found).
4. `lib/connectors/git-vector.js` delete not found (2 sites).
5. `lib/stream.js` `escrow_pending`: a pending approval is neither a denial nor a rate wait; no honest table row exists yet. A future `E_ESCROW_PENDING` row (409) would let it carry a code.
6. `lib/mcp.js` `E_TRAVELER_STEP` has no table row (the refusal now falls back to `STORAGE_ERROR` while the text keeps the prefix). Add a row if the code is to be a first-class refusal.

## Found during triage, not fixed

- `lib/forum.js` `save()` calls `vant.islands.save(...)` but the module has no `vant` binding. The call throws a `ReferenceError`, which the catch reports as `E_SAVE_REFUSED` (409). The missing binding needs its own fix (watch for a require cycle).
- `lib/status-literals.js` has no generic 400/403/404/409 codes beyond the ones above; new modules should reuse the existing table codes rather than add a per-module name.
