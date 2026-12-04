#!/usr/bin/env node
/**
 * (#448) `canNetwork` is a capability, not decoration.
 *
 * `lib/sync.js _checkNetwork` was the last survivor of the r10 swallowed-throw
 * class. It stayed fail-open because the capability could never be true, so
 * the refusal was unreachable: enforcing it would have refused every sync.
 * The class is closed now, and these pins hold BOTH halves of that:
 *
 *   N1  a stock install (no boot, no config) still syncs - no new refusals
 *   N2  vant's own boot floor (read/write/execute) is not an operator deny,
 *       so a booted stock install still syncs (the naive gate flip failed here)
 *   N3  a sandbox the HOST configured without canNetwork refuses, typed
 *   N4  the refusal reaches the real entry point (sync.push), not just the probe
 *   N5  a durable `network` grant re-allows it, read back from the ledger
 *   N6  `vant org grant --scopes ...,network --persist` writes the CAPABILITY
 *       every gate reads, not just a scope nothing consults
 *
 * Isolated: every child runs in a throwaway cwd/brain, so the grants ledger
 * and the scratch models tree never touch the checkout.
 *
 * Run: node tests/sync-network-gate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode, runBin } = require('./_child');

const SB = JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'));
const SYNC = JSON.stringify(path.join(ROOT, 'lib', 'sync.js'));
const BOOT = JSON.stringify(path.join(ROOT, 'lib', 'boot.js'));
const PG = JSON.stringify(path.join(ROOT, 'lib', 'persistent-grants.js'));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-net448-'));
fs.mkdirSync(path.join(scratch, 'models', 'private', 'net448'), { recursive: true });
const env = { ...process.env, VANT_BRAIN: 'net448' };
env.VANT_GATE_QUIET = '0';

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
    console.log('sync-network-gate (#448)');

    await test('N1: a stock install syncs (untouched stub, no refusal)', async () => {
        const out = await runNode(`
            const sync = require(${SYNC});
            sync._checkNetwork();
            console.log('ALLOWED');
        `, { cwd: scratch, env });
        assert.match(out, /ALLOWED/);
    });

    await test('N2: the boot floor is not an operator deny (booted stock install syncs)', async () => {
        const out = await runNode(`
            (async () => {
                await require(${BOOT}).init({ taskId: 'net448', scopes: ['read'], debug: false });
                const sb = require(${SB}).defaultSandbox;
                require(${SYNC})._checkNetwork();
                console.log('ALLOWED gui=' + sb._explicitlyConfigured + ' floor=' + sb._bootConfigured +
                    ' canNet=' + sb.can('canNetwork') + ' scopes=' + sb.scopes.join(','));
            })();
        `, { cwd: scratch, env, timeoutMs: 60000 });
        assert.match(out, /ALLOWED/);
        assert.match(out, /gui=true floor=true/, 'boot must record its own floor, not an operator posture');
        assert.match(out, /canNet=false/, 'control: a stock boot grants no network capability');
    });

    await test('N3: a host-configured sandbox without canNetwork refuses, naming the capability', async () => {
        const out = await runNode(`
            const sb = require(${SB}).defaultSandbox;
            sb.setCapabilities({ canRead: true, canWrite: true });
            try { require(${SYNC})._checkNetwork(); console.log('ALLOWED'); }
            catch (e) { console.log('THREW ' + (e.code || 'no-code') + ' :: ' + e.message); }
        `, { cwd: scratch, env });
        assert.match(out, /THREW NETWORK_DENIED/);
        assert.match(out, /canNetwork/, 'the refusal must name the capability');
        assert.doesNotMatch(out, /ALLOWED/);
    });

    await test('N4: the refusal reaches the real entry point (sync.push)', async () => {
        const out = await runNode(`
            const sb = require(${SB}).defaultSandbox;
            sb.setCapabilities({ canRead: true, canWrite: true });
            require(${SYNC}).pushAll()
                .then(() => console.log('RESOLVED'))
                .catch((e) => console.log('THREW ' + (e.code || 'no-code')));
        `, { cwd: scratch, env, timeoutMs: 60000 });
        assert.match(out, /THREW NETWORK_DENIED/, 'push must refuse before it touches a provider');
        assert.doesNotMatch(out, /RESOLVED/);
    });

    await test('N5: a durable network grant re-allows the network half', async () => {
        const out = await runNode(`
            const sb = require(${SB}).defaultSandbox;
            sb.setCapabilities({ canRead: true, canWrite: true });
            new (require(${PG}).PersistentGrants)().persist({
                capability: 'canNetwork', scope: 'network', grantor: 'net448-pin'
            });
            const can = sb.can('canNetwork');
            require(${SYNC})._checkNetwork();
            console.log('CAN=' + can + ' ALLOWED');
        `, { cwd: scratch, env });
        assert.match(out, /CAN=true/, 'the ledger grant must widen the union verdict');
        assert.match(out, /ALLOWED/);
    });

    await test('N6: `org grant --scopes ...,network --persist` writes the capability', async () => {
        // Its OWN scratch root: N5 already wrote a canNetwork row into the
        // shared one, and a pin that can be satisfied by another test's state
        // is not a pin.
        const cliScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-net448-cli-'));
        const cliEnv = { ...env, VANT_BRAIN: 'net448cli' };
        const out = await runBin(path.join(ROOT, 'bin', 'org.js'),
            ['grant', '--session-only', '--scopes', 'read,write,network', '--persist'], { cwd: cliScratch, env: cliEnv });
        assert.match(out, /persisted to durable grants ledger/);
        const ledger = path.join(cliScratch, 'models', 'private', 'net448cli', 'grants.jsonl');
        const rows = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        assert.ok(rows.some((r) => r.op === 'persist' && r.capability === 'canNetwork'),
            'a granted network scope must persist canNetwork; rows=' + JSON.stringify(rows.map((r) => r.capability)));
        fs.rmSync(cliScratch, { recursive: true, force: true });
    });

    fs.rmSync(scratch, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
