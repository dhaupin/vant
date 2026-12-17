#!/usr/bin/env node
/**
 * (round 119) THE OTHER TWO DOORS AND THE MIDDLEWARE NAME THEIR REFUSALS.
 *
 * Round 117 gave the REST door one Retry-After table (errors.retryAfterFor).
 * Three paths still dropped the class or the wait:
 *   - the MCP HTTP door's throw catch wrote `res.writeHead(status, ...)` with
 *     NO Retry-After on a thrown 429 (only its own per-client limiter set it);
 *   - `bin/mcp.js --stdio`'s catch answered JSON-RPC -32603 + raw message for
 *     every non-payload throw and dropped the typed code as `reason` (a
 *     traversal call carried no SECURITY_PATH_TRAVERSAL on the wire);
 *   - the `lib/vaf.js` middleware 429 returned `{ error, resetAt }` with no
 *     Retry-After header and no typed code.
 *
 * PINS:
 *   M1  MCP HTTP door: a thrown 429 with details.retryAfterSeconds -> header
 *       equals that value (E_RUNAWAY, 42) and the body keeps the code
 *   M2  MCP HTTP door: a static rule (E_SHED -> 1) sets the header
 *   M3  MCP HTTP door: a hard cap (E_QUOTA -> null rule) answers 429 with NO
 *       Retry-After header
 *   M4  CONTROL: the restored brain_list handler answers 200 normally
 *   S1  stdio: the traversal throw -> JSON-RPC -32000, reason
 *       VAF_PATH_BLOCKED (the code the chain throws), data { code, status:
 *       400 }, isError: true, catalogue message, id echoed
 *   S2  stdio: an unknown method keeps -32601 + isError
 *   S3  stdio: a duplicate-key payload keeps -32700 + reason
 *   S4  CONTROL: a valid stdio call answers a result, no error
 *   V1  vaf middleware: the 429 carries Retry-After + code RATE_LIMIT_EXCEEDED
 *       + retryAfterSeconds equal to the header, and a later request is
 *       admitted while the window has room
 *
 * Run: node tests/mcp-door-retry-stdio.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r119-mcp-doors');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const { spawnSync } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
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
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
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
                resolve({ status: res.statusCode, headers: res.headers, body: b, json });
            });
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, json: null }));
        req.write(data);
        req.end();
    });
}

/** Run fn with brain_list's handler replaced by one that throws `err`. */
async function withThrowingBrainList(err, fn) {
    const tool = mcp.methods.get('brain_list');
    assert(tool && typeof tool.handler === 'function', 'brain_list handler not found');
    const original = tool.handler;
    tool.handler = async () => { throw err; };
    try { return await fn(); } finally { tool.handler = original; }
}

function stdioCall(input, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp.js'), '--stdio'], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000,
        input: typeof input === 'string' ? input : JSON.stringify(input),
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) }
    });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('{"jsonrpc"'));
    assert(line, 'no JSON-RPC response line (exit ' + r.status + '): ' + String(r.stderr || '').slice(-300));
    return JSON.parse(line);
}

