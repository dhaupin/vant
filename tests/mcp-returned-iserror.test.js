#!/usr/bin/env node
/**
 * (round 115) THE `isError` FLAG FOR A RETURNED REFUSAL.
 *
 * Round 114 decided a returned refusal keeps HTTP 200 (the payload is the
 * tool's answer). The MCP result shape still has a protocol-level signal:
 * `isError: true` on the result. `lib/mcp.js` sets it through
 * `_isRefusalResult` / `_markRefusalResult`, and the HTTP status stays 200.
 *
 * PINS:
 *   I1  the refusal shapes get isError: true (the unit rule)
 *   I2  a success and a degraded/partial answer do NOT (the unit rule)
 *   I3  a LIVE MCP door answers 200 with result.isError === true for a
 *       returned refusal, on both the handler shape and the schema-gate shape
 *   I4  a live success has no isError
 *   I5  mcp.execute marks the result too, so the REST /call door (which
 *       answers the raw result) carries the same flag
 *   I6  (round 116) the bin/mcp.js stdio lane marks its two own answers:
 *       an unknown method (-32601 error) and a hidden tool (the 'not found'
 *       result) both carry isError: true
 *
 * Run: node tests/mcp-returned-iserror.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r115-iserror');

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TOOL_TIER = 'all';

const assert = require('assert');
const { spawnSync } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function post(port, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(b); } catch (e) { json = null; }
                resolve({ status: res.statusCode, body: b, json });
            });
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, json: null }));
        req.write(data);
        req.end();
    });
}

async function main() {
    console.log('\n🚩 MCP isError ON A RETURNED REFUSAL (round 115)\n');
    const rule = mcp._isRefusalResult;
    assert.strictEqual(typeof rule, 'function', 'lib/mcp.js does not export _isRefusalResult');

    await test('I1: the refusal shapes get isError: true', () => {
        const refusals = [
            ['handler ok:false', { ok: false, workId: 'work_1', code: 'E_TASK_ABSENT', error: 'work_assign requires a non-empty task string' }],
            ['forum cast:false', { cast: false, reason: 'identity_mismatch', code: 'E_IDENTITY_MISMATCH' }],
            ['schema gate', { error: 'MCP_INPUT_INVALID', tool: 'work_assign', problems: ['missing required param: task'] }],
            ['error + code', { error: 'Vote identity mismatch', code: 'E_IDENTITY_MISMATCH' }],
            ['error is a coded prefix', { error: 'E_TRAVELER_ADDRESS: the door re-verified the record slot' }],
            ['unknown tool', { error: 'not found', tool: 'nope' }],
            ['rule blocked', { error: 'rule blocked', tool: 'x', reason: 'r', rule: 'rule_1' }],
            ['action flag false', { added: false, error: 'lock unavailable' }],
            ['connector failed', { service: 'slack', connected: false, error: 'Unknown connector service: slack' }],
            ['api.execute no tool', { error: 'api.execute: operation names no tool', code: 'INPUT_VALIDATION_FAILED' }]
        ];
        for (const [label, value] of refusals) {
            assert.strictEqual(rule(value), true, label + ' was not read as a refusal: ' + JSON.stringify(value));
        }
    });

    await test('I2: a success and a degraded/partial answer do NOT get isError', () => {
        const notRefusals = [
            ['success', { ok: true, result: 1 }],
            ['voucher success with a code', { ok: true, code: 'vhpair-abc', shownOnce: true, expiresInHours: 24 }],
            ['search degraded', { query: 'x', results: [], error: 'embed failed' }],
            ['sources degraded', { count: 0, sources: [], error: 'provider down' }],
            ['guest cap marker', { truncated: true, code: 'E_GUEST_RESPONSE_CAPPED', bytes: 9, maxBytes: 5, preview: 'x' }],
            ['tenant filter note', { agents: [], count: 0, tenantFilter: { applied: true, failed: true, code: 'E_TENANT_FILTER' } }],
            ['plain array', []],
            ['plain string', 'ok'],
            ['null', null],
            ['number', 42],
            ['empty object', {}],
            ['error only on a data payload', { rows: [1, 2], error: 'one row failed' }]
        ];
        for (const [label, value] of notRefusals) {
            assert.strictEqual(rule(value), false, label + ' was read as a refusal: ' + JSON.stringify(value));
        }
    });

    const srv = await mcp.start({ port: 0 });
    const port = (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);
    const handlerShape = await post(port, { tool: 'work_assign', args: { task: '' } });
    const gateShape = await post(port, { tool: 'work_assign', args: {} });
    const success = await post(port, { tool: 'brain_list', args: {} });

    await test('I3: a LIVE MCP door answers 200 with result.isError === true on both refusal shapes', () => {
        for (const [label, r] of [['handler shape', handlerShape], ['schema-gate shape', gateShape]]) {
            assert.strictEqual(r.status, 200, label + ' answered ' + r.status + ': ' + r.body.slice(0, 160));
            const result = r.json && r.json.result;
            assert.ok(result && typeof result === 'object', label + ' has no result object: ' + r.body.slice(0, 160));
            assert.strictEqual(result.isError, true, label + ' carries no isError flag: ' + r.body.slice(0, 200));
        }
    });

    await test('I4: a live success has no isError', () => {
        assert.strictEqual(success.status, 200, 'brain_list answered ' + success.status + ': ' + success.body.slice(0, 160));
        assert.strictEqual(success.json && success.json.result && success.json.result.isError, undefined,
            'a successful result carries isError: ' + success.body.slice(0, 200));
    });

    await test('I5: mcp.execute marks the result too (the REST /call door answers this object)', async () => {
        const r = await mcp.execute('work_assign', {});
        assert.strictEqual(r.error, 'MCP_INPUT_INVALID', 'the gate refusal shape changed: ' + JSON.stringify(r).slice(0, 160));
        assert.strictEqual(r.isError, true, 'mcp.execute did not mark its refusal result');
        const s = await mcp.execute('brain_list', {});
        assert.ok(Array.isArray(s) || (s && s.isError === undefined), 'a successful execute result carries isError');
    });

    await test('I6: the bin/mcp.js stdio lane marks an unknown method and a hidden tool with isError', () => {
        // (round 116) the stdio lane answers two refusals itself, outside
        // mcp.execute: an unknown method (JSON-RPC -32601) and a hidden tool
        // (the 'not found' result). Both carry isError: true. This suite sets
        // VANT_TOOL_TIER=all, so the child gets 'core' to keep compute_eval hidden.
        const stdio = (request, tier) => {
            const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp.js'), '--stdio'], {
                cwd: ROOT, encoding: 'utf8', timeout: 60000,
                input: JSON.stringify(request),
                env: { ...process.env, VANT_GATE_QUIET: '1', VANT_TOOL_TIER: tier }
            });
            const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('{"jsonrpc"'));
            assert(line, 'no JSON-RPC response line (exit ' + r.status + '): ' + String(r.stderr || '').slice(-300));
            return JSON.parse(line);
        };
        const unknown = stdio({ jsonrpc: '2.0', method: 'no_such_method_xyz', params: {}, id: 601 }, 'core');
        assert(unknown.error && unknown.error.code === -32601, 'unknown method did not answer -32601: ' + JSON.stringify(unknown));
        assert.strictEqual(unknown.error.isError, true, 'unknown-method error has no isError: ' + JSON.stringify(unknown));
        assert.strictEqual(unknown.id, 601, 'unknown-method reply lost the id: ' + JSON.stringify(unknown));
        const hidden = stdio({ jsonrpc: '2.0', method: 'compute_eval', params: { code: '1' }, id: 602 }, 'core');
        assert(hidden.result && hidden.result.error === 'not found', 'hidden tool did not answer not found: ' + JSON.stringify(hidden));
        assert.strictEqual(hidden.result.isError, true, 'hidden-tool result has no isError: ' + JSON.stringify(hidden));
        assert.strictEqual(hidden.result.tool, 'compute_eval', 'hidden-tool result lost the tool name: ' + JSON.stringify(hidden));
    });

    console.log(`\n=== mcp returned isError: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
