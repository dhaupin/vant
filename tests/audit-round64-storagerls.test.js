#!/usr/bin/env node
/**
 * Round 64 pins - the per-record RLS chain in lib/storage/shared.js.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round64-storagerls.test.js
 *
 * THE DEFECT: `_checkRead()`/`_checkWrite()` guarded the per-record check with
 * `if (userCtx && sandbox && sandbox.rls)`, and when the attached rls offered
 * only the ASYNC `checkRead`/`checkWrite` they fired it and swallowed the
 * promise (`...checkRead(...).catch(() => {})`). A denial became an orphaned
 * rejection AFTER the operation had already been allowed - the exact shape
 * lib/islands.js and lib/lineage.js were fixed out of in round 61. An `rls`
 * object with no usable method reached a raw TypeError instead of a verdict.
 *
 *   T1  read: async-only denying rls REFUSES RLS_DENIED                 (DISCRIMINATING)
 *   T2  write: same                                                      (DISCRIMINATING)
 *   T3  read: an rls with no usable method refuses RLS_DENIED            (DISCRIMINATING)
 *   T4  write: same                                                      (DISCRIMINATING)
 *   T5  read: an assertSync denial reaches the caller                    (CONTROL)
 *   T6  read: an assertSync that passes still allows                     (CONTROL)
 *   T7  no userCtx = documented internal-actuator op, rls not consulted  (CONTROL)
 *   T8  a genuinely absent rls stays open                                (CONTROL)
 *   T9  write: an assertSync denial reaches the caller                   (CONTROL)
 *
 * The pin surface is the module's exported helpers: `_checkRead`/`_checkWrite`
 * take `(userCtx, resource)` and ARE the RLS half of this module (the File
 * storage class calls the `*Safe` capability halves and `atomicWrite` calls
 * `_checkWrite()` with no ctx, the internal-actuator path).
 */

'use strict';

const path = require('path');
// The untouched default stub allows the capability half with one advisory per
// process; keep the pin output about the RLS verdicts.
process.env.VANT_GATE_QUIET = '1';
const ROOT = path.resolve(__dirname, '..');
const shared = require(path.join(ROOT, 'lib', 'storage', 'shared'));
const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const errors = require(path.join(ROOT, 'lib', 'error'));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const CTX = { userId: 'tenant-a', roles: ['user'], workspace: 'acme' };

/** Install a fake rls on the shared default sandbox for one pin. */
function withRls(rls, fn) {
    const sb = sandboxMod.defaultSandbox;
    const had = Object.prototype.hasOwnProperty.call(sb, 'rls');
    const was = sb.rls;
    sb.rls = rls;
    try {
        return fn();
    } finally {
        if (had) sb.rls = was; else delete sb.rls;
    }
}

function throwsCoded(fn, matcher) {
    try { fn(); } catch (e) {
        return matcher.test(String((e && e.code) || '')) || matcher.test(String(e && e.message));
    }
    return false;
}

const ASYNC_DENY = {
    checkRead: () => Promise.reject(new Error('RLS: read denied')),
    checkWrite: () => Promise.reject(new Error('RLS: write denied'))
};
const SYNC_DENY = {
    assertSync: () => { throw new errors.VantError('RLS: denied by policy', { code: errors.CODES.RLS_DENIED }); }
};
const SYNC_ALLOW = { assertSync: () => true };
const NO_METHODS = {};

check('T1 read: async-only denying rls refuses RLS_DENIED', () => {
    withRls(ASYNC_DENY, () => {
        assert(throwsCoded(() => shared._checkRead(CTX, 'doc:r64-a'), /RLS_DENIED|synchronous/),
            'the read ran past an rls whose only check could not be enforced (the denial was swallowed)');
    });
});

check('T2 write: async-only denying rls refuses RLS_DENIED', () => {
    withRls(ASYNC_DENY, () => {
        assert(throwsCoded(() => shared._checkWrite(CTX, 'doc:r64-b'), /RLS_DENIED|synchronous/),
            'the write ran past an rls whose only check could not be enforced (the denial was swallowed)');
    });
});

check('T3 read: an rls with no usable method refuses RLS_DENIED', () => {
    withRls(NO_METHODS, () => {
        assert(throwsCoded(() => shared._checkRead(CTX, 'doc:r64-c'), /RLS_DENIED|synchronous/),
            'an unusable rls did not produce a named refusal (raw TypeError or a silent skip)');
    });
});

check('T4 write: an rls with no usable method refuses RLS_DENIED', () => {
    withRls(NO_METHODS, () => {
        assert(throwsCoded(() => shared._checkWrite(CTX, 'doc:r64-d'), /RLS_DENIED|synchronous/),
            'an unusable rls did not produce a named refusal (raw TypeError or a silent skip)');
    });
});

check('T5 read: an assertSync denial reaches the caller (CONTROL)', () => {
    withRls(SYNC_DENY, () => {
        assert(throwsCoded(() => shared._checkRead(CTX, 'doc:r64-e'), /RLS_DENIED|denied by policy/),
            'an assertSync denial did not reach the caller');
    });
});

check('T6 read: an assertSync that passes still allows (CONTROL)', () => {
    withRls(SYNC_ALLOW, () => {
        shared._checkRead(CTX, 'doc:r64-f');
    });
});

check('T7 no userCtx = internal-actuator op, rls not consulted (CONTROL)', () => {
    withRls(ASYNC_DENY, () => {
        shared._checkRead(undefined, 'doc:r64-g');
        shared._checkWrite(undefined, 'doc:r64-h');
    });
});

check('T8 a genuinely absent rls stays open (CONTROL)', () => {
    withRls(undefined, () => {
        shared._checkRead(CTX, 'doc:r64-i');
        shared._checkWrite(CTX, 'doc:r64-j');
    });
});

check('T9 write: an assertSync denial reaches the caller (CONTROL)', () => {
    withRls(SYNC_DENY, () => {
        assert(throwsCoded(() => shared._checkWrite(CTX, 'doc:r64-k'), /RLS_DENIED|denied by policy/),
            'an assertSync denial did not reach the caller');
    });
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    for (const f of failures) console.log('  FAIL ' + f);
    process.exit(1);
}
