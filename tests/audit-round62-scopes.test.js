#!/usr/bin/env node
/**
 * Round 62 pins - a misuse of the configuration API must REFUSE, not corrupt.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round62-scopes.test.js
 *
 * THE DEFECT (measured on the HEAD tree):
 *   `Sandbox.setScopes(scopes, options)` stored whatever it was given
 *   (`this.scopes = scopes`) with no validation. Two suites reached for the
 *   other configuration vocabulary - `setScopes({ canRead: true,
 *   canWrite: false })` - which makes `this.scopes` an OBJECT. `hasScope()`
 *   then throws `scopes.includes is not a function` and `getScopes()` throws
 *   on `[...scopes]`: a misuse corrupted state that blew up at some later,
 *   unrelated call. Junk entries (`['read', 42]`) were accepted the same way.
 *   The default-export wrapper also dropped `options`, so
 *   `sandbox.setScopes(x, { merge: true })` - the boot path - silently
 *   REPLACED the host's scopes instead of widening them.
 *
 * Pins (RED = fails on the pre-fix tree):
 *   R62-L1-T1 a capability object is refused typed and the list is intact  (RED)
 *   R62-L1-T2 a junk entry is refused typed and the list is intact         (RED)
 *   R62-L1-T3 null / a bare string / an empty entry are refused            (RED)
 *   R62-L1-T4 the default export forwards { merge: true }                  (RED)
 *   R62-L1-T5 a refused call does not flip explicit enforcement on        (RED)
 *   R62-L1-T6 a clean list still works: set, get, hasScope (CONTROL)
 *   R62-L1-T7 hasScope is total on a non-array scope state (guard)
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const errors = require(path.join(ROOT, 'lib', 'error'));
const sb = sandboxMod.defaultSandbox;

assert(sb && typeof sb.setScopes === 'function', 'defaultSandbox is unavailable');

// Snapshot the shared singleton so the suite leaves the process as it found it.
const before = { scopes: sb.getScopes(), configured: sb._explicitlyConfigured };
function restore() {
    sb.scopes = before.scopes.slice();
    sb._explicitlyConfigured = before.configured;
}

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ' - ' + (e && e.message ? e.message : e));
    }
}

console.log('Round 62 - setScopes refuses a misuse instead of corrupting state');

check('R62-L1-T1 a capability object is refused typed and the list is intact', () => {
    restore();
    const prev = sb.getScopes();
    let err = null;
    try { sb.setScopes({ canRead: true, canWrite: false }); } catch (e) { err = e; }
    assert(err, 'setScopes({capability object}) did not refuse');
    assert.strictEqual(err.code, errors.CODES.CONFIG_INVALID,
        'the refusal is not typed (' + (err.code || err.message) + ')');
    assert.deepStrictEqual(sb.getScopes(), prev,
        'the refused call changed the scope list: ' + JSON.stringify(sb.getScopes()));
});

check('R62-L1-T2 a junk entry is refused typed and the list is intact', () => {
    restore();
    const prev = sb.getScopes();
    let err = null;
    try { sb.setScopes(['read', 42]); } catch (e) { err = e; }
    assert(err, 'a non-string scope entry was accepted');
    assert.strictEqual(err.code, errors.CODES.CONFIG_INVALID,
        'the refusal is not typed (' + (err.code || err.message) + ')');
    assert.deepStrictEqual(sb.getScopes(), prev, 'the refused call changed the scope list');
});

check('R62-L1-T3 null / a bare string / an empty entry are refused', () => {
    restore();
    const prev = sb.getScopes();
    // (an EMPTY array is a deliberate lockdown, not a misuse - it is allowed)
    for (const bad of [null, undefined, 'read', ['read', '  '], 7]) {
        let err = null;
        try { sb.setScopes(bad); } catch (e) { err = e; }
        if (!err) throw new Error('setScopes(' + JSON.stringify(bad) + ') did not refuse');
        assert.strictEqual(err.code, errors.CODES.CONFIG_INVALID,
            'refusal for ' + JSON.stringify(bad) + ' is not typed');
    }
    assert.deepStrictEqual(sb.getScopes(), prev, 'a refused call changed the scope list');
});

check('R62-L1-T4 the default export forwards { merge: true }', () => {
    restore();
    sandboxMod.setScopes(['alpha']);
    sandboxMod.setScopes(['beta'], { merge: true });
    const got = sandboxMod.getScopes();
    assert(got.includes('alpha') && got.includes('beta'),
        'merge replaced instead of widening: ' + JSON.stringify(got));
});

check('R62-L1-T5 a refused call does not flip explicit enforcement on', () => {
    restore();
    sb._explicitlyConfigured = false;
    try { sb.setScopes({ canRead: false }); } catch (e) { /* expected refusal */ }
    assert.strictEqual(sb._explicitlyConfigured, false,
        'a refused configuration marked the sandbox explicitly configured');
});

check('R62-L1-T6 a clean list still works: set, get, hasScope (CONTROL)', () => {
    restore();
    sb.setScopes(['read', 'write']);
    assert.deepStrictEqual(sb.getScopes(), ['read', 'write']);
    assert.strictEqual(sb.hasScope('read'), true);
    assert.strictEqual(sb.hasScope('nope'), false);
});

check('R62-L1-T7 hasScope is total on a non-array scope state (guard)', () => {
    restore();
    sb.scopes = { canRead: false };
    try {
        assert.strictEqual(sb.hasScope('read'), false, 'a corrupted list answered "allowed"');
    } finally {
        restore();
    }
});

restore();

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
