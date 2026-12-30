#!/usr/bin/env node
/**
 * (round 111) THE LIB-WIDE STATUS TABLE: faults keep 500, a caller's mistake does not.
 *
 * Round 109 audited `lib/mcp.js`; round 110 did `lib/server.js` + `lib/api.js`
 * and left a reported list: 36 codes thrown in `lib/` that still mapped to
 * 500. This suite is that list, CLASSIFIED. Every code is either
 *   - a CALLER's mistake   -> a 4xx with a catalogue sentence, or
 *   - a genuine FAULT      -> 500 with the generic body, and a stated reason
 *                             (the reason is the entry's value below), or
 *   - a busy resource / a missing surface -> 409 / 501, because a 5xx erases
 *     the code (the fault body carries none) and both are honest 4xx classes.
 *
 * (round 112) THE LITERAL CODES. A wider census finds 63 codes thrown as
 * strings (not through CODES) that still mapped to 500: 42 are the caller's
 * mistake (LITERAL_CALLER), 21 are genuine faults (LITERAL_FAULT). Three of
 * the faults were already classified in round 111 (HEALTH_EXPRESS_UNAVAILABLE,
 * NETWORK_BODY_TOO_LARGE, SYNC_FAIL). A literal keeps its name - adding it to
 * CODES would create a second name for a thing CODES already names - and the
 * status table matches it as a string in LITERAL_HTTP_STATUS.
 *
 * MEASURED ON THE PRE-FIX TREE (2026-12-15): every row in CALLER answered 500
 * with "Internal error"; every row in FAULT answered 500 already.
 *
 * THE SPLIT. Four codes carried BOTH classes at different throw sites, so the
 * table could not be changed for them as a whole. Their caller sites now throw
 * `INPUT_VALIDATION_FAILED` (400) and the code keeps its 500 for the fault
 * sites: `UNKNOWN` (msg.js x4, recursion.js x2, cache.js x2), `GITHUB_SYNC_FAIL`
 * (sync.js: an invalid privacy value). Pinned by L4.
 *
 * PINS:
 *   L1  every CALLER row maps to its status and answers its catalogue sentence
 *       (no path, no slash). Fails pre-fix.
 *   L2  every FAULT row maps to 500, and the door body is generic with no code.
 *   L3  every code in either table is still thrown somewhere in lib/ - a table
 *       entry that outlives its throw site must be removed or looked at again.
 *   L4  the split sites throw INPUT_VALIDATION_FAILED now (behavioural).
 *   L5  CONTROL: a code in neither table is still a 500. The table is not a
 *       blanket "map everything below 500".
 *
 * Run: node tests/lib-status-table.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r111-lib-status');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const CODES = errors.CODES;

let passed = 0, failed = 0;
const failures = [];
const _queue = [];
async function _drain() {
    for (const [name, fn] of _queue) {
        try {
            await fn();
            passed++;
            console.log('  \u2713 ' + name);
        } catch (e) {
            failed++;
            const msg = name + ': ' + ((e && e.message) || e);
            failures.push(msg);
            console.log('  \u2717 ' + msg.split('\n')[0]);
        }
    }
}
function test(name, fn) {
    // (T1037) an ASYNC body returns a promise; calling it in a try/catch
    // drops the rejection and the pin reports SUCCESS. Queue it and await below.
    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            _pending.push(r.then(() => { passed++; console.log('  \u2713 ' + name); }, (e) => {
                failed++;
                const msg = name + ': ' + ((e && e.message) || e);
                failures.push(msg);
                console.log('  \u2717 ' + msg.split('\n')[0]);
            }));
            return;
        }
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

/**
 * A caller's mistake: the request named a value, a path or a record the pod
 * will not accept. Each answers a 4xx so the code and the sentence survive.
 */
