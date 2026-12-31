---
version: 0.8.6
permalink: /reference/errors
layout: default
title: Error Codes
description: Every Vant error code - the stable strings, what triggers them, and the next step in plain words.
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

The status still comes from the one table, `errors.httpStatusFor()`; a 4xx keeps its class (401, 403, 404, 409, 429, 400) and a 5xx answers `Internal error`. A coded error is classed by its CODE: the message text never overrides a code, and the word "Unauthorized" only picks 401 for an error that carries no code. To read the raw cause, grep the log for the correlation id - never the response body. The catalogue is total for `errors.CODES`: every code in this reference answers a sentence, and `tests/error-surface.test.js` fails when a new code has none. Some modules throw named codes outside `CODES`; they are listed under [Module Codes Outside CODES](#module-codes-outside-codes).

## Returned Refusals Keep Their 200

A tool handler can return a refusal instead of throwing one: `{ ok: false, code }`, `{ error, code }`, or an error row in a batch answer. A returned refusal keeps its 200. The door puts the refusal in the body. `tests/door-returned-status.test.js` pins this decision.

The 200 says "the door carried the call out". The body says what the tool decided. A returned refusal is a result, not a transport failure.

A 4xx would replace the body with a door error body (`{ code, message, correlationId }`). The caller would then lose the answer it asked for: the workId, the batch rows, the partial result. A 4xx that kept the payload would be a status the body does not match.

The shapes are not one shape. `{ ok: false }` is a refusal, but `{ query, results: [], error }` and `{ count: 0, sources: [], error }` are degraded successes, and a batch row's error is one row's verdict. The MCP schema gate answers `{ error: 'MCP_INPUT_INVALID' }`, where `error` IS the code, and a handler answers `{ ok: false, code }`. A door cannot tell these apart by field name, so it cannot pick a status without a per-tool contract.

The code is classed by `errors.httpStatusFor()`, so a client that wants a status can map it. A refusal the door RAISES is different: it answers the mapped status (400, 401, 403, 404, 409, 413, 429), and a 5xx answers `Internal error`.

The MCP door also sets `isError: true` on the result object when the returned result is a refusal, so a client that reads the MCP result shape sees the failure without parsing the message. The HTTP status stays 200. A degraded answer with data beside the error (`{ query, results: [], error }`) and a batch are not marked. A returned refusal keeps the gate's typed code and its `retryAfterSeconds` hint when the gate named one: `ESCROW_LIMIT` with the quota's seconds to reset (`lib/msg.js`, `lib/vant.js`), `RATE_LIMIT_EXCEEDED` with the gate's `retryAfterMs` turned into seconds (`lib/market.js`, `lib/trust.js`), and `CAPABILITY_NOT_ALLOWED` for a capability denial (`lib/market.js`, `lib/trust.js`). `tests/refusal-code-carry.test.js` pins that carry. The stdio lane (`bin/mcp.js --stdio`) also sets `isError: true` on JSON-RPC error responses (parse error `-32700`, unknown method `-32601`, and classified 4xx refusals `-32000`), on hidden-tool `not found` answers, and on `tools/call` results when the wrapped tool answer is a refusal. `tests/mcp-returned-iserror.test.js` and `tests/wave-v22-mcp-client.test.js` pin the shape rule.

## Retry-After on a 429

`errors.RETRY_AFTER_RULES` names the hint for every code the status table maps to `429`; `errors.retryAfterFor(error, ctx)` resolves it. A thrower's own `details.retryAfterSeconds` wins, then the rule: the limiter's TTL for `RATE_LIMITED` and `RATE_LIMIT_EXCEEDED`, the seconds to the next `escrow.dayReset` boundary for `E_DAILY_CAP_EXCEEDED`, or a named window in seconds (60s for the budget family and the 1-minute limiters, 3600s for `ESCROW_LIMIT`, 1s for `E_SHED`). A hard cap that waiting does not clear (`E_QUOTA`, `E_MAX_LEDGER`, an agent step or wall-clock ceiling) has a `null` rule and sends no `Retry-After` header. `tests/rest-door-status.test.js` R9-R12 pins the table and the door; the generated `Retry-After by 429 code` table below lists each 429 code and its rule. A machine-readable copy of the status and retry tables lives at `docs/reference/errors.json`, generated from the same table by the same script.

<!-- BEGIN generated: status-by-code (regenerate: node scripts/gen-error-status.js) -->
## Status by Code

Every `CODES` value and the status `errors.httpStatusFor()` answers for it.
The table is generated from `lib/error.js`; do not edit it by hand.

### Status by CODES value

| Status | Codes |
|--------|-------|
| 400 | `API_CALL_METHOD_UNSUPPORTED`, `API_REQUEST_INVALID`, `BRANCH_TITLE_REQUIRED`, `BRANCH_USE_PROVIDER`, `CONFIG_INVALID`, `EMBED_PROVIDER_INVALID`, `ENCRYPT_KEY_INVALID`, `ENCRYPT_KEY_REQUIRED`, `ENCRYPT_NONCE_LANE`, `ENTROPY_INPUT_INVALID`, `ENTROPY_NOT_VPATCH`, `ENTROPY_TAMPERED`, `E_ALG_NO_KEY`, `E_ALG_REQUIRED`, `E_ALG_UNAVAILABLE`, `E_CHANNEL_INPUT`, `E_CHANNEL_ROWS`, `E_CHANNEL_VISIBILITY`, `E_CRON_AUTHORITY_INVALID`, `E_DELEGATION_INPUT_INVALID`, `E_HEADER_INVALID`, `E_PLATE_INPUT`, `E_PLATE_TEMPLATE`, `E_TOOL_ARGUMENT_UNKNOWN`, `E_TOOL_PAYLOAD_DUPLICATE_KEY`, `E_TOOL_PAYLOAD_INVALID`, `FORMAT_INVALID`, `INPUT_VALIDATION_FAILED`, `INVALID_LEVEL`, `LOCK_TOKEN_INPUT_INVALID`, `MCP_INPUT_INVALID`, `MEMORY_FORGET_RECEIPT_REQUIRED`, `MEMORY_INPUT_INVALID`, `PATH_OUTSIDE_ALLOWED_DIRECTORY`, `SECURITY_DANGEROUS_FILENAME`, `SECURITY_PATH_ESCAPE`, `SECURITY_PATH_TRAVERSAL`, `SECURITY_SYMLINK_ATTACK`, `STORAGE_FORMAT_INVALID`, `STORAGE_TYPE_UNKNOWN`, `VAF_ARRAY_TOO_LARGE`, `VAF_CONTENT_BLOCKED`, `VAF_FILE_TYPE`, `VAF_INPUT_INVALID`, `VAF_OBJECT_TOO_DEEP`, `VAF_PATH_BLOCKED`, `VAF_PATH_TRAVERSAL`, `VAF_REQUIRED_FIELD`, `VAF_TOO_LONG`, `VAF_TOO_SHORT`, `VAF_TYPE_INVALID`, `VAF_VALIDATION_FAILED`, `VALIDATION_FAILED` |
| 401 | `AUTH_DENIED`, `E_UPGRADE_UNAUTHORIZED`, `SUDO_DENIED` |
| 403 | `AGENT_SPAWN_DENIED`, `BLOCKED_IP`, `BRAIN_PIPELINE_BLOCKED`, `CAPABILITY_DENIED`, `CAPABILITY_NOT_ALLOWED`, `E_CRON_AUTHORITY_DENIED`, `E_CRON_AUTHORITY_EXPIRED`, `E_DELEGATE_CAPABILITY`, `E_UPGRADE_FORBIDDEN`, `NETWORK_DENIED`, `PERMISSION_DENIED`, `READ_PERMISSION_REQUIRED`, `RLS_DENIED`, `SANDBOX_EXEC_DENIED`, `SHELL_EXEC_DENIED`, `STORAGE_DELETE_DENIED`, `STORAGE_READ_DENIED`, `STORAGE_WRITE_DENIED`, `SUDO_RESTRICTED`, `WRITE_PERMISSION_REQUIRED` |
| 404 | `BRAIN_NOT_FOUND`, `BRANCH_NOT_FOUND`, `E_DELEGATION_PARENT_UNKNOWN`, `E_PLATE_UNKNOWN`, `E_PLATE_UNKNOWN_CHANNEL`, `FILE_NOT_FOUND`, `NOT_FOUND`, `STORAGE_DATA_NOT_FOUND`, `STORAGE_NOT_FOUND` |
| 409 | `ELOCKED`, `E_ALG_KID_MISMATCH`, `E_CHANNEL_DUPLICATE`, `E_INSTALL_LOCK_HELD`, `E_INSTALL_LOCK_UNAVAILABLE`, `E_MEMORY_CONFLICT`, `E_PLATE_DUPLICATE`, `LOCK_ACQUIRE_FAILED`, `LOCK_FAILED`, `LOCK_TIMEOUT`, `PORT_IN_USE`, `SYNC_CONFLICT` |
| 413 | `E_TOOL_PAYLOAD_TOO_LARGE`, `LIMIT_EXCEEDED`, `STORAGE_CAPACITY_EXCEEDED`, `STORAGE_LIMIT_EXCEEDED` |
| 424 | `BRAIN_REMOTE_UNREACHABLE` |
| 429 | `BUDGET_INSUFFICIENT`, `ENCRYPT_NONCE_TRACKING_FULL`, `ESCROW_DENIED`, `E_DAILY_CAP_EXCEEDED`, `RATE_LIMITED`, `RATE_LIMIT_EXCEEDED`, `SANDBOX_BUDGET_EXCEEDED` |
| 500 | `API_RESPONSE_ERROR`, `API_TIMEOUT`, `BRAIN_HANDLER_INVALID`, `BRAIN_LOAD_FAIL`, `BRAIN_SAVE_FAIL`, `BRAIN_VERSION_INVALID`, `CHAIN_WITNESS_FAILED`, `CIRCUIT_BREAKER_OPEN`, `CONFIG_MISSING`, `CONFIG_NOT_FOUND`, `DECRYPT_FAIL`, `ENCRYPT_NONCE_BUDGET`, `ENCRYPT_NONCE_BUSY`, `ENCRYPT_NONCE_LEDGER_FULL`, `ENCRYPT_NONCE_REPLAY`, `ENCRYPT_NONCE_ROLLBACK`, `E_ADMIT_IN_PROGRESS`, `E_ALG_DEPRECATED`, `E_ALG_DISABLED`, `E_ALG_KIND`, `E_ALG_UNKNOWN`, `E_AUDIT_ANCHOR_INSIDE`, `E_BOOST_ID_CONFLICT`, `E_BOOST_INPUT`, `E_BOOST_OVERLAP`, `E_BOOST_UNKNOWN_CHANNEL`, `E_BOOST_WINDOW`, `E_CRON_AUTHORITY_UNAUDITED`, `E_DECRYPT_FAILED`, `E_EGRESS_BLOCKED`, `E_LAYOUT_DOWNGRADE`, `E_PROMPT_TEMPLATE_SHADOWED`, `E_PROMPT_TEMPLATE_UNAUDITED`, `E_PROMPT_TEMPLATE_UNKNOWN`, `E_SEARCH_NO_CORPUS`, `E_TAINT_AUTHORITY`, `E_TAINT_INPUT`, `GATE_RATE_LIMIT_INPUT_INVALID`, `GATE_RATE_LIMIT_UNAVAILABLE`, `GITHUB_AUTH`, `GITHUB_NOT_FOUND`, `GITHUB_RATE_LIMIT`, `GITHUB_SYNC_FAIL`, `GIT_ERROR`, `INTERNAL_ERROR`, `INVALID_PATH`, `MODULE_NOT_FOUND`, `NETWORK_OFFLINE`, `NETWORK_TIMEOUT`, `NETWORK_TLS_REFUSED`, `NOT_IMPLEMENTED`, `PROVIDER_CAPABILITY_MISSING`, `REMOTE_CONN_FAILED`, `REMOTE_DISCONNECTED`, `SANDBOX_CIRCUIT_OPEN`, `SECURITY_ABSOLUTE_PATH`, `SERVER_START_FAILED`, `SHELL_COMMAND_FAILED`, `STEGO_DECODE_FAIL`, `STEGO_ENCODE_FAIL`, `STEGO_INVALID_PNG`, `STEGO_MESSAGE_TOO_LONG`, `STORAGE_AUTOSYNC_DISABLED`, `STORAGE_ERROR`, `SYNC_FAILED`, `UNKNOWN`, `WAL_SEALED_NO_OPENER`, `WAL_SEALED_UNOPENABLE` |
| 501 | `E_UPGRADE_NO_SURFACE` |

### Literal codes

Literal codes (strings not in `CODES`) that `httpStatusFor()` maps below 500.
A literal not listed here is a fault and answers 500.

| Status | Codes |
|--------|-------|
| 400 | `BRANCH_TITLE_REQUIRED`, `BRANCH_USE_PROVIDER`, `EMBED_PROVIDER_INVALID`, `ENCRYPT_INPUT_INVALID`, `ENCRYPT_KEY_INVALID`, `ENCRYPT_KEY_REQUIRED`, `ENCRYPT_NONCE_LANE`, `ENTROPY_INPUT_INVALID`, `ENTROPY_NOT_VPATCH`, `ENTROPY_TAMPERED`, `E_AGENT_BUDGET_INPUT`, `E_AGENT_BUDGET_WIDEN`, `E_ALG_NO_KEY`, `E_ALG_REQUIRED`, `E_ALG_UNAVAILABLE`, `E_AUDIT_ACTION_INVALID`, `E_BACKUP_AT_INVALID`, `E_BACKUP_DELTA_NOT_RESTORABLE`, `E_BAD_SIGNATURE`, `E_BATCH_DEPTH`, `E_BRAIN_MANIFEST_INVALID`, `E_BRAIN_NOT_A_FILE`, `E_BRAIN_RUNTIME_STATE`, `E_BULKHEAD_INPUT`, `E_BULKHEAD_UNKNOWN_SURFACE`, `E_CANON_VALUE`, `E_CELL_SPACE`, `E_CHANNEL_INPUT`, `E_CHANNEL_ROWS`, `E_CHANNEL_VISIBILITY`, `E_DECRYPT_ALGORITHM`, `E_DECRYPT_FORMAT`, `E_DELEGATION_INPUT_INVALID`, `E_EMBED_PROJECTION`, `E_ERASE_ARG`, `E_ERASE_FLAG`, `E_ERASE_USAGE`, `E_ERA_AMBIGUOUS`, `E_ERA_INTENT`, `E_ERA_MANIFEST`, `E_ERA_UNROUTED`, `E_ESCROW_DAY_RESET_INVALID`, `E_ESCROW_RETRIES_INVALID`, `E_ESCROW_USAGE_INVALID`, `E_ESCROW_VARIANCE_THRESHOLD`, `E_FOLD_CELL`, `E_FOLD_DEPTH`, `E_FOLD_FACE`, `E_FOLD_OVERFLOW`, `E_FORUM_FORMAT`, `E_FORUM_THREAD`, `E_GRANTS_ACTOR`, `E_GRANTS_INPUT`, `E_HASH_INPUT`, `E_HOTSET_BACKING`, `E_HOTSET_CAP`, `E_IMPORT_EMPTY`, `E_IMPORT_NAME`, `E_IMPORT_SELF`, `E_IMPORT_SOURCE`, `E_INPUT`, `E_INVALID_AGENT`, `E_INVALID_ARCHIVE`, `E_INVALID_NAME`, `E_INVALID_OPTION`, `E_INVALID_OPTIONS`, `E_INVALID_OUTCOME`, `E_INVALID_UPDATE`, `E_ISLAND_RUNTIME_UNKNOWN`, `E_ISLAND_SOURCE_UNKNOWN`, `E_KEY_INVALID`, `E_KEY_QUORUM`, `E_KEY_REQUIRED`, `E_KEY_SEGMENT`, `E_KEY_SHARE_CORRUPT`, `E_KEY_SHARE_MISMATCH`, `E_KEY_SPLIT_OPTIONS`, `E_LATTICE_INPUT`, `E_LEDGER_AMOUNT`, `E_LEDGER_INPUT`, `E_LEDGER_PRINCIPAL`, `E_LEDGER_REF_REQUIRED`, `E_LOOKUP_DEPTH`, `E_LOOKUP_VALIDATE`, `E_MANIFEST_DIGEST`, `E_MANIFEST_NODE`, `E_MANIFEST_PREV`, `E_MANIFEST_ROUND`, `E_MANIFEST_TOPIC`, `E_MARKET_SELF_TRADE`, `E_MESH_REGION`, `E_MODEL_PROVENANCE_INVALID`, `E_NO_PARTICIPATION`, `E_OBJECT_SHAPE`, `E_OBJECT_UNKNOWN_TYPE`, `E_OBJECT_UNRESOLVED`, `E_PLATE_INPUT`, `E_PLATE_TEMPLATE`, `E_RECEIPT_EVIDENCE_UNSOUND`, `E_RECEIPT_FORMAT`, `E_RECEIPT_IO`, `E_RECURSION_DEPTH`, `E_RELAY_BAD_PATH`, `E_RELAY_NEEDS_ENVELOPE`, `E_RELAY_UNKNOWN_EVENT`, `E_RESOLVER_REQUIRED`, `E_RIDE_DECODE`, `E_SCOPE`, `E_SEARCH_DEPTH`, `E_SELF_BLESSING_AGENT`, `E_SHAMIR_FIELD`, `E_SHAMIR_NO_POINTS`, `E_SHAMIR_OPTIONS`, `E_SHAMIR_SHAPE`, `E_SKILL_BUYER`, `E_SKILL_CONTRACT`, `E_SKILL_DECISION`, `E_SKILL_IDENTITY_REQUIRED`, `E_SKILL_PAYLOAD`, `E_SKILL_PAYLOAD_KIND`, `E_SKILL_PRICE`, `E_SKILL_SELF_BUY`, `E_SKILL_SELF_DEAL`, `E_SKILL_TITLE`, `E_SKILL_TRADE`, `E_SKILL_VERIFIER`, `E_SNAPSHOT_AMBIGUOUS`, `E_STATE_PATH`, `E_SUBJECT_ARG`, `E_SUBJECT_FLAG`, `E_SUBJECT_RECEIPT_BAD_SIGNATURE`, `E_SUBJECT_RECEIPT_KIND`, `E_SUBJECT_RECEIPT_SHAPE`, `E_SUBJECT_RECEIPT_UNSIGNED`, `E_SUBJECT_USAGE`, `E_TAPE_LISTING`, `E_TASK_ABSENT`, `E_TIMEOUT_NOT_APPLICABLE`, `E_TOOL_ARGUMENT_UNKNOWN`, `E_TOOL_PAYLOAD_DUPLICATE_KEY`, `E_TOOL_PAYLOAD_INVALID`, `E_TOPIC`, `E_TRAVELER_ADDRESS`, `E_TRAVELER_STEP`, `E_VAF_AGENT`, `E_VAF_CHARS`, `E_VAF_LEN`, `E_VAF_OUTCOME`, `E_VAF_TOPIC`, `E_WATCH_ONE_SHOT`, `HEALTH_PORT_INVALID`, `HORCRUX_DRILL_NO_BRAIN`, `HORCRUX_NOT_JSON`, `HORCRUX_NO_PAYLOAD`, `HORCRUX_SCAN_INCOMPLETE`, `HORCRUX_SECRET_DETECTED`, `HORCRUX_UNREADABLE`, `MAX_DEPTH`, `MCP_INPUT_INVALID`, `RESUME_BRAIN_INVALID`, `SECURITY_PATH_ESCAPE`, `SECURITY_SYMLINK_ATTACK`, `STORAGE_SNAPSHOT_LABEL_INVALID` |
| 401 | `E_CONFLICTING_CREDENTIALS`, `E_NO_CREDENTIAL`, `E_WRONG_CREDENTIAL_HEADER` |
| 403 | `BLOCKED_IP`, `BRAIN_PIPELINE_BLOCKED`, `E_AGENT_ISOLATED`, `E_APPROVAL_SCOPE_MISMATCH`, `E_CASCADE_REFUSED`, `E_CHANNEL_OWNED`, `E_DELEGATE_CAPABILITY`, `E_DELEGATE_REFUSED`, `E_FORUM_VISIBILITY`, `E_GATE_DENIED`, `E_GUEST_SCOPE`, `E_IDENTITY_MISMATCH`, `E_ISLAND_DISABLED`, `E_ISLAND_WRITE_DENIED`, `E_LOCK_IDENTITY`, `E_MARKET_CONSENT`, `E_NOT_REGISTRY`, `E_QUARANTINED`, `E_RELAY_BAD_ORIGIN`, `E_RLS`, `E_RULE`, `E_SANDBOX`, `E_SCENARIO_QUARANTINED`, `E_SCOPE_FORBIDDEN`, `E_SKILLS_DISABLED`, `E_SKILL_MODULE_REFUSED`, `E_SKILL_NOT_BUYER`, `E_SKILL_NOT_SELLER`, `E_SPAWN_REFUSED`, `E_TEAM_PERM`, `E_TENANT_CHANNEL`, `E_TRAVELER_SCOPE`, `GATE_SANDBOX_NOT_CONFIGURED`, `NETWORK_BLOCKED` |
| 404 | `AGENT_NOT_FOUND`, `BRAIN_NOT_FOUND`, `BRANCH_NOT_FOUND`, `E_AGENT_ABSENT`, `E_BACKUP_NO_SNAPSHOT`, `E_BRAIN_ARCHIVE_NONE`, `E_BRAIN_COMPACT_ROOT`, `E_BRAIN_MISSING`, `E_DELEGATION_PARENT_UNKNOWN`, `E_ERA_ABSENT`, `E_FORUM_ABSENT`, `E_GRANTS_NOT_FOUND`, `E_ISLAND_NOT_FOUND`, `E_NOT_FOUND`, `E_NOT_FOUND_OR_SCOPE`, `E_NO_WORK`, `E_OBJECT_NOT_FOUND`, `E_PLATE_UNKNOWN`, `E_PLATE_UNKNOWN_CHANNEL`, `E_RECEIPT_NO_ARTIFACT`, `E_RESYNC_RELEASE_UNKNOWN`, `E_SCENARIO_ABSENT`, `E_SKILL_ABSENT`, `E_SNAPSHOT_ABSENT`, `E_UNKNOWN_WORKSPACE`, `STORAGE_SNAPSHOT_NOT_FOUND` |
| 405 | `E_METHOD_NOT_ALLOWED` |
| 409 | `CONFLICT`, `ELOCKED`, `E_ALG_KID_MISMATCH`, `E_ALREADY_RESOLVED`, `E_APPROVAL_SPENT`, `E_BRAIN_COMPACT_CONFLICT`, `E_BRAIN_ENCRYPT_DISABLED`, `E_BRAIN_SCRATCH`, `E_CHANNEL_DUPLICATE`, `E_COLLISION`, `E_DELEGATE_DEPTH`, `E_DUPLICATE`, `E_ERA_ALREADY_OPEN`, `E_ERA_NONE`, `E_ESCROW_PENDING`, `E_IMPORT_NEEDS_CONFIRM`, `E_IMPORT_NOT_STAGED`, `E_IMPORT_STAGE_EXISTS`, `E_IMPORT_TARGET_EXISTS`, `E_JOB_LEASED`, `E_LEASE_LOST`, `E_LEDGER_DUPLICATE`, `E_MANIFEST_BUSY`, `E_MEMORY_CONFLICT`, `E_NO_RECORD`, `E_OBJECT_EXISTS`, `E_PLATE_DUPLICATE`, `E_RECEIPT_ARTIFACT_CHANGED`, `E_RECEIPT_READER_CHANGED`, `E_RECEIPT_SPACE_CHANGED`, `E_RESYNC_REQUIRED`, `E_RIDE_REPLAY`, `E_SAVE_REFUSED`, `E_SCENARIO_NO_QUORUM`, `E_SELF_SIGNOFF`, `E_SKILL_ALREADY_SETTLED`, `E_SKILL_REVOKED`, `E_SKILL_SETTLE_UNCOMMITTED`, `E_SKILL_SOLD_OUT`, `E_SKILL_STATE`, `E_SKILL_TRADE_LOCK`, `E_STATE_LOCKED`, `E_TRADE_LOCK`, `HORCRUX_BRAIN_AMBIGUOUS`, `HORCRUX_CREATE_OVERWRITE`, `HORCRUX_DRIFT`, `HORCRUX_DRIFT_UNKNOWN`, `HORCRUX_DRILL_FAILED`, `HORCRUX_FOREIGN_STONE`, `HORCRUX_MISMATCH`, `HORCRUX_UNCLAIMED`, `LOCKED` |
| 413 | `E_BRAIN_QUOTA`, `E_GATHER_FILE_TOO_LARGE`, `E_GUEST_RESPONSE_CAPPED`, `E_TOOL_PAYLOAD_TOO_LARGE` |
| 424 | `BRAIN_REMOTE_UNREACHABLE` |
| 429 | `BUDGET_INSUFFICIENT`, `ENCRYPT_NONCE_TRACKING_FULL`, `ESCROW_LIMIT`, `E_AGENT_BUDGET`, `E_BUDGET`, `E_BUDGET_EXCEEDED`, `E_BUDGET_REFUSED`, `E_HOLD_REFUSED`, `E_MAX_LEDGER`, `E_QOS_LIMIT`, `E_QUOTA`, `E_RATE_LIMIT`, `E_RUNAWAY`, `E_SCENARIO_BUDGET`, `E_SHED`, `E_SKILL_BUDGET`, `E_SNAPSHOT_BUDGET`, `E_TRAVELER_RATE`, `RATE_LIMIT` |
| 431 | `E_REST_HEADERS_TOO_LARGE` |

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

## Module Codes Outside CODES

Some modules throw named codes that are not in `errors.CODES`. `errors.httpStatusFor()` maps an unknown code to `500`, so these codes do not appear in the generated status tables above. Each code still names its cause:

| Code | Source | Meaning |
|------|--------|---------|
| `E_BUNDLE` | `lib/export-bundle.js` | Bundle assembly or verification failed with an untyped error |
| `E_BUNDLE_OUT` | `lib/export-bundle.js` | `--out` is missing, absolute, outside the working tree, escapes through a symlink, or is a non-empty directory that does not hold a bundle |
| `E_BUNDLE_ABSENT` | `lib/export-bundle.js` | `bundle.json` is missing or is not a Vant bundle, or `content-manifest.json` is missing |
| `E_BUNDLE_DENIED` | `lib/export-bundle.js` | `bundle.json` or `content-manifest.json` exists but cannot be read (permission denied) |
| `E_BUNDLE_TAMPERED` | `lib/export-bundle.js` | A content entry differs, the content-manifest digest drifted, or `bundle.json` names a different chain |
| `E_BUNDLE_PASSWORD` | `lib/export-bundle.js` | The bundle asks for an encrypted brain snapshot but no horcrux password was supplied |
| `E_BUNDLE_HORCRUX` | `lib/export-bundle.js` | The horcrux embed step failed while assembling the bundle |
| `E_HORCRUX_SHARD_CORRUPT` | `lib/horcrux-census.js` | A shard hash does not match (`strict` throws; otherwise census lists the shard in `corrupt[]`) |
| `E_HORCRUX_SHARD_QUORUM` | `lib/horcrux-census.js` | Fewer valid shards than the threshold |
| `E_HORCRUX_SHARD_PAYLOAD` | `lib/horcrux-census.js` | Rebuilt bytes do not match the payload hash |
| `E_HORCRUX_SHARD_NO_VALID` | `lib/horcrux-census.js` | No valid shard carries the payload |
| `E_HORCRUX_SHARD_SET_AMBIGUOUS` | `lib/horcrux-census.js` | Shards from more than one set are present |
| `E_HORCRUX_SHARD_NOT_FOUND` | `lib/horcrux-census.js` | The shard directory cannot be read or does not exist |
| `E_HORCRUX_SHARD_DIR_NOT_EMPTY` | `lib/horcrux-census.js` | The shard directory already holds shard files (pass `overwrite: true` to replace) |
| `E_HORCRUX_SHARD_SHAPE` | `lib/horcrux-census.js` | Invalid total or threshold, empty payload, or shards that disagree on payload length |

## Error Codes

Every `CODES` error in plain words: what went wrong and what to do next. The generated [Status by Code](#status-by-code) tables list every code and its status class. Run `vant error list` to see the codes the CLI knows, or `vant error explain <code>` for one of them; the raw log line with the same `correlationId` carries the detail. Retry only temporary errors such as timeouts, rate limits and lock waits: a validation or permission error repeats the same refusal until the input or grant changes.

Module-specific literal codes (for example `E_BACKUP_AT_INVALID` or `HORCRUX_MISMATCH`) appear in the generated Literal codes table by status class. A 4xx literal means fix the input or state named in the message. A 5xx literal means run `vant health` and keep the message.

### Configuration and requests

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `CONFIG_MISSING` | A required setting or provider configuration is missing. | Run `vant init` to write defaults, or set the value with `vant config set <key> <value>` or an environment variable. |
| `CONFIG_INVALID` | A setting has a value the runtime cannot parse or accept. | Fix the value named in the error, then run `vant doctor`. |
| `CONFIG_NOT_FOUND` | The config file or a named entry does not exist. | Run `vant init` on a fresh install, or check the name with `vant config list`. |
| `FORMAT_INVALID` | The input is not in a format the command or tool accepts. | Check `vant help <verb>` for valid values and resend the input in the declared format. |
| `INVALID_LEVEL` | A trust level is not one of the accepted values. | Use `high`, `medium`, `low` or `none`; run `vant succession trust <level>`. |
| `INVALID_PATH` | A path is empty, malformed or outside the allowed rules. | Pass a relative path inside the workspace; do not use `..` or absolute paths. |
| `API_REQUEST_INVALID` | The request is missing a field or has a bad shape. | Compare the request with the command or tool schema and send only declared fields. |
| `INPUT_VALIDATION_FAILED` | Input reached a validation check and was refused. | Fix the field named in the error and retry. |
| `VALIDATION_FAILED` | A schema or value check failed. | Fix the value named in the error, then rerun the command or request. |
| `VAF_INPUT_INVALID` | Input failed the VAF validation wall. | Fix the field named in the error; run `vant vaf check <value>` to test the value on its own. |
| `VAF_VALIDATION_FAILED` | A VAF rule refused the value. | Fix the value or type named in the error and retry. |
| `VAF_CONTENT_BLOCKED` | A content rule blocked the text. | Remove the blocked content; `vant vaf check <value>` shows which rule fired. |
| `VAF_REQUIRED_FIELD` | A required field is missing. | Add the field named in the error and send the request again. |
| `VAF_TYPE_INVALID` | A field has the wrong type. | Send the field as a string, number, list or object as its schema declares. |
| `VAF_TOO_SHORT`, `VAF_TOO_LONG` | A value is shorter or longer than the limit. | Shorten or extend the named value to fit the documented bound, then retry. |
| `VAF_ARRAY_TOO_LARGE` | A list has more items than the limit. | Split the list into smaller batches and retry. |
| `VAF_OBJECT_TOO_DEEP` | The request object is nested deeper than the limit. | Flatten the object or send fewer nested levels. |
| `VAF_FILE_TYPE` | A file has a type the policy does not accept. | Use a supported file type, then retry. |
| `VAF_PATH_BLOCKED`, `VAF_PATH_TRAVERSAL`, `SECURITY_PATH_TRAVERSAL`, `SECURITY_PATH_ESCAPE`, `SECURITY_ABSOLUTE_PATH`, `SECURITY_SYMLINK_ATTACK`, `PATH_OUTSIDE_ALLOWED_DIRECTORY` | A path is blocked because it is absolute, uses traversal, goes through a symbolic link or leaves the allowed directory. | Use a relative path inside the allowed workspace and avoid `..`. |
| `SECURITY_DANGEROUS_FILENAME` | A filename contains characters or a shape the runtime refuses. | Rename it to a plain filename with letters, numbers, dots and hyphens. |
| `E_HEADER_INVALID` | An HTTP header name or value carries invalid characters. | Fix the header name or value and resend the request. |
| `E_TOOL_PAYLOAD_TOO_LARGE` | The tool request body is larger than the cap. | Send a smaller body or split the work into smaller calls. |
| `E_TOOL_PAYLOAD_DUPLICATE_KEY`, `E_TOOL_PAYLOAD_INVALID` | The JSON body has a duplicate key or is not valid JSON. | Send valid JSON with each key written once. |
| `E_TOOL_ARGUMENT_UNKNOWN` | The tool call includes an argument the tool does not declare. | Remove the argument names shown in the error and retry. |
| `MCP_INPUT_INVALID` | A tool input does not match the tool's declared schema. | Read the tool schema, fix the missing or bad params, and call it again. |
| `EMBED_PROVIDER_INVALID` | The embed provider setting is not valid. | Check the provider name and keys with `vant config list`, fix the value, then retry. |

### Channels, plates and boosts

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `E_CHANNEL_INPUT`, `E_CHANNEL_ROWS` | A channel registration has a bad field or row list. | Fix the named field or row, then retry. |
| `E_CHANNEL_DUPLICATE` | A channel with this name already exists. | Use another name or update the existing channel, then retry. |
| `E_CHANNEL_VISIBILITY` | The channel visibility value is not allowed. | Use a documented visibility value, then retry. |
| `E_PLATE_INPUT`, `E_PLATE_TEMPLATE` | A plate registration has a bad field or template. | Fix the named field or template, then retry. |
| `E_PLATE_DUPLICATE` | A plate with this name already exists. | Use another name or update the existing plate, then retry. |
| `E_PLATE_UNKNOWN`, `E_PLATE_UNKNOWN_CHANNEL` | The named plate or channel does not exist. | Check the name; register the channel or use an existing one, then retry. |
| `E_BOOST_INPUT`, `E_BOOST_WINDOW` | A boost request has a bad field or window. | Fix the named field or the start and end values, then retry. |
| `E_BOOST_ID_CONFLICT` | A boost with this id already exists. | Use a new id, then retry. |
| `E_BOOST_UNKNOWN_CHANNEL` | The boost names a channel that does not exist. | Use an existing channel, then retry. |
| `E_BOOST_OVERLAP` | The boost overlaps another boost on the same channel. | Adjust the window, then retry. |

### GitHub and sync

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `GITHUB_AUTH` | GitHub refused the token or the token is missing. | Run `vant secret info github`, then set `GITHUB_TOKEN` in a `0600` `.env` or export it and rerun `vant sync --status`. |
| `GITHUB_NOT_FOUND` | The repository was not found or the token cannot see it. | Check `GITHUB_REPO` in `config.ini` and give the token `repo` scope, then rerun `vant sync --status`. |
| `GITHUB_RATE_LIMIT` | GitHub's API rate limit is reached. | Wait for the reset (usually one hour) or reduce sync frequency, then retry `vant sync`. |
| `GITHUB_SYNC_FAIL` | A sync operation failed part way. | Run `vant sync --status`, fix the auth, network or conflict error it names, then retry `vant sync`. |
| `SYNC_CONFLICT` | Local and remote history conflict, or the remote moved ahead. | Inspect `vant sync --status`; merge or rebase by hand, then run `vant sync --push` or `vant sync --pull`. |
| `SYNC_FAILED` | The sync step failed before it finished. | Read the error above it, fix the cause, and retry `vant sync`. |
| `GIT_ERROR` | Git returned an error for the repository or remote. | Run the failing git command from the log, or `vant sync --status` for the repo state, then fix the repo or remote and retry. |
| `BRANCH_USE_PROVIDER` | This branch operation belongs to the provider branch workflow. | Use `vant branch` for brain branches or `vant git-branch` for repo branches; `vant help branch` lists the verbs. |
| `BRANCH_NOT_FOUND` | The named branch does not exist. | List branches with `vant git-branch list` or `vant branch status`, then use an existing name. |
| `BRANCH_TITLE_REQUIRED` | The branch command needs a title. | Pass the required title argument and rerun the command. |
| `E_ADMIT_IN_PROGRESS` | An admission is already in progress for this member. | Wait for it to finish, then retry. |
| `PROVIDER_CAPABILITY_MISSING` | A failover provider lacks a safety capability the primary held. | Choose a provider with the same capability, or ask the operator. |

### Brain, memory and storage

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `BRAIN_NOT_FOUND` | The active brain directory or named brain does not exist. | Run `vant brain current` and `vant brain list`; create the install with `vant init` or select an existing brain. |
| `BRAIN_LOAD_FAIL` | Brain files could not be read or loaded. | Run `vant health` and `vant validate --check`; fix the file or permission error they name. |
| `BRAIN_SAVE_FAIL` | A brain write failed before it landed. | Check free disk space and write permission on `models/`, run `vant health`, then retry the write. |
| `BRAIN_VERSION_INVALID` | The brain layout or version marker is not valid. | Run `vant validate --check` and `vant migrate --status`; apply or repair the layout before retrying. |
| `BRAIN_PIPELINE_BLOCKED` | A pipeline stage refused the brain read or write. | Run `vant doctor` to see the failing posture row, fix that stage, then retry. |
| `BRAIN_REMOTE_UNREACHABLE` | A configured remote brain did not answer. | Check the remote URL and network, then retry; local brain files are still readable. |
| `BRAIN_HANDLER_INVALID` | A brain handler returned an unexpected result. | Run `vant health`; if it repeats, keep the log line and `correlationId` for the report. |
| `MEMORY_INPUT_INVALID` | A memory key or value failed input checks. | Fix the key or content named in the error; `vant memory --help` lists the accepted forms. |
| `MEMORY_FORGET_RECEIPT_REQUIRED` | A forget request is missing its required receipt. | Pass the receipt argument the command requires, then retry the forget. |
| `E_MEMORY_CONFLICT` | The memory row changed since the revision in the write attempt. | Run `vant memory resolve <key> --keep <current or attempted or merged>` with the chosen value, or `vant memory recover --all --json` for interrupted writes. |
| `E_SEARCH_NO_CORPUS` | The search index has no readable corpus. | Add files to the brain and retry; `vant search --stats` shows the index state. |
| `STORAGE_NOT_FOUND`, `STORAGE_DATA_NOT_FOUND`, `FILE_NOT_FOUND`, `NOT_FOUND` | The requested record or file is not there. | Check the name and path, or list records with `vant brain list` or `vant storage snapshots`. |
| `STORAGE_FORMAT_INVALID` | Stored data is corrupt or not in the expected format. | List snapshots with `vant storage snapshots` or backups with `vant backup list`, restore one with `vant storage restore <id>` or `vant backup restore <file>`, then run `vant validate --check`. |
| `STORAGE_CAPACITY_EXCEEDED`, `STORAGE_LIMIT_EXCEEDED` | The request or stored data is over the size limit. | Send less data; list prunable files with `vant prune --list` before freeing space. |
| `STORAGE_TYPE_UNKNOWN` | The named storage type is not one the runtime knows. | Use a supported storage type; check the command or tool schema for valid names. |
| `STORAGE_AUTOSYNC_DISABLED` | Automatic sync is off for this store. | Run `vant sync` by hand, or enable autosync with `vant config set storage.autoSync true` and retry. |
| `STORAGE_ERROR` | A storage read or write failed. | Run `vant health`, check disk space and permissions on `models/`, then retry. |
| `STORAGE_READ_DENIED`, `STORAGE_WRITE_DENIED`, `STORAGE_DELETE_DENIED`, `READ_PERMISSION_REQUIRED`, `WRITE_PERMISSION_REQUIRED` | The current caller or process lacks permission for this record or file. | Fix the file permission or use a caller with the needed capability, then retry. |
| `E_INSTALL_LOCK_HELD` | Another process holds the lock for this install. | Wait for that process to finish, then retry; check `vant lock install`. |
| `E_INSTALL_LOCK_UNAVAILABLE` | The install lock could not be created. | Check write permission on `models/` and retry once no other process is starting. |
| `ENCRYPT_KEY_REQUIRED` | At-rest encryption is required but the key is missing. | Set `VANT_STORAGE_KEY` in `.env` or the environment, or restore the original key, then retry. |
| `ENCRYPT_KEY_INVALID` | A key is missing, malformed or wrong for this strict policy. | Check the key variable named in the error; for a legacy audit head run `vant init --reanchor-audit-head --json`. |
| `DECRYPT_FAIL`, `E_DECRYPT_FAILED` | Decryption failed because the key or password is wrong, or the bytes are damaged. | Recheck the key or password; restore the unmodified file from backup before retrying. |
| `WAL_SEALED_NO_OPENER`, `WAL_SEALED_UNOPENABLE` | A sealed write-ahead log cannot be opened. | Check the storage key and run `vant health`; restore from backup if the key is lost. |
| `E_ALG_UNKNOWN`, `E_ALG_UNAVAILABLE`, `E_ALG_REQUIRED`, `E_ALG_KID_MISMATCH`, `E_ALG_NO_KEY`, `E_ALG_DEPRECATED`, `E_ALG_DISABLED`, `E_ALG_KIND` | A signature or record algorithm is missing, unknown, disabled, deprecated or does not match its key. | Check the pinned key or `kid`, run `vant doctor --security`, and re-sign or enroll the right key. |

### Encryption, entropy and keys

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `ENCRYPT_NONCE_BUDGET` | The GCM nonce budget for a pinned salt is spent. | Rotate to a new salt, then retry. |
| `ENCRYPT_NONCE_ROLLBACK`, `ENCRYPT_NONCE_REPLAY` | The nonce ledger detected a sequence rollback or a replayed nonce. | Restore the ledger from backup, check the writer, then retry with a fresh nonce. |
| `ENCRYPT_NONCE_BUSY` | The nonce ledger is busy with another writer. | Wait for it to finish, then retry. |
| `ENCRYPT_NONCE_LANE` | The nonce lane is not valid or not ordered. | Use a supported ordered lane, then retry. |
| `ENCRYPT_NONCE_LEDGER_FULL`, `ENCRYPT_NONCE_TRACKING_FULL` | The nonce ledger row limit or the process key-tracking cap is reached. | Rotate the key, compact the ledger, or restart the process with fewer keys. |
| `ENTROPY_INPUT_INVALID` | The entropy input is not valid. | Fix the input, then retry. |
| `ENTROPY_NOT_VPATCH` | The input is not a vpatch record. | Use a vpatch record, then retry. |
| `ENTROPY_TAMPERED` | The vpatch bytes do not match their digest. | Restore the original patch or create it again, then retry. |

### Auth, permissions and locks

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `AUTH_DENIED` | Authentication is missing or the presented token failed. | Set `VANT_AUTH_KEY` or a valid token, check `vant config list env`, then retry. |
| `PERMISSION_DENIED` | The caller is not allowed to run this operation. | Run the operation as the operator or ask for the capability; `vant doctor --security` shows the posture. |
| `CAPABILITY_DENIED`, `CAPABILITY_NOT_ALLOWED` | A sandbox capability required by this operation is not granted. | Ask the operator to grant the capability, or use a tool the current policy allows. |
| `SUDO_DENIED`, `SANDBOX_EXEC_DENIED` | This operation needs a sudo grant. | Obtain or request the sudo grant, then rerun the operation. |
| `SUDO_RESTRICTED` | The operation stays restricted even with sudo. | Use another operation or ask the operator; do not retry the same call. |
| `SHELL_EXEC_DENIED` | Shell execution is not allowed for this caller or command. | Run the command through an allowed tool, or narrow it to an allowlisted command. |
| `AGENT_SPAWN_DENIED` | The caller cannot spawn an agent under the current roster or budget rules. | Check the roster and spawn budget, or ask the operator to raise the limit. |
| `RLS_DENIED` | The record is outside the caller's scope or tenant. | Use a record in the caller's scope, or ask the operator for a scope grant. |
| `NETWORK_DENIED`, `E_EGRESS_BLOCKED` | The destination or request is blocked by the network policy, or it carries a credential to a blocked host. | Use an allowed host, or remove the credential or ask the operator to update the egress policy. |
| `BLOCKED_IP` | Too many failed authentication attempts came from this address. | Wait for the block window to end, or ask the operator to run `vant vaf unblock <ip>`. |
| `LOCK_TIMEOUT`, `LOCK_FAILED`, `LOCK_ACQUIRE_FAILED`, `ELOCKED` | Another process or agent holds the lock, or the lock could not be acquired. | Run `vant lock status`; wait for the holder to release the lock, then retry. |
| `LOCK_TOKEN_INPUT_INVALID` | A lock token is empty or has the wrong shape. | Pass the token returned by the lock command, or acquire a fresh lock and use that token. |

### Authority, templates and integrity

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `E_UPGRADE_UNAUTHORIZED`, `E_UPGRADE_FORBIDDEN` | An upgrade request failed authentication or permission. | Send a valid `x-api-key`, or use a caller with the upgrade grant, then retry. |
| `E_UPGRADE_NO_SURFACE` | The door does not support a protocol upgrade. | Use `GET /mcp/events` on the MCP door for live events; do not retry the upgrade. |
| `E_PROMPT_TEMPLATE_SHADOWED` | A brain-local prompt template shadows a shipped template. | Remove the local copy, or approve it with `require('./lib/prompt-template').allowLocal(id, { by: '<operator>' })`. |
| `E_PROMPT_TEMPLATE_UNKNOWN` | The named prompt template does not exist. | Check the template name, then retry. |
| `E_PROMPT_TEMPLATE_UNAUDITED` | A prompt template approval could not be audited, so it did not apply. | Fix the audit ledger or its permission, then retry. |
| `E_TAINT_AUTHORITY`, `E_TAINT_INPUT` | A tainted value was used to authorize an action or where untainted input is required. | Use trusted input or the approved taint path, then retry. |
| `E_DELEGATE_CAPABILITY` | The delegated task asks for more capability than the parent holds. | Narrow the request, then retry. |
| `E_DELEGATION_INPUT_INVALID` | The delegation request has a bad field. | Fix the named field, then retry. |
| `E_DELEGATION_PARENT_UNKNOWN` | The parent delegation was not found. | Check the parent id or start a new delegation, then retry. |
| `E_CRON_AUTHORITY_DENIED` | The current caller cannot run this scheduled grant. | Check the scheduled grant, then retry. |
| `E_CRON_AUTHORITY_EXPIRED` | The scheduled grant has expired. | Recreate the job with a fresh grant, then retry. |
| `E_CRON_AUTHORITY_INVALID` | The scheduled grant is not valid. | Check the grant fields, then retry. |
| `E_CRON_AUTHORITY_UNAUDITED` | A scheduled job grant could not be audited, so the job did not run. | Fix the audit ledger, then retry. |
| `E_LAYOUT_DOWNGRADE` | The tree was written by a newer Vant layout. | Upgrade Vant to the newer version, then retry; this binary touched nothing. |
| `E_AUDIT_ANCHOR_INSIDE` | The audit anchor directory is inside the guarded brain. | Set `VANT_AUDIT_ANCHOR_DIR` outside the brain, then retry. |
| `CHAIN_WITNESS_FAILED` | A tool call skipped the security chain. | Run `vant health`, report the incident, and do not retry the call. |

### Network and services

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `NETWORK_TIMEOUT` | A network request did not answer in time. | Check the connection and retry; raise `VANT_HTTP_TIMEOUT_MS` if the service is slow but reachable. |
| `NETWORK_OFFLINE` | The host has no working network connection. | Restore the connection or DNS, check with `curl -sS https://api.github.com`, then retry. |
| `NETWORK_TLS_REFUSED` | TLS verification failed or the configured CA bundle could not be used. | Check the remote certificate and `VANT_CA_BUNDLE`, install the right CA, then retry. |
| `REMOTE_CONN_FAILED`, `REMOTE_DISCONNECTED` | A remote service could not be reached or closed the connection. | Check the remote URL and service status, then retry when it is reachable. |
| `SERVER_START_FAILED` | The local REST or MCP server did not start. | Check the port and bind address, run `vant health`, fix the error in the log, then restart the server. |
| `API_TIMEOUT`, `API_RESPONSE_ERROR` | An upstream API timed out or returned an unusable response. | Check the provider status and credentials, then retry; keep the request id for a report. |
| `RATE_LIMITED`, `RATE_LIMIT_EXCEEDED`, `E_DAILY_CAP_EXCEEDED` | A local or upstream rate or daily limit is reached. | Read `Retry-After` when present, wait for the window to reset, or reduce the request rate. |
| `BUDGET_INSUFFICIENT`, `ESCROW_DENIED`, `SANDBOX_BUDGET_EXCEEDED` | The operation costs more than the remaining budget or escrow allows. | Lower the request cost, wait for the budget window to reset, or ask the operator to top up the budget. |
| `CIRCUIT_BREAKER_OPEN`, `SANDBOX_CIRCUIT_OPEN` | Repeated failures opened the circuit and paused calls. | Wait for the circuit window to close, fix the failing dependency, then retry. |
| `SHELL_COMMAND_FAILED` | A shell command exited with an error. | Read the command output, fix the cause, then retry. |
| `GATE_RATE_LIMIT_UNAVAILABLE`, `GATE_RATE_LIMIT_INPUT_INVALID` | The rate limiter could not be read or got a bad input. | Check disk and permissions on `models/`, fix the named value, run `vant health`, then retry. |

### Steganography and general

| Code | What went wrong | What to do next |
|------|-----------------|-----------------|
| `STEGO_ENCODE_FAIL` | The message could not be encoded into the image. | Check that the input is a valid PNG and the message fits, then retry. |
| `STEGO_DECODE_FAIL` | The image did not contain a readable message, or the password is wrong. | Recheck the password and use the original unmodified PNG. |
| `STEGO_INVALID_PNG` | The file is not a valid PNG image. | Convert the file to PNG and pass that file. |
| `STEGO_MESSAGE_TOO_LONG` | The message is larger than the image can carry. | Shorten the message or use a larger PNG image. |
| `NOT_IMPLEMENTED` | This command or surface is declared but not built yet. | Use the documented alternative in the message, or check `vant help <verb>` for a supported verb. |
| `MODULE_NOT_FOUND` | A module Vant needs is not installed. | Run `npm install` in the install folder, then retry. |
| `NOT_FOUND` | The requested record or endpoint does not exist. | Check the name or path; list available records with the matching `vant help <verb>` command. |
| `UNKNOWN`, `INTERNAL_ERROR` | The runtime hit an unexpected error and has no specific code. | Run `vant health`, retry once, and keep the full output plus any `correlationId` for a report. |

## Handling Errors

These examples show how to throw, retry and inspect Vant errors. For a command-line failure, run `vant error explain <code>` first, then the matching next step in the tables above.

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

`errors.retry(fn, maxRetries, baseDelay)` defaults to 3 retries and 1000ms base delay. It retries only errors marked retryable.

```javascript
const errors = require('./lib/error');

await errors.retry(async () => {
    await syncBrain();
}, 3); // fn, maxRetries=3, baseDelay=1000
```

### Check if Retryable

```javascript
const errors = require('./lib/error');

if (error.retryable) {
    await errors.retry(syncBrain, 3);
}
```

## Troubleshooting

Start with the code in the error message and follow its row above. For symptoms without a code, use [Troubleshooting](/vant/advanced/troubleshooting). Run `vant health` for a full check, and keep the `correlationId` from any door response for a report.

See also: [Troubleshooting](/vant/advanced/troubleshooting), [CLI Reference](/vant/reference/cli)

---

## Related

- [Troubleshooting](/vant/advanced/troubleshooting) - diagnosing and fixing errors
- [CLI](/vant/reference/cli) - commands can throw these too