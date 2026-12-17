#!/usr/bin/env node
/**
 * (round 123) MCP DOOR 429 BODY/CONTEXT PARITY.
 *
 * The REST door puts the typed code, request id and wait in its 429 body and
 * exposes Retry-After to browser code. The MCP door's own 429s stayed thin:
 * the per-client limiter body carried only a JSON-RPC message, and the guest
 * read/write budget 429s carried no Retry-After header and only retryAfterMs.
 * The MCP door has no CORS policy (cross-origin POST is refused), so this pin
 * grades body/header parity only.
 *
 * PINS:
 *   L1  per-client limiter 429: Retry-After header + Content-Type json +
 *       JSON-RPC error with data { code RATE_LIMIT_EXCEEDED, message,
 *       requestId, correlationId, retryAfterSeconds == header }
 *   L2  control: an under-budget request answers 200 and no Retry-After
 *   L3  guest read-budget 429: header Retry-After == ceil(retryAfterMs/1000),
 *       body error.retryAfterSeconds matches, E_GUEST_THROTTLED kept
 *   L4  thrown RATE_LIMIT_EXCEEDED uses the door limiter's real remaining
 *       TTL (not the 1s fallback) when the bucket is over budget
 *
 * Run: node tests/mcp-door-429.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r123-mcp-door-429');

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TOOL_TIER = 'all';
process.env.VANT_GUESTS_MAX = '500';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const guests = require(path.join(ROOT, 'lib', 'guests'));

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

function startPort(srv) {
    return (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);
}

function req(port, method, routePath, body, headers = {}) {
    return new Promise((resolve) => {
        const data = body === null || body === undefined ? null
            : (typeof body === 'string' ? body : JSON.stringify(body));
        const h = { ...headers };
        if (data !== null) {
            h['Content-Type'] = 'application/json';
            h['Content-Length'] = Buffer.byteLength(data);
        }
        const r = http.request({ host: '127.0.0.1', port, method, path: routePath, headers: h }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(b); } catch (e) { json = null; }
                resolve({ status: res.statusCode, headers: res.headers, body: b, json });
            });
        });
        r.on('error', (e) => resolve({ status: 0, headers: {}, body: 'ERR ' + e.message, json: null }));
        if (data !== null) r.write(data);
        r.end();
    });
}

async function withHandler(name, handler, fn) {
    const tool = mcp.methods.get(name);
    assert(tool && typeof tool.handler === 'function', name + ' handler not found');
    const original = tool.handler;
    tool.handler = handler;
    try { return await fn(); } finally { tool.handler = original; }
}

async function main() {
    console.log('\n=== MCP door 429 body/context parity (round 123): pins ===\n');

    // ---------------------------------------------------------------- L1/L2
    process.env.VANT_MCP_RATE_LIMIT = '2';
    const srv = await mcp.start({ port: 0 });
    const port = startPort(srv);
    assert(port, 'mcp.start returned no port');
    try {
        const first = await req(port, 'GET', '/health');
        const second = await req(port, 'GET', '/health');
        const third = await req(port, 'GET', '/health');

        await test('L2: control: under-budget requests answer 200 with no Retry-After', () => {
            for (const r of [first, second]) {
                assert.strictEqual(r.status, 200, 'under-budget status ' + r.status + ': ' + r.body.slice(0, 160));
                assert.strictEqual(r.headers && r.headers['retry-after'], undefined,
                    'a 200 carried Retry-After: ' + JSON.stringify(r.headers && r.headers['retry-after']));
            }
        });

        await test('L1: per-client limiter 429 carries typed code, request id and wait in error.data', () => {
            assert.strictEqual(third.status, 429, 'status ' + third.status + ': ' + third.body.slice(0, 200));
            const headerWait = Number(third.headers && third.headers['retry-after']);
            assert(Number.isInteger(headerWait) && headerWait >= 1,
                'Retry-After header missing/invalid: ' + JSON.stringify(third.headers && third.headers['retry-after']));
            assert(/application\/json/.test(String(third.headers && third.headers['content-type'] || '')),
                'Content-Type json missing: ' + JSON.stringify(third.headers && third.headers['content-type']));
            const err = third.json && third.json.error;
            assert(err && err.code === -32000, 'JSON-RPC error code changed: ' + third.body.slice(0, 200));
            assert(/^Rate limit exceeded; retry after \d+s$/.test(String(err.message)),
                'message text changed: ' + JSON.stringify(err.message));
            const data = err.data;
            assert(data && typeof data === 'object', 'error.data missing: ' + third.body.slice(0, 240));
            assert.strictEqual(data.code, 'RATE_LIMIT_EXCEEDED', 'typed code missing: ' + JSON.stringify(data));
            assert.strictEqual(data.message, errors.doorMessageFor('RATE_LIMIT_EXCEEDED', 429),
                'catalogue message differs: ' + JSON.stringify(data.message));
            assert(typeof data.requestId === 'string' && data.requestId.length > 0,
                'requestId missing: ' + JSON.stringify(data));
            assert.strictEqual(data.correlationId, data.requestId, 'correlationId alias differs');
            assert.strictEqual(data.retryAfterSeconds, headerWait,
                'body wait ' + data.retryAfterSeconds + ' != header wait ' + headerWait);
            assert.strictEqual(third.json.jsonrpc, '2.0', 'jsonrpc envelope changed');
            assert.strictEqual(third.json.id, null, 'id field changed');
        });
    } finally {
        delete process.env.VANT_MCP_RATE_LIMIT;
        try { mcp.stop(); } catch (e) { /* best-effort stop */ }
    }

    // ------------------------------------------------------------------- L3
    process.env.VANT_MCP_RATE_LIMIT = '0';
    process.env.VANT_GUESTS_READ_BUDGET = '2';
    process.env.VANT_GUESTS_READ_WINDOW_MS = '30000';
    guests._resetReadBudgets();
    const srv2 = await mcp.start({ port: 0 });
    const port2 = startPort(srv2);
    assert(port2, 'mcp.start returned no port for guest pin');
    try {
        const tok = guests.issue('r123-guest', { role: 'human' }).token;
        const H = { Authorization: 'Bearer ' + tok };
        const call = () => req(port2, 'POST', '/mcp/exec', { tool: 'era_list', args: {} }, H);
        const a = await call();
        const b = await call();
        const c = await call();

        await test('L3: guest read-budget 429 carries Retry-After header and matching retryAfterSeconds', () => {
            assert.strictEqual(a.status, 200, 'first guest call ' + a.status + ': ' + a.body.slice(0, 160));
            assert.strictEqual(b.status, 200, 'second guest call ' + b.status + ': ' + b.body.slice(0, 160));
            assert.strictEqual(c.status, 429, 'third guest call ' + c.status + ': ' + c.body.slice(0, 200));
            const err = c.json && c.json.error;
            assert(err && err.reasonCode === 'E_GUEST_THROTTLED', 'reasonCode changed: ' + c.body.slice(0, 200));
            assert(typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0,
                'retryAfterMs lost: ' + JSON.stringify(err));
            const headerWait = Number(c.headers && c.headers['retry-after']);
            assert(Number.isInteger(headerWait) && headerWait >= 1,
                'Retry-After header missing: ' + JSON.stringify(c.headers && c.headers['retry-after']));
            assert.strictEqual(headerWait, Math.max(1, Math.ceil(err.retryAfterMs / 1000)),
                'header wait ' + headerWait + ' != ceil(retryAfterMs/1000)');
            assert.strictEqual(err.retryAfterSeconds, headerWait,
                'body wait ' + err.retryAfterSeconds + ' != header wait ' + headerWait);
            assert(/application\/json/.test(String(c.headers && c.headers['content-type'] || '')),
                'Content-Type json missing: ' + JSON.stringify(c.headers && c.headers['content-type']));
        });
    } finally {
        delete process.env.VANT_MCP_RATE_LIMIT;
        delete process.env.VANT_GUESTS_READ_BUDGET;
        delete process.env.VANT_GUESTS_READ_WINDOW_MS;
        guests._resetReadBudgets();
        try { mcp.stop(); } catch (e) { /* best-effort stop */ }
    }

    // ------------------------------------------------------------------- L4
    // Two requests share one bucket with a budget of 1. The first is dispatched,
    // then the second trips the limiter (count 2 > 1); the first handler now
    // throws RATE_LIMIT_EXCEEDED, so the catch asks the door limiter for its
    // remaining window instead of the 1s table fallback.
    process.env.VANT_MCP_RATE_LIMIT = '1';
    const srv3 = await mcp.start({ port: 0 });
    const port3 = startPort(srv3);
    assert(port3, 'mcp.start returned no port for thrown-429 pin');
    let releaseHandler;
    const handlerGate = new Promise((resolve) => { releaseHandler = resolve; });
    let handlerEntered;
    const entered = new Promise((resolve) => { handlerEntered = resolve; });
    try {
        const slowHandler = () => {
            handlerEntered();
            return handlerGate.then(() => {
                throw new errors.VantError('tool rate limited', { code: 'RATE_LIMIT_EXCEEDED' });
            });
        };
        await withHandler('brain_list', slowHandler, async () => {
            const firstP = req(port3, 'POST', '/mcp/exec', { tool: 'brain_list', args: {} });
            await entered;
            const second = await req(port3, 'POST', '/mcp/exec', { tool: 'brain_list', args: {} });
            releaseHandler();
            const first = await firstP;

            await test('L4: thrown RATE_LIMIT_EXCEEDED uses the door limiter remaining TTL when over budget', () => {
                assert.strictEqual(second.status, 429, 'second request ' + second.status + ': ' + second.body.slice(0, 160));
                assert.strictEqual(first.status, 429, 'thrown 429 status ' + first.status + ': ' + first.body.slice(0, 200));
                const wait = Number(first.headers && first.headers['retry-after']);
                assert(Number.isInteger(wait) && wait >= 25 && wait <= 30,
                    'thrown 429 wait is not the real limiter TTL (~30s): ' + JSON.stringify(first.headers && first.headers['retry-after']));
                assert.strictEqual(first.json && first.json.retryAfterSeconds, wait,
                    'body wait differs from header: ' + first.body.slice(0, 200));
                assert.strictEqual(first.json && first.json.code, 'RATE_LIMIT_EXCEEDED',
                    'typed code lost: ' + first.body.slice(0, 200));
            });
        });
    } finally {
        try { releaseHandler(); } catch (e) { /* already released */ }
        delete process.env.VANT_MCP_RATE_LIMIT;
        try { mcp.stop(); } catch (e) { /* best-effort stop */ }
    }

    console.log(`\n=== mcp door 429 parity: ${passed} passed, ${failed} failed ===\n`);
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