const CALLER = [
    ['FILE_NOT_FOUND', 404, 'The requested file is not there. Check the path and try again.'],
    ['STORAGE_DATA_NOT_FOUND', 404, 'The requested record was not found. Check the name and try again.'],
    ['FORMAT_INVALID', 400, 'The requested form is not supported.'],
    ['INVALID_LEVEL', 400, 'The level is not valid.'],
    ['LOCK_TOKEN_INPUT_INVALID', 400, 'The request is not valid.'],
    ['MEMORY_INPUT_INVALID', 400, 'The request is not valid.'],
    ['MEMORY_FORGET_RECEIPT_REQUIRED', 400, 'A receipt is required to forget a record.'],
    ['PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'The requested path is not allowed.'],
    ['SECURITY_DANGEROUS_FILENAME', 400, 'The requested name is not allowed.'],
    ['STORAGE_FORMAT_INVALID', 400, 'The stored data is not in a valid format.'],
    ['STORAGE_TYPE_UNKNOWN', 400, 'The storage type is not known.'],
    ['VALIDATION_FAILED', 400, 'The request is not valid.'],
    ['INPUT_VALIDATION_FAILED', 400, 'The request is not valid.'],
    ['READ_PERMISSION_REQUIRED', 403, 'This record cannot be read.'],
    ['WRITE_PERMISSION_REQUIRED', 403, 'This record cannot be written.'],
    ['SUDO_RESTRICTED', 403, 'This operation is not permitted.'],
    ['NETWORK_BLOCKED', 403, 'This operation is not permitted.'],
    ['LOCK_ACQUIRE_FAILED', 409, 'Another process holds this resource. Retry later.'],
    ['LOCK_FAILED', 409, 'Another process holds this resource. Retry later.'],
    ['LOCK_TIMEOUT', 409, 'Another process holds this resource. Retry later.'],
    ['SYNC_CONFLICT', 409, 'The request conflicts with the current state.'],
    ['STORAGE_CAPACITY_EXCEEDED', 413, 'The request is too large.'],
    ['STORAGE_LIMIT_EXCEEDED', 413, 'The request is too large.'],
    ['SANDBOX_BUDGET_EXCEEDED', 429, 'The operation exceeds the current budget.'],
    ['RATE_LIMITED', 429, 'Too many requests. Retry later.']
];

/**
 * A genuine fault: the pod or its environment is wrong, the caller can do
 * nothing. Each keeps its 500 and its reason.
 */
const FAULT = {
    GIT_ERROR: 'a git command failed; the repository or the tool is wrong, not the request',
    GITHUB_SYNC_FAIL: 'a provider sync failed (auth, transport, or the provider itself)',
    HEALTH_EXPRESS_UNAVAILABLE: 'express is not installed on this deploy',
    SERVER_START_FAILED: 'the sidecar never became healthy on its port',
    STORAGE_ERROR: 'a write did not land, or the storage seam the module needs is absent',
    UNKNOWN: 'the catch-all: an embedding provider failed, a security module or a token is missing',
    INTERNAL_ERROR: 'the deliberate failure specimen (retry-demo); a fault by definition',
    WAL_SEALED_NO_OPENER: 'a sealed journal record was read with no opener configured',
    WAL_SEALED_UNOPENABLE: 'a sealed journal record did not open with the key given',
    SANDBOX_CIRCUIT_OPEN: 'the subsystem failed repeatedly and its circuit is open',
    NETWORK_BODY_TOO_LARGE: 'the upstream answered more bytes than this pod will hold',
    MODULE_NOT_FOUND: 'a module the pod needs is not installed',
    NOT_IMPLEMENTED: 'a provider method or connector surface was never implemented',
    SYNC_FAIL: 'the base class of the sync faults (error.js)',
    CONFIG_MISSING: 'a required setting is absent at boot or configure time'
};

/**
 * (round 112) Literal codes (not in CODES) that are the caller's mistake.
 * They fall back to the status class sentence (STATUS_MESSAGES), because the
 * catalogue is pinned to CODES values.
 */
const LITERAL_CALLER = [
    ['NETWORK_BLOCKED', 403],
    ['HEALTH_PORT_INVALID', 400],
    ['AGENT_NOT_FOUND', 404],
    ['E_BACKUP_NO_SNAPSHOT', 404],
    ['E_BRAIN_MISSING', 404],
    ['E_GRANTS_NOT_FOUND', 404],
    ['E_AGENT_ISOLATED', 403],
    ['E_APPROVAL_SCOPE_MISMATCH', 403],
    ['E_ISLAND_DISABLED', 403],
    ['E_ISLAND_WRITE_DENIED', 403],
    ['E_SCOPE_FORBIDDEN', 403],
    ['E_SKILL_MODULE_REFUSED', 403],
    ['E_BRAIN_ENCRYPT_DISABLED', 409],
    ['E_BRAIN_SCRATCH', 409],
    ['E_TRAVELER_RATE', 429],
    ['ENCRYPT_INPUT_INVALID', 400],
    ['E_AUDIT_ACTION_INVALID', 400],
    ['E_BACKUP_DELTA_NOT_RESTORABLE', 400],
    ['E_BRAIN_MANIFEST_INVALID', 400],
    ['E_BRAIN_NOT_A_FILE', 400],
    ['E_BULKHEAD_INPUT', 400],
    ['E_BULKHEAD_UNKNOWN_SURFACE', 400],
    ['E_DECRYPT_ALGORITHM', 400],
    ['E_DECRYPT_FORMAT', 400],
    ['E_DELEGATION_INPUT_INVALID', 400],
    ['E_EMBED_PROJECTION', 400],
    ['E_ESCROW_RETRIES_INVALID', 400],
    ['E_ESCROW_USAGE_INVALID', 400],
    ['E_ESCROW_VARIANCE_THRESHOLD', 400],
    ['E_GRANTS_ACTOR', 400],
    ['E_GRANTS_INPUT', 400],
    ['E_HASH_INPUT', 400],
    ['E_INPUT', 400],
    ['E_INVALID_ARCHIVE', 400],
    ['E_KEY_INVALID', 400],
    ['E_KEY_QUORUM', 400],
    ['E_KEY_SHARE_CORRUPT', 400],
    ['E_KEY_SHARE_MISMATCH', 400],
    ['E_KEY_SPLIT_OPTIONS', 400],
    ['E_SEARCH_DEPTH', 400],
    ['E_SHAMIR_FIELD', 400],
    ['E_SHAMIR_NO_POINTS', 400],
    ['E_SHAMIR_SHAPE', 400],
    ['E_STATE_PATH', 400]
];

/**
 * (round 112) Literal codes that are genuine faults: they keep 500 and the
 * generic body. The reason is the entry's value.
 */
const LITERAL_FAULT = {
    BRAIN_CIRCUIT_OPEN: 'the brain load circuit is open after repeated failures',
    E_AUDIT_LEDGER_CORRUPT: 'the audit ledger is unreadable or has no entries array',
    E_BACKUP_EMPTY: 'a backup landed empty, or the backup artifact is missing',
    E_BRAIN_MANIFEST_UNREADABLE: 'the brain manifest cannot be read (IO or permissions)',
    E_BRAIN_SEAL_ROUNDTRIP: 'a sealed brain round trip did not match; the file was left untouched',
    E_BRAIN_TREE_UNREADABLE: 'the brain tree cannot be read (IO or permissions)',
    E_CLOCK_UNTRUSTED: 'the wall clock stepped back and the hold liveness cannot be trusted',
    E_CREW_NO_SECRET: 'the crew bus node has no shared secret configured',
    E_CREW_REVOKE: 'the crew bus cannot revoke a peer (ledger or key error)',
    E_CREW_SIGN: 'this node has no signing key for the identity it must sign as',
    E_ESCROW_LEDGER_UNREADABLE: 'escrow.reconcile cannot read the audit ledger',
    E_GRANTS_DENIED: 'the persistent-grants ledger cannot be read (IO)',
    E_GRANTS_WRITE: 'the persistent-grants ledger append failed',
    E_ISLAND_MANIFEST_UNREADABLE: 'the islands manifest cannot be read',
    E_KEYS_STATE_UNREADABLE: 'the agent-keys state exists but cannot be read',
    E_KEY_AUDIT_REQUIRED: 'the key recovery could not be audited, so the key was not released',
    E_LAYOUT_MARKER_CORRUPT: 'the layout marker cannot be read or parsed',
    E_LAYOUT_MARKER_EVIDENCE: 'the layout marker disagrees with the files on disk',
    E_SHAMIR_DIV_ZERO: 'a division by zero inside the secret-sharing field (an internal math fault)',
    E_WITH_ACTIVE_ASYNC: 'withActiveBrain was given an async body; the process context would leak',
    HEALTH_EXPRESS_UNAVAILABLE: 'express is not installed on this deploy (round 111)',
    NETWORK_BODY_TOO_LARGE: 'the upstream answered more bytes than this pod will hold (round 111)',
    SYNC_FAIL: 'the base class of the sync faults (round 111)'
};

/**
 * (round 113) RETURNED refusals: a tool handler puts the code in its RESULT
 * instead of throwing, so it reaches the wire inside a 200 payload and no
 * catch ever asks the table. These are the caller's mistake.
 */
const RETURNED_CALLER = [
    ['ESCROW_LIMIT', 429],
    ['RATE_LIMIT', 429],
    ['E_BUDGET_REFUSED', 429],
    ['E_HOLD_REFUSED', 429],
    ['LOCKED', 409],
    ['E_SAVE_REFUSED', 409],
    ['E_RIDE_REPLAY', 409],
    ['E_AGENT_ABSENT', 404],
    ['E_DELEGATION_PARENT_UNKNOWN', 404],
    ['E_SPAWN_REFUSED', 403],
    ['E_DELEGATE_REFUSED', 403],
    ['E_IDENTITY_MISMATCH', 403],
    ['E_LOCK_IDENTITY', 403],
    ['E_TENANT_CHANNEL', 403],
    ['E_RELAY_BAD_ORIGIN', 403],
    ['E_TASK_ABSENT', 400],
    ['E_ERA_UNROUTED', 400],
    ['E_TIMEOUT_NOT_APPLICABLE', 400],
    ['E_WATCH_ONE_SHOT', 400],
    ['MCP_INPUT_INVALID', 400],
    ['E_RELAY_BAD_PATH', 400],
    ['E_RELAY_NEEDS_ENVELOPE', 400],
    ['E_RELAY_UNKNOWN_EVENT', 400],
    ['E_RIDE_DECODE', 400]
];

/**
 * (round 113) RETURNED codes that are genuine faults: they keep 500 and the
 * generic body. The reason is the entry's value.
 */
const RETURNED_FAULT = {
    CHAIN_WITNESS_FAILED: 'a dispatch bypassed the security chain (round 109)',
    ERROR: 'vant.act caught an operation failure and has no class for it',
    RETRY_EXHAUSTED: 'the operation failed on every retry',
    E_TENANT_FILTER: 'the guest roster filter failed, so the rows were withheld',
    E_RIDE_OFFLINE: 'no relay carrier is configured for this deploy',
    E_RIDE_CLOCK_UNTRUSTED: 'the wall clock stepped back and the ride freshness cannot be trusted',
    E_RIDE_DISPATCH: 'the ride core answered nothing',
    E_RELAY_UPST: 'the upstream relay failed',
    E_SANDBOX_STATUS: 'the sandbox status is unavailable',
    E_SUCCESSION: 'the succession state could not be read',
    GATE_SANDBOX_UNAVAILABLE: 'no sandbox instance is available'
};

const codeOf = (name) => (CODES[name] !== undefined ? CODES[name] : name);
const errFor = (name) => new errors.VantError('pin', { code: codeOf(name) });

const LIB_SRC = fs.readdirSync(path.join(ROOT, 'lib'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8'))
    .join('\n');

console.log('\n📋 LIB STATUS TABLE (rounds 111-112)\n');

test('L1: every CALLER code answers its 4xx and its catalogue sentence', () => {
    const bad = [];
    for (const [name, want, sentence] of CALLER) {
        const status = errors.httpStatusFor(errFor(name));
        if (status !== want) bad.push(`${name} -> ${status} (want ${want})`);
        const message = errors.doorMessageFor(codeOf(name), status);
        if (message !== sentence) bad.push(`${name} sentence "${message}" (want "${sentence}")`);
        if (/[\\/]/.test(message)) bad.push(`${name} sentence leaks a path: ${message}`);
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L2: every FAULT code still answers 500 with the generic body and no code', () => {
    const bad = [];
    for (const name of Object.keys(FAULT)) {
        const err = errFor(name);
        const status = errors.httpStatusFor(err);
        if (status !== 500) bad.push(`${name} -> ${status} (must stay 500: ${FAULT[name]})`);
        const built = errors.doorErrorBody(err, { requestId: 'pin-' + name });
        if (built.status !== 500 || built.body.message !== 'Internal error' || built.body.code !== undefined) {
            bad.push(`${name} fault body is not generic: ${JSON.stringify(built.body)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L3: every classified code is still thrown somewhere in lib/ (no stale row)', () => {
    const stale = [];
    for (const [name] of CALLER) {
        if (!LIB_SRC.includes('CODES.' + name) && !LIB_SRC.includes("'" + name + "'")) stale.push('CALLER ' + name);
    }
    for (const name of Object.keys(FAULT)) {
        if (!LIB_SRC.includes('CODES.' + name) && !LIB_SRC.includes("'" + name + "'")) stale.push('FAULT ' + name);
    }
    assert.strictEqual(stale.length, 0, 'no throw site carries these codes any more: ' + stale.join(', '));
});

test('L4: the split sites throw INPUT_VALIDATION_FAILED, not the fault code', () => {
    const msg = require(path.join(ROOT, 'lib', 'msg'));
    let threw = null;
    try { msg.create({ maxMessages: 5000 }); } catch (e) { threw = e; }
    assert.ok(threw, 'msg.create accepted maxMessages 5000');
    assert.strictEqual(threw.code, CODES.INPUT_VALIDATION_FAILED,
        'a bad maxMessages still throws ' + threw.code);

    const src = fs.readFileSync(path.join(ROOT, 'lib', 'sync.js'), 'utf8');
    assert.ok(/Privacy must be public or private', \{ code: errors\.CODES\.INPUT_VALIDATION_FAILED/.test(src),
        'the privacy value still throws the sync-fault code');
    const msgSrc = fs.readFileSync(path.join(ROOT, 'lib', 'msg.js'), 'utf8');
    assert.ok(!/errors\.CODES\.UNKNOWN/.test(msgSrc), 'a caller check in msg.js still uses UNKNOWN');
});

test('L5 CONTROL: a code in neither table is still a 500', () => {
    const status = errors.httpStatusFor(new errors.VantError('pin', { code: 'NOT_A_CODE_AT_ALL' }));
    assert.strictEqual(status, 500, 'an unknown code mapped to ' + status);
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: CODES.CHAIN_WITNESS_FAILED })), 500,
        'a stated fault was mapped below 500');
});

test('L6: every literal CALLER code answers its 4xx and a class sentence', () => {
    const bad = [];
    for (const [name, want] of LITERAL_CALLER) {
        assert.strictEqual(CODES[name], undefined, name + ' was added to CODES; move it to CALLER');
        const status = errors.httpStatusFor(new errors.VantError('pin', { code: name }));
        if (status !== want) bad.push(`${name} -> ${status} (want ${want})`);
        const message = errors.doorMessageFor(name, status);
        if (typeof message !== 'string' || message.length < 8 || message === 'Internal error' || /[\\/]/.test(message)) {
            bad.push(`${name} sentence is not a caller sentence: ${JSON.stringify(message)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L7: every literal FAULT code still answers 500 with the generic body', () => {
    const bad = [];
    for (const name of Object.keys(LITERAL_FAULT)) {
        const err = new errors.VantError('pin', { code: name });
        const status = errors.httpStatusFor(err);
        if (status !== 500) bad.push(`${name} -> ${status} (must stay 500: ${LITERAL_FAULT[name]})`);
        const built = errors.doorErrorBody(err, { requestId: 'pin-' + name });
        if (built.status !== 500 || built.body.message !== 'Internal error' || built.body.code !== undefined) {
            bad.push(`${name} fault body is not generic: ${JSON.stringify(built.body)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L8: every literal code is still thrown somewhere in lib/ (no stale row)', () => {
    const stale = [];
    for (const [name] of LITERAL_CALLER) if (!LIB_SRC.includes("'" + name + "'")) stale.push('CALLER ' + name);
    for (const name of Object.keys(LITERAL_FAULT)) if (!LIB_SRC.includes("'" + name + "'")) stale.push('FAULT ' + name);
    assert.strictEqual(stale.length, 0, 'no throw site carries these codes any more: ' + stale.join(', '));
});

test('L9 CONTROL: a literal in neither table is still a 500', () => {
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_NOT_A_LITERAL' })), 500,
        'an unknown literal mapped below 500');
});

const DOOR_SRC = ['mcp.js', 'server.js', 'api.js', 'vant.js']
    .map((f) => fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8'))
    .join('\n');

test('L10: every RETURNED caller code answers its 4xx and a caller sentence', () => {
    const bad = [];
    for (const [name, want] of RETURNED_CALLER) {
        const status = errors.httpStatusFor(new errors.VantError('pin', { code: name }));
        if (status !== want) bad.push(`${name} -> ${status} (want ${want})`);
        const message = errors.doorMessageFor(name, status);
        if (typeof message !== 'string' || message.length < 8 || message === 'Internal error' || /[\\/]/.test(message)) {
            bad.push(`${name} sentence is not a caller sentence: ${JSON.stringify(message)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L11: every RETURNED fault code still answers 500 with the generic body', () => {
    const bad = [];
    for (const name of Object.keys(RETURNED_FAULT)) {
        const err = new errors.VantError('pin', { code: name });
        const status = errors.httpStatusFor(err);
        if (status !== 500) bad.push(`${name} -> ${status} (must stay 500: ${RETURNED_FAULT[name]})`);
        const built = errors.doorErrorBody(err, { requestId: 'pin-' + name });
        if (built.status !== 500 || built.body.message !== 'Internal error' || built.body.code !== undefined) {
            bad.push(`${name} fault body is not generic: ${JSON.stringify(built.body)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L12: every RETURNED code is still in the door layer (no stale row)', () => {
    const stale = [];
    const carries = (name) => DOOR_SRC.includes("'" + name + "'") || DOOR_SRC.includes('CODES.' + name);
    for (const [name] of RETURNED_CALLER) if (!carries(name)) stale.push('CALLER ' + name);
    for (const name of Object.keys(RETURNED_FAULT)) if (!carries(name)) stale.push('FAULT ' + name);
    assert.strictEqual(stale.length, 0, 'no door-layer result carries these codes any more: ' + stale.join(', '));
});

test('L13 CONTROL: a returned code in neither table is still a 500', () => {
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_NOT_RETURNED' })), 500,
        'an unknown returned code mapped below 500');
});

// (T1037) The property this pin defends is "a LIVE tool refusal carries a
// code the table maps below 500", not "the handler answers E_TASK_ABSENT". The
// SPECIMEN changed when the payload/schema gate landed: `work_assign` with no
// task now refuses BEFORE the handler with MCP_INPUT_INVALID (isError, 400), so
// the handler's own E_TASK_ABSENT never runs for an empty call. The property is
// asserted over the refusal that actually arrives; the handler-level code is
// pinned where it can be reached (tests/door-returned-status.test.js D4).
test('L14: a LIVE tool refusal carries a code the table maps below 500', async () => {
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
    const refused = await mcp.execute('work_assign', {});
    // the refusal shape differs by gate: the schema gate answers {error, tool,
    // problems, isError} where `error` IS the code (round 113), the handler
    // answers {ok:false, code}. Classify it the way a client does.
    const cls = statusForResult(refused);
    assert.strictEqual(cls.refusal, true, 'work_assign with no task was not classified as a refusal: ' + JSON.stringify(refused).slice(0, 160));
    assert.ok(cls.status < 500, 'the live refusal classified as ' + cls.status + ' (' + cls.code + ')');
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: cls.code })), cls.status,
        'the classifier and the table disagree on ' + cls.code);
});

// ---- round 115: the wider census (returned helpers, pass-through, other fields) ----
const LITERALS_MAP = require(path.join(ROOT, 'lib', 'status-literals'));
const CENSUS = require(path.join(ROOT, 'scripts', 'status-census'));
const CENSUS_FAULTS = CENSUS.FAULT_ALLOWLIST;
const CENSUS_BY_CODE = CENSUS.summarize().byCode;

test('L15: every status-literals row answers its declared 4xx and a caller sentence', () => {
    const bad = [];
    for (const [code, want] of Object.entries(LITERALS_MAP)) {
        const status = errors.httpStatusFor(new errors.VantError('pin', { code }));
        if (status !== want) bad.push(`${code} -> ${status} (declares ${want})`);
        const message = errors.doorMessageFor(code, status);
        if (typeof message !== 'string' || message.length < 8 || message === 'Internal error' || /[\\/]/.test(message)) {
            bad.push(`${code} sentence is not a caller sentence: ${JSON.stringify(message)}`);
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L16: every census fault-allowlist entry answers 500 with the generic body', () => {
    const bad = [];
    for (const [code, reason] of Object.entries(CENSUS_FAULTS)) {
        const err = new errors.VantError('pin', { code });
        const status = errors.httpStatusFor(err);
        if (status !== 500) bad.push(`${code} -> ${status} (must stay 500: ${reason})`);
        const built = errors.doorErrorBody(err, { requestId: 'pin-' + code });
        if (built.status !== 500 || built.body.message !== 'Internal error' || built.body.code !== undefined) {
            bad.push(`${code} fault body is not generic: ${JSON.stringify(built.body)}`);
        }
        if (typeof reason !== 'string' || reason.trim().length < 8) bad.push(`${code} has no reason`);
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('L17: every status-literals row and fault entry still appears in the census (no stale row)', () => {
    const stale = [];
    for (const code of Object.keys(LITERALS_MAP)) if (!CENSUS_BY_CODE.has(code)) stale.push('LITERAL ' + code);
    for (const code of Object.keys(CENSUS_FAULTS)) if (!CENSUS_BY_CODE.has(code)) stale.push('FAULT ' + code);
    assert.strictEqual(stale.length, 0, 'no lib/ site carries these codes any more: ' + stale.join(', '));
});

test('L18 CONTROL: a code in neither map is still a 500', () => {
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_NOT_A_CENSUS_CODE' })), 500,
        'an unknown code mapped below 500');
});

test('L19: the recursive + constant-code census rows answer their class', () => {
    const rows = [
        ['SECURITY_PATH_ESCAPE', 400],
        ['E_TOOL_PAYLOAD_TOO_LARGE', 413],
        ['E_SHED', 429],
        ['E_JOB_LEASED', 409],
        ['E_NO_WORK', 404],
        ['E_TEAM_PERM', 403],
        ['STORAGE_SNAPSHOT_NOT_FOUND', 404],
        ['E_MESH_REGION', 400]
    ];
    for (const [code, want] of rows) {
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code })), want, code + ' should map to ' + want);
    }
    for (const code of ['E_LEDGER_CHAIN_TORN', 'STORAGE_DECRYPT_KEY_REQUIRED', 'E_VECTOR_ADD_UNSUPPORTED']) {
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code })), 500, code + ' must stay 500');
    }
});

test('L20: the bin/ census rows (CLI usage errors) answer 400', () => {
    for (const code of ['E_ERASE_ARG', 'E_ERASE_FLAG', 'E_ERASE_USAGE', 'E_SUBJECT_ARG', 'E_SUBJECT_FLAG', 'E_SUBJECT_USAGE']) {
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code })), 400, code + ' should map to 400');
        assert.ok(CENSUS_BY_CODE.has(code), code + ' is not in the census (bin/ not read)');
        const rows = CENSUS_BY_CODE.get(code) || [];
        assert.ok(rows.some((s) => s.file.startsWith('bin/')), code + ' has no bin/ site: ' + JSON.stringify(rows.map((s) => s.file)));
    }
});

(async () => {
    await _drain();
    console.log(`\n=== lib status table: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
