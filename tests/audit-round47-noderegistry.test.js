#!/usr/bin/env node
/**
 * Audit round 47 pins — the peer registry must not answer a node it did not
 * persist.
 *
 * Measured red (persistence recon): `node-registry.register()` called
 * `stateStore.persistMerged(...)` fire-and-forget and returned
 * `{id:'node_1', host, port, status:'alive', …}` regardless. With
 * `sandbox.setScopes(['read'])` the node listed, no state file existed on disk,
 * and the only trace was a console warn — a peer that consensus's
 * vote-verification anchor counts could be a phantom. Every sibling registry
 * (agents, escrow hold, auth) already answers `persisted:false` + a code.
 *
 * The fix asks the capability gate BEFORE the row enters memory (a denied write
 * refuses by name and inserts nothing), and every other refusal (lock held,
 * disk corrupt, write failed) is answered by `registerAsync()` and ROLLS the
 * row back so `list()` cannot present it.
 *
 *   R47-1  read-only register answers `persisted:false` + `E_SAVE_REFUSED`,
 *          and the node is neither listed nor on disk      (discriminating)
 *   R47-2  an allowed `registerAsync()` answers `persisted:true`, lists, and
 *          the row is on disk                              (control)
 *   R47-3  an ASYNC refusal (lock held/disk corrupt) is named and the row is
 *          rolled back out of `list()`                     (discriminating)
 *   R47-4  `unregister()` on a persisted node still removes it from memory and
 *          disk                                            (control)
 *   R47-5  a heartbeat under a denied write answers
 *          `persisted:false` instead of a silent 'alive'   (discriminating)
 *
 * Isolated: a minted scratch brain (tests/scratch-brain.js) reaped on exit; the
 * checkout's brain is never read or written.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const CHILD_TIMEOUT_MS = 60000;

const { scratchBrain } = require('./scratch-brain');
const SCRATCH = 'r47-noderegistry-' + Date.now().toString(36);
scratchBrain(SCRATCH);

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

const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));

// getStore() answers the BASENAME plus a store bound to the directory; the
// file itself lives under the CURRENT brain (models/private/<brain>/state/…).
function statePath() {
    return path.join(ROOT, 'models', 'private', stateStore.currentBrain(), registry._stateFile);
}

function diskNodes() {
    const file = statePath();
    if (!fs.existsSync(file)) return null;
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(raw.nodes) ? raw.nodes : [];
    } catch (e) {
        return null;
    }
}

function names(rows) {
    return (rows || []).map((n) => n && n.name);
}

function childEnv() {
    return Object.assign({}, process.env, {
        VANT_BRAIN: SCRATCH,
        MODEL_PATH: '',
        VANT_GATE_QUIET: '1'
    });
}

/**
 * One child, two postures: an explicit write-capable sandbox registers a node,
 * then the same process loses canWrite (the read-scoped shape) and tries to
 * register another and to heartbeat the first.
 */
function postureProbe() {
    return `
const path = require('path');
const fs = require('fs');
const ROOT = ${JSON.stringify(ROOT)};
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));

sandbox.setCapabilities({ canWrite: true, canRead: true });
sandbox.setScopes(['read', 'write']);

const reg = require(path.join(ROOT, 'lib', 'node-registry'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

const allowed = reg.register({ name: 'r47-allowed', host: '127.0.0.1', port: 4701 });
const listedAfterAllowed = reg.list().map((n) => n && n.name);
const aliveHeartbeat = reg.heartbeat(allowed.id);

// The read-scoped posture, exactly what setScopes(['read']) produces.
sandbox.setCapabilities({ canWrite: false });
sandbox.setScopes(['read']);

const refused = reg.register({ name: 'r47-refused', host: '127.0.0.1', port: 4702 });
const listedAfterRefused = reg.list().map((n) => n && n.name);
const deniedHeartbeat = reg.heartbeat(allowed.id);

const file = path.join(ROOT, 'models', 'private', stateStore.currentBrain(), reg._stateFile);
let disk = null;
try { disk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { disk = null; }

console.log('R47 ' + JSON.stringify({
    allowed: { id: allowed.id, refused: Object.prototype.hasOwnProperty.call(allowed, 'persisted') },
    listedAfterAllowed,
    aliveHeartbeat: { id: aliveHeartbeat && aliveHeartbeat.id },
    refused,
    listedAfterRefused,
    deniedHeartbeat: deniedHeartbeat && {
        persisted: deniedHeartbeat.persisted,
        code: deniedHeartbeat.code,
        reason: deniedHeartbeat.reason,
        status: deniedHeartbeat.status
    },
    diskNames: disk && Array.isArray(disk.nodes) ? disk.nodes.map((n) => n && n.name) : null,
    file
}));
`;
}

