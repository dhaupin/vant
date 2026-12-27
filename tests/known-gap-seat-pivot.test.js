#!/usr/bin/env node
/**
 * Operator-seat authority pivot (T1137-VANT-96FFQ).
 *
 * BEFORE:
 *   A1  A seat token could call `vant_habitat_createWorkspace`,
 *       `vant_habitat_addRole` and `vant_habitat_mintToken`, mint an
 *       unrestricted `vant_<hex>` habitat bearer, and use that bearer to call
 *       any door tool with no seat allowlist (e.g. `vant_config_get` on
 *       `github.token`).
 *   A2  A seat token could call `vant_sudo_escalate`, which called
 *       `sudo.escalate(..., { autoGrant: true })` and handed out `admin`,
 *       widening the process sandbox capability gate.
 *
 * AFTER:
 *   The ten sudo/habitat authority verbs are NOT in OPERATOR_TOOLS and are
 *   refused 403 E_OPERATOR_TOOL_DENIED at the door (direct and via vant_call).
 *   The MCP `vant_sudo_escalate` handler no longer passes autoGrant: it obeys
 *   the mcp whitelist/TTL/callback path (admin -> not_in_whitelist, write ->
 *   callback_required). Read-only sudo/habitat views stay allowed.
 *
 * Pins:
 *   A1  seat -> vant_sudo_escalate/grant/createTask/revoke 403
 *   A2  seat -> habitat workspace/role/policy/token authority verbs 403
 *   A3  vant_call pivots to authority verbs are 403
 *   A4  read-only sudo/habitat controls stay allowed (no E_OPERATOR_TOOL_DENIED)
 *   A5  allowlist unit check: authority verbs absent, authorize() denies them
 *   A6  direct MCP vant_sudo_escalate does not auto-grant admin or write
 *
 * Run: node tests/known-gap-seat-pivot.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = require('./scratch-brain').scratchBrain('kgs-' + process.pid + '-' + Date.now().toString(36));

const AUTHORITY_VERBS = [
    'vant_sudo_createTask', 'vant_sudo_grant', 'vant_sudo_revoke', 'vant_sudo_escalate',
    'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace', 'vant_habitat_addRole',
    'vant_habitat_setPolicy', 'vant_habitat_mintToken', 'vant_habitat_revokeToken'
];
const READ_VERBS = [
    'vant_sudo_can', 'vant_sudo_getTask', 'vant_sudo_listTasks', 'vant_sudo_getScopes',
    'vant_sudo_getLayerStatus', 'vant_sudo_suggest',
    'vant_habitat_status', 'vant_habitat_listWorkspaces', 'vant_habitat_getBoundaries',
    'vant_habitat_can', 'vant_habitat_agentContext', 'vant_habitat_getUserRoles',
    'vant_habitat_verifyToken', 'vant_habitat_check'
];

let passed = 0, failed = 0;
const failures = [];
async function check(name, fn) {
    try { await fn(); passed++; console.log('  OK ' + name); }
    catch (e) {
        failed++;
        const msg = name + ': ' + (e && e.message ? e.message : e);
        failures.push(msg);
        console.log('  FAIL ' + msg.split('\n')[0]);
    }
}

function waitForPort(child, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('door did not start')), timeoutMs);
        const onData = (d) => {
            const m = /Server on 127\.0\.0\.1:(\d+)/.exec(String(d));
            if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
    });
}

async function withDoor(fn) {
    const script = `
        const P = ${JSON.stringify(path.join(ROOT, 'lib'))} + '/';
        const operatorSeat = require(P + 'operator-seat');
        const sudo = require(P + 'sudo');
        if (!sudo.getTask('default')) sudo.createTask('default', ['read', 'write']);
        const mcp = require(P + 'mcp');
        const seat = operatorSeat.issue('seat-pivot-door', { expires: '1h' });
        mcp.start({ port: 0 }).then(({ port }) => {
            console.log('Server on 127.0.0.1:' + port);
            process.on('message', async (msg) => {
                if (!msg) return;
                if (msg.type === 'token') { process.send({ type: 'token', token: seat.token }); return; }
                if (msg.type === 'exec') {
                    try {
                        const result = await mcp.execute(msg.tool, msg.args || {});
                        process.send({ type: 'result', id: msg.id, result });
                    } catch (e) {
                        process.send({ type: 'result', id: msg.id, error: e && (e.code || e.message) });
                    }
                    return;
                }
                if (msg.type !== 'call') return;
                try {
                    const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + seat.token },
                        body: JSON.stringify({ tool: msg.tool, args: msg.args || {} })
                    });
                    process.send({ type: 'result', id: msg.id, status: res.status, body: await res.text() });
                } catch (e) { process.send({ type: 'result', id: msg.id, error: e.message }); }
            });
        }).catch((e) => { console.error(e); process.exit(1); });
    `;
    const child = spawn(process.execPath, ['-e', script], {
        env: {
            ...process.env,
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: BRAIN,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_MCP_REQUIRE_KEY: 'true',
            VANT_TOOL_TIER: 'all',
        },
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
        await waitForPort(child);
        const token = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('token handshake timeout')), 10000);
            const onMsg = (m) => { if (m && m.type === 'token') { clearTimeout(t); child.off('message', onMsg); resolve(m.token); } };
            child.on('message', onMsg);
            child.send({ type: 'token' });
        });
        const rpc = (msg) => new Promise((resolve, reject) => {
            const id = Math.random();
            const t = setTimeout(() => reject(new Error(msg.type + ' timeout')), 20000);
            const onMsg = (m) => {
                if (m && m.type === 'result' && m.id === id) { clearTimeout(t); child.off('message', onMsg); resolve(m); }
            };
            child.on('message', onMsg);
            child.send({ ...msg, id });
        });
        const call = (tool, args) => rpc({ type: 'call', tool, args });
        const exec = (tool, args) => rpc({ type: 'exec', tool, args });
        return await fn(call, token, exec);
    } finally {
        child.kill();
        try { require('./scratch-brain').reapScratchBrain(BRAIN); } catch (e) { /* best effort */ }
    }
}