async function main() {
    console.log('\n\ud83d\udeaa MCP DOOR RETRY-AFTER + STDIO CODE + VAF 429 (round 119)\n');

    // ---- the MCP HTTP door: a thrown 429 carries the Retry-After table ----
    const srv = await mcp.start({ port: 0 });
    const port = (srv && srv.port) || (srv && srv.server && srv.server.address && srv.server.address().port);
    assert(port, 'mcp.start returned no port');

    await test('M1: MCP HTTP door thrown 429 uses details.retryAfterSeconds (E_RUNAWAY, 42)', async () => {
        const err = new errors.VantError('pin runaway', { code: 'E_RUNAWAY', details: { retryAfterSeconds: 42 } });
        const r = await withThrowingBrainList(err, () => post(port, { tool: 'brain_list', args: {} }));
        assert.strictEqual(r.status, 429, 'status ' + r.status + ': ' + r.body.slice(0, 200));
        assert.strictEqual(String(r.headers && r.headers['retry-after']), '42',
            'Retry-After is ' + JSON.stringify(r.headers && r.headers['retry-after']));
        assert.strictEqual(r.json && r.json.code, 'E_RUNAWAY', 'code lost from the body: ' + r.body.slice(0, 200));
    });

    await test('M2: MCP HTTP door thrown 429 applies the static rule (E_SHED -> 1)', async () => {
        const err = new errors.VantError('pin shed', { code: 'E_SHED' });
        const r = await withThrowingBrainList(err, () => post(port, { tool: 'brain_list', args: {} }));
        assert.strictEqual(r.status, 429, 'status ' + r.status + ': ' + r.body.slice(0, 200));
        assert.strictEqual(String(r.headers && r.headers['retry-after']), '1',
            'Retry-After is ' + JSON.stringify(r.headers && r.headers['retry-after']));
    });

    await test('M3: MCP HTTP door thrown 429 hard cap (E_QUOTA) sends NO Retry-After', async () => {
        const err = new errors.VantError('pin quota', { code: 'E_QUOTA' });
        const r = await withThrowingBrainList(err, () => post(port, { tool: 'brain_list', args: {} }));
        assert.strictEqual(r.status, 429, 'status ' + r.status + ': ' + r.body.slice(0, 200));
        assert.strictEqual(r.headers && r.headers['retry-after'], undefined,
            'a hard cap invented a Retry-After: ' + JSON.stringify(r.headers && r.headers['retry-after']));
    });

    await test('M4: CONTROL — the restored handler answers 200 with no Retry-After', async () => {
        const r = await post(port, { tool: 'brain_list', args: {} });
        assert.strictEqual(r.status, 200, 'status ' + r.status + ': ' + r.body.slice(0, 200));
        assert.strictEqual(r.headers && r.headers['retry-after'], undefined, 'a 200 carried Retry-After');
    });

    // ---- the stdio lane: a thrown refusal keeps its code and class ----
    await test('S1: stdio traversal throw answers -32000 with its typed reason and data {code, status}', () => {
        // tier=all so the tool is exposed (the default core tier hides it and
        // answers the 'not found' result, which never reaches the chain).
        const r = stdioCall({ jsonrpc: '2.0', method: 'vant_storage_read', params: { path: '../../etc/passwd' }, id: 77 },
            { env: { VANT_TOOL_TIER: 'all' } });
        assert(r.error, 'no error reply: ' + JSON.stringify(r));
        assert.strictEqual(r.error.code, -32000, 'JSON-RPC code: ' + JSON.stringify(r.error));
        // The chain throws the path refusal with VAF_PATH_BLOCKED (400 in the
        // status table); before the fix this came back as -32603 + raw text.
        assert.strictEqual(r.error.reason, 'VAF_PATH_BLOCKED', 'reason: ' + JSON.stringify(r.error));
        assert.strictEqual(r.error.isError, true, 'isError missing: ' + JSON.stringify(r.error));
        assert.deepStrictEqual(r.error.data, { code: 'VAF_PATH_BLOCKED', status: 400 },
            'data: ' + JSON.stringify(r.error.data));
        assert.strictEqual(r.id, 77, 'id dropped: ' + JSON.stringify(r));
        assert(!/passwd|etc/.test(String(r.error.message)), 'the wire echoed the raw input: ' + r.error.message);
        assert.strictEqual(r.error.message, errors.doorMessageFor('VAF_PATH_BLOCKED', 400),
            'message is not the catalogue sentence: ' + r.error.message);
    });

    await test('S2: stdio unknown method still answers -32601 + isError', () => {
        const r = stdioCall({ jsonrpc: '2.0', method: 'no_such_method_r119', params: {}, id: 78 });
        assert.strictEqual(r.error && r.error.code, -32601, 'unknown method shape changed: ' + JSON.stringify(r));
        assert.strictEqual(r.error.isError, true, 'unknown method lost isError: ' + JSON.stringify(r));
    });

    await test('S3: stdio duplicate-key payload still answers -32700 + reason', () => {
        const r = stdioCall('{"jsonrpc":"2.0","id":79,"method":"brain_list","params":{"a":1,"a":2}}');
        assert.strictEqual(r.error && r.error.code, -32700, 'payload refusal shape changed: ' + JSON.stringify(r));
        assert.strictEqual(r.error.reason, 'E_TOOL_PAYLOAD_DUPLICATE_KEY', 'reason: ' + JSON.stringify(r.error));
    });

    await test('S4: CONTROL — a valid stdio call answers a result and no error', () => {
        const r = stdioCall({ jsonrpc: '2.0', method: 'brain_list', params: {}, id: 80 });
        assert(r.result !== undefined, 'no result: ' + JSON.stringify(r).slice(0, 200));
        assert.strictEqual(r.error, undefined, 'a valid call answered an error: ' + JSON.stringify(r).slice(0, 200));
    });

    // ---- the vaf middleware: 429 carries Retry-After + typed code ----
    await test('V1: vaf middleware 429 carries Retry-After, code RATE_LIMIT_EXCEEDED and matching retryAfterSeconds', () => {
        const vaf = require(path.join(ROOT, 'lib', 'vaf'));
        if (typeof vaf.reset === 'function') vaf.reset();
        const mw = vaf.middleware();
        const limit = Number(vaf.CONFIG.MAX_REQUESTS_PER_MINUTE);
        assert(Number.isFinite(limit) && limit > 0 && limit <= 5000, 'unexpected minute limit: ' + limit);
        const ip = '203.0.113.' + (Date.now() % 200 + 1);
        const mkRes = () => {
            const r = { statusCode: 200, headers: {}, body: null };
            r.setHeader = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
            r.set = r.setHeader;
            r.status = (s) => { r.statusCode = s; return r; };
            r.json = (b) => { r.body = b; return r; };
            return r;
        };
        const req = { headers: { 'x-forwarded-for': ip }, path: '/r119-vaf' };
        let admitted = 0;
        for (let i = 0; i < limit; i++) {
            const res = mkRes();
            mw(req, res, () => { admitted++; });
        }
        assert.strictEqual(admitted, limit, 'the first ' + limit + ' requests were not all admitted: ' + admitted);
        const res = mkRes();
        mw(req, res, () => { throw new Error('the over-limit request was admitted'); });
        assert.strictEqual(res.statusCode, 429, 'status ' + res.statusCode);
        const header = res.headers['retry-after'];
        assert(/^[1-9][0-9]*$/.test(String(header)), 'Retry-After header missing: ' + JSON.stringify(header));
        assert.strictEqual(res.body && res.body.code, 'RATE_LIMIT_EXCEEDED', 'body code: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.retryAfterSeconds, Number(header),
            'body hint does not match the header: ' + JSON.stringify(res.body));
        assert.ok(res.body.resetAt > Date.now() - 1000, 'resetAt lost: ' + JSON.stringify(res.body.resetAt));
        assert.ok(res.body.error, 'error text lost: ' + JSON.stringify(res.body));
    });

    console.log(`\n=== mcp door retry + stdio code + vaf 429: ${passed} passed, ${failed} failed ===\n`);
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
