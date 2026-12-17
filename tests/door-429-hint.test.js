#!/usr/bin/env node
/**
 * (round 122) A THROWN 429 ANSWERS ITS WAIT IN THE BODY, AND CORS EXPOSES IT.
 *
 * Round 117 gave a thrown 429 the Retry-After header (errors.retryAfterFor);
 * round 119 gave the MCP HTTP door the same header. The number was header-only,
 * so a client that reads the JSON body (the dashboard) could not tell how long
 * to wait. The REST door also set no Access-Control-Expose-Headers, so a
 * cross-origin page could not read Retry-After or X-Request-Id at all.
 *
 * PINS:
 *   H1  REST door: a thrown 429 with details.retryAfterSeconds (E_RUNAWAY, 42)
 *       answers header 42 AND body.retryAfterSeconds 42, with code and requestId
 *   H2  REST door: a static rule (E_SHED) answers header 1 and body 1
 *   H3  REST door: a hard cap (E_QUOTA, null rule) answers 429 with NO
 *       Retry-After header and NO retryAfterSeconds field
 *   H4  MCP HTTP door: details hint (42) -> header 42 + body 42; static rule
 *       (E_SHED) -> 1 + 1; hard cap (E_QUOTA) -> neither; control 200 -> neither
 *   H5  CORS: an allowed origin gets Access-Control-Allow-Origin and
 *       Access-Control-Expose-Headers naming Retry-After and X-Request-Id;
 *       the 429 body/header wait still match on a cross-origin call
 *   H6  CORS: an unconfigured origin gets neither allow-origin nor expose
 *   H7  the body wait equals errors.retryAfterFor's answer and the header
 *
 * Run: node tests/door-429-hint.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r122-door-429');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const errors = require(path.join(ROOT, 'lib', 'error'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));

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

function req(port, method, routePath, body, extraHeaders = {}) {
    return new Promise((resolve) => {
        const data = body === null || body === undefined ? null
            : (typeof body === 'string' ? body : JSON.stringify(body));
        const headers = { ...extraHeaders };
        if (data !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(data);
        }
        const r = http.request({ host: '127.0.0.1', port, method, path: routePath, headers }, (res) => {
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

const postRest = (port, body, routePath, headers) => req(port, 'POST', routePath, body, headers);

async function withThrowingBrainList(err, fn) {
    const tool = mcp.methods.get('brain_list');
    assert(tool && typeof tool.handler === 'function', 'brain_list handler not found');
    const original = tool.handler;
    tool.handler = async () => { throw err; };
    try { return await fn(); } finally { tool.handler = original; }
}

function assertBodyWait(r, want, label) {
    assert.strictEqual(r.status, 429, label + ' status ' + r.status + ': ' + String(r.body).slice(0, 200));
    assert.strictEqual(String(r.headers && r.headers['retry-after']), String(want),
        label + ' header Retry-After: ' + JSON.stringify(r.headers && r.headers['retry-after']));
    assert.strictEqual(r.json && r.json.retryAfterSeconds, want,
        label + ' body retryAfterSeconds: ' + JSON.stringify(r.json && r.json.retryAfterSeconds));
    assert.strictEqual(r.json && r.json.retryAfterSeconds, Number(r.headers['retry-after']),
        label + ' body and header disagree');
}

async function main() {
    console.log('\n=== door 429 hint in body + CORS expose (round 122): pins ===\n');

    // ---- REST door ----
    const runaway = new errors.VantError('pin runaway', { code: 'E_RUNAWAY', details: { retryAfterSeconds: 42 } });
    const shed = new errors.VantError('pin shed', { code: 'E_SHED' });
    const cap = new errors.VantError('pin cap', { code: 'E_QUOTA' });
    const s = new Server({ port: 0, face: 'api' });
    s.route('/r122-runaway', async () => { throw runaway; }, 'post');
    s.route('/r122-shed', async () => { throw shed; }, 'post');
    s.route('/r122-cap', async () => { throw cap; }, 'post');
    await s.listen();
    try {
        const rport = s.address().port;

        await test('H1: REST door thrown 429 details 42 -> header 42, body.retryAfterSeconds 42, code + requestId', async () => {
            const r = await postRest(rport, {}, '/r122-runaway');
            assertBodyWait(r, 42, 'REST E_RUNAWAY');
            assert.strictEqual(r.json.code, 'E_RUNAWAY', 'code lost: ' + r.body.slice(0, 200));
            assert.ok(r.json.requestId && typeof r.json.requestId === 'string', 'requestId lost: ' + r.body.slice(0, 200));
            assert.strictEqual(r.json.correlationId, r.json.requestId, 'correlationId alias differs');
            assert.ok(!/pin runaway/.test(r.body), 'raw internal message leaked: ' + r.body);
        });

        await test('H2: REST door static rule E_SHED -> header 1 and body 1', async () => {
            const r = await postRest(rport, {}, '/r122-shed');
            assertBodyWait(r, 1, 'REST E_SHED');
            assert.strictEqual(r.json.code, 'E_SHED', 'code lost: ' + r.body.slice(0, 200));
        });

        await test('H3: REST door hard cap E_QUOTA -> 429, no header, no retryAfterSeconds field', async () => {
            const r = await postRest(rport, {}, '/r122-cap');
            assert.strictEqual(r.status, 429, 'status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(r.headers && r.headers['retry-after'], undefined,
                'hard cap invented a header: ' + JSON.stringify(r.headers && r.headers['retry-after']));
            assert.ok(!Object.prototype.hasOwnProperty.call(r.json || {}, 'retryAfterSeconds'),
                'hard cap invented a body field: ' + r.body.slice(0, 200));
            assert.strictEqual(r.json && r.json.code, 'E_QUOTA', 'code lost: ' + r.body.slice(0, 200));
        });
    } finally {
        await s.stop();
    }

    // ---- MCP HTTP door ----
    const srv = await mcp.start({ port: 0 });
    const mport = (srv && srv.port) || (srv && srv.server && srv.server.address && srv.server.address().port);
    assert(mport, 'mcp.start returned no port');
    try {
        const hit = (err) => withThrowingBrainList(err, () => req(mport, 'POST', '/mcp/exec', { tool: 'brain_list', args: {} }));

        await test('H4a: MCP HTTP door thrown 429 details 42 -> header 42 and body 42', async () => {
            const r = await hit(new errors.VantError('pin runaway', { code: 'E_RUNAWAY', details: { retryAfterSeconds: 42 } }));
            assertBodyWait(r, 42, 'MCP E_RUNAWAY');
            assert.strictEqual(r.json.code, 'E_RUNAWAY', 'code lost: ' + r.body.slice(0, 200));
            assert.ok(r.json.requestId, 'requestId lost: ' + r.body.slice(0, 200));
        });

        await test('H4b: MCP HTTP door static rule E_SHED -> header 1 and body 1', async () => {
            const r = await hit(new errors.VantError('pin shed', { code: 'E_SHED' }));
            assertBodyWait(r, 1, 'MCP E_SHED');
        });

        await test('H4c: MCP HTTP door hard cap E_QUOTA -> 429, no header, no field', async () => {
            const r = await hit(new errors.VantError('pin cap', { code: 'E_QUOTA' }));
            assert.strictEqual(r.status, 429, 'status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(r.headers && r.headers['retry-after'], undefined,
                'hard cap invented a header: ' + JSON.stringify(r.headers && r.headers['retry-after']));
            assert.ok(!Object.prototype.hasOwnProperty.call(r.json || {}, 'retryAfterSeconds'),
                'hard cap invented a body field: ' + r.body.slice(0, 200));
        });

        await test('H4d: CONTROL: restored brain_list answers 200 with no header and no field', async () => {
            const r = await req(mport, 'POST', '/mcp/exec', { tool: 'brain_list', args: {} });
            assert.strictEqual(r.status, 200, 'status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(r.headers && r.headers['retry-after'], undefined, 'a 200 carried Retry-After');
            assert.ok(!Object.prototype.hasOwnProperty.call(r.json || {}, 'retryAfterSeconds'),
                'a 200 carried retryAfterSeconds: ' + r.body.slice(0, 200));
        });
    } finally {
        try { mcp.stop(); } catch (e) { /* best-effort stop */ }
    }

    // ---- CORS expose headers ----
    const allowed = 'https://dash.example.com';
    const s2 = new Server({ port: 0, face: 'api', corsOrigins: [allowed] });
    s2.route('/r122-cors', async () => { throw new errors.VantError('pin cors', { code: 'E_RUNAWAY', details: { retryAfterSeconds: 17 } }); }, 'post');
    await s2.listen();
    try {
        const cport = s2.address().port;

        await test('H5: allowed origin gets ACAO + Access-Control-Expose-Headers naming Retry-After and X-Request-Id', async () => {
            const r = await postRest(cport, {}, '/r122-cors', { Origin: allowed });
            assert.strictEqual(r.headers['access-control-allow-origin'], allowed,
                'allowed origin not echoed: ' + JSON.stringify(r.headers['access-control-allow-origin']));
            const expose = String(r.headers['access-control-expose-headers'] || '');
            for (const name of ['Retry-After', 'X-Request-Id']) {
                assert.ok(expose.split(',').map((x) => x.trim().toLowerCase()).includes(name.toLowerCase()),
                    'Access-Control-Expose-Headers missing ' + name + ': ' + JSON.stringify(expose));
            }
            assert.ok(/origin/i.test(String(r.headers.vary || '')), 'Vary: Origin lost: ' + r.headers.vary);
            assertBodyWait(r, 17, 'CORS allowed E_RUNAWAY');
            assert.ok(r.json.requestId, 'requestId lost on CORS call');
        });

        await test('H6: an unconfigured origin gets no ACAO and no expose header', async () => {
            const r = await postRest(cport, {}, '/r122-cors', { Origin: 'https://evil.example' });
            assert.strictEqual(r.headers['access-control-allow-origin'], undefined,
                'foreign origin was echoed: ' + JSON.stringify(r.headers['access-control-allow-origin']));
            assert.strictEqual(r.headers['access-control-expose-headers'], undefined,
                'foreign origin got expose headers: ' + JSON.stringify(r.headers['access-control-expose-headers']));
            assertBodyWait(r, 17, 'CORS disallowed still answers the hint');
        });
    } finally {
        await s2.stop();
    }

    await test('H7: the body wait equals errors.retryAfterFor and the door header', () => {
        for (const [e, want] of [[runaway, 42], [shed, 1], [cap, null]]) {
            assert.strictEqual(errors.retryAfterFor(e), want,
                'table answer changed for ' + e.code + ': ' + errors.retryAfterFor(e));
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
