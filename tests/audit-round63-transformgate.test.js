#!/usr/bin/env node
/**
 * Round 63 pins (lane 2) - lib/transform.js security chain: an enforcement
 * verdict, not the static capability table.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round63-transformgate.test.js
 *
 * THE DEFECT: `_checkSecurity()` asked `sandbox.getCapabilities()` and refused
 * when `caps.canRead` was false. That is the STATIC table:
 *   - a read allowed by a sudo task scope (or a durable grant) was still
 *     refused, because the table never carries the sudo verdict;
 *   - every refusal answered `errors.CODES.UNKNOWN`, the same anonymous code
 *     for "denied", "sandbox present but unusable" and "no sandbox module".
 * `lib/gate.js` is the one policy owner: `checkCapability('canRead')` asks
 * `can()` (static caps + sudo + durable grants), allows the untouched default
 * stub with one advisory, and names the cause when the sandbox module is
 * present but cannot be asked. The module keeps its documented strictness for
 * a genuinely absent sandbox (it BLOCKS, unlike the gate's standalone allow).
 * `getLayerStatus()` also reported a broken sandbox as simply absent; it now
 * answers the gate's refusing stand-in and says why.
 *
 * PINS
 *   T1 a sudo-granted read is honoured while the static table says read:false
 *      (was: refused)                                                   [red pre-fix]
 *   T2 an explicit canRead:false refuses with a typed CAPABILITY code
 *      (was: the same refusal with code UNKNOWN)                        [red pre-fix]
 *   T3 a partial sandbox export names the cause (GATE_SANDBOX_UNAVAILABLE)
 *      instead of the anonymous capability message                      [red pre-fix]
 *   T4 getLayerStatus reports the unusable sandbox as unavailable,
 *      with its cause and no capability table                           [red pre-fix]
 *   T5 healthy tree: getLayerStatus reports the sandbox and no false
 *      "unavailable" claim                                             (CONTROL)
 *   T6 untouched default posture still runs the chain                   (CONTROL)
 *   T7 a genuinely absent sandbox module still BLOCKS with the
 *      module's own refusal (strictness preserved)                      (CONTROL)
 *
 * T1-T4 fail against HEAD lib/transform.js; T5-T7 hold in both trees on
 * purpose - a fix that bricked a stock install, dropped the strict absence
 * refusal, or lost the status fields fails them.
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// ==================== CHILD: one scenario in a fresh module registry ====================
async function childMain() {
    const Module = require('module');
    const mode = process.env.VANT_R63L2_MODE;
    const out = { mode };
    const sandboxPath = path.join(ROOT, 'lib', 'sandbox.js');

    const seed = (exports) => {
        const key = require.resolve(sandboxPath);
        require.cache[key] = {
            id: key,
            filename: key,
            loaded: true,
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
                /(gate|transform)\.js$/.test(parent.filename)) {
                throw new SyntaxError('Unexpected token in the sandbox module');
            }
            return origLoad.apply(this, arguments);
        };
    }
    // 'partial': the module resolves, but exports no usable verdict.
    if (mode.startsWith('partial')) seed({ canRead: () => true });

    const transform = require(path.join(ROOT, 'lib', 'transform'));

    if (mode.startsWith('sudo')) {
        const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
        const sb = sandboxMod.defaultSandbox;
        const sudo = require(path.join(ROOT, 'lib', 'sudo'));
        const taskId = 'r63-lane2';
        try { sudo.deleteTask(taskId); } catch (e) { /* not there */ }
        sudo.createTask(taskId, ['read']);
        sb.agentId = taskId;
        // The static table carries BOTH a `read` alias and `canRead`; the old
        // gate refused only when both were false, so set both to prove the
        // refusal came from the static table and the sudo grant overrides it.
        sb.setCapabilities({ read: false, canRead: false });
        const caps = sb.getCapabilities ? sb.getCapabilities() : {};
        out.staticCapsRead = !!(caps.read || caps.canRead);
        out.canRead = sb.can('canRead');
    }
    if (mode.startsWith('deny')) {
        require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: false });
    }

    if (mode.endsWith('status')) {
        try {
            out.status = transform.getLayerStatus();
            out.ok = true;
        } catch (e) {
            out.ok = false;
            out.code = e && e.code || null;
            out.message = e && e.message || String(e);
        }
    } else {
        try {
            await transform.gatherAgents();
            out.ok = true;
        } catch (e) {
            out.ok = false;
            out.code = e && e.code || null;
            out.message = e && e.message || String(e);
        }
    }

    if (mode.startsWith('sudo')) {
        try { require(path.join(ROOT, 'lib', 'sudo')).deleteTask('r63-lane2'); } catch (e) { /* best effort */ }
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
            VANT_R63L2_CHILD: '1',
            VANT_R63L2_MODE: mode,
            VANT_GATE_QUIET: '1'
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
    await check('T1 a sudo-granted read is honoured while the static table says read:false', async () => {
        const out = child('sudo-gather');
        assert(out.staticCapsRead === false, 'the setup did not produce a static read:false table');
        assert(out.canRead === true, 'the setup did not produce a sudo-granted canRead');
        assert(out.ok === true, 'a sudo-granted read was refused by the transform chain: ' + out.code + ' ' + out.message);
    });

    await check('T2 an explicit canRead:false refuses with a typed capability code', async () => {
        const out = child('deny-gather');
        assert(out.ok === false, 'an explicitly configured canRead:false allowed the transform chain');
        assert(out.code === 'CAPABILITY_NOT_ALLOWED',
            'the refusal kept the anonymous code instead of a capability code: ' + out.code);
    });

    await check('T3 a partial sandbox export names the cause', async () => {
        const out = child('partial-gather');
        assert(out.ok === false, 'a partial sandbox export read as a healthy one');
        assert(out.code === 'CAPABILITY_NOT_ALLOWED', 'the refusal is not the typed capability code: ' + out.code);
        assert(/GATE_SANDBOX_UNAVAILABLE/.test(String(out.message)),
            'the refusal does not name the unusable sandbox: ' + out.message);
    });

    await check('T4 getLayerStatus reports the unusable sandbox as unavailable', async () => {
        const out = child('partial-status');
        assert(out.ok === true, 'getLayerStatus threw on a partial sandbox export: ' + out.message);
        assert(out.status.sandbox === true, 'the present sandbox was reported as absent');
        assert(out.status.sandboxUnavailable && out.status.sandboxUnavailable.code === 'GATE_SANDBOX_UNAVAILABLE',
            'the unusable sandbox carries no named cause: ' + JSON.stringify(out.status.sandboxUnavailable));
        assert(out.status.sandboxCaps === null, 'a capability table was reported for an unusable sandbox');
    });

    await check('T5 healthy tree: getLayerStatus reports the sandbox and its caps (CONTROL)', async () => {
        const out = child('allow-status');
        assert(out.ok === true, 'getLayerStatus threw on a healthy tree: ' + out.message);
        assert(out.status.sandbox === true, 'the present sandbox was reported as absent');
        // Loose check on purpose: HEAD has no such field, so this control must
        // hold in both trees (a missing field is not an "unavailable" claim).
        assert(out.status.sandboxUnavailable == null, 'a healthy sandbox was reported as unavailable');
        assert(out.status.sandboxCaps && out.status.sandboxCaps.canRead === true,
            'the capability table is missing or wrong: ' + JSON.stringify(out.status.sandboxCaps));
    });

    await check('T6 untouched default posture still runs the chain (CONTROL)', async () => {
        const out = child('allow-gather');
        assert(out.ok === true, 'the documented standalone posture was denied: ' + out.code + ' ' + out.message);
    });

    await check('T7 a genuinely absent sandbox module still BLOCKS (CONTROL)', async () => {
        const out = child('broken-gather');
        assert(out.ok === false, 'the chain ran with no sandbox module at all');
        assert(out.code === 'UNKNOWN', 'the module\'s own absence refusal code changed: ' + out.code);
        assert(/sandbox module not available/.test(String(out.message)),
            'the module\'s own absence refusal message changed: ' + out.message);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

if (process.env.VANT_R63L2_CHILD === '1') {
    childMain().catch(e => {
        process.stdout.write(JSON.stringify({ ok: false, code: 'CHILD_CRASH', message: e && e.message }));
        process.exit(0);
    });
} else {
    main();
}
