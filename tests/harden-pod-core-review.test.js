#!/usr/bin/env node
/**
 * Pod-core fresh-eyes review pins (T1100-VANT-0345P).
 *
 * Two guest/operator-seat escalations were found in the pod core:
 *
 *   H1  A guest or operator-seat token in x-habitat-token passed the
 *       mcp.requireKey boundary (the boundary candidate included that header)
 *       and was then ignored by the body phase, which only inspected
 *       Authorization. The request ran as the operator with no guest role,
 *       seat allowlist, or RLS subject binding. Measured pre-fix: a human
 *       guest token in x-habitat-token answered guest_list with the roster
 *       (200 instead of 403); a seat token opened vant_config_set.
 *
 *   H2  The guest-authority list missed host config writes, brain/stack and
 *       git-branch control, workspace budget setters, and audit-ledger
 *       writes. Measured pre-fix: a human guest persisted mcp.requireKey via
 *       vant_config_set and switched the active brain via vant_switch_branch.
 *       Every new verb is now admin-class at the door AND repeats
 *       _assertNotGuestAuthority in its handler.
 *
 * H1 pins drive a real MCP door on an ephemeral loopback port with a scratch
 * brain and restore every env var. H2 pins stub each dependency and assert
 * the guest call refuses BEFORE the dependency is reached (so a missing guard
 * fails by calling the stub, not by needing real state). The operator control
 * proves the guards do not block the non-guest lane.
 *
 * Run: node tests/harden-pod-core-review.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const BRAIN = scratch.scratchBrain('pod-review-' + process.pid + '-' + Date.now().toString(36));

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const operatorSeat = require(path.join(ROOT, 'lib', 'operator-seat'));
const config = require(path.join(ROOT, 'lib', 'config'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const branch = require(path.join(ROOT, 'lib', 'branch'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const audit = require(path.join(ROOT, 'lib', 'audit'));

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
        id: 'pod-review-guest',
        name: 'pod review guest',
        role: 'human',
        trustLevel: 'medium',
        tools: null
    }
};

const NEW_ADMIN = [
    'vant_config_set',
    'brain_push', 'brain_remove', 'brain_switch',
    'vant_create_branch', 'vant_switch_branch', 'vant_commit', 'vant_branch_auto',
    'escrow_setWorkspaceBudget', 'escrow_setWorkspaceMemberLimit',
    'vant_audit_log'
];

async function main() {
    console.log('\nPOD-CORE FRESH-EYES REVIEW PINS (T1100-VANT-0345P)\n');

    await pin('H1 classifier marks the new guest escalation verbs admin with owner-seat reasons', () => {
        for (const tool of NEW_ADMIN) {
            assert.strictEqual(guests.classifyTool(tool), 'admin', tool + ' did not classify admin');
            for (const role of ['observer', 'human', 'agent']) {
                const verdict = guests.authorize(tool, {
                    isGuest: true,
                    guest: { role, trustLevel: 'medium', tools: null },
                    caps: guests.ROLE_CAPS[role]
                });
                assert.strictEqual(verdict.allowed, false, tool + ' allowed for guest role ' + role);
                assert.strictEqual(verdict.reasonCode, 'E_GUEST_ADMIN', tool + ' wrong verdict for ' + role + ': ' + JSON.stringify(verdict));
                assert.ok(/operator seat/i.test(String(verdict.reason)), tool + ' has no operator-seat reason: ' + verdict.reason);
                assert.ok(!/guest management is admin-only/i.test(String(verdict.reason)), tool + ' fell back to the generic guest-management text');
            }
        }
        // Controls: ordinary guest read/write lanes stay open.
        assert.strictEqual(guests.classifyTool('vant_config_get'), 'read');
        assert.strictEqual(guests.classifyTool('brain_write'), 'write');
        for (const [tool, role] of [['vant_config_get', 'observer'], ['brain_write', 'human']]) {
            const verdict = guests.authorize(tool, {
                isGuest: true,
                guest: { role, trustLevel: 'medium', tools: null },
                caps: guests.ROLE_CAPS[role]
            });
            assert.strictEqual(verdict.allowed, true, 'control ' + tool + ' was denied for ' + role + ': ' + JSON.stringify(verdict));
        }
    });

    await pin('H2 guest handlers refuse before any dependency runs; operator control still runs', async () => {
        const calls = {};
        const bump = (key) => (..._args) => { calls[key] = (calls[key] || 0) + 1; return { stub: true }; };
        const restore = [];
        const stub = (obj, key, dep) => {
            const orig = obj[key];
            obj[key] = bump(dep);
            restore.push(() => { obj[key] = orig; });
        };
        stub(config, 'setConfig', 'config.setConfig');
        stub(brain, 'pushBrain', 'brain.pushBrain');
        stub(brain, 'removeBrain', 'brain.removeBrain');
        stub(brain, 'switchBrain', 'brain.switchBrain');
        stub(branch, 'checkout', 'branch.checkout');
        stub(branch, 'commit', 'branch.commit');
        stub(branch, 'autoBranch', 'branch.autoBranch');
        stub(escrow, 'setWorkspaceBudget', 'escrow.setWorkspaceBudget');
        stub(escrow, 'setWorkspaceMemberLimit', 'escrow.setWorkspaceMemberLimit');
        stub(audit, 'log', 'audit.log');

        const CASES = [
            ['vant_config_set', { key: 'mcp.requireKey', value: 'false' }, 'config.setConfig'],
            ['brain_push', { name: 'vant' }, 'brain.pushBrain'],
            ['brain_remove', { name: 'vant' }, 'brain.removeBrain'],
            ['brain_switch', { name: 'vant' }, 'brain.switchBrain'],
            ['vant_create_branch', { name: 'guest-branch' }, 'branch.checkout'],
            ['vant_switch_branch', { name: 'vant' }, 'brain.switchBrain'],
            ['vant_commit', { message: 'guest commit' }, 'branch.commit'],
            ['vant_branch_auto', { prefix: 'guest' }, 'branch.autoBranch'],
            ['escrow_setWorkspaceBudget', { workspaceId: 'ws-probe', amount: 5 }, 'escrow.setWorkspaceBudget'],
            ['escrow_setWorkspaceMemberLimit', { workspaceId: 'ws-probe', agentId: 'agent-a', limit: 1 }, 'escrow.setWorkspaceMemberLimit'],
            ['vant_audit_log', { event: 'guest:probe', data: '{}' }, 'audit.log']
        ];

        try {
            // Operator control: the non-guest lane still reaches the handler.
            const operatorResult = await mcp.execute('vant_config_set', { key: 'qos.probe', value: 'yes' });
            assert.ok(operatorResult && operatorResult.stub === true, 'operator control did not reach config.setConfig: ' + JSON.stringify(operatorResult));
            assert.strictEqual(calls['config.setConfig'], 1, 'operator control did not call config.setConfig exactly once');

            for (const [tool, args, dep] of CASES) {
                let thrown = null;
                try {
                    await mcp._requestAls.run(GUEST, () => mcp.execute(tool, args));
                } catch (e) { thrown = e; }
                assert.ok(thrown, tool + ' was not refused for a guest (reached ' + dep + ')');
                assert.strictEqual(thrown.code, 'PERMISSION_DENIED', tool + ' refusal code was ' + thrown.code + ': ' + thrown.message);
                assert.ok(String(thrown.message).includes(tool), tool + ' refusal did not name the tool: ' + thrown.message);
                assert.ok(/admin-only|operator seat/i.test(String(thrown.message)), tool + ' refusal message was ' + thrown.message);
            }
            const touched = Object.keys(calls).filter((k) => k !== 'config.setConfig' || calls[k] !== 1);
            for (const k of touched) {
                assert.strictEqual(calls[k], 0, 'a dependency ran for a guest call: ' + k + '=' + calls[k]);
            }

            // The vant_call pivot must also refuse the admin-class target at
            // the handler handoff; the config write must not fire.
            let pivotErr = null;
            try {
                await mcp._requestAls.run(GUEST, () => mcp.execute('vant_call', {
                    name: 'vant_config_set',
                    args: { key: 'mcp.requireKey', value: 'false' }
                }));
            } catch (e) { pivotErr = e; }
            assert.ok(pivotErr, 'guest vant_call pivot to vant_config_set was not refused');
            assert.strictEqual(pivotErr.code, 'PERMISSION_DENIED', 'pivot refusal code was ' + pivotErr.code);
            assert.ok(String(pivotErr.message).includes('vant_config_set'), 'pivot refusal did not name the target: ' + pivotErr.message);
            assert.strictEqual(calls['config.setConfig'], 1, 'guest pivot reached config.setConfig');
        } finally {
            for (const undo of restore) undo();
        }
    });

    await pin('H3 door binds guest and operator-seat tokens from x-habitat-token (no operator bypass)', async () => {
        const saved = {
            requireKey: process.env.VANT_MCP_REQUIRE_KEY,
            tier: process.env.VANT_TOOL_TIER
        };
        let started = false;
        try {
            process.env.VANT_MCP_REQUIRE_KEY = 'true';
            process.env.VANT_TOOL_TIER = 'all';
            const guest = guests.issue('probe-guest', { brain: BRAIN, role: 'human' });
            const seat = operatorSeat.issue('probe-seat', { brain: BRAIN, expires: '1h' });
            const srv = await mcp.start({ port: 0, bind: '127.0.0.1' });
            started = true;
            const port = srv.port;

            const post = async (headers, body) => {
                const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
                    method: 'POST',
                    headers: Object.assign({ 'content-type': 'application/json' }, headers),
                    body: JSON.stringify(body)
                });
                const text = await res.text();
                let json = null;
                try { json = JSON.parse(text); } catch (_e) { json = null; }
                return { status: res.status, json, text };
            };

            // Control: the same guest token in Authorization is refused 403.
            const ctrl = await post({ authorization: 'Bearer ' + guest.token }, { tool: 'guest_list', args: {} });
            assert.strictEqual(ctrl.status, 403, 'Authorization guest control status ' + ctrl.status + ': ' + ctrl.text.slice(0, 180));
            assert.strictEqual(ctrl.json && ctrl.json.error && ctrl.json.error.reasonCode, 'E_GUEST_ADMIN', 'Authorization guest control reason: ' + ctrl.text.slice(0, 180));

            // The bypass: the same guest token in x-habitat-token must keep
            // its guest role, not execute guest_list as the operator.
            const viaHeader = await post({ 'x-habitat-token': guest.token }, { tool: 'guest_list', args: {} });
            assert.strictEqual(viaHeader.status, 403, 'x-habitat-token guest was not refused: ' + viaHeader.text.slice(0, 220));
            assert.strictEqual(viaHeader.json && viaHeader.json.error && viaHeader.json.error.reasonCode, 'E_GUEST_ADMIN', 'x-habitat-token guest wrong reason: ' + viaHeader.text.slice(0, 220));
            assert.ok(!JSON.stringify(viaHeader.json || {}).includes('"guests"'), 'x-habitat-token guest received the guest roster');

            // The bypass also existed with mcp.requireKey off (the door's
            // body phase ignored the header regardless of the boundary).
            process.env.VANT_MCP_REQUIRE_KEY = 'false';
            const openViaHeader = await post({ 'x-habitat-token': guest.token }, { tool: 'guest_list', args: {} });
            assert.strictEqual(openViaHeader.status, 403, 'x-habitat-token guest with requireKey off was not refused: ' + openViaHeader.text.slice(0, 220));
            assert.strictEqual(openViaHeader.json && openViaHeader.json.error && openViaHeader.json.error.reasonCode, 'E_GUEST_ADMIN', 'requireKey-off guest wrong reason: ' + openViaHeader.text.slice(0, 220));
            process.env.VANT_MCP_REQUIRE_KEY = 'true';

            // Guest read control: an allowed guest read still works from the
            // header, proving the header is bound and not blanket-refused.
            const guestRead = await post({ 'x-habitat-token': guest.token }, { tool: 'vant_boot_status', args: {} });
            assert.strictEqual(guestRead.status, 200, 'guest read control status ' + guestRead.status + ': ' + guestRead.text.slice(0, 180));
            assert.ok(guestRead.json && guestRead.json.result && !guestRead.json.result.isError, 'guest read control was refused: ' + guestRead.text.slice(0, 200));

            // Operator seat: Authorization is denied the non-safe config key.
            const seatCtrl = await post({ authorization: 'Bearer ' + seat.token }, { tool: 'vant_config_get', args: { key: 'github.token' } });
            assert.strictEqual(seatCtrl.status, 403, 'seat Authorization control status ' + seatCtrl.status + ': ' + seatCtrl.text.slice(0, 180));
            assert.strictEqual(seatCtrl.json && seatCtrl.json.error && seatCtrl.json.error.reasonCode, 'E_OPERATOR_TOOL_DENIED', 'seat control reason: ' + seatCtrl.text.slice(0, 180));

            // The bypass: the seat token in x-habitat-token used to skip the
            // seat allowlist and run as the operator.
            const seatViaHeader = await post({ 'x-habitat-token': seat.token }, { tool: 'vant_config_get', args: { key: 'github.token' } });
            assert.strictEqual(seatViaHeader.status, 403, 'x-habitat-token seat was not refused: ' + seatViaHeader.text.slice(0, 220));
            assert.strictEqual(seatViaHeader.json && seatViaHeader.json.error && seatViaHeader.json.error.reasonCode, 'E_OPERATOR_TOOL_DENIED', 'x-habitat-token seat wrong reason: ' + seatViaHeader.text.slice(0, 220));

            // Seat control: an allowlisted tool still works from the header.
            const seatAllowed = await post({ 'x-habitat-token': seat.token }, { tool: 'guest_list', args: {} });
            assert.strictEqual(seatAllowed.status, 200, 'seat allowlisted control status ' + seatAllowed.status + ': ' + seatAllowed.text.slice(0, 180));
            assert.ok(seatAllowed.json && seatAllowed.json.result && Array.isArray(seatAllowed.json.result.guests), 'seat allowlisted control failed: ' + seatAllowed.text.slice(0, 200));

            // Conflicting identity tokens across the two headers refuse 401.
            const conflict = await post({
                authorization: 'Bearer ' + guest.token,
                'x-habitat-token': seat.token
            }, { tool: 'vant_boot_status', args: {} });
            assert.strictEqual(conflict.status, 401, 'conflicting identity tokens status ' + conflict.status + ': ' + conflict.text.slice(0, 180));
            assert.ok(/conflicting identity tokens/i.test(String(conflict.json && conflict.json.error && conflict.json.error.message)), 'conflict refusal did not name the ambiguity: ' + conflict.text.slice(0, 180));

            // An invalid explicit guest token in the habitat header is a 401,
            // never a silent operator downgrade.
            const bad = await post({ 'x-habitat-token': 'vguest_' + 'a'.repeat(18) + '_' + 'b'.repeat(64) }, { tool: 'vant_boot_status', args: {} });
            assert.strictEqual(bad.status, 401, 'invalid x-habitat-token guest status ' + bad.status + ': ' + bad.text.slice(0, 180));
        } finally {
            if (started) { try { await mcp.stop(); } catch (_e) { /* already stopped */ } }
            if (saved.requireKey === undefined) delete process.env.VANT_MCP_REQUIRE_KEY; else process.env.VANT_MCP_REQUIRE_KEY = saved.requireKey;
            if (saved.tier === undefined) delete process.env.VANT_TOOL_TIER; else process.env.VANT_TOOL_TIER = saved.tier;
        }
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed + '\n');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
