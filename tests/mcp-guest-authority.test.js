#!/usr/bin/env node
/**
 * Guest authority pins (barrage fix, tightened).
 *
 * The central GUEST_AUTHORITY_TOOLS gate in lib/guests.js runs at the HTTP door,
 * but the stdio lane and any future exec path rely on each handler repeating
 * the check. These pins:
 * - classify every guarded verb admin and refuse every guest role at the door;
 * - drive the real handlers through mcp.execute inside the guest ALS store and
 *   verify each refuses BEFORE its dependency is called (stubs count zero);
 * - pin `vant_call` targets through the same guest gate and refuse nested
 *   vant_call chains (the 9-hop chain used to outrun the depth-8 door unwrap).
 *
 * Run: node tests/mcp-guest-authority.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
scratch.scratchBrain('mcp-guest-authority-' + process.pid + '-' + Date.now().toString(36));

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const boot = require(path.join(ROOT, 'lib', 'boot'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const compute = require(path.join(ROOT, 'lib', 'compute'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const sync = require(path.join(ROOT, 'lib', 'sync'));
const remote = require(path.join(ROOT, 'lib', 'remote'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const msg = require(path.join(ROOT, 'lib', 'msg'));

let passed = 0;
let failed = 0;

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

const GUEST = {
    guest: {
        id: 'guest-authority-suite',
        name: 'authority suite',
        role: 'human',
        trustLevel: 'medium',
        tools: null,
    },
};
const GUEST_ALLOWLIST = {
    guest: {
        id: 'guest-authority-allowlist',
        name: 'allowlist suite',
        role: 'human',
        trustLevel: 'medium',
        tools: ['vant_boot_status'],
    },
};
const GUEST_BAD_POLICY = {
    guest: {
        id: 'guest-authority-badpolicy',
        name: 'bad policy suite',
        role: 'human',
        trustLevel: 'medium',
        tools: 'vant_boot_status',
    },
};
const GUEST_LOW_TRUST = {
    guest: {
        id: 'guest-authority-lowtrust',
        name: 'low trust suite',
        role: 'human',
        trustLevel: 'none',
        tools: null,
    },
};

// [tool, valid args, dependency name] — every dependency is stubbed below so
// a missing guard fails the pin cleanly without performing the authority act.
const GUARDED = [
    ['vant_boot_init', { taskId: 'default', scopes: ['admin'] }, 'boot.init'],
    ['vant_boot_reset', {}, 'boot.reset'],
    ['compute_eval', { code: '1 + 1', language: 'python' }, 'compute.evaluate'],
    ['compute_invoke', { fn: 'math.sqrt', args: [4] }, 'compute.invoke'],
    ['vant_compute_eval', { code: '1 + 1', lang: 'node' }, 'compute.evaluate'],
    ['vant_compute_invoke', { func: 'math.sqrt', args: {} }, 'compute.invoke'],
    ['escrow_create', { org: 'authority-probe', budget: 1000 }, 'escrow.create'],
    ['escrow_hold', { holdId: 'hold-authority-suite', condition: { amount: 1 } }, 'escrow.hold'],
    ['escrow_release', { holdId: 'hold-authority-suite' }, 'escrow.release'],
    ['escrow_workspaceRecordSpend', { workspaceId: 'ws', agentId: 'agent', amount: 1 }, 'escrow.workspaceRecordSpend'],
    ['vant_brain_backup', { path: 'backup-probe.img' }, 'brain.backupToImage'],
    ['vant_brain_restore', { path: 'backup-probe.img' }, 'brain.restoreFromImage'],
    ['vant_sync_pushAll', {}, 'sync.pushAll'],
    ['vant_sync_pullAny', { force: true }, 'sync.pullAny'],
    ['vant_sync_rebase', { provider: 'authority-probe', force: true }, 'sync.rebase'],
    ['vant_remote_addProvider', { type: 'git', config: {} }, 'remote.addProvider'],
    ['vant_remote_removeProvider', { id: 'provider-id' }, 'remote.removeProvider'],
];

async function expectGuestRefused(tool, args, namedTool = tool, messageRe = /admin-only/i, store = GUEST) {
    let thrown = null;
    try {
        await mcp._requestAls.run(store, () => mcp.execute(tool, args));
    } catch (e) {
        thrown = e;
    }
    assert.ok(thrown, tool + ' did not refuse a guest');
    assert.strictEqual(thrown.code, 'PERMISSION_DENIED', tool + ' refusal code was ' + thrown.code);
    assert.ok(String(thrown.message).includes(namedTool), namedTool + ' refusal did not name the tool: ' + thrown.message);
    assert.ok(messageRe.test(String(thrown.message)), tool + ' refusal message was ' + thrown.message);
}

(async () => {
    console.log('\nGUEST AUTHORITY PINS\n');

    const calls = {};
    const bump = (key, ret) => (..._args) => { calls[key] = (calls[key] || 0) + 1; return typeof ret === 'function' ? ret() : ret; };
    const originals = {
        bootInit: boot.init, bootReset: boot.reset, sudoCan: sudo.can,
        brainBackup: brain.backupToImage, brainRestore: brain.restoreFromImage,
        computeEval: compute.evaluate, computeInvoke: compute.invoke,
        escrowCreate: escrow.create, escrowHold: escrow.hold, escrowRelease: escrow.release,
        escrowSpend: escrow.workspaceRecordSpend,
        syncPush: sync.pushAll, syncPull: sync.pullAny, syncRebase: sync.rebase,
        remoteAdd: remote.addProvider, remoteRemove: remote.removeProvider,
        msgSend: msg.send,
    };
    try {
        boot.init = bump('boot.init', { ok: true });
        boot.reset = bump('boot.reset', { ok: true });
        sudo.can = async () => true;
        brain.backupToImage = bump('brain.backupToImage', { path: 'backup-probe.img', size: 0, format: 'stub' });
        brain.restoreFromImage = bump('brain.restoreFromImage', true);
        compute.evaluate = bump('compute.evaluate', { result: 2 });
        compute.invoke = bump('compute.invoke', { result: 2 });
        escrow.create = bump('escrow.create', { setBudget() {}, getBudget() { return 1000; } });
        escrow.hold = bump('escrow.hold', { held: true });
        escrow.release = bump('escrow.release', { released: true });
        escrow.workspaceRecordSpend = bump('escrow.workspaceRecordSpend', { ok: true });
        sync.pushAll = bump('sync.pushAll', { ok: true });
        sync.pullAny = bump('sync.pullAny', { ok: true });
        sync.rebase = bump('sync.rebase', { ok: true });
        remote.addProvider = bump('remote.addProvider', 'provider-id');
        remote.removeProvider = bump('remote.removeProvider', true);
        msg.send = bump('msg.send', { ok: true });

        await pin('guarded verbs and admin-class samples are admin and refused to every guest role at the door', () => {
            const denied = [
                ...GUARDED.map(([tool]) => tool),
                'guest_issue', 'guest_list', 'guest_revoke',
                'vant_storage_read', 'vant_storage_write', 'vant_tmp_put',
                'market_skill_gate', 'traveler_hop',
            ];
            for (const tool of denied) {
                assert.strictEqual(guests.classifyTool(tool), 'admin', tool + ' did not classify admin');
                for (const role of ['observer', 'human', 'agent']) {
                    const verdict = guests.authorize(tool, {
                        isGuest: true,
                        caps: guests.ROLE_CAPS[role],
                        guest: { role, tools: null },
                    });
                    assert.strictEqual(verdict.allowed, false, tool + ' allowed for ' + role);
                    assert.strictEqual(verdict.reasonCode, 'E_GUEST_ADMIN', tool + ' wrong verdict for ' + role);
                    assert.ok(verdict.reason && verdict.reason.length > 10, tool + ' has no reason text');
                }
            }
            const read = guests.authorize('brain_read', {
                isGuest: true,
                caps: guests.ROLE_CAPS.observer,
                guest: { role: 'observer', tools: null },
            });
            assert.strictEqual(read.allowed, true, 'control read verb was denied');
        });

        for (const [tool, args] of GUARDED) {
            await pin('guest is refused ' + tool, async () => {
                await expectGuestRefused(tool, args);
            });
        }

        await pin('no guarded dependency ran for any guest call', () => {
            const touched = Object.keys(calls).filter((k) => calls[k] > 0);
            assert.deepStrictEqual(touched, [], 'a guarded handler reached its dependency: ' + touched.map((k) => k + '=' + calls[k]).join(', '));
        });

        await pin('guest vant_call pivot to vant_boot_init is refused before the boot call', async () => {
            await expectGuestRefused('vant_call', {
                name: 'vant_boot_init',
                args: { taskId: 'default', scopes: ['admin'] },
            }, 'vant_boot_init', /operator seat/i);
            assert.strictEqual(calls['boot.init'] || 0, 0, 'vant_call reached boot.init for a guest');
        });

        await pin('guest vant_call pivot to an admin-class storage tool is refused', async () => {
            await expectGuestRefused('vant_call', {
                name: 'vant_storage_read',
                args: { path: 'models/public/vant/identity.md' },
            }, 'vant_storage_read', /operator seat/i);
        });

        await pin('nested vant_call is refused for a guest and for an operator context', async () => {
            const nestedArgs = {
                name: 'vant_call',
                args: { name: 'vant_storage_read', args: { path: 'models/public/vant/identity.md' } },
            };
            const asGuest = await mcp._requestAls.run(GUEST, () => mcp.execute('vant_call', nestedArgs));
            assert.ok(asGuest && asGuest.isError === true, 'guest nested vant_call was not refused: ' + JSON.stringify(asGuest).slice(0, 180));
            assert.ok(/nested/i.test(String(asGuest.error)), 'guest refusal did not name nesting: ' + asGuest.error);
            assert.strictEqual(asGuest.guests, undefined, 'guest nested vant_call returned a roster');
            const asOperator = await mcp.execute('vant_call', nestedArgs);
            assert.ok(asOperator && asOperator.isError === true, 'operator nested vant_call was not refused: ' + JSON.stringify(asOperator).slice(0, 180));
        });

        await pin('operator controls: direct status call and vant_call to guest_list still work', async () => {
            const status = await mcp.execute('vant_boot_status', {});
            assert.ok(status && typeof status === 'object', 'vant_boot_status did not answer an object');
            const viaCall = await mcp.execute('vant_call', { name: 'guest_list', args: {} });
            assert.ok(viaCall && Array.isArray(viaCall.guests), 'operator vant_call to guest_list was refused: ' + JSON.stringify(viaCall).slice(0, 180));
        });

        await pin('guest one-hop vant_call inside the stored tool allowlist works', async () => {
            const res = await mcp._requestAls.run(GUEST_ALLOWLIST, () => mcp.execute('vant_call', { name: 'vant_boot_status', args: {} }));
            assert.ok(res && typeof res === 'object' && !res.isError, 'allowlisted one-hop vant_call was refused: ' + JSON.stringify(res).slice(0, 180));
        });

        await pin('guest vant_call refuses a tool outside the stored per-guest allowlist', async () => {
            await expectGuestRefused('vant_call', { name: 'vant_health', args: {} }, 'vant_health', /policy does not include/i, GUEST_ALLOWLIST);
        });

        await pin('guest vant_call refuses a malformed stored allowlist (never widens to the role)', async () => {
            await expectGuestRefused('vant_call', { name: 'vant_boot_status', args: {} }, 'vant_boot_status', /malformed/i, GUEST_BAD_POLICY);
        });

        await pin('guest vant_call refuses a write tool under a low trust floor', async () => {
            await expectGuestRefused('vant_call', { name: 'msg_send', args: { channel: 'authority-probe', content: 'x' } }, 'msg_send', /write-class tools/i, GUEST_LOW_TRUST);
            assert.strictEqual(calls['msg.send'] || 0, 0, 'vant_call reached msg.send past the trust floor');
        });

        await pin('prototype-chain role/trust grants no caps and is not stored by issue', () => {
            const writeVerdict = guests.authorizeStoredGuest('msg_send', { role: 'constructor', trustLevel: 'toString', tools: null });
            assert.strictEqual(writeVerdict.allowed, false, 'prototype-chain role was allowed to write: ' + JSON.stringify(writeVerdict));
            assert.strictEqual(writeVerdict.reasonCode, 'E_GUEST_CAP', 'wrong cap verdict: ' + JSON.stringify(writeVerdict));
            const readVerdict = guests.authorizeStoredGuest('brain_read', { role: 'constructor', trustLevel: 'toString', tools: null });
            assert.strictEqual(readVerdict.allowed, true, 'a read-class tool should still be readable with no caps');
            const issued = guests.issue('proto-role-default', { role: 'constructor', trustLevel: 'toString', tools: null });
            assert.strictEqual(issued.guest.role, 'human', 'prototype-chain role was stored: ' + issued.guest.role);
            assert.strictEqual(issued.guest.trustLevel, 'medium', 'unknown trust level was stored: ' + issued.guest.trustLevel);
        });

        await pin('real MCP door: a 9-hop nested vant_call from a human guest is refused', async () => {
            const prevTier = process.env.VANT_TOOL_TIER;
            process.env.VANT_TOOL_TIER = 'extended';
            const doorGuest = guests.issue('door-deep-guest', { role: 'human' });
            let inner = { name: 'vant_storage_read', args: { path: 'models/public/vant/identity.md' } };
            for (let i = 0; i < 8; i++) inner = { name: 'vant_call', args: inner };
            let started = false;
            try {
                const srv = await mcp.start({ port: 0, bind: '127.0.0.1' });
                started = true;
                const res = await fetch('http://127.0.0.1:' + srv.port + '/mcp/exec', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + doorGuest.token },
                    body: JSON.stringify({ tool: 'vant_call', args: inner }),
                });
                const json = await res.json().catch(() => null);
                const result = json && json.result;
                assert.ok(res.status === 200 && result && result.isError === true,
                    'deep guest chain was not refused: ' + JSON.stringify(json).slice(0, 240));
                assert.ok(/nested/i.test(String(result.error || '')),
                    'deep guest refusal did not name nesting: ' + JSON.stringify(result).slice(0, 200));
                assert.ok(!JSON.stringify(result).includes('DEFAULT IDENTITY'), 'deep guest chain read storage content');
            } finally {
                if (started) { try { await mcp.stop(); } catch (_e) { /* already stopped */ } }
                if (prevTier === undefined) delete process.env.VANT_TOOL_TIER; else process.env.VANT_TOOL_TIER = prevTier;
            }
        });
    } finally {
        boot.init = originals.bootInit;
        boot.reset = originals.bootReset;
        sudo.can = originals.sudoCan;
        brain.backupToImage = originals.brainBackup;
        brain.restoreFromImage = originals.brainRestore;
        compute.evaluate = originals.computeEval;
        compute.invoke = originals.computeInvoke;
        escrow.create = originals.escrowCreate;
        escrow.hold = originals.escrowHold;
        escrow.release = originals.escrowRelease;
        escrow.workspaceRecordSpend = originals.escrowSpend;
        sync.pushAll = originals.syncPush;
        sync.pullAny = originals.syncPull;
        sync.rebase = originals.syncRebase;
        if (originals.remoteAdd === undefined) delete remote.addProvider; else remote.addProvider = originals.remoteAdd;
        if (originals.remoteRemove === undefined) delete remote.removeProvider; else remote.removeProvider = originals.remoteRemove;
        msg.send = originals.msgSend;
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.failureType ? e.failureType + ' ' : '') + (e && e.stack ? e.stack : e));
    process.exit(1);
});
