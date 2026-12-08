#!/usr/bin/env node
/**
 * Round 62 pins (lane 2) - health and secret read gates: a sandbox that is
 * PRESENT but cannot be asked must not read as "no sandbox in this process".
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round62-healthsecret.test.js
 *
 * THE DEFECT: both modules lazy-required './sandbox' inside a swallowing
 * try/catch and judged the result themselves.
 *   - lib/health.js `_checkRead()` skipped the check entirely when the require
 *     threw (`_getSandbox()` answered null), so a broken sandbox module read
 *     as the documented standalone posture, which ALLOWS.
 *   - lib/secret.js `_checkSecurity()` had the same swallow plus a truthiness
 *     fallback (`typeof canRead === 'function' ? !canRead() : !canRead`) that
 *     judged a non-function property instead of the capability verdict.
 * `lib/gate.js` is the one policy owner: it refuses (GATE_SANDBOX_UNAVAILABLE)
 * when the sandbox module is present but unusable, keeps the untouched default
 * stub's standalone posture, and asks `can()` (sudo task scopes + durable
 * grants) rather than one static property. Both modules now delegate to it.
 *
 * PINS
 *   T1 secret refuses when the sandbox module FAILS TO LOAD            (was: read the env secret)
 *   T2 health refuses when the sandbox module FAILS TO LOAD            (was: ran the checks)
 *   T3 secret refuses when the sandbox module resolves to an UNUSABLE
 *      export (presence without a verdict)                             (was: read the env secret)
 *   T4 secret still enforces an explicit canRead:false                  (CONTROL)
 *   T5 secret keeps the untouched-default allow posture                 (CONTROL)
 *   T6 health keeps the untouched-default allow posture                 (CONTROL)
 *   T7 both keep the union semantics: a sudo-granted read is honoured
 *      while the static capability is false                             (CONTROL)
 *
 * T1-T3 are the discriminating pins (each fails against the HEAD versions of
 * lib/health.js / lib/secret.js). T4-T7 hold in both trees on purpose: a fix
 * that over-tightens a stock install, drops the stub posture, or loses the
 * sudo/static union fails them.
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SECRET_VALUE = 'r62-pin-value';

// ==================== CHILD: one scenario in a fresh module registry ====================
async function childMain() {
    const Module = require('module');
    const mode = process.env.VANT_R62_MODE;
    const out = { mode };
    const sandboxPath = path.join(ROOT, 'lib', 'sandbox.js');

    const seed = (exports, loaded) => {
        const key = require.resolve(sandboxPath);
        require.cache[key] = {
            id: key,
            filename: key,
            loaded,
            exports,
            children: [],
            paths: Module._nodeModulePaths(path.dirname(key))
        };
    };

    // 'broken': the sandbox module cannot be loaded from the modules that ask.
    if (mode.startsWith('broken')) {
        const origLoad = Module._load;
        Module._load = function (request, parent) {
            if (request === './sandbox' && parent &&
                /(gate|health|secret)\.js$/.test(parent.filename)) {
                throw new SyntaxError('Unexpected token in the sandbox module');
            }
            return origLoad.apply(this, arguments);
        };
    }
    // 'partial': the sandbox module resolves, but exports no usable verdict.
    if (mode.startsWith('partial')) seed({ canRead: () => true }, true);

    // Isolate health's own gate from the pipeline's (which has its own gate
    // and would refuse first). Patching the run wrapper keeps the check under
    // test the only one.
    if (mode.endsWith('health')) {
        const pipeline = require(path.join(ROOT, 'lib', 'pipeline'));
        pipeline.run = async (_meta, fn) => fn();
    }

    const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
    const sb = sandboxMod.defaultSandbox;

    if (mode.startsWith('sudo')) {
        const sudo = require(path.join(ROOT, 'lib', 'sudo'));
        const taskId = 'r62-lane2';
        try { sudo.deleteTask(taskId); } catch (e) { /* not there */ }
        sudo.createTask(taskId, ['read']);
        sb.agentId = taskId;
        sb.setCapabilities({ canRead: false });
        out.staticRead = sb.canRead();
        out.canRead = sb.can('canRead');
    }
    if (mode.startsWith('deny')) sb.setCapabilities({ canRead: false });
    if (mode.startsWith('allow')) { /* untouched default stub */ }

    if (mode.endsWith('secret')) {
        try {
            out.ok = true;
            out.value = await require(path.join(ROOT, 'lib', 'secret')).get('brain');
        } catch (e) {
            out.ok = false;
            out.code = e && e.code || null;
            out.message = e && e.message || String(e);
        }
    } else {
        try {
            await require(path.join(ROOT, 'lib', 'health')).runChecks();
            out.ok = true;
        } catch (e) {
            out.ok = false;
            out.code = e && e.code || null;
            out.message = e && e.message || String(e);
        }
    }

    if (mode.startsWith('sudo')) {
        try { require(path.join(ROOT, 'lib', 'sudo')).deleteTask('r62-lane2'); } catch (e) { /* best effort */ }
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

function child(mode) {
    const res = spawnSync(process.execPath, [__filename], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_TEST_ROOT: ROOT,
            VANT_R62_CHILD: '1',
            VANT_R62_MODE: mode,
            VANT_GATE_QUIET: '1',
            VANT_BRAIN_PASSWORD: SECRET_VALUE
        }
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
    await check('T1 secret refuses when the sandbox module fails to load', async () => {
        const out = child('broken-secret');
        assert(out.ok === false,
            'secret handed back the env secret while no sandbox policy could be read (value=' + JSON.stringify(out.value) + ')');
        assert(out.code === 'CAPABILITY_NOT_ALLOWED', 'the refusal is not the module\'s typed code: ' + out.code);
    });

    await check('T2 health refuses when the sandbox module fails to load', async () => {
        const out = child('broken-health');
        assert(out.ok === false,
            'health ran its checks while no sandbox policy could be read');
        assert(out.code === 'STORAGE_READ_DENIED', 'the refusal is not the health read code: ' + out.code);
    });

    await check('T3 secret refuses when the sandbox module resolves to an unusable export', async () => {
        const out = child('partial-secret');
        assert(out.ok === false,
            'a partial sandbox export (presence without a verdict) read as "no sandbox" and allowed the read');
        assert(out.code === 'CAPABILITY_NOT_ALLOWED', 'the refusal is not the module\'s typed code: ' + out.code);
    });

    await check('T4 secret still enforces an explicit canRead:false (CONTROL)', async () => {
        const out = child('deny-secret');
        assert(out.ok === false, 'an explicitly configured canRead:false allowed a secret read');
        assert(out.code === 'CAPABILITY_NOT_ALLOWED', 'the refusal is not the module\'s typed code: ' + out.code);
    });

    await check('T5 secret keeps the untouched-default allow posture (CONTROL)', async () => {
        const out = child('allow-secret');
        assert(out.ok === true, 'the documented standalone posture was denied: ' + out.message);
        assert(out.value === SECRET_VALUE, 'the env secret was not returned: ' + JSON.stringify(out.value));
    });

    await check('T6 health keeps the untouched-default allow posture (CONTROL)', async () => {
        const out = child('allow-health');
        assert(out.ok === true, 'the documented standalone posture was denied: ' + out.message);
    });

    await check('T7 both keep the sudo/static union: a sudo-granted read is honoured (CONTROL)', async () => {
        const s = child('sudo-secret');
        assert(s.staticRead === false, 'the setup did not produce a static canRead()===false');
        assert(s.canRead === true, 'the setup did not produce a sudo-granted canRead');
        assert(s.ok === true, 'a sudo-granted read was refused by secret: ' + s.message);
        assert(s.value === SECRET_VALUE, 'the sudo path did not return the env secret');
        const h = child('sudo-health');
        assert(h.ok === true, 'a sudo-granted read was refused by health: ' + h.message);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

if (process.env.VANT_R62_CHILD === '1') {
    childMain().catch(e => {
        process.stdout.write(JSON.stringify({ ok: false, code: 'CHILD_CRASH', message: e && e.message }));
        process.exit(0);
    });
} else {
    main();
}
