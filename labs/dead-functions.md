# Zero-caller lib functions (measured 2026-12-21, round 312)

An AST sweep over `lib/` (skipping `vendor/`) for top-level `function NAME(`
declarations with no reference anywhere in `lib/` or `bin/` - the declaration
itself is the only occurrence. Tests were checked separately: none of these is
referenced by a suite either, except `lib/stream.js _remove` (one suite names the
string, not the function).

Regenerate with the sweep in the round-312 commit message; the detector is a
`\bNAME\b` count over `lib/` + `bin/` with a threshold of 1.

| File | Function | Read |
|---|---|---|
| `lib/adapters/memstruct.js` | `_isVisible` | tombstone/visibility helper nothing calls |
| `lib/audit.js` | `_getPublicPath` | refactor leftover (the ledger is brain-scoped now) |
| `lib/brain.js` | `_getFallback`, `_readFromBrain`, `_getStackAsync` | refactor leftovers |
| `lib/connectors/selfhosted.js` | `_getAllProviders` | superseded by the registry read |
| `lib/consensus.js` | ~~`_grantCapability`, `_revokeCapability`, `_encryptBallot`, `_decryptBallot`~~ | **RESOLVED (round 316, vant#829)**: deleted. The grant/revoke pair was the writer of an inert gate (`_checkCapability` answered a hardcoded Set, so the three gates could never deny) and `_grantCapability` ignored its `agentId`; the encrypt/decrypt stubs claimed a ballot confidentiality the product does not provide (ballots are SIGNED). `_getVant` remains (a lazy accessor, read by nothing but harmless). |
| `lib/islands.js` | `_saveManifestFile` | the manifest write path goes through the store |
| `lib/mcp.js` | `_setTaskId`, `_registerFn`, `_getFn`, `_autoWireCoreLibs` | refactor leftovers |
| `lib/qos.js` | `_incrementActive`, `_decrementActive` | **removed** in round 312 (duplicates of the exported pair) |
| `lib/search.js` | `_getBrainPath` | refactor leftover |
| `lib/state-store.js` | `_resetStoreCache` | test seam nobody uses |
| `lib/stream.js` | `_remove` | the removal path goes through `delete` |

Each row needs a decision (wire it or delete it) with the reason; deleting is
behaviour-preserving only when nothing references the name at runtime, which is
what the sweep proves.
