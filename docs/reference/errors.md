---
version: 0.8.6
permalink: /reference/errors
layout: default
title: Error Codes
description: Every Vant error code - the stable strings, what triggers them, and the fix the message points to.
nav_order: 116
---
# Error Codes

Reference for all Vant error codes.

## Error Classes

| Class | Description |
|-------|-------------|
| `VantError` | Base error class (code + retryable flag) |

There is no `VantRetryableError` class - retryability is the `retryable` option on a `VantError`, checked as `error.retryable`.

## Door Error Bodies

The HTTP doors (REST and MCP) never put an internal error message on the wire (vant#686). A message written for a log quotes paths, module names and the caller's own input; that is free reconnaissance and the text most likely to be copied into a public bug report.

Every door error body is built by `errors.doorErrorBody()` and carries:

| Field | Meaning |
|-------|---------|
| `code` | The typed refusal code on a 4xx. A 5xx carries no code (the MCP door keeps its historical `INTERNAL` label). |
| `message` | A fixed sentence from the catalogue in `lib/error.js` (`DOOR_MESSAGES`, with a total status fallback). |
| `correlationId` | The id of this request. The raw detail, with its stack, is in the log under the same id. |
| `error` | Historical alias of `message`, kept for older clients. |
| `requestId` | Historical alias of `correlationId`. |

The status still comes from the one table, `errors.httpStatusFor()`; a 4xx keeps its class (401, 403, 404, 409, 429, 400) and a 5xx answers `Internal error`. A coded error is classed by its CODE: the message text never overrides a code, and the word "Unauthorized" only picks 401 for an error that carries no code. To read the raw cause, grep the log for the correlation id - never the response body. The catalogue is total: every code in this reference answers a sentence, and `tests/error-surface.test.js` fails when a new code has none.

## Returned Refusals Keep Their 200

A tool handler can return a refusal instead of throwing one: `{ ok: false, code }`, `{ error, code }`, or an error row in a batch answer. A returned refusal keeps its 200. The door puts the refusal in the body. `tests/door-returned-status.test.js` pins this decision.

The 200 says "the door carried the call out". The body says what the tool decided. A returned refusal is a result, not a transport failure.

A 4xx would replace the body with a door error body (`{ code, message, correlationId }`). The caller would then lose the answer it asked for: the workId, the batch rows, the partial result. A 4xx that kept the payload would be a status the body does not match.

The shapes are not one shape. `{ ok: false }` is a refusal, but `{ query, results: [], error }` and `{ count: 0, sources: [], error }` are degraded successes, and a batch row's error is one row's verdict. The MCP schema gate answers `{ error: 'MCP_INPUT_INVALID' }`, where `error` IS the code, and a handler answers `{ ok: false, code }`. A door cannot tell these apart by field name, so it cannot pick a status without a per-tool contract.

The code is classed by `errors.httpStatusFor()`, so a client that wants a status can map it. A refusal the door RAISES is different: it answers the mapped status (400, 401, 403, 404, 409, 413, 429), and a 5xx answers `Internal error`.

The MCP door also sets `isError: true` on the result object when the returned result is a refusal, so a client that reads the MCP result shape sees the failure without parsing the message. The HTTP status stays 200. A degraded answer with data beside the error (`{ query, results: [], error }`) and a batch are not marked. A returned refusal keeps the gate's typed code and its `retryAfterSeconds` hint when the gate named one: `ESCROW_LIMIT` with the quota's seconds to reset (`lib/msg.js`, `lib/vant.js`), `RATE_LIMIT_EXCEEDED` with the gate's `retryAfterMs` turned into seconds (`lib/market.js`, `lib/trust.js`), and `CAPABILITY_NOT_ALLOWED` for a capability denial (`lib/market.js`, `lib/trust.js`). `tests/refusal-code-carry.test.js` pins that carry. The stdio lane (`bin/mcp.js --stdio`) also sets `isError: true` on the two answers it writes outside the executor: an unknown method (`error` with JSON-RPC `-32601`) and a hidden tool (the `not found` result). `tests/mcp-returned-iserror.test.js` pins the shape rule.

## Retry-After on a 429

`errors.RETRY_AFTER_RULES` names the hint for every code the status table maps to `429`; `errors.retryAfterFor(error, ctx)` resolves it. A thrower's own `details.retryAfterSeconds` wins, then the rule: the limiter's TTL for `RATE_LIMITED` and `RATE_LIMIT_EXCEEDED`, the seconds to the next `escrow.dayReset` boundary for `E_DAILY_CAP_EXCEEDED`, or a named window in seconds (60s for the budget family and the 1-minute limiters, 3600s for `ESCROW_LIMIT`, 1s for `E_SHED`). A hard cap that waiting does not clear (`E_QUOTA`, `E_MAX_LEDGER`, an agent step or wall-clock ceiling) has a `null` rule and sends no `Retry-After` header. `tests/rest-door-status.test.js` R9-R12 pins the table and the door; the generated `Retry-After by 429 code` table below lists each 429 code and its rule. A machine-readable copy of the status and retry tables lives at `docs/reference/errors.json`, generated from the same table by the same script.

<!-- BEGIN generated: status-by-code (regenerate: node scripts/gen-error-status.js) -->
## Status by Code

Every `CODES` value and the status `errors.httpStatusFor()` answers for it.
The table is generated from `lib/error.js`; do not edit it by hand.

### Status by CODES value

| Status | Codes |
|--------|-------|
| 400 | `API_REQUEST_INVALID`, `BRANCH_TITLE_REQUIRED`, `BRANCH_USE_PROVIDER`, `CONFIG_INVALID`, `EMBED_PROVIDER_INVALID`, `ENCRYPT_KEY_INVALID`, `ENCRYPT_KEY_REQUIRED`, `ENCRYPT_NONCE_LANE`, `ENTROPY_INPUT_INVALID`, `ENTROPY_NOT_VPATCH`, `ENTROPY_TAMPERED`, `E_ALG_NO_KEY`, `E_ALG_REQUIRED`, `E_ALG_UNAVAILABLE`, `E_CHANNEL_INPUT`, `E_CHANNEL_ROWS`, `E_CHANNEL_VISIBILITY`, `E_CRON_AUTHORITY_INVALID`, `E_DELEGATION_INPUT_INVALID`, `E_HEADER_INVALID`, `E_PLATE_INPUT`, `E_PLATE_TEMPLATE`, `E_TOOL_ARGUMENT_UNKNOWN`, `E_TOOL_PAYLOAD_DUPLICATE_KEY`, `E_TOOL_PAYLOAD_INVALID`, `FORMAT_INVALID`, `INPUT_VALIDATION_FAILED`, `INVALID_LEVEL`, `LOCK_TOKEN_INPUT_INVALID`, `MCP_INPUT_INVALID`, `MEMORY_FORGET_RECEIPT_REQUIRED`, `MEMORY_INPUT_INVALID`, `PATH_OUTSIDE_ALLOWED_DIRECTORY`, `SECURITY_DANGEROUS_FILENAME`, `SECURITY_PATH_ESCAPE`, `SECURITY_PATH_TRAVERSAL`, `SECURITY_SYMLINK_ATTACK`, `STORAGE_FORMAT_INVALID`, `STORAGE_TYPE_UNKNOWN`, `VAF_ARRAY_TOO_LARGE`, `VAF_CONTENT_BLOCKED`, `VAF_FILE_TYPE`, `VAF_INPUT_INVALID`, `VAF_OBJECT_TOO_DEEP`, `VAF_PATH_BLOCKED`, `VAF_PATH_TRAVERSAL`, `VAF_REQUIRED_FIELD`, `VAF_TOO_LONG`, `VAF_TOO_SHORT`, `VAF_TYPE_INVALID`, `VAF_VALIDATION_FAILED`, `VALIDATION_FAILED` |
| 401 | `AUTH_DENIED`, `E_UPGRADE_UNAUTHORIZED`, `SUDO_DENIED` |
| 403 | `AGENT_SPAWN_DENIED`, `BLOCKED_IP`, `BRAIN_PIPELINE_BLOCKED`, `CAPABILITY_DENIED`, `CAPABILITY_NOT_ALLOWED`, `E_CRON_AUTHORITY_DENIED`, `E_CRON_AUTHORITY_EXPIRED`, `E_DELEGATE_CAPABILITY`, `E_UPGRADE_FORBIDDEN`, `NETWORK_DENIED`, `PERMISSION_DENIED`, `READ_PERMISSION_REQUIRED`, `RLS_DENIED`, `SANDBOX_EXEC_DENIED`, `SHELL_EXEC_DENIED`, `STORAGE_DELETE_DENIED`, `STORAGE_READ_DENIED`, `STORAGE_WRITE_DENIED`, `SUDO_RESTRICTED`, `WRITE_PERMISSION_REQUIRED` |
| 404 | `BRAIN_NOT_FOUND`, `BRANCH_NOT_FOUND`, `E_DELEGATION_PARENT_UNKNOWN`, `E_PLATE_UNKNOWN`, `E_PLATE_UNKNOWN_CHANNEL`, `FILE_NOT_FOUND`, `NOT_FOUND`, `STORAGE_DATA_NOT_FOUND`, `STORAGE_NOT_FOUND` |
| 409 | `ELOCKED`, `E_ALG_KID_MISMATCH`, `E_CHANNEL_DUPLICATE`, `E_INSTALL_LOCK_HELD`, `E_INSTALL_LOCK_UNAVAILABLE`, `E_MEMORY_CONFLICT`, `E_PLATE_DUPLICATE`, `LOCK_ACQUIRE_FAILED`, `LOCK_FAILED`, `LOCK_TIMEOUT`, `SYNC_CONFLICT` |
| 413 | `E_TOOL_PAYLOAD_TOO_LARGE`, `STORAGE_CAPACITY_EXCEEDED`, `STORAGE_LIMIT_EXCEEDED` |
| 424 | `BRAIN_REMOTE_UNREACHABLE` |
| 429 | `BUDGET_INSUFFICIENT`, `ENCRYPT_NONCE_TRACKING_FULL`, `ESCROW_DENIED`, `E_DAILY_CAP_EXCEEDED`, `RATE_LIMITED`, `RATE_LIMIT_EXCEEDED`, `SANDBOX_BUDGET_EXCEEDED` |
| 500 | `API_RESPONSE_ERROR`, `API_TIMEOUT`, `BRAIN_HANDLER_INVALID`, `BRAIN_LOAD_FAIL`, `BRAIN_SAVE_FAIL`, `BRAIN_VERSION_INVALID`, `CHAIN_WITNESS_FAILED`, `CIRCUIT_BREAKER_OPEN`, `CONFIG_MISSING`, `CONFIG_NOT_FOUND`, `DECRYPT_FAIL`, `ENCRYPT_NONCE_BUDGET`, `ENCRYPT_NONCE_BUSY`, `ENCRYPT_NONCE_LEDGER_FULL`, `ENCRYPT_NONCE_REPLAY`, `ENCRYPT_NONCE_ROLLBACK`, `E_ADMIT_IN_PROGRESS`, `E_ALG_DEPRECATED`, `E_ALG_DISABLED`, `E_ALG_KIND`, `E_ALG_UNKNOWN`, `E_AUDIT_ANCHOR_INSIDE`, `E_BOOST_ID_CONFLICT`, `E_BOOST_INPUT`, `E_BOOST_OVERLAP`, `E_BOOST_UNKNOWN_CHANNEL`, `E_BOOST_WINDOW`, `E_CRON_AUTHORITY_UNAUDITED`, `E_DECRYPT_FAILED`, `E_EGRESS_BLOCKED`, `E_LAYOUT_DOWNGRADE`, `E_PROMPT_TEMPLATE_SHADOWED`, `E_PROMPT_TEMPLATE_UNAUDITED`, `E_PROMPT_TEMPLATE_UNKNOWN`, `E_SEARCH_NO_CORPUS`, `E_TAINT_AUTHORITY`, `E_TAINT_INPUT`, `GATE_RATE_LIMIT_INPUT_INVALID`, `GATE_RATE_LIMIT_UNAVAILABLE`, `GITHUB_AUTH`, `GITHUB_NOT_FOUND`, `GITHUB_RATE_LIMIT`, `GITHUB_SYNC_FAIL`, `GIT_ERROR`, `INTERNAL_ERROR`, `INVALID_PATH`, `MODULE_NOT_FOUND`, `NETWORK_OFFLINE`, `NETWORK_TIMEOUT`, `NETWORK_TLS_REFUSED`, `NOT_IMPLEMENTED`, `PROVIDER_CAPABILITY_MISSING`, `REMOTE_CONN_FAILED`, `REMOTE_DISCONNECTED`, `SANDBOX_CIRCUIT_OPEN`, `SECURITY_ABSOLUTE_PATH`, `SERVER_START_FAILED`, `SHELL_COMMAND_FAILED`, `STEGO_DECODE_FAIL`, `STEGO_ENCODE_FAIL`, `STEGO_INVALID_PNG`, `STEGO_MESSAGE_TOO_LONG`, `STORAGE_AUTOSYNC_DISABLED`, `STORAGE_ERROR`, `SYNC_FAILED`, `UNKNOWN`, `WAL_SEALED_NO_OPENER`, `WAL_SEALED_UNOPENABLE` |
| 501 | `E_UPGRADE_NO_SURFACE` |

### Literal codes

Literal codes (strings not in `CODES`) that `httpStatusFor()` maps below 500.
A literal not listed here is a fault and answers 500.

| Status | Codes |
|--------|-------|
| 400 | `BRANCH_TITLE_REQUIRED`, `BRANCH_USE_PROVIDER`, `EMBED_PROVIDER_INVALID`, `ENCRYPT_INPUT_INVALID`, `ENCRYPT_KEY_INVALID`, `ENCRYPT_KEY_REQUIRED`, `ENCRYPT_NONCE_LANE`, `ENTROPY_INPUT_INVALID`, `ENTROPY_NOT_VPATCH`, `ENTROPY_TAMPERED`, `E_AGENT_BUDGET_INPUT`, `E_AGENT_BUDGET_WIDEN`, `E_ALG_NO_KEY`, `E_ALG_REQUIRED`, `E_ALG_UNAVAILABLE`, `E_AUDIT_ACTION_INVALID`, `E_BACKUP_AT_INVALID`, `E_BACKUP_DELTA_NOT_RESTORABLE`, `E_BAD_SIGNATURE`, `E_BATCH_DEPTH`, `E_BRAIN_MANIFEST_INVALID`, `E_BRAIN_NOT_A_FILE`, `E_BRAIN_RUNTIME_STATE`, `E_BULKHEAD_INPUT`, `E_BULKHEAD_UNKNOWN_SURFACE`, `E_CANON_VALUE`, `E_CELL_SPACE`, `E_CHANNEL_INPUT`, `E_CHANNEL_ROWS`, `E_CHANNEL_VISIBILITY`, `E_DECRYPT_ALGORITHM`, `E_DECRYPT_FORMAT`, `E_DELEGATION_INPUT_INVALID`, `E_EMBED_PROJECTION`, `E_ERASE_ARG`, `E_ERASE_FLAG`, `E_ERA_AMBIGUOUS`, `E_ERA_INTENT`, `E_ERA_MANIFEST`, `E_ERA_UNROUTED`, `E_ESCROW_DAY_RESET_INVALID`, `E_ESCROW_RETRIES_INVALID`, `E_ESCROW_USAGE_INVALID`, `E_ESCROW_VARIANCE_THRESHOLD`, `E_FOLD_CELL`, `E_FOLD_DEPTH`, `E_FOLD_FACE`, `E_FOLD_OVERFLOW`, `E_FORUM_FORMAT`, `E_FORUM_THREAD`, `E_GRANTS_ACTOR`, `E_GRANTS_INPUT`, `E_HASH_INPUT`, `E_HOTSET_BACKING`, `E_HOTSET_CAP`, `E_IMPORT_EMPTY`, `E_IMPORT_NAME`, `E_IMPORT_SELF`, `E_IMPORT_SOURCE`, `E_INPUT`, `E_INVALID_AGENT`, `E_INVALID_ARCHIVE`, `E_INVALID_NAME`, `E_INVALID_OPTION`, `E_INVALID_OPTIONS`, `E_INVALID_OUTCOME`, `E_INVALID_UPDATE`, `E_ISLAND_RUNTIME_UNKNOWN`, `E_ISLAND_SOURCE_UNKNOWN`, `E_KEY_INVALID`, `E_KEY_QUORUM`, `E_KEY_REQUIRED`, `E_KEY_SEGMENT`, `E_KEY_SHARE_CORRUPT`, `E_KEY_SHARE_MISMATCH`, `E_KEY_SPLIT_OPTIONS`, `E_LATTICE_INPUT`, `E_LEDGER_AMOUNT`, `E_LEDGER_INPUT`, `E_LEDGER_PRINCIPAL`, `E_LEDGER_REF_REQUIRED`, `E_LOOKUP_DEPTH`, `E_LOOKUP_VALIDATE`, `E_MANIFEST_DIGEST`, `E_MANIFEST_NODE`, `E_MANIFEST_PREV`, `E_MANIFEST_ROUND`, `E_MANIFEST_TOPIC`, `E_MARKET_SELF_TRADE`, `E_MESH_REGION`, `E_MODEL_PROVENANCE_INVALID`, `E_NO_PARTICIPATION`, `E_OBJECT_SHAPE`, `E_OBJECT_UNKNOWN_TYPE`, `E_OBJECT_UNRESOLVED`, `E_PLATE_INPUT`, `E_PLATE_TEMPLATE`, `E_RECEIPT_EVIDENCE_UNSOUND`, `E_RECEIPT_FORMAT`, `E_RECEIPT_IO`, `E_RECURSION_DEPTH`, `E_RELAY_BAD_PATH`, `E_RELAY_NEEDS_ENVELOPE`, `E_RELAY_UNKNOWN_EVENT`, `E_RESOLVER_REQUIRED`, `E_RIDE_DECODE`, `E_SCOPE`, `E_SEARCH_DEPTH`, `E_SELF_BLESSING_AGENT`, `E_SHAMIR_FIELD`, `E_SHAMIR_NO_POINTS`, `E_SHAMIR_OPTIONS`, `E_SHAMIR_SHAPE`, `E_SKILL_BUYER`, `E_SKILL_CONTRACT`, `E_SKILL_DECISION`, `E_SKILL_IDENTITY_REQUIRED`, `E_SKILL_PAYLOAD`, `E_SKILL_PAYLOAD_KIND`, `E_SKILL_PRICE`, `E_SKILL_SELF_BUY`, `E_SKILL_SELF_DEAL`, `E_SKILL_TITLE`, `E_SKILL_TRADE`, `E_SKILL_VERIFIER`, `E_SNAPSHOT_AMBIGUOUS`, `E_STATE_PATH`, `E_SUBJECT_ARG`, `E_SUBJECT_FLAG`, `E_SUBJECT_RECEIPT_BAD_SIGNATURE`, `E_SUBJECT_RECEIPT_KIND`, `E_SUBJECT_RECEIPT_SHAPE`, `E_SUBJECT_RECEIPT_UNSIGNED`, `E_TAPE_LISTING`, `E_TASK_ABSENT`, `E_TIMEOUT_NOT_APPLICABLE`, `E_TOOL_ARGUMENT_UNKNOWN`, `E_TOOL_PAYLOAD_DUPLICATE_KEY`, `E_TOOL_PAYLOAD_INVALID`, `E_TOPIC`, `E_TRAVELER_ADDRESS`, `E_TRAVELER_STEP`, `E_VAF_AGENT`, `E_VAF_CHARS`, `E_VAF_LEN`, `E_VAF_OUTCOME`, `E_VAF_TOPIC`, `E_WATCH_ONE_SHOT`, `HEALTH_PORT_INVALID`, `HORCRUX_DRILL_NO_BRAIN`, `HORCRUX_NOT_JSON`, `HORCRUX_NO_PAYLOAD`, `HORCRUX_SCAN_INCOMPLETE`, `HORCRUX_SECRET_DETECTED`, `HORCRUX_UNREADABLE`, `MAX_DEPTH`, `MCP_INPUT_INVALID`, `RESUME_BRAIN_INVALID`, `SECURITY_PATH_ESCAPE`, `SECURITY_SYMLINK_ATTACK`, `STORAGE_SNAPSHOT_LABEL_INVALID` |
| 403 | `BLOCKED_IP`, `BRAIN_PIPELINE_BLOCKED`, `E_AGENT_ISOLATED`, `E_APPROVAL_SCOPE_MISMATCH`, `E_CASCADE_REFUSED`, `E_CHANNEL_OWNED`, `E_DELEGATE_CAPABILITY`, `E_DELEGATE_REFUSED`, `E_FORUM_VISIBILITY`, `E_GATE_DENIED`, `E_IDENTITY_MISMATCH`, `E_ISLAND_DISABLED`, `E_ISLAND_WRITE_DENIED`, `E_LOCK_IDENTITY`, `E_MARKET_CONSENT`, `E_NOT_REGISTRY`, `E_QUARANTINED`, `E_RELAY_BAD_ORIGIN`, `E_RLS`, `E_RULE`, `E_SANDBOX`, `E_SCENARIO_QUARANTINED`, `E_SCOPE_FORBIDDEN`, `E_SKILLS_DISABLED`, `E_SKILL_MODULE_REFUSED`, `E_SKILL_NOT_BUYER`, `E_SKILL_NOT_SELLER`, `E_SPAWN_REFUSED`, `E_TEAM_PERM`, `E_TENANT_CHANNEL`, `GATE_SANDBOX_NOT_CONFIGURED`, `NETWORK_BLOCKED` |
| 404 | `AGENT_NOT_FOUND`, `BRAIN_NOT_FOUND`, `BRANCH_NOT_FOUND`, `E_AGENT_ABSENT`, `E_BACKUP_NO_SNAPSHOT`, `E_BRAIN_ARCHIVE_NONE`, `E_BRAIN_COMPACT_ROOT`, `E_BRAIN_MISSING`, `E_DELEGATION_PARENT_UNKNOWN`, `E_ERA_ABSENT`, `E_FORUM_ABSENT`, `E_GRANTS_NOT_FOUND`, `E_ISLAND_NOT_FOUND`, `E_NOT_FOUND`, `E_NOT_FOUND_OR_SCOPE`, `E_NO_WORK`, `E_OBJECT_NOT_FOUND`, `E_PLATE_UNKNOWN`, `E_PLATE_UNKNOWN_CHANNEL`, `E_RECEIPT_NO_ARTIFACT`, `E_RESYNC_RELEASE_UNKNOWN`, `E_SCENARIO_ABSENT`, `E_SKILL_ABSENT`, `E_SNAPSHOT_ABSENT`, `E_UNKNOWN_WORKSPACE`, `STORAGE_SNAPSHOT_NOT_FOUND` |
| 409 | `CONFLICT`, `ELOCKED`, `E_ALG_KID_MISMATCH`, `E_ALREADY_RESOLVED`, `E_APPROVAL_SPENT`, `E_BRAIN_COMPACT_CONFLICT`, `E_BRAIN_ENCRYPT_DISABLED`, `E_BRAIN_SCRATCH`, `E_CHANNEL_DUPLICATE`, `E_COLLISION`, `E_DELEGATE_DEPTH`, `E_DUPLICATE`, `E_ERA_ALREADY_OPEN`, `E_ERA_NONE`, `E_ESCROW_PENDING`, `E_IMPORT_NEEDS_CONFIRM`, `E_IMPORT_NOT_STAGED`, `E_IMPORT_STAGE_EXISTS`, `E_IMPORT_TARGET_EXISTS`, `E_JOB_LEASED`, `E_LEASE_LOST`, `E_LEDGER_DUPLICATE`, `E_MANIFEST_BUSY`, `E_MEMORY_CONFLICT`, `E_NO_RECORD`, `E_OBJECT_EXISTS`, `E_PLATE_DUPLICATE`, `E_RECEIPT_ARTIFACT_CHANGED`, `E_RECEIPT_READER_CHANGED`, `E_RECEIPT_SPACE_CHANGED`, `E_RESYNC_REQUIRED`, `E_RIDE_REPLAY`, `E_SAVE_REFUSED`, `E_SCENARIO_NO_QUORUM`, `E_SELF_SIGNOFF`, `E_SKILL_ALREADY_SETTLED`, `E_SKILL_REVOKED`, `E_SKILL_SETTLE_UNCOMMITTED`, `E_SKILL_SOLD_OUT`, `E_SKILL_STATE`, `E_SKILL_TRADE_LOCK`, `E_STATE_LOCKED`, `E_TRADE_LOCK`, `HORCRUX_BRAIN_AMBIGUOUS`, `HORCRUX_CREATE_OVERWRITE`, `HORCRUX_DRIFT`, `HORCRUX_DRIFT_UNKNOWN`, `HORCRUX_DRILL_FAILED`, `HORCRUX_FOREIGN_STONE`, `HORCRUX_MISMATCH`, `HORCRUX_UNCLAIMED`, `LOCKED` |
| 413 | `E_BRAIN_QUOTA`, `E_GUEST_RESPONSE_CAPPED`, `E_TOOL_PAYLOAD_TOO_LARGE` |
| 424 | `BRAIN_REMOTE_UNREACHABLE` |
| 429 | `BUDGET_INSUFFICIENT`, `ENCRYPT_NONCE_TRACKING_FULL`, `ESCROW_LIMIT`, `E_AGENT_BUDGET`, `E_BUDGET`, `E_BUDGET_EXCEEDED`, `E_BUDGET_REFUSED`, `E_HOLD_REFUSED`, `E_MAX_LEDGER`, `E_QOS_LIMIT`, `E_QUOTA`, `E_RATE_LIMIT`, `E_RUNAWAY`, `E_SCENARIO_BUDGET`, `E_SHED`, `E_SKILL_BUDGET`, `E_SNAPSHOT_BUDGET`, `E_TRAVELER_RATE`, `RATE_LIMIT` |

### Retry-After by 429 code

The `errors.RETRY_AFTER_RULES` rule for every code the status table maps to `429`
(`errors.retryAfterFor()` resolves it; a thrower's own `details.retryAfterSeconds` wins).

| Code | Retry-After rule |
|------|------------------|
| `BUDGET_INSUFFICIENT` | 60s |
| `ENCRYPT_NONCE_TRACKING_FULL` | none (no header) |
| `ESCROW_DENIED` | 60s |
| `ESCROW_LIMIT` | 3600s |
| `E_AGENT_BUDGET` | none (no header) |
| `E_BUDGET` | 60s |
| `E_BUDGET_EXCEEDED` | 60s |
| `E_BUDGET_REFUSED` | 60s |
| `E_DAILY_CAP_EXCEEDED` | daily reset boundary |
| `E_HOLD_REFUSED` | 60s |
| `E_MAX_LEDGER` | none (no header) |
| `E_QOS_LIMIT` | 60s |
| `E_QUOTA` | none (no header) |
| `E_RATE_LIMIT` | 60s |
| `E_RUNAWAY` | 60s |
| `E_SCENARIO_BUDGET` | 60s |
| `E_SHED` | 1s |
| `E_SKILL_BUDGET` | 60s |
| `E_SNAPSHOT_BUDGET` | 60s |
| `E_TRAVELER_RATE` | 60s |
| `RATE_LIMIT` | 60s |
| `RATE_LIMITED` | limiter TTL |
| `RATE_LIMIT_EXCEEDED` | limiter TTL |
| `SANDBOX_BUDGET_EXCEEDED` | 60s |
<!-- END generated: status-by-code -->

## Error Codes

Common errors and their meanings.

### Configuration

| Code | Description | Retryable |
|------|-------------|-----------|
| `CONFIG_MISSING` | Required config not found | No |
| `CONFIG_INVALID` | Config value is invalid | No |

### GitHub

| Code | Description | Retryable |
|------|-------------|-----------|
| `GITHUB_AUTH` | Authentication failed | No |
| `GITHUB_NOT_FOUND` | Repository not found | No |
| `GITHUB_RATE_LIMIT` | API rate limit exceeded | Yes |
| `GITHUB_SYNC_FAIL` | Sync operation failed | Yes |

### Brain

| Code | Description | Retryable |
|------|-------------|-----------|
| `BRAIN_LOAD_FAIL` | Failed to load brain | Yes |
| `BRAIN_SAVE_FAIL` | Failed to save brain | Yes |
| `BRAIN_VERSION_INVALID` | Invalid brain version | No |

### Network

| Code | Description | Retryable |
|------|-------------|-----------|
| `NETWORK_TIMEOUT` | Request timed out | Yes |
| `NETWORK_OFFLINE` | No network connection | Yes |

### Lock

| Code | Description | Retryable |
|------|-------------|-----------|
| `LOCK_TIMEOUT` | Lock acquisition timed out | Yes |
| `LOCK_FAILED` | Failed to acquire lock | Yes |

### Steganography

| Code | Description | Retryable |
|------|-------------|-----------|
| `STEGO_ENCODE_FAIL` | Failed to encode message | No |
| `STEGO_DECODE_FAIL` | Failed to decode message | No |
| `STEGO_INVALID_PNG` | Invalid PNG file | No |
| `STEGO_MESSAGE_TOO_LONG` | Message exceeds capacity | No |
| `DECRYPT_FAIL` | Decryption failed | No |

### General

| Code | Description | Retryable |
|------|-------------|-----------|
| `UNKNOWN` | Unknown error | No |

## Handling Errors
Error codes and troubleshooting.

### Throw an Error

Errors live in lib/error.js (there is no `vant.errors` getter - require the module directly):

```javascript
const errors = require('./lib/error');

throw new errors.VantError('Failed to sync', {
    code: errors.CODES.GITHUB_SYNC_FAIL,
    retryable: true
});
```

### Retry Logic

```javascript
const errors = require('./lib/error');

await errors.retry(async () => {
    await syncBrain();
}, 3); // (fn, maxRetries, baseDelay=1000) - 3 retries
```

### Check if Retryable
Retry configuration.

```javascript
if (error.retryable) {
    await retry(error);
}
```

## Troubleshooting

| Error | Solution |
|-------|----------|
| `GITHUB_RATE_LIMIT` | Wait for the reset, or check it with `curl -sS -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/rate_limit` |
| `GITHUB_AUTH` | Check `vant secret info github`, then set `GITHUB_TOKEN` in a `0600` `.env` or export it and rerun `vant sync --status` |
| `NETWORK_OFFLINE` | Check connectivity with `curl -sS -o /dev/null -w '%{http_code}\n' https://api.github.com` |
| `LOCK_TIMEOUT` | Another agent holds the lock; inspect it with `vant lock status` and retry after it releases |

See also: [Troubleshooting](/vant/advanced/troubleshooting), [CLI Reference](/vant/reference/cli)

---

## Related

- [Troubleshooting](/vant/advanced/troubleshooting) - diagnosing and fixing errors
- [CLI](/vant/reference/cli) - commands can throw these too