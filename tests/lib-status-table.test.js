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
function test(name, fn) {
    try {
        fn();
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
    ['FILE_NOT_FOUND', 404, 'The requested file is not there.'],
    ['STORAGE_DATA_NOT_FOUND', 404, 'The requested record was not found.'],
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

const codeOf = (name) => (CODES[name] !== undefined ? CODES[name] : name);
const errFor = (name) => new errors.VantError('pin', { code: codeOf(name) });

const LIB_SRC = fs.readdirSync(path.join(ROOT, 'lib'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8'))
    .join('\n');

console.log('\n📋 LIB STATUS TABLE (round 111)\n');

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

console.log(`\n=== lib status table: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
