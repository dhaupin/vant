/**
 * Literal HTTP status rows: codes a module throws or RETURNS as a string,
 * not through `CODES`. `lib/error.js` reads this map as the last row of
 * `httpStatusFor` (before the 500 return), so a literal's class is written
 * down once. A genuine fault is NOT listed here - it stays on the 500 path,
 * and the pins name it with its reason.
 */
'use strict';

module.exports = Object.freeze({
    NETWORK_BLOCKED: 403,
    HEALTH_PORT_INVALID: 400,
    // (wave v18) a known path asked with the wrong verb answers 405 + Allow
    // from the REST and webhook doors; map the code so the status census and
    // httpStatusFor never read it as an unlisted 500.
    E_METHOD_NOT_ALLOWED: 405,
    AGENT_NOT_FOUND: 404,
    E_BACKUP_NO_SNAPSHOT: 404,
    E_BRAIN_MISSING: 404,
    E_GRANTS_NOT_FOUND: 404,
    E_BRAIN_ENCRYPT_DISABLED: 409,
    E_BRAIN_SCRATCH: 409,
    // The configured remote brain is down: 424 Failed Dependency says exactly
    // that (this request failed because the upstream it depends on did), and it
    // keeps the reason on the wire - a 5xx body is generic by design, which
    // would erase the one fact the caller needs. The error also carries
    // `retryable: true`.
    BRAIN_REMOTE_UNREACHABLE: 424,
    // (round 121) a pending escrow approval is a state conflict, not a rate
    // wait or a denial: 409 carries no Retry-After rule.
    E_ESCROW_PENDING: 409,
    E_AGENT_ISOLATED: 403,
    E_APPROVAL_SCOPE_MISMATCH: 403,
    E_ISLAND_DISABLED: 403,
    E_ISLAND_WRITE_DENIED: 403,
    E_SCOPE_FORBIDDEN: 403,
    E_SKILL_MODULE_REFUSED: 403,
    // (round 122) a temporarily blocked IP (lib/vaf.js middleware): caller
    // refusal, 403; the middleware sends Retry-After from the block's `until`.
    // The name must not start with `VAF_`: httpStatusFor maps every VAF_*
    // code to 400 before it reads this map, so VAF_BLOCKED would answer 400.
    BLOCKED_IP: 403,
    E_TRAVELER_RATE: 429,
    // (T1270-VANT-M4Q2Z) the REST door refuses a request-line + header block
    // over `limits` `rest.headers` with 431 (the precise status for "your
    // headers are too big"), not the 413 class: the payload is the headers.
    E_REST_HEADERS_TOO_LARGE: 431,
    ENCRYPT_INPUT_INVALID: 400,
    E_AUDIT_ACTION_INVALID: 400,
    E_BACKUP_DELTA_NOT_RESTORABLE: 400,
    E_BRAIN_MANIFEST_INVALID: 400,
    E_BRAIN_NOT_A_FILE: 400,
    // (round 186) brain_read refuses runtime-state files at the root (seat
    // hashes, nonce ledgers): the caller asked for a file that is not a note.
    E_BRAIN_RUNTIME_STATE: 400,
    E_BULKHEAD_INPUT: 400,
    E_BULKHEAD_UNKNOWN_SURFACE: 400,
    E_DECRYPT_ALGORITHM: 400,
    E_DECRYPT_FORMAT: 400,
    E_DELEGATION_INPUT_INVALID: 400,
    E_EMBED_PROJECTION: 400,
    E_ESCROW_RETRIES_INVALID: 400,
    E_ESCROW_USAGE_INVALID: 400,
    E_ESCROW_VARIANCE_THRESHOLD: 400,
    E_GRANTS_ACTOR: 400,
    E_GRANTS_INPUT: 400,
    E_HASH_INPUT: 400,
    E_INPUT: 400,
    E_INVALID_ARCHIVE: 400,
    E_KEY_INVALID: 400,
    E_KEY_QUORUM: 400,
    E_KEY_SHARE_CORRUPT: 400,
    E_KEY_SHARE_MISMATCH: 400,
    E_KEY_SPLIT_OPTIONS: 400,
    E_SEARCH_DEPTH: 400,
    E_SHAMIR_FIELD: 400,
    E_SHAMIR_NO_POINTS: 400,
    E_SHAMIR_SHAPE: 400,
    E_STATE_PATH: 400,
    // (round 113) RETURNED refusals: codes a tool handler puts in its RESULT
    // (`{ error, code }`, `{ ok: false, code }`, a batch row) instead of
    // throwing. They reach the wire inside a 200 payload, so no catch ever
    // asked the table about them; a client that maps the code got 500.
    ESCROW_LIMIT: 429,
    RATE_LIMIT: 429,
    E_BUDGET_REFUSED: 429,
    E_HOLD_REFUSED: 429,
    LOCKED: 409,
    E_SAVE_REFUSED: 409,
    E_RIDE_REPLAY: 409,
    E_AGENT_ABSENT: 404,
    E_DELEGATION_PARENT_UNKNOWN: 404,
    E_SPAWN_REFUSED: 403,
    E_DELEGATE_REFUSED: 403,
    E_IDENTITY_MISMATCH: 403,
    E_LOCK_IDENTITY: 403,
    E_TENANT_CHANNEL: 403,
    // (T1275) the guest/tenant path's three refusals: a credential in the wrong
    // header and a conflicting pair are the CALLER's error (401 - an identity
    // the door will not honour is the same answer as no identity), and a guest
    // writing outside its container is a permission verdict (403).
    E_NO_CREDENTIAL: 401,
    E_WRONG_CREDENTIAL_HEADER: 401,
    E_CONFLICTING_CREDENTIALS: 401,
    E_GUEST_SCOPE: 403,
    E_RELAY_BAD_ORIGIN: 403,
    E_TASK_ABSENT: 400,
    E_ERA_UNROUTED: 400,
    E_TIMEOUT_NOT_APPLICABLE: 400,
    E_WATCH_ONE_SHOT: 400,
    MCP_INPUT_INVALID: 400,
    E_RELAY_BAD_PATH: 400,
    E_RELAY_NEEDS_ENVELOPE: 400,
    E_RELAY_UNKNOWN_EVENT: 400,
    E_RIDE_DECODE: 400,
    // (round 115) the wider census: codes RETURNED by module helpers that the
    // door layer passes through, and the ones in other refusal fields. Each is
    // the caller's mistake; the genuine faults stay at 500 in
    // scripts/status-census.js FAULT_ALLOWLIST with a reason each.
    BRAIN_NOT_FOUND: 404,
    BRANCH_NOT_FOUND: 404,
    E_BRAIN_ARCHIVE_NONE: 404,
    E_BRAIN_COMPACT_ROOT: 404,
    E_ERA_ABSENT: 404,
    E_FORUM_ABSENT: 404,
    E_ISLAND_NOT_FOUND: 404,
    E_NOT_FOUND: 404,
    E_NOT_FOUND_OR_SCOPE: 404,
    E_PLATE_UNKNOWN: 404,
    E_PLATE_UNKNOWN_CHANNEL: 404,
    E_RESYNC_RELEASE_UNKNOWN: 404,
    E_SCENARIO_ABSENT: 404,
    E_SKILL_ABSENT: 404,
    E_UNKNOWN_WORKSPACE: 404,
    BRAIN_PIPELINE_BLOCKED: 403,
    E_CASCADE_REFUSED: 403,
    E_CHANNEL_OWNED: 403,
    E_DELEGATE_CAPABILITY: 403,
    E_FORUM_VISIBILITY: 403,
    E_MARKET_CONSENT: 403,
    E_NOT_REGISTRY: 403,
    E_QUARANTINED: 403,
    E_RLS: 403,
    E_RULE: 403,
    E_SANDBOX: 403,
    E_SCENARIO_QUARANTINED: 403,
    E_SKILL_NOT_BUYER: 403,
    E_SKILL_NOT_SELLER: 403,
    E_SKILLS_DISABLED: 403,
    E_ALREADY_RESOLVED: 409,
    E_APPROVAL_SPENT: 409,
    E_BRAIN_COMPACT_CONFLICT: 409,
    E_CHANNEL_DUPLICATE: 409,
    E_COLLISION: 409,
    E_DUPLICATE: 409,
    E_ERA_ALREADY_OPEN: 409,
    E_ERA_NONE: 409,
    E_IMPORT_NEEDS_CONFIRM: 409,
    E_IMPORT_NOT_STAGED: 409,
    E_IMPORT_STAGE_EXISTS: 409,
    E_IMPORT_TARGET_EXISTS: 409,
    E_LEDGER_DUPLICATE: 409,
    E_MANIFEST_BUSY: 409,
    E_NO_RECORD: 409,
    E_PLATE_DUPLICATE: 409,
    E_RESYNC_REQUIRED: 409,
    E_SCENARIO_NO_QUORUM: 409,
    E_SKILL_ALREADY_SETTLED: 409,
    E_SKILL_REVOKED: 409,
    E_SKILL_SETTLE_UNCOMMITTED: 409,
    E_SKILL_SOLD_OUT: 409,
    E_SKILL_STATE: 409,
    E_SKILL_TRADE_LOCK: 409,
    E_TRADE_LOCK: 409,
    ELOCKED: 409,
    HORCRUX_CREATE_OVERWRITE: 409,
    HORCRUX_BRAIN_AMBIGUOUS: 409,
    E_BRAIN_QUOTA: 413,
    E_GUEST_RESPONSE_CAPPED: 413,
    BUDGET_INSUFFICIENT: 429,
    E_BUDGET: 429,
    E_BUDGET_EXCEEDED: 429,
    E_MAX_LEDGER: 429,
    E_QOS_LIMIT: 429,
    E_QUOTA: 429,
    // (T1029) a resource cap on this process's nonce bookkeeping: the same
    // 429 class as a quota, with no Retry-After (see RETRY_AFTER_RULES).
    ENCRYPT_NONCE_TRACKING_FULL: 429,
    E_RATE_LIMIT: 429,
    E_RUNAWAY: 429,
    E_SCENARIO_BUDGET: 429,
    E_SKILL_BUDGET: 429,
    BRANCH_TITLE_REQUIRED: 400,
    BRANCH_USE_PROVIDER: 400,
    E_BACKUP_AT_INVALID: 400,
    E_BAD_SIGNATURE: 400,
    // (T1191-VANT-RC518) consensus refuses minting a legacy HMAC ballot
    // outside the legacy window: the caller asked for a pre-stamp record.
    E_ALG_REQUIRED: 400,
    // (T1197-VANT-GHH1B) record-alg refusal codes surfaced by consensus
    // re-cast: missing local/enrolled key or unavailable algorithm is a
    // caller-side refusal (400), a local/enrolled kid mismatch is a state
    // conflict (409).
    E_ALG_NO_KEY: 400,
    E_ALG_KID_MISMATCH: 409,
    E_ALG_UNAVAILABLE: 400,
    E_BATCH_DEPTH: 400,
    E_CHANNEL_INPUT: 400,
    E_CHANNEL_ROWS: 400,
    E_CHANNEL_VISIBILITY: 400,
    E_ERA_AMBIGUOUS: 400,
    E_ERA_INTENT: 400,
    E_ERA_MANIFEST: 400,
    E_ESCROW_DAY_RESET_INVALID: 400,
    E_FORUM_FORMAT: 400,
    E_FORUM_THREAD: 400,
    E_IMPORT_EMPTY: 400,
    E_IMPORT_NAME: 400,
    E_IMPORT_SELF: 400,
    E_IMPORT_SOURCE: 400,
    E_INVALID_AGENT: 400,
    E_INVALID_NAME: 400,
    E_INVALID_OPTION: 400,
    E_INVALID_OPTIONS: 400,
    E_INVALID_OUTCOME: 400,
    E_INVALID_UPDATE: 400,
    E_ISLAND_RUNTIME_UNKNOWN: 400,
    E_ISLAND_SOURCE_UNKNOWN: 400,
    E_KEY_REQUIRED: 400,
    E_KEY_SEGMENT: 400,
    E_LEDGER_AMOUNT: 400,
    E_LEDGER_INPUT: 400,
    E_LEDGER_PRINCIPAL: 400,
    E_LEDGER_REF_REQUIRED: 400,
    E_LOOKUP_DEPTH: 400,
    E_LOOKUP_VALIDATE: 400,
    E_MANIFEST_DIGEST: 400,
    E_MANIFEST_NODE: 400,
    E_MANIFEST_PREV: 400,
    E_MANIFEST_ROUND: 400,
    E_MANIFEST_TOPIC: 400,
    E_MARKET_SELF_TRADE: 400,
    E_NO_PARTICIPATION: 400,
    E_PLATE_INPUT: 400,
    E_PLATE_TEMPLATE: 400,
    E_RECURSION_DEPTH: 400,
    E_RESOLVER_REQUIRED: 400,
    E_SCOPE: 400,
    E_SHAMIR_OPTIONS: 400,
    E_SKILL_BUYER: 400,
    E_SKILL_CONTRACT: 400,
    E_SKILL_DECISION: 400,
    E_SKILL_IDENTITY_REQUIRED: 400,
    E_SKILL_PAYLOAD: 400,
    E_SKILL_PAYLOAD_KIND: 400,
    E_SKILL_PRICE: 400,
    E_SKILL_SELF_BUY: 400,
    E_SKILL_SELF_DEAL: 400,
    E_SKILL_TITLE: 400,
    E_SKILL_TRADE: 400,
    E_SKILL_VERIFIER: 400,
    E_SUBJECT_RECEIPT_BAD_SIGNATURE: 400,
    E_SUBJECT_RECEIPT_KIND: 400,
    E_SUBJECT_RECEIPT_SHAPE: 400,
    E_SUBJECT_RECEIPT_UNSIGNED: 400,
    E_TAPE_LISTING: 400,
    E_TOPIC: 400,
    E_TRAVELER_ADDRESS: 400,
    // (round 121) the traveler step/ledger-shape refusal shares the
    // E_TRAVELER_ADDRESS 400 class (shape errors, max-step ceiling, append-only
    // rewrite, sandbox write refusal on a hop).
    E_TRAVELER_STEP: 400,
    // (vant#902 review) The RLS denial at the traveler landing is a PERMISSION
    // verdict: 403, not the 400 a malformed packet earns. Its own code (not
    // E_TRAVELER_SHAPE) so a client can tell "your packet is broken" from
    // "you are not a member" without parsing the sentence.
    E_TRAVELER_SCOPE: 403,
    E_VAF_AGENT: 400,
    E_VAF_CHARS: 400,
    E_VAF_LEN: 400,
    E_VAF_OUTCOME: 400,
    E_VAF_TOPIC: 400,
    EMBED_PROVIDER_INVALID: 400,
    ENCRYPT_KEY_INVALID: 400,
    ENCRYPT_KEY_REQUIRED: 400,
    ENCRYPT_NONCE_LANE: 400,
    ENTROPY_INPUT_INVALID: 400,
    ENTROPY_NOT_VPATCH: 400,
    ENTROPY_TAMPERED: 400,
    MAX_DEPTH: 400,

    // (round 115b) the recursive + constant-code census (lib subdirectories and
    // per-file `const NAME = 'CODE'` sites): the caller's mistake.
    E_AGENT_BUDGET: 429,
    E_AGENT_BUDGET_INPUT: 400,
    E_AGENT_BUDGET_WIDEN: 400,
    E_CANON_VALUE: 400,
    E_CELL_SPACE: 400,
    E_DELEGATE_DEPTH: 409,
    E_OBJECT_SHAPE: 400,
    E_OBJECT_UNKNOWN_TYPE: 400,
    E_OBJECT_UNRESOLVED: 400,
    E_OBJECT_EXISTS: 409,
    E_OBJECT_NOT_FOUND: 404,
    E_FOLD_CELL: 400,
    E_FOLD_DEPTH: 400,
    E_FOLD_FACE: 400,
    E_FOLD_OVERFLOW: 400,
    E_GATE_DENIED: 403,
    // (wave v6) strict gate refusal: unconfigured sandbox is a caller refusal;
    // malformed VANT_GATE_STRICT stays a fault in scripts/status-census.js.
    GATE_SANDBOX_NOT_CONFIGURED: 403,
    E_HOTSET_BACKING: 400,
    E_HOTSET_CAP: 400,
    E_JOB_LEASED: 409,
    E_LATTICE_INPUT: 400,
    E_LEASE_LOST: 409,
    E_MEMORY_CONFLICT: 409,
    E_MESH_REGION: 400,
    E_MODEL_PROVENANCE_INVALID: 400,
    // (T1006/T1007) separation + lane-receipt refusals: a self sign-off is a
    // conflict on the row (409), a roster that blesses its own proposals is the
    // caller's descriptor (400), and a receipt that cannot be read is the
    // caller's file (400).
    E_NO_WORK: 404,
    E_SELF_SIGNOFF: 409,
    E_SELF_BLESSING_AGENT: 400,
    E_RECEIPT_IO: 400,
    E_RECEIPT_FORMAT: 400,
    E_RECEIPT_NO_ARTIFACT: 404,
    E_RECEIPT_ARTIFACT_CHANGED: 409,
    E_RECEIPT_SPACE_CHANGED: 409,
    E_RECEIPT_READER_CHANGED: 409,
    E_RECEIPT_EVIDENCE_UNSOUND: 400,
    E_SHED: 429,
    E_SNAPSHOT_ABSENT: 404,
    E_SNAPSHOT_AMBIGUOUS: 400,
    E_SNAPSHOT_BUDGET: 429,
    E_STATE_LOCKED: 409,
    E_TEAM_PERM: 403,
    E_TOOL_ARGUMENT_UNKNOWN: 400,
    E_TOOL_PAYLOAD_DUPLICATE_KEY: 400,
    E_TOOL_PAYLOAD_INVALID: 400,
    E_TOOL_PAYLOAD_TOO_LARGE: 413,
    // (T1285-VANT-BGBPV) a brain file past the gather ceiling: the payload
    // is too large for one stone, and the refusal names the file, its size
    // and the limit. 413 is the caller's class, never a 5xx.
    E_GATHER_FILE_TOO_LARGE: 413,
    SECURITY_PATH_ESCAPE: 400,
    SECURITY_SYMLINK_ATTACK: 400,
    STORAGE_SNAPSHOT_LABEL_INVALID: 400,
    STORAGE_SNAPSHOT_NOT_FOUND: 404,
    // (round 118b) CLI usage errors from bin/erase.js and bin/subject.js: a
    // bad flag, missing value or an unexpected argument is the caller's
    // mistake (400).
    E_ERASE_ARG: 400,
    E_ERASE_FLAG: 400,
    E_ERASE_USAGE: 400,
    E_SUBJECT_ARG: 400,
    E_SUBJECT_FLAG: 400,
    E_SUBJECT_USAGE: 400,
    // (round 120) generic state conflict for returned refusals (already
    // running, already voted, vote closed, cannot sleep in this state):
    // the request is valid but the resource state refuses it (409).
    CONFLICT: 409,
    // (#792) the stone verifier ANSWERS instead of throwing. A carrier we
    // cannot read or decode is the caller's input (400); a payload that moved
    // under its claim, or a stone minted before the claim existed, is a state
    // conflict the operator must act on (409) - never a 500.
    HORCRUX_UNREADABLE: 400,
    HORCRUX_NO_PAYLOAD: 400,
    HORCRUX_NOT_JSON: 400,
    HORCRUX_MISMATCH: 409,
    HORCRUX_UNCLAIMED: 409,
    HORCRUX_SECRET_DETECTED: 400,
    HORCRUX_DRIFT: 409,
    HORCRUX_DRIFT_UNKNOWN: 409,
    HORCRUX_FOREIGN_STONE: 409,
    RESUME_BRAIN_INVALID: 400,
    HORCRUX_SCAN_INCOMPLETE: 400,
    HORCRUX_DRILL_NO_BRAIN: 400,
    HORCRUX_DRILL_FAILED: 409
});