async function main() {
    let probe = null;

    await check('R47-1 a read-only register refuses by name and leaves nothing behind', async () => {
        const out = await runNode(postureProbe(), {
            cwd: ROOT, env: childEnv(), timeoutMs: CHILD_TIMEOUT_MS
        });
        const line = String(out).split('\n').find((l) => l.indexOf('R47 ') === 0);
        assert.ok(line, 'the child printed no R47 line: ' + String(out).slice(0, 400));
        probe = JSON.parse(line.slice(4));

        assert.strictEqual(probe.refused && probe.refused.code, 'E_SAVE_REFUSED',
            'a denied register did not answer E_SAVE_REFUSED: ' + JSON.stringify(probe.refused));
        assert.strictEqual(probe.refused.persisted, false,
            'a denied register claimed persistence: ' + JSON.stringify(probe.refused));
        assert.ok(probe.listedAfterRefused.indexOf('r47-refused') === -1,
            'the refused node is listed: ' + JSON.stringify(probe.listedAfterRefused));
        assert.ok(Array.isArray(probe.diskNames), 'no state file on disk after an allowed register');
        assert.ok(probe.diskNames.indexOf('r47-refused') === -1,
            'the refused node reached disk: ' + JSON.stringify(probe.diskNames));
        assert.ok(probe.diskNames.indexOf('r47-allowed') !== -1,
            'the ALLOWED node is missing from disk: ' + JSON.stringify(probe.diskNames));
    });

    await check('R47-2 an allowed registerAsync answers persisted:true and lands on disk', async () => {
        const row = await registry.registerAsync({ name: 'r47-durable', host: '127.0.0.1', port: 4710 });
        assert.strictEqual(row.persisted, true,
            'registerAsync did not confirm persistence: ' + JSON.stringify(row));
        assert.ok(registry.list().some((n) => n && n.name === 'r47-durable'),
            'the persisted node is not listed');
        assert.ok(names(diskNodes()).indexOf('r47-durable') !== -1,
            'the persisted node is not on disk: ' + JSON.stringify(names(diskNodes())));
        const last = registry._lastPersist();
        assert.ok(last && last.ok === true,
            'the write verdict was not recorded: ' + JSON.stringify(last));
    });

    await check('R47-3 an async refusal is named and rolls the row back out of list()', async () => {
        const real = stateStore.persistMergedResult;
        stateStore.persistMergedResult = async () => ({ ok: false, reason: 'disk-corrupt', detail: 'torn' });
        try {
            const row = await registry.registerAsync({ name: 'r47-torn', host: '127.0.0.1', port: 4711 });
            assert.strictEqual(row.persisted, false,
                'an unpersisted register answered durable: ' + JSON.stringify(row));
            assert.strictEqual(row.code, 'E_SAVE_REFUSED',
                'the refusal carried no code: ' + JSON.stringify(row));
            assert.strictEqual(row.reason, 'disk-corrupt',
                'the refusal lost its reason: ' + JSON.stringify(row));
            assert.ok(!registry.list().some((n) => n && n.name === 'r47-torn'),
                'the rolled-back node is still listed as a peer');
            const last = registry._lastPersist();
            assert.ok(last && last.ok === false && last.reason === 'disk-corrupt',
                'the async refusal was not recorded: ' + JSON.stringify(last));
        } finally {
            stateStore.persistMergedResult = real;
        }
    });

    await check('R47-4 unregister on a persisted node removes it from memory and disk', async () => {
        const id = (registry.list().find((n) => n && n.name === 'r47-durable') || {}).id;
        assert.ok(id, 'the durable node vanished before the control ran');
        assert.strictEqual(registry.unregister(id), true, 'unregister answered false for a live node');
        assert.ok(!registry.list().some((n) => n && n.id === id), 'the node is still listed');
        // The delete is written asynchronously; give the merge a bounded moment.
        for (let i = 0; i < 40 && names(diskNodes()).indexOf('r47-durable') !== -1; i++) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(names(diskNodes()).indexOf('r47-durable') === -1,
            'the unregistered node is still on disk: ' + JSON.stringify(names(diskNodes())));
    });

    await check('R47-5 a heartbeat under a denied write answers persisted:false', async () => {
        assert.ok(probe, 'the posture probe did not run');
        assert.strictEqual(probe.deniedHeartbeat && probe.deniedHeartbeat.persisted, false,
            'a denied heartbeat claimed persistence: ' + JSON.stringify(probe.deniedHeartbeat));
        assert.strictEqual(probe.deniedHeartbeat && probe.deniedHeartbeat.code, 'E_SAVE_REFUSED',
            'a denied heartbeat carried no code: ' + JSON.stringify(probe.deniedHeartbeat));
        // The allowed heartbeat at the top of the same child had to be a normal row.
        assert.ok(probe.aliveHeartbeat && probe.aliveHeartbeat.id,
            'the allowed heartbeat lost its row');
    });

    console.log('');
    if (failed > 0) {
        console.log(`  ${passed} passed, ${failed} failed`);
        for (const f of failures) console.log('   - ' + f);
        process.exit(1);
    }
    console.log(`  ${passed} passed, 0 failed`);
    console.log('All round-47 node-registry pins passed.');
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
