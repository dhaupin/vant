#!/usr/bin/env node
/**
 * (round 114) THE DECISION: a RETURNED refusal keeps its 200.
 *
 * Round 113 classed the codes a tool handler RETURNS (`{ ok: false, code }`,
 * `{ error, code }`, a batch row) instead of throwing. That left one question:
 * should the door answer the mapped status for such a refusal, or keep 200?
 *
 * THE DECISION: keep 200. The reasons, in order:
 *
 *   1. The 200 says "the door carried the call out". The body says what the
 *      tool decided. A returned refusal is a RESULT, not a transport failure.
 *   2. A 4xx would REPLACE the payload with a door error body
 *      (`{ code, message, correlationId }`), so the caller would lose the
 *      answer it asked for - the workId, the batch rows, the partial result.
 *      A 4xx that kept the payload would be a status the body does not match.
 *   3. The shapes are not one shape. `{ ok: false }` is a refusal, but
 *      `{ query, results: [], error }` and `{ count: 0, sources: [], error }`
 *      are degraded SUCCESSES, and a batch row's error is one row's verdict.
 *      A door cannot tell them apart without a per-tool contract, and guessing
 *      would turn a partial answer into a failed request.
 *   4. The code is already classed (rounds 111-113), so a client that wants a
 *      status maps it with `httpStatusFor`. The door does not hide it.
 *
 * A refusal the door RAISES is a different thing and still answers the mapped
 * status (rounds 109-113). D3 is that contrast, in the same suite, so the two
 * rules cannot drift.
 *
 *   D1  the MCP door answers 200 for a RETURNED refusal, code in the body
 *   D2  the REST /call door answers 200 for the same refusal, same code
 *   D3  a THROWN refusal through the same REST door answers its mapped status
 *   D4  the returned code maps below 500 (the table classes it)
 *   D5  the decision is written in docs/reference/errors.md
 *   D6  CONTROL: a successful call is still 200 with its result
 *
 * Run: node tests/door-returned-status.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r114-returned-status');

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TOOL_TIER = 'all';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const api = require(path.join(ROOT, 'lib', 'api'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});
const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
new escrowMod.Escrow().setBudgetLimit('request', 100000);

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

function post(port, route, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: route,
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
    console.log('\n📮 RETURNED REFUSALS KEEP THEIR 200 (round 114)\n');

    // ---- the MCP door ----
    const srv = await mcp.start({ port: 0 });
    const mcpPort = (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);
    // A missing explicit agent reaches the handler and returns its own
    // refusal. `{}` stops at the schema gate with a DIFFERENT shape
    // (`{ error: 'MCP_INPUT_INVALID' }`, where `error` IS the code) - D1b.
    const refusalArgs = { task: 'returned refusal probe', agentId: 'agent_absent_r114' };
    const mcpRefusal = await post(mcpPort, '/mcp/exec', { tool: 'work_assign', args: refusalArgs });
    const mcpGate = await post(mcpPort, '/mcp/exec', { tool: 'work_assign', args: {} });

    await test('D1: the MCP door answers 200 for a RETURNED refusal, code in the body', () => {
        assert.strictEqual(mcpRefusal.status, 200, 'a returned refusal answered ' + mcpRefusal.status + ': ' + mcpRefusal.body.slice(0, 200));
        const result = mcpRefusal.json && mcpRefusal.json.result;
        assert.ok(result && result.ok === false, 'the refusal is not in result: ' + mcpRefusal.body.slice(0, 200));
        assert.strictEqual(result.code, 'E_AGENT_ABSENT', 'the refusal code is ' + (result && result.code));
        // (round 115) the protocol-level signal: isError on the result, 200 kept.
        assert.strictEqual(result.isError, true, 'the returned refusal carries no isError flag');
    });

    await test('D1b: the schema gate returns a SECOND shape, and it is still 200', () => {
        assert.strictEqual(mcpGate.status, 200, 'the schema refusal answered ' + mcpGate.status + ': ' + mcpGate.body.slice(0, 200));
        const result = mcpGate.json && mcpGate.json.result;
        assert.strictEqual(result && result.error, 'MCP_INPUT_INVALID',
            'the schema refusal shape changed: ' + mcpGate.body.slice(0, 200));
        assert.strictEqual(result.code, undefined, 'the schema refusal grew a code field; the decision note must say so');
        assert.strictEqual(result.isError, true, 'the schema refusal carries no isError flag');
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: result.error })), 400,
            'the schema refusal code does not map below 500');
    });

    // ---- the REST door, with the real route table mounted ----
    const server = new Server({ port: 0, face: 'api' });
    await server.listen();
    for (const r of api.REST_ROUTES) server.route(r.path, r.handler, r.method);
    const restPort = server.address().port;

    try {
        const restRefusal = await post(restPort, '/call', { tool: 'work_assign', args: refusalArgs });
        await test('D2: the REST /call door answers 200 for the same refusal, same code', () => {
            assert.strictEqual(restRefusal.status, 200, 'a returned refusal answered ' + restRefusal.status + ': ' + restRefusal.body.slice(0, 200));
            assert.strictEqual(restRefusal.json && restRefusal.json.code, 'E_AGENT_ABSENT',
                'the refusal code is ' + (restRefusal.json && restRefusal.json.code));
            assert.strictEqual(restRefusal.json && restRefusal.json.isError, true,
                'the REST returned refusal carries no isError flag');
        });

        await test('D3: a THROWN refusal through the same door answers its mapped status', async () => {
            const thrown = await post(restPort, '/call', { tool: 'vant_config_set', args: { key: 'mcp.apiKey', value: 'pin' } });
            assert.strictEqual(thrown.status, 400, 'a thrown refusal answered ' + thrown.status + ': ' + thrown.body.slice(0, 200));
            assert.strictEqual(thrown.json && thrown.json.message, 'The setting is not valid.',
                'the thrown refusal body is ' + thrown.body.slice(0, 200));
        });

        await test('D4: the returned code maps below 500 (the table classes it)', () => {
            const status = errors.httpStatusFor(new errors.VantError('pin', { code: 'E_TASK_ABSENT' }));
            assert.strictEqual(status, 400, 'E_TASK_ABSENT maps to ' + status);
        });

        await test('D6 CONTROL: a successful call is still 200 with its result', async () => {
            const ok = await post(restPort, '/call', { tool: 'market_list', args: { type: 'knowledge', title: 'returned-status control' } });
            assert.strictEqual(ok.status, 200, 'a healthy call answered ' + ok.status + ': ' + ok.body.slice(0, 200));
            assert.ok(ok.json && ok.json.id, 'no listing id in the answer: ' + ok.body.slice(0, 200));
            assert.strictEqual(ok.json.isError, undefined, 'a successful result carries isError');
        });
    } finally {
        await server.stop();
    }

    await test('D5: the decision is written in BOTH references', () => {
        const errorsDoc = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'errors.md'), 'utf8');
        assert.ok(/A returned refusal keeps its 200/.test(errorsDoc),
            'the decision is not in the error reference');
        assert.ok(/the door carried the call out/.test(errorsDoc),
            'the error reference does not say what the 200 means');

        // A REST client reads rest-api.md, not the error reference. The rule
        // must be where /call is documented, with a link to the full reason.
        const restDoc = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'rest-api.md'), 'utf8');
        assert.ok(/A returned refusal keeps its 200/.test(restDoc),
            'the REST reference does not state the returned-refusal rule');
        assert.ok(/\/reference\/errors#returned-refusals-keep-their-200/.test(restDoc),
            'the REST reference does not link to the decision');
        assert.ok(/POST \/call` answers `200` when the tool returns a refusal object/.test(restDoc),
            'the /call row does not say what a returned refusal answers');
    });

    console.log(`\n=== returned refusals keep their 200: ${passed} passed, ${failed} failed ===\n`);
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
