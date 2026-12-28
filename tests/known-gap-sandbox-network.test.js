#!/usr/bin/env node
/**
 * Known-gap pins for the sandbox posture and boot network floor
 * (T1133-VANT-HQXQJ).
 *
 *   K1  a read-only boot configures an explicit posture: canNetwork is named
 *       false, gate enforces the posture, and sync refuses typed
 *   K2  a boot that names network explicitly sets canNetwork true and sync runs
 *   K3  a host-configured sandbox keeps its own verdicts through boot
 *   K4  an untouched standalone sandbox denies by default (GATE_SANDBOX_NOT_CONFIGURED),
 *       then a read-only boot configures the same sandbox and enforces its limits
 *   K5  sandbox zero defaults: circuitTimeout 0 and timeout 0 survive, while
 *       absent values keep the 30000 ms defaults
 *
 * Isolated: every case runs in a child process with a throwaway brain.
 *
 * Run: node tests/known-gap-sandbox-network.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');

const SB = JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'));
const SYNC = JSON.stringify(path.join(ROOT, 'lib', 'sync.js'));
const BOOT = JSON.stringify(path.join(ROOT, 'lib', 'boot.js'));
const GATE = JSON.stringify(path.join(ROOT, 'lib', 'gate.js'));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kgsn-'));
fs.mkdirSync(path.join(scratch, 'models', 'private', 'kgsn'), { recursive: true });
const env = { ...process.env, VANT_BRAIN: 'kgsn', VANT_GATE_QUIET: '0' };
delete env.VANT_GATE_STRICT;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

(async () => {
    console.log('known-gap sandbox/network posture (T1133-VANT-HQXQJ)');

    await test('K1: a read-only boot names canNetwork false, enforces the gate and refuses sync', async () => {
        const out = await runNode(`
            (async () => {
                await require(${BOOT}).init({ taskId: 'kgsn', scopes: ['read'], debug: false });
                const sandboxMod = require(${SB});
                const sb = sandboxMod.defaultSandbox;
                const gate = require(${GATE});
                const caps = sb.getCapabilities();
                const write = gate.checkCapability('canWrite', { scope: 'kg' }).allowed;
                const network = gate.checkCapability('canNetwork', { scope: 'kg' }).allowed;
                let syncCode = 'ALLOWED';
                try { require(${SYNC})._checkNetwork(); } catch (e) { syncCode = e.code || 'THREW'; }
                console.log('K1 ' + JSON.stringify({
                    configured: sb._explicitlyConfigured === true,
                    posture: sandboxMod.capabilityPosture ? sandboxMod.capabilityPosture() : null,
                    caps,
                    write, network, syncCode
                }));
            })();
        `, { cwd: scratch, env, timeoutMs: 60000 });
        const m = /K1 (\{.*\})/.exec(out);
        assert.ok(m, 'no K1 result: ' + out);
        const r = JSON.parse(m[1]);
        assert.strictEqual(r.configured, true, 'boot must mark the sandbox explicitly configured');
        assert.strictEqual(r.posture && r.posture.configured, true, 'capabilityPosture must see the boot posture');
        assert.strictEqual(r.caps.canNetwork, false, 'boot must name canNetwork false without the network scope');
        assert.strictEqual(r.caps.canWrite, false, 'read-only boot must name canWrite false');
        assert.strictEqual(r.write, false, 'gate must enforce the read-only posture');
        assert.strictEqual(r.network, false, 'gate must enforce canNetwork false');
        assert.strictEqual(r.syncCode, 'NETWORK_DENIED', 'sync must refuse a boot without network scope');
    });

    await test('K2: a boot naming network explicitly sets canNetwork true and sync runs', async () => {
        const out = await runNode(`
            (async () => {
                await require(${BOOT}).init({ taskId: 'kgsn', scopes: ['read', 'network'], debug: false });
                const sb = require(${SB}).defaultSandbox;
                const caps = sb.getCapabilities();
                let syncCode = 'ALLOWED';
                try { require(${SYNC})._checkNetwork(); } catch (e) { syncCode = e.code || 'THREW'; }
                console.log('K2 ' + JSON.stringify({
                    configured: sb._explicitlyConfigured === true,
                    canNet: sb.can('canNetwork'),
                    capNet: caps.canNetwork,
                    syncCode
                }));
            })();
        `, { cwd: scratch, env, timeoutMs: 60000 });
        const m = /K2 (\{.*\})/.exec(out);
        assert.ok(m, 'no K2 result: ' + out);
        const r = JSON.parse(m[1]);
        assert.strictEqual(r.configured, true);
        assert.strictEqual(r.canNet, true);
        assert.strictEqual(r.capNet, true, 'boot must name canNetwork true explicitly');
        assert.strictEqual(r.syncCode, 'ALLOWED');
    });

    await test('K3: a host-configured sandbox keeps its own verdicts through boot', async () => {
        const out = await runNode(`
            (async () => {
                const sb = require(${SB}).defaultSandbox;
                sb.setCapabilities({ canRead: true, canWrite: true, canNetwork: false });
                await require(${BOOT}).init({ taskId: 'kgsn', scopes: ['read', 'network'], debug: false });
                let syncCode = 'ALLOWED';
                try { require(${SYNC})._checkNetwork(); } catch (e) { syncCode = e.code || 'THREW'; }
                console.log('K3 ' + JSON.stringify({
                    canWrite: sb.can('canWrite'),
                    canNet: sb.can('canNetwork'),
                    capNet: sb.getCapabilities().canNetwork,
                    syncCode
                }));
            })();
        `, { cwd: scratch, env, timeoutMs: 60000 });
        const m = /K3 (\{.*\})/.exec(out);
        assert.ok(m, 'no K3 result: ' + out);
        const r = JSON.parse(m[1]);
        assert.strictEqual(r.canWrite, true, 'boot must not narrow a host write grant');
        assert.strictEqual(r.canNet, false, 'boot must not override a host network denial');
        assert.strictEqual(r.capNet, false);
        assert.strictEqual(r.syncCode, 'NETWORK_DENIED');
    });

    await test('K4: untouched sandbox denies by default, then a read-only boot configures and enforces it', async () => {
        const out = await runNode(`
            const gate = require(${GATE});
            const sb = require(${SB}).defaultSandbox;
            const before = gate.checkCapability('canWrite', { scope: 'kg' });
            const beforeNet = gate.checkCapability('canNetwork', { scope: 'kg' });
            (async () => {
                await require(${BOOT}).init({ taskId: 'kgsn', scopes: ['read'], debug: false });
                const afterRead = gate.checkCapability('canRead', { scope: 'kg' }).allowed;
                const after = gate.checkCapability('canWrite', { scope: 'kg' }).allowed;
                const afterNet = gate.checkCapability('canNetwork', { scope: 'kg' }).allowed;
                console.log('K4 ' + JSON.stringify({
                    before: before.allowed, beforeCode: before.code,
                    beforeNet: beforeNet.allowed, beforeNetCode: beforeNet.code,
                    afterRead, after, afterNet, configured: sb._explicitlyConfigured === true
                }));
            })();
        `, { cwd: scratch, env, timeoutMs: 60000 });
        const m = /K4 (\{.*\})/.exec(out);
        assert.ok(m, 'no K4 result: ' + out);
        const r = JSON.parse(m[1]);
        assert.strictEqual(r.before, false, 'unset default must deny the untouched write gate');
        assert.strictEqual(r.beforeCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.beforeNet, false, 'unset default must deny the untouched network gate');
        assert.strictEqual(r.beforeNetCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.configured, true);
        assert.strictEqual(r.afterRead, true, 'boot must permit reads under the read scope');
        assert.strictEqual(r.after, false, 'boot must enforce its explicit write posture');
        assert.strictEqual(r.afterNet, false, 'boot must enforce the explicit network posture');
    });

    await test('K5: sandbox zero timeouts survive while absent values keep the 30000 ms default', async () => {
        const out = await runNode(`
            const { Sandbox } = require(${SB});
            const zero = new Sandbox({ circuitTimeout: 0, timeout: 0 });
            const absent = new Sandbox();
            console.log('K5 ' + JSON.stringify({
                zeroCircuit: zero._circuitTimeout,
                zeroTimeout: zero.timeout,
                defaultCircuit: absent._circuitTimeout,
                defaultTimeout: absent.timeout
            }));
        `, { cwd: scratch, env, timeoutMs: 30000 });
        const m = /K5 (\{.*\})/.exec(out);
        assert.ok(m, 'no K5 result: ' + out);
        const r = JSON.parse(m[1]);
        assert.strictEqual(r.zeroCircuit, 0, 'circuitTimeout 0 must not collapse to 30000');
        assert.strictEqual(r.zeroTimeout, 0, 'timeout 0 must not collapse to 30000');
        assert.strictEqual(r.defaultCircuit, 30000);
        assert.strictEqual(r.defaultTimeout, 30000);
    });

    fs.rmSync(scratch, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
