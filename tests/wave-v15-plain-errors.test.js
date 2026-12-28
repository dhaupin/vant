#!/usr/bin/env node
/**
 * T1217-VANT-KYC3K pins: door/status messages say what went wrong and what to
 * do next (GitHub, network and not-found families).
 *
 * THE DEFECT (docs pass, wave v15). Several catalogue sentences in
 * `lib/error.js` stated only the failure: `The upstream credential was
 * refused.`, `The network is offline.`, `The requested record was not found.`
 * A caller had no plain next step. `vant error explain <code>` repeated the
 * same terse text.
 *
 * PINS:
 *   E1  every GitHub, network and not-found catalogue sentence carries a
 *       plain next-step verb and stays wire-safe (<=160 chars, no path or
 *       stack text). Fails pre-fix.
 *   E2  the 404 status-class fallback carries the same next step. Fails
 *       pre-fix.
 *   E3  the LIVE status-table route: a 404 code still answers its status and
 *       the new catalogue sentence through doorMessageFor. Fails pre-fix.
 *   E4  `vant error explain <code>` prints the richer description for
 *       GITHUB_AUTH and NOT_FOUND. Fails pre-fix.
 *   E5  CONTROL: a listed non-target code's sentence is unchanged and every
 *       message stays inside the 160-char wire budget.
 *
 * Run: node tests/wave-v15-plain-errors.test.js
 */

'use strict';

const assert = require('assert');
const cp = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { CODES } = errors;

let passed = 0, failed = 0;
const failures = [];
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

const NEXT_STEP = /\b(check|wait|restore|run|use|ask|try|read|fix)\b/i;
const WIRE_FORBIDDEN = ['/', '\\', 'at ', '\n', 'ENOENT', 'errno', 'node_modules'];

const GITHUB = ['GITHUB_AUTH', 'GITHUB_NOT_FOUND', 'GITHUB_RATE_LIMIT', 'GITHUB_SYNC_FAIL'];
const NETWORK = [
    'NETWORK_DENIED', 'NETWORK_TIMEOUT', 'NETWORK_OFFLINE', 'NETWORK_TLS_REFUSED',
    'REMOTE_CONN_FAILED', 'REMOTE_DISCONNECTED', 'CIRCUIT_BREAKER_OPEN', 'BRAIN_REMOTE_UNREACHABLE'
];
const NOT_FOUND = [
    'NOT_FOUND', 'STORAGE_NOT_FOUND', 'STORAGE_DATA_NOT_FOUND', 'FILE_NOT_FOUND',
    'BRANCH_NOT_FOUND', 'BRAIN_NOT_FOUND'
];

function sentenceFor(name) {
    const code = CODES[name];
    assert.ok(code, name + ' is not in CODES');
    const message = errors.DOOR_MESSAGES[code];
    assert.ok(typeof message === 'string' && message.length >= 8, name + ' has no catalogue sentence');
    return message;
}

function assertWireSafe(message, label) {
    assert.ok(message.length <= 160, label + ' sentence is too long: ' + message.length);
    for (const bad of WIRE_FORBIDDEN) {
        assert.ok(!message.includes(bad), label + ' sentence carries ' + JSON.stringify(bad) + ': ' + message);
    }
}

console.log('\nT1217-VANT-KYC3K plain-language error messages\n');

pin('E1 every GitHub, network and not-found sentence says what to do next and is wire-safe', () => {
    const missing = [];
    for (const name of GITHUB.concat(NETWORK, NOT_FOUND)) {
        const message = sentenceFor(name);
        if (!NEXT_STEP.test(message)) missing.push(name + ': ' + JSON.stringify(message));
        assertWireSafe(message, name);
    }
    assert.strictEqual(missing.length, 0, 'sentences without a next step: ' + missing.join('; '));
});

pin('E2 the 404 status-class fallback carries the next step', () => {
    const message = errors.STATUS_MESSAGES[404];
    assert.ok(typeof message === 'string', 'STATUS_MESSAGES[404] is missing');
    assert.ok(NEXT_STEP.test(message), '404 fallback has no next step: ' + JSON.stringify(message));
    assertWireSafe(message, 'STATUS_MESSAGES[404]');
});

pin('E3 the status-table route answers the richer sentence for a 404 code', () => {
    const rows = [
        ['NOT_FOUND', 404],
        ['STORAGE_NOT_FOUND', 404],
        ['BRAIN_NOT_FOUND', 404],
        ['BRANCH_NOT_FOUND', 404],
        ['FILE_NOT_FOUND', 404]
    ];
    for (const [name, wantStatus] of rows) {
        const code = CODES[name];
        const status = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.strictEqual(status, wantStatus, name + ' mapped to ' + status);
        const message = errors.doorMessageFor(code, status);
        assert.ok(NEXT_STEP.test(message), name + ' door message has no next step: ' + JSON.stringify(message));
        assert.strictEqual(message, sentenceFor(name), name + ' door message differs from its catalogue row');
    }
});

pin('E4 vant error explain prints the plain next step', () => {
    const run = (args) => cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'error.js')].concat(args), {
        encoding: 'utf8', timeout: 15000
    });
    const gh = run(['explain', 'GITHUB_AUTH']);
    assert.strictEqual(gh.status, 0, 'explain GITHUB_AUTH exited ' + gh.status);
    assert.ok(/Check the token and its scope, then retry/.test(gh.stdout), 'GITHUB_AUTH explain: ' + gh.stdout.slice(0, 200));

    const nf = run(['explain', 'NOT_FOUND']);
    assert.strictEqual(nf.status, 0, 'explain NOT_FOUND exited ' + nf.status);
    assert.ok(/Resource not found\. Check the name or path, then retry/.test(nf.stdout), 'NOT_FOUND explain: ' + nf.stdout.slice(0, 200));
});

pin('E5 CONTROL: every catalogue sentence stays within the wire budget', () => {
    for (const [code, message] of Object.entries(errors.DOOR_MESSAGES)) {
        assertWireSafe(message, code);
    }
    assert.strictEqual(errors.doorMessageFor(CODES.FORMAT_INVALID, 400), 'The requested form is not supported.',
        'a control sentence changed unexpectedly');
});

console.log('\n=== wave v15 plain errors: ' + passed + ' passed, ' + failed + ' failed ===');
if (failures.length) for (const f of failures) console.log('  FAILED: ' + f);
process.exit(failed ? 1 : 0);
