/**
 * Round 58 - a broken sandbox module is not an absent one.
 *
 * gate.checkCapability's standalone posture is deny by default (T1205),
 * while explicit VANT_GATE_STRICT=0 restores the legacy allow-with-advisory.
 * _getSandboxMod swallowed every require failure, so a sandbox that was
 * present but unusable (missing transitive dependency, syntax error, partial
 * build) took the same branch: the capability gate answered "allowed" because
 * it could not ask.
 *
 * Pins:
 *   G1  absent sandbox module -> denied typed by default (GATE_SANDBOX_NOT_CONFIGURED)
 *   G1b control: explicit VANT_GATE_STRICT=0 restores the legacy absent allow
 *   G2  sandbox present but missing a transitive dep -> REFUSED, named
 *   G3  sandbox throwing a syntax error -> REFUSED, named
 *   G4  untouched stub passed explicitly -> denied typed by default
 *   G4b control: explicit VANT_GATE_STRICT=0 restores the legacy stub allow
 *   G5  control: an explicitly configured sandbox still decides as before
 *
 * Run: node tests/audit-round58-gatedep.test.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const GATE_PATH = path.join(ROOT, 'lib', 'gate.js');

process.env.VANT_GATE_QUIET = '1';
delete process.env.VANT_GATE_STRICT;

// Load the real module first: the controls need its Sandbox class, and this
// also proves the normal (working) load path is unaffected below.
const realSandbox = require('../lib/sandbox');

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
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

/**
 * Load a FRESH gate.js whose require('./sandbox') is replaced by `makeError`,
 * and run `fn(gate)` while that replacement is still installed: gate asks for
 * the sandbox lazily, at the first checkCapability call, so restoring the
 * module loader before the check would make the mock pointless.
 */
function withBrokenSandbox(makeError, fn) {
    delete require.cache[GATE_PATH];
    const orig = Module.prototype.require;
    Module.prototype.require = function (id) {
        if (id === './sandbox' && this && this.filename === GATE_PATH) {
            throw makeError();
        }
        return orig.apply(this, arguments);
    };
    try {
        return fn(require(GATE_PATH));
    } finally {
        Module.prototype.require = orig;
    }
}

function moduleNotFound(moduleName) {
    const e = new Error("Cannot find module '" + moduleName + "'");
    e.code = 'MODULE_NOT_FOUND';
    return e;
}

console.log('\n=== round 58 gate dependency: broken is not absent ===\n');

check('G1 an absent sandbox module is denied by default (standalone posture)', () => {
    withBrokenSandbox(() => moduleNotFound('./sandbox'), (gate) => {
        const verdict = gate.checkCapability('canWrite', { scope: 't' });
        assert(verdict.allowed === false, 'an absent sandbox must deny by default: ' + JSON.stringify(verdict));
        assert(verdict.code === 'GATE_SANDBOX_NOT_CONFIGURED', 'wrong refusal code: ' + JSON.stringify(verdict));
        // The seam is new with this round; absent must never be recorded on it.
        if (typeof gate._sandboxLoadError === 'function') {
            assert(gate._sandboxLoadError() === null, 'absence must not be recorded as a load failure: ' + JSON.stringify(gate._sandboxLoadError()));
        }
    });
});

check('G1b explicit VANT_GATE_STRICT=0 restores the legacy absent-sandbox allow', () => {
    process.env.VANT_GATE_STRICT = '0';
    try {
        withBrokenSandbox(() => moduleNotFound('./sandbox'), (gate) => {
            const verdict = gate.checkCapability('canWrite', { scope: 't' });
            assert(verdict.allowed === true, 'legacy opt-out must allow an absent sandbox: ' + JSON.stringify(verdict));
        });
    } finally {
        delete process.env.VANT_GATE_STRICT;
    }
});

check('G2 a missing transitive dependency refuses instead of allowing', () => {
    withBrokenSandbox(() => moduleNotFound('left-pad'), (gate) => {
        const verdict = gate.checkCapability('canWrite', { scope: 't' });
        assert(verdict.allowed === false, 'a broken sandbox read as allowed: ' + JSON.stringify(verdict));
        assert(verdict.code === 'GATE_SANDBOX_UNAVAILABLE', 'no refusal code: ' + JSON.stringify(verdict));
        assert(/left-pad/.test(verdict.error || ''), 'the cause was not named: ' + JSON.stringify(verdict));
    });
});

check('G3 a sandbox that throws a syntax error refuses instead of allowing', () => {
    withBrokenSandbox(() => {
        const e = new SyntaxError('Unexpected token } in lib/sandbox.js');
        return e;
    }, (gate) => {
        const verdict = gate.checkCapability('canRead', { scope: 't' });
        assert(verdict.allowed === false, 'a syntax-broken sandbox read as allowed: ' + JSON.stringify(verdict));
        assert(verdict.code === 'GATE_SANDBOX_UNAVAILABLE', 'no refusal code: ' + JSON.stringify(verdict));
        assert(/Unexpected token/.test(verdict.error || ''), 'the cause was not named: ' + JSON.stringify(verdict));
    });
});

check('G4 an untouched stub passed explicitly is denied by default', () => {
    delete require.cache[GATE_PATH];
    const gate = require(GATE_PATH);
    const stub = new realSandbox.Sandbox();
    const verdict = gate.checkCapability('canWrite', { scope: 't', sandbox: stub });
    assert(verdict.allowed === false, 'the untouched stub must deny by default: ' + JSON.stringify(verdict));
    assert(verdict.code === 'GATE_SANDBOX_NOT_CONFIGURED', 'wrong refusal code: ' + JSON.stringify(verdict));
});

check('G4b explicit VANT_GATE_STRICT=0 restores the legacy untouched-stub allow', () => {
    process.env.VANT_GATE_STRICT = '0';
    try {
        delete require.cache[GATE_PATH];
        const gate = require(GATE_PATH);
        const stub = new realSandbox.Sandbox();
        const verdict = gate.checkCapability('canWrite', { scope: 't', sandbox: stub });
        assert(verdict.allowed === true, 'the legacy opt-out must allow the untouched stub: ' + JSON.stringify(verdict));
    } finally {
        delete process.env.VANT_GATE_STRICT;
    }
});

check('G5 control: an explicitly configured sandbox still decides', () => {
    delete require.cache[GATE_PATH];
    const gate = require(GATE_PATH);
    const deny = new realSandbox.Sandbox();
    deny.setCapabilities({ canWrite: false, canRead: true });
    assert(gate.checkCapability('canWrite', { scope: 't', sandbox: deny }).allowed === false,
        'an explicit deny was not enforced');
    assert(gate.checkCapability('canRead', { scope: 't', sandbox: deny }).allowed === true,
        'an explicit allow was not honoured');
});

// Leave the real module cached for anything that runs after this file.
delete require.cache[GATE_PATH];
require(GATE_PATH);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
