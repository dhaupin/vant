#!/usr/bin/env node
/**
 * Round 60 pins - a sandbox that LOADED but cannot be asked must not read as
 * "no sandbox in this process".
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round60-gatenull.test.js
 *
 * THE DEFECT (two halves, one class: corruption read as absence):
 *
 *  1. lib/gate.js `_getSandboxMod()` recorded an unavailable sandbox only when
 *     the require THREW. A module that resolved but handed back a partial or
 *     foreign export (an early-exports object, a bundler shim, a cached stub, a
 *     defaultSandbox whose can() is gone) left `_sandboxLoadError` null, so
 *     `checkCapability()` answered `{ allowed: true }` - the documented
 *     STANDALONE posture - and `getSandbox()` answered null. Every caller that
 *     reads the null as "nothing to enforce" (`if (sandbox && sandbox.canX())`,
 *     `if (!sandbox) return;`) then skipped its check.
 *  2. lib/sandbox.js `canBrain()` judged the STATIC DEFAULT_CAPABILITIES table
 *     instead of the instance, so a sandbox locked with canRead:false still
 *     answered canBrain('read') === true, and a host that granted canWrite
 *     still got false.
 *
 *   P1  a resolved-but-unusable module makes checkCapability DENY       (was: allow)
 *   P2  the same state makes getSandbox() a refusing stand-in, not null (was: null)
 *   P3  a mid-load partial is still transient: allow, null (CONTROL)
 *   P4  a genuinely absent sandbox denies by default (refusing stand-in);
 *       explicit VANT_GATE_STRICT=0 restores the legacy allow, null (CONTROL)
 *   P5  a module that throws still denies with its cause (CONTROL)
 *   P6  canBrain('read') honours a configured canRead:false            (was: true)
 *   P7  canBrain('write') honours a granted canWrite:true              (was: false)
 *   P8  the untouched default still reads read=true, write=false (CONTROL)
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// ==================== CHILD: one scenario in a fresh module registry ====================
function childMain() {
    const Module = require('module');
    const SANDBOX = path.join(process.env.VANT_TEST_ROOT, 'lib', 'sandbox.js');
    const mode = process.env.VANT_GATE_MODE;
    const out = { mode };

    const seed = (exports, loaded) => {
        const key = require.resolve(SANDBOX);
        require.cache[key] = {
            id: key,
            filename: key,
            loaded,
            exports,
            children: [],
            paths: Module._nodeModulePaths(path.dirname(key))
        };
    };

    if (mode === 'partial') seed({ canRead: () => false, canWrite: () => false }, true);
    if (mode === 'midload') seed({ canRead: () => false, canWrite: () => false }, false);
    if (mode === 'absent' || mode === 'broken') {
        const origLoad = Module._load;
        Module._load = function (request, parent) {
            if (request === './sandbox' && parent && /gate\.js$/.test(parent.filename)) {
                if (mode === 'absent') {
                    const e = new Error("Cannot find module './sandbox'");
                    e.code = 'MODULE_NOT_FOUND';
                    throw e;
                }
                throw new SyntaxError('Unexpected token in the sandbox module');
            }
            return origLoad.apply(this, arguments);
        };
    }

    const gate = require(path.join(process.env.VANT_TEST_ROOT, 'lib', 'gate.js'));
    const verdict = gate.checkCapability('canWrite', { scope: 'round60-test' });
    out.allowed = verdict.allowed === true;
    out.code = verdict.code || null;
    out.error = verdict.error || null;

    const sb = gate.getSandbox();
    out.nullish = sb === null || sb === undefined;
    if (!out.nullish) {
        out.can = typeof sb.can === 'function' ? sb.can('canWrite') : null;
        out.unavailable = sb._sandboxUnavailable ? sb._sandboxUnavailable.code : null;
        out.configured = sb._explicitlyConfigured === true;
    }

    process.stdout.write(JSON.stringify(out));
    process.exit(0);
}

// ==================== PARENT ====================
let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function child(mode, extraEnv = {}) {
    const env = {
        ...process.env,
        VANT_BRAIN: '',
        VANT_TEST_ROOT: ROOT,
        VANT_GATE_CHILD: '1',
        VANT_GATE_MODE: mode,
        VANT_GATE_QUIET: '1'
    };
    delete env.VANT_GATE_STRICT;
    Object.assign(env, extraEnv);
    const res = spawnSync(process.execPath, [__filename], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env
    });
    if (res.error) throw new Error('child ' + mode + ' failed to run: ' + res.error.message);
    if (res.status !== 0) {
        throw new Error('child ' + mode + ' exited ' + res.status + ': ' + String(res.stderr || '').slice(0, 300));
    }
    try {
        return JSON.parse(res.stdout);
    } catch (e) {
        throw new Error('child ' + mode + ' printed no JSON: ' + String(res.stdout).slice(0, 200));
    }
}

async function main() {
    await check('P1 a resolved-but-unusable sandbox module makes the gate DENY', async () => {
        const out = child('partial');
        assert(out.allowed === false,
            'checkCapability answered allowed for a module with no usable sandbox (code=' + out.code + ')');
        assert(out.code === 'GATE_SANDBOX_UNAVAILABLE', 'the refusal is not named: ' + out.code);
    });

    await check('P2 getSandbox() answers a refusing stand-in, not null, when the module is unusable', async () => {
        const out = child('partial');
        assert(out.nullish === false,
            'getSandbox() answered null for a present-but-unusable module - callers read that as "nothing to enforce"');
        assert(out.can === false, 'the stand-in allowed canWrite (answered ' + JSON.stringify(out.can) + ')');
        assert(out.unavailable === 'GATE_SANDBOX_UNAVAILABLE',
            'the stand-in does not say what happened: ' + JSON.stringify(out.unavailable));
        assert(out.configured === true, 'the stand-in does not look configured, so a caller would read it as the stub');
    });

    await check('P3 a mid-load partial stays transient: allow, null (CONTROL)', async () => {
        const out = child('midload');
        assert(out.allowed === true, 'the require-circle transient was denied (code=' + out.code + ')');
        assert(out.nullish === true, 'a mid-load partial produced a sandbox object');
    });

    await check('P4 a genuinely absent sandbox denies by default (CONTROL)', async () => {
        const out = child('absent');
        assert(out.allowed === false, 'the default posture must deny an absent sandbox');
        assert(out.code === 'GATE_SANDBOX_NOT_CONFIGURED', 'the refusal is not named: ' + out.code);
        assert(out.nullish === false, 'default getSandbox() must return a refusing stand-in');
        assert(out.unavailable === 'GATE_SANDBOX_NOT_CONFIGURED', 'wrong stand-in code: ' + out.unavailable);
    });

    await check('P4b explicit VANT_GATE_STRICT=0 restores the legacy absent posture (CONTROL)', async () => {
        const out = child('absent', { VANT_GATE_STRICT: '0' });
        assert(out.allowed === true, 'legacy opt-out must allow an absent sandbox');
        assert(out.nullish === true, 'legacy absent sandbox accessor stays null');
    });

    await check('P5 a module that throws on load still denies with a named code (CONTROL)', async () => {
        const out = child('broken');
        assert(out.allowed === false, 'a sandbox module that threw on load answered allowed');
        assert(out.code === 'GATE_SANDBOX_UNAVAILABLE', 'the refusal is not named: ' + out.code);
        assert(/sandbox module/.test(String(out.error)), 'the cause was dropped: ' + out.error);
    });

    const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
    const sb = sandboxMod.defaultSandbox;
    const snapshot = () => ({
        capabilities: { ...sb.capabilities },
        scopes: [...sb.scopes],
        flag: sb._explicitlyConfigured
    });
    const restore = (s) => {
        sb.capabilities = { ...s.capabilities };
        sb.scopes = [...s.scopes];
        sb._explicitlyConfigured = s.flag;
    };

    await check('P8 the untouched default sandbox still reads read=true, write=false (CONTROL)', async () => {
        assert(sandboxMod.canBrain('read') === true, 'a stock canBrain(read) is false');
        assert(sandboxMod.canBrain('write') === false, 'a stock canBrain(write) is true');
    });

    await check('P6 canBrain(read) honours a configured canRead:false', async () => {
        const was = snapshot();
        try {
            sb.setCapabilities({ canRead: false });
            assert(sandboxMod.canBrain('read') === false,
                'the static table answered true for a sandbox the operator locked with canRead:false');
            assert(sandboxMod.canBrain('list') === false, 'canBrain(list) maps to canRead and must follow it');
        } finally {
            restore(was);
        }
    });

    await check('P7 canBrain(write) honours a granted canWrite:true', async () => {
        const was = snapshot();
        try {
            sb.setCapabilities({ canWrite: true });
            assert(sandboxMod.canBrain('write') === true,
                'a granted canWrite was still refused by canBrain (the static table is all it read)');
        } finally {
            restore(was);
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

if (process.env.VANT_GATE_CHILD === '1') {
    childMain();
} else {
    main();
}