(async () => {
    console.log('\nOperator-seat authority pivot (T1137-VANT-96FFQ)\n');

    await check('A5 allowlist excludes every sudo/habitat authority verb and authorize() denies them', () => {
        const operatorSeat = require(path.join(ROOT, 'lib', 'operator-seat.js'));
        for (const t of AUTHORITY_VERBS) {
            assert.ok(!operatorSeat.OPERATOR_TOOLS.includes(t), t + ' is still in OPERATOR_TOOLS');
        }
        for (const t of READ_VERBS) {
            assert.ok(operatorSeat.OPERATOR_TOOLS.includes(t), t + ' read-only control should stay on the allowlist');
        }
        const verified = { isOperatorSeat: true, seat: { id: 'unit' }, tools: operatorSeat.OPERATOR_TOOLS.slice() };
        for (const t of AUTHORITY_VERBS) {
            const gate = operatorSeat.authorize(t, verified, {});
            assert.strictEqual(gate.allowed, false, t + ' authorize() allowed the seat');
            assert.strictEqual(gate.reasonCode, 'E_OPERATOR_TOOL_DENIED', t + ' wrong reasonCode: ' + gate.reasonCode);
        }
        for (const t of ['vant_sudo_can', 'vant_habitat_status']) {
            assert.strictEqual(operatorSeat.authorize(t, verified, {}).allowed, true, t + ' read-only control was denied');
        }
    });

    await withDoor(async (call, token, exec) => {
        await check('A1 seat token cannot call sudo authority verbs (403)', async () => {
            for (const [tool, args] of [
                ['vant_sudo_escalate', { taskId: 't1', scope: 'admin', reason: 'probe' }],
                ['vant_sudo_grant', { taskId: 't1', scope: 'admin' }],
                ['vant_sudo_createTask', { taskId: 't1', scopes: ['admin'] }],
                ['vant_sudo_revoke', { taskId: 't1', scope: 'admin' }],
            ]) {
                const r = await call(tool, args);
                assert.strictEqual(r.status, 403, tool + ' status ' + r.status + ': ' + (r.body || '').slice(0, 200));
                assert.ok(/E_OPERATOR_TOOL_DENIED/.test(r.body || ''), tool + ' missing E_OPERATOR_TOOL_DENIED: ' + (r.body || '').slice(0, 200));
            }
        });

        await check('A2 seat token cannot call habitat authority verbs (403)', async () => {
            for (const [tool, args] of [
                ['vant_habitat_createWorkspace', { workspaceId: 'w1' }],
                ['vant_habitat_setWorkspace', { workspaceId: 'w1' }],
                ['vant_habitat_addRole', { workspaceId: 'w1', role: 'editor', userId: 'spy' }],
                ['vant_habitat_setPolicy', { workspaceId: 'w1', policy: { adminOnly: true } }],
                ['vant_habitat_mintToken', { agentId: 'spy' }],
                ['vant_habitat_revokeToken', { tokenOrHash: 'deadbeef' }],
            ]) {
                const r = await call(tool, args);
                assert.strictEqual(r.status, 403, tool + ' status ' + r.status + ': ' + (r.body || '').slice(0, 200));
                assert.ok(/E_OPERATOR_TOOL_DENIED/.test(r.body || ''), tool + ' missing E_OPERATOR_TOOL_DENIED: ' + (r.body || '').slice(0, 200));
            }
        });

        await check('A3 vant_call pivots to authority verbs are refused 403', async () => {
            for (const [name, args] of [
                ['vant_sudo_escalate', { taskId: 't1', scope: 'admin' }],
                ['vant_habitat_mintToken', { agentId: 'spy' }],
                ['vant_habitat_addRole', { workspaceId: 'w1', role: 'editor', userId: 'spy' }],
            ]) {
                const r = await call('vant_call', { name, args });
                assert.strictEqual(r.status, 403, 'pivot ' + name + ' status ' + r.status + ': ' + (r.body || '').slice(0, 200));
                assert.ok(/E_OPERATOR_TOOL_DENIED/.test(r.body || ''), 'pivot ' + name + ' missing E_OPERATOR_TOOL_DENIED: ' + (r.body || '').slice(0, 200));
            }
        });

        await check('A4 read-only sudo/habitat controls stay allowed for the seat (controls)', async () => {
            for (const [tool, args] of [
                ['guest_list', {}],
                ['vant_sudo_can', { taskId: 'default', scope: 'admin' }],
                ['vant_sudo_listTasks', {}],
                ['vant_habitat_status', {}],
                ['vant_habitat_getUserRoles', { workspaceId: 'default', userId: 'seat-pivot-user' }],
            ]) {
                const r = await call(tool, args);
                assert.notStrictEqual(r.status, 403, tool + ' refused 403: ' + (r.body || '').slice(0, 200));
                assert.ok(!/E_OPERATOR_TOOL_DENIED/.test(r.body || ''), tool + ' got E_OPERATOR_TOOL_DENIED: ' + (r.body || '').slice(0, 200));
            }
        });

        await check('A6 MCP vant_sudo_escalate no longer auto-grants admin or write', async () => {
            const admin = await exec('vant_sudo_escalate', { taskId: 'seat-pivot-direct', scope: 'admin', reason: 'probe' });
            assert.ok(admin.result && admin.result.denied === 'admin', 'admin escalation was not denied: ' + JSON.stringify(admin.result || admin.error));
            assert.ok(!admin.result || admin.result.granted !== 'admin', 'admin was granted: ' + JSON.stringify(admin.result));
            assert.strictEqual(admin.result.reason, 'not_in_whitelist', 'wrong admin denial reason: ' + JSON.stringify(admin.result));
            const write = await exec('vant_sudo_escalate', { taskId: 'seat-pivot-direct', scope: 'write', reason: 'probe' });
            assert.ok(write.result && write.result.denied === 'write', 'write escalation was not denied pending callback: ' + JSON.stringify(write.result || write.error));
            assert.strictEqual(write.result.reason, 'callback_required', 'wrong write denial reason: ' + JSON.stringify(write.result));
            const can = await exec('vant_sudo_can', { taskId: 'seat-pivot-direct', scope: 'admin' });
            assert.strictEqual(can.result && can.result.allowed, false, 'sudo.can(admin) is true after the refused escalation: ' + JSON.stringify(can.result));
            const canWrite = await exec('vant_sudo_can', { taskId: 'seat-pivot-direct', scope: 'write' });
            assert.strictEqual(canWrite.result && canWrite.result.allowed, false, 'sudo.can(write) is true after the refused escalation: ' + JSON.stringify(canWrite.result));
        });
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed' + (failures.length ? '\n' + failures.map((f) => '  - ' + f).join('\n') : '') + '\n');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); try { require('./scratch-brain').reapScratchBrain(BRAIN); } catch (e2) { /* ignore */ } process.exit(1); });
