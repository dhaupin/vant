#!/usr/bin/env node
/**
 * T1231-VANT-EAA77 — wave v18 REST/API and webhook surface pins.
 *
 * Live probes of the two network doors the CLI pass does not reach:
 *
 *   REST / server:
 *     - startREST({port:0}) must return the bound port, URL and server handle
 *       (it used to answer port 0 / http://localhost:0 and leak the listener).
 *     - PUT and DELETE rows must mount (Server.route silently dropped them).
 *     - /mcp and /islands status aliases are built-ins on the api face too.
 *     - wrong methods on known paths answer 405 + Allow, not 404 or a false 200.
 *     - malformed JSON and non-object /call bodies answer 400, not a 500 crash.
 *     - missing/wrong auth answers 401 on /health and on the /call tool
 *       surface (#902); a valid key reaches both.
 *     - declared and streamed bodies above the 1 MiB cap answer 413.
 *
 *   Webhooks:
 *     - startServer({port:0}) binds loopback and logs the real address/port.
 *     - /health and /info are GET/HEAD only; wrong methods answer 405.
 *     - a registered route refuses non-POST with 405; unknown POST stays 401.
 *     - missing/wrong signature, bad JSON, non-object JSON, missing event,
 *       replay and oversized bodies answer typed 4xx refusals, never 500.
 *
 * Every check is a live request through the real door; no handler is mocked.
 */

'use strict';

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_AUTH_KEY = 'wave18-auth-key-0123456789abcdef';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('wave-v18-rw-' + process.pid);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
sandbox.setCapabilities({
    canRead: true,
    canWrite: true,
    canNetwork: true,
    canTrade: true,
    canSpawn: true
});

const api = require(path.join(ROOT, 'lib', 'api'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));
const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  ✗ ' + msg.split('\n')[0]);
    }
}

function request(port, method, urlPath, body, extraHeaders = {}, opts = {}) {
    return new Promise((resolve) => {
        const payload = body === undefined
            ? null
            : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
        const headers = { ...extraHeaders };
        if (payload !== null && headers['Content-Length'] === undefined && !opts.chunked) {
            headers['Content-Length'] = String(payload.length);
        }
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const req = http.request({
            host: '127.0.0.1',
            port,
            method,
            path: urlPath,
            headers,
            agent: false,
            timeout: opts.timeout || 6000
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch (e) { /* non-JSON answer is allowed for assertions */ }
                finish({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('timeout', () => req.destroy(new Error('request timeout after ' + (opts.timeout || 6000) + 'ms')));
        req.on('error', (e) => finish({ status: 0, error: e.code || e.message, headers: {}, text: '', json: null }));
        if (payload !== null) req.write(payload);
        req.end();
    });
}

function jsonHeaders(extra = {}) {
    return { 'Content-Type': 'application/json', ...extra };
}

function assertJson(res, label) {
    assert.ok(res && res.status > 0, label + ' did not answer: ' + JSON.stringify(res));
    assert.ok(res.headers['content-type'] && /application\/json/.test(res.headers['content-type']),
        label + ' missing JSON content-type: ' + JSON.stringify(res.headers));
    assert.ok(res.json && typeof res.json === 'object', label + ' answered non-JSON: ' + res.text.slice(0, 200));
}

function assertNotInternal(res, label) {
    assert.notStrictEqual(res.status, 500, label + ' answered 500: ' + res.text.slice(0, 200));
    assert.ok(!/Internal error|Internal webhook error/i.test(res.text),
        label + ' leaked a generic 500 body: ' + res.text.slice(0, 200));
}

(async () => {
    console.log('\n=== T1231-VANT-EAA77 REST/API + webhook surface pins ===\n');

    await check('R1 startREST binds a real port, returns a handle, mounts PUT/DELETE, and serves api aliases', async () => {
        const rows = [
            { method: 'put', path: '/echo', tool: 'brain_list', handler: async (req, res) => res.json({ method: req.method }) },
            { method: 'delete', path: '/echo', tool: 'brain_list', handler: async (req, res) => res.json({ method: req.method }) },
            { method: 'post', path: '/submit', tool: 'brain_list', handler: async (req, res) => res.json({ method: req.method }) },
            { method: 'get', path: '/item/:id', tool: 'brain_list', handler: async (req, res) => res.json({ id: req.params.id }) }
        ];
        const started = await api.startREST({ port: 0, rows });
        try {
            assert.ok(Number.isInteger(started.port) && started.port > 0, 'startREST returned port ' + started.port);
            assert.strictEqual(started.url, 'http://localhost:' + started.port, 'url=' + started.url);
            assert.ok(started.server && typeof started.server.stop === 'function', 'startREST returned no server handle');

            for (const p of ['/mcp', '/islands']) {
                const r = await request(started.port, 'GET', p);
                assert.strictEqual(r.status, 200, p + ' answered ' + r.status + ': ' + r.text.slice(0, 120));
                assert.strictEqual(r.json && r.json.face, 'api', p + ' face=' + JSON.stringify(r.json));
            }

            const put = await request(started.port, 'PUT', '/echo', '{}', jsonHeaders());
            assert.strictEqual(put.status, 200, 'PUT /echo answered ' + put.status + ': ' + put.text.slice(0, 120));
            assert.strictEqual(put.json && put.json.method, 'PUT', 'PUT handler got ' + JSON.stringify(put.json));
            const del = await request(started.port, 'DELETE', '/echo');
            assert.strictEqual(del.status, 200, 'DELETE /echo answered ' + del.status + ': ' + del.text.slice(0, 120));
            assert.strictEqual(del.json && del.json.method, 'DELETE', 'DELETE handler got ' + JSON.stringify(del.json));
            const post = await request(started.port, 'POST', '/submit', '{}', jsonHeaders());
            assert.strictEqual(post.status, 200, 'POST /submit answered ' + post.status);
            const item = await request(started.port, 'GET', '/item/42');
            assert.strictEqual(item.status, 200, 'GET /item/42 answered ' + item.status);
            assert.strictEqual(item.json && item.json.id, '42', 'route param lost: ' + JSON.stringify(item.json));
        } finally {
            await started.server.stop();
        }
    });

    await check('R2 wrong methods on built-ins and router paths answer 405 with Allow, unknown paths answer 404 JSON', async () => {
        const rows = [
            { method: 'put', path: '/echo', tool: 'brain_list', handler: async (req, res) => res.json({ ok: true }) },
            { method: 'delete', path: '/echo', tool: 'brain_list', handler: async (req, res) => res.json({ ok: true }) },
            { method: 'post', path: '/submit', tool: 'brain_list', handler: async (req, res) => res.json({ ok: true }) },
            { method: 'get', path: '/item/:id', tool: 'brain_list', handler: async (req, res) => res.json({ ok: true }) }
        ];
        const started = await api.startREST({ port: 0, rows });
        try {
            const cases = [
                ['POST', '/health', 'GET, HEAD'],
                ['DELETE', '/health', 'GET, HEAD'],
                ['POST', '/tools', 'GET'],
                ['GET', '/call', 'POST'],
                ['POST', '/mcp', 'GET, HEAD'],
                ['POST', '/islands', 'GET, HEAD'],
                ['GET', '/echo', 'PUT, DELETE'],
                ['POST', '/echo', 'PUT, DELETE'],
                ['GET', '/submit', 'POST'],
                ['POST', '/item/42', 'GET'],
                ['PUT', '/item/42', 'GET']
            ];
            for (const [method, p, wantAllow] of cases) {
                const r = await request(started.port, method, p, method === 'GET' ? undefined : '{}', method === 'GET' ? {} : jsonHeaders());
                assert.strictEqual(r.status, 405, method + ' ' + p + ' answered ' + r.status + ': ' + r.text.slice(0, 160));
                assert.strictEqual(r.headers.allow, wantAllow, method + ' ' + p + ' Allow=' + r.headers.allow + ' want ' + wantAllow);
                assertJson(r, method + ' ' + p);
                assert.strictEqual(r.json.code, 'E_METHOD_NOT_ALLOWED', method + ' ' + p + ' code=' + r.json.code);
                assert.ok(/method not allowed/i.test(r.json.message || ''), method + ' ' + p + ' message=' + r.json.message);
                assertNotInternal(r, method + ' ' + p);
            }

            for (const [method, p] of [['GET', '/no-such-route'], ['POST', '/no-such-route'], ['PATCH', '/no-such-route']]) {
                const r = await request(started.port, method, p, method === 'GET' ? undefined : '{}', method === 'GET' ? {} : jsonHeaders());
                assert.strictEqual(r.status, 404, method + ' ' + p + ' answered ' + r.status + ': ' + r.text.slice(0, 120));
                assertJson(r, method + ' ' + p);
                assert.strictEqual(r.json.error, 'Not Found', method + ' ' + p + ' error=' + JSON.stringify(r.json));
            }
        } finally {
            await started.server.stop();
        }
    });

    await check('R3 POST /call rejects malformed JSON and non-object JSON with 400, never 500', async () => {
        const server = new Server({ port: 0, face: 'server' });
        await server.listen();
        const port = server.address().port;
        try {
            const good = await request(port, 'POST', '/call', JSON.stringify({ tool: 'stream_list', args: {} }), jsonHeaders());
            assert.strictEqual(good.status, 200, 'good /call answered ' + good.status + ': ' + good.text.slice(0, 160));

            const badJson = await request(port, 'POST', '/call', '{bad', jsonHeaders());
            assert.strictEqual(badJson.status, 400, 'bad JSON answered ' + badJson.status + ': ' + badJson.text.slice(0, 160));
            assertJson(badJson, 'bad JSON');
            assertNotInternal(badJson, 'bad JSON');
            assert.ok(!/Unexpected token|position \d+|SyntaxError/.test(badJson.text), 'parser detail leaked: ' + badJson.text.slice(0, 160));

            for (const body of ['null', '[]', '"text"', '42']) {
                const r = await request(port, 'POST', '/call', body, jsonHeaders());
                assert.strictEqual(r.status, 400, body + ' answered ' + r.status + ': ' + r.text.slice(0, 160));
                assertJson(r, body);
                assert.strictEqual(r.json.code, 'VAF_TYPE_INVALID', body + ' code=' + r.json.code);
                assertNotInternal(r, body);
            }

            for (const [label, body] of [['empty body', ''], ['missing tool', '{}']]) {
                const r = await request(port, 'POST', '/call', body, jsonHeaders());
                assert.strictEqual(r.status, 400, label + ' answered ' + r.status + ': ' + r.text.slice(0, 160));
                assertJson(r, label);
                assert.strictEqual(r.json.code, 'VAF_REQUIRED_FIELD', label + ' code=' + r.json.code);
                assertNotInternal(r, label);
            }

            const unknown = await request(port, 'POST', '/call', JSON.stringify({ tool: 'no_such_tool_wave18', args: {} }), jsonHeaders());
            assert.strictEqual(unknown.status, 404, 'unknown tool answered ' + unknown.status + ': ' + unknown.text.slice(0, 160));
            assertJson(unknown, 'unknown tool');
            assertNotInternal(unknown, 'unknown tool');
        } finally {
            await server.stop();
        }
    });

    await check('R4 auth-required REST refuses missing and wrong keys with 401, accepts the configured key', async () => {
        const server = new Server({ port: 0, face: 'server', authRequired: true });
        await server.listen();
        const port = server.address().port;
        try {
            const missing = await request(port, 'GET', '/health');
            assert.strictEqual(missing.status, 401, 'missing key answered ' + missing.status + ': ' + missing.text.slice(0, 160));
            assertJson(missing, 'missing key');
            assert.strictEqual(missing.json.code, 'AUTH_DENIED', 'missing code=' + missing.json.code);
            assert.ok(/authentication is required/i.test(missing.json.message || ''), 'missing message=' + missing.json.message);

            const wrong = await request(port, 'GET', '/health', undefined, { 'x-api-key': 'wrong-key' });
            assert.strictEqual(wrong.status, 401, 'wrong key answered ' + wrong.status + ': ' + wrong.text.slice(0, 160));
            assertJson(wrong, 'wrong key');
            assert.strictEqual(wrong.json.code, 'AUTH_DENIED', 'wrong code=' + wrong.json.code);

            const badJsonNoKey = await request(port, 'POST', '/call', '{bad', jsonHeaders());
            assert.strictEqual(badJsonNoKey.status, 401, 'missing-key bad JSON answered ' + badJsonNoKey.status);
            assertJson(badJsonNoKey, 'missing-key bad JSON');

            // (#902) The tool surface on this door, not only the status probe:
            // /call answered 200 to an unauthenticated POST before, so a
            // memory write landed with no credential at all.
            const callMissing = await request(port, 'POST', '/call', JSON.stringify({ tool: 'vant_health', args: {} }), jsonHeaders());
            assert.strictEqual(callMissing.status, 401, 'unauthenticated /call answered ' + callMissing.status + ': ' + callMissing.text.slice(0, 160));
            assert.strictEqual(callMissing.json && callMissing.json.code, 'AUTH_DENIED', 'unauthenticated /call code=' + (callMissing.json && callMissing.json.code));
            const callGood = await request(port, 'POST', '/call', JSON.stringify({ tool: 'vant_health', args: {} }), jsonHeaders({ 'x-api-key': process.env.VANT_AUTH_KEY }));
            assert.strictEqual(callGood.status, 200, 'authenticated /call answered ' + callGood.status + ': ' + callGood.text.slice(0, 160));

            const good = await request(port, 'GET', '/health', undefined, { 'x-api-key': process.env.VANT_AUTH_KEY });
            assert.strictEqual(good.status, 200, 'valid key answered ' + good.status + ': ' + good.text.slice(0, 160));
            assert.strictEqual(good.json && good.json.status, 'ok', 'valid key body=' + good.text.slice(0, 160));
        } finally {
            await server.stop();
        }
    });

    await check('R5 oversized REST bodies answer 413 for declared and streamed caps', async () => {
        const server = new Server({ port: 0, face: 'server' });
        await server.listen();
        const port = server.address().port;
        try {
            const declared = await request(port, 'POST', '/call', '{}', jsonHeaders({ 'Content-Length': '2000000' }), { timeout: 4000 });
            assert.strictEqual(declared.status, 413, 'declared oversized answered ' + declared.status + ': ' + declared.text.slice(0, 160));
            assertJson(declared, 'declared oversized');
            assert.strictEqual(declared.json.code, 'LIMIT_EXCEEDED', 'declared code=' + declared.json.code);
            assert.ok(/too large/i.test(declared.json.error || ''), 'declared error=' + declared.json.error);

            const chunked = await request(port, 'POST', '/call', Buffer.alloc(1024 * 1024 + 64, 0x61), jsonHeaders(), { chunked: true, timeout: 5000 });
            assert.strictEqual(chunked.status, 413, 'streamed oversized answered ' + chunked.status + ': ' + chunked.text.slice(0, 160));
            assertJson(chunked, 'streamed oversized');
            assert.strictEqual(chunked.json.code, 'LIMIT_EXCEEDED', 'streamed code=' + chunked.json.code);
        } finally {
            await server.stop();
        }
    });

    await check('R6 api.startMCP /mcp/exec auth runs before body parsing and bad shapes get JSON-RPC 400s', async () => {
        const prevRequireKey = process.env.VANT_MCP_REQUIRE_KEY;
        process.env.VANT_MCP_REQUIRE_KEY = 'true';
        let started = null;
        try {
            started = await api.startMCP({ port: 0 });
            const port = started.port;
            const key = { 'x-api-key': process.env.VANT_AUTH_KEY };

            const noKeyBad = await request(port, 'POST', '/mcp/exec', '{bad', jsonHeaders());
            assert.strictEqual(noKeyBad.status, 401, 'missing key + bad JSON answered ' + noKeyBad.status + ': ' + noKeyBad.text.slice(0, 160));
            assertJson(noKeyBad, 'missing key + bad JSON');
            assert.strictEqual(noKeyBad.json.error && noKeyBad.json.error.code, -32600, 'missing key error=' + noKeyBad.text.slice(0, 160));

            const valid = JSON.stringify({ tool: 'vant_health', args: {} });
            const good = await request(port, 'POST', '/mcp/exec', valid, jsonHeaders(key));
            assert.strictEqual(good.status, 200, 'valid /mcp/exec answered ' + good.status + ': ' + good.text.slice(0, 160));
            assertJson(good, 'valid /mcp/exec');
            assert.ok(good.json.result && typeof good.json.result === 'object', 'valid /mcp/exec result=' + good.text.slice(0, 160));

            const badJson = await request(port, 'POST', '/mcp/exec', '{bad', jsonHeaders(key));
            assert.strictEqual(badJson.status, 400, 'bad JSON answered ' + badJson.status + ': ' + badJson.text.slice(0, 160));
            assertJson(badJson, 'bad JSON');
            assert.strictEqual(badJson.json.jsonrpc, '2.0', 'bad JSON jsonrpc=' + badJson.json.jsonrpc);
            assert.strictEqual(badJson.json.error && badJson.json.error.code, -32700, 'bad JSON error=' + badJson.text.slice(0, 160));
            assert.ok(/invalid json body/i.test(badJson.json.error.message || ''), 'bad JSON message=' + badJson.json.error.message);
            assert.ok(!/Unexpected token|position \d+|SyntaxError/.test(badJson.text), 'parser detail leaked: ' + badJson.text.slice(0, 160));

            for (const body of ['null', '[]', '"text"', '42']) {
                const r = await request(port, 'POST', '/mcp/exec', body, jsonHeaders(key));
                assert.strictEqual(r.status, 400, body + ' answered ' + r.status + ': ' + r.text.slice(0, 160));
                assertJson(r, body);
                assert.strictEqual(r.json.error && r.json.error.code, -32600, body + ' error=' + r.text.slice(0, 160));
                assert.ok(/JSON object/i.test(r.json.error.message || ''), body + ' message=' + r.json.error.message);
            }

            const empty = await request(port, 'POST', '/mcp/exec', '{}', jsonHeaders(key));
            assert.strictEqual(empty.status, 400, '{} answered ' + empty.status + ': ' + empty.text.slice(0, 160));
            assertJson(empty, '{}');
            assert.strictEqual(empty.json.error && empty.json.error.code, -32600, '{} error=' + empty.text.slice(0, 160));
            assert.ok(/tool or method/i.test(empty.json.error.message || ''), '{} message=' + empty.json.error.message);

            // (#902) The method contract still holds for a CALLER the door can
            // identify. Auth now precedes routing on every face (the same
            // no-oracle rule this pin already applies to the body), so an
            // unauthenticated wrong-method request is refused as unauthenticated
            // instead of being told which verbs the route accepts.
            const wrongMethod = await request(port, 'GET', '/mcp/exec', undefined, key);
            assert.strictEqual(wrongMethod.status, 405, 'authenticated GET /mcp/exec answered ' + wrongMethod.status);
            assert.strictEqual(wrongMethod.headers.allow, 'POST', 'GET /mcp/exec Allow=' + wrongMethod.headers.allow);
            assertJson(wrongMethod, 'GET /mcp/exec');

            const anonWrongMethod = await request(port, 'GET', '/mcp/exec');
            assert.strictEqual(anonWrongMethod.status, 401, 'unauthenticated GET /mcp/exec answered ' + anonWrongMethod.status);
        } finally {
            if (started && started.server && typeof started.server.stop === 'function') await started.server.stop();
            if (prevRequireKey === undefined) delete process.env.VANT_MCP_REQUIRE_KEY;
            else process.env.VANT_MCP_REQUIRE_KEY = prevRequireKey;
            for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
                try { vaf.clearBlocked(ip); } catch (e) { /* store absent */ }
            }
        }
    });

    // ---- webhooks ----------------------------------------------------------
    const NAME = 'wave18-route-' + process.pid;
    const SECRET = 'wave18-secret-' + process.pid + '-0123456789';
    webhooks.register({ name: NAME, source: 'wave18', secret: SECRET, eventKeyExpr: 'event' });
    const wh = webhooks.startServer({ port: 0 });
    await new Promise((resolve, reject) => {
        if (wh.listening) return resolve();
        wh.once('listening', resolve);
        wh.once('error', reject);
    });
    const whPort = wh.address().port;

    try {
        await check('W1 startServer({port:0}) binds loopback, not all interfaces', async () => {
            const addr = wh.address();
            assert.ok(addr && typeof addr === 'object', 'no webhook address');
            assert.notStrictEqual(addr.address, '::', 'webhook bound all IPv6 interfaces');
            assert.notStrictEqual(addr.address, '0.0.0.0', 'webhook bound all IPv4 interfaces');
            assert.ok(['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr.address), 'webhook bound ' + addr.address);
            assert.strictEqual(addr.port, whPort, 'webhook port mismatch');
            assert.ok(whPort > 0, 'webhook port ' + whPort);
        });

        await check('W2 webhook health/info are GET/HEAD only and wrong methods answer 405', async () => {
            const health = await request(whPort, 'GET', '/health');
            assert.strictEqual(health.status, 200, 'GET /health answered ' + health.status);
            assert.strictEqual(health.json && health.json.status, 'ok', 'health body=' + health.text.slice(0, 120));
            const head = await request(whPort, 'HEAD', '/health');
            assert.strictEqual(head.status, 200, 'HEAD /health answered ' + head.status);
            assert.strictEqual(head.text, '', 'HEAD /health sent a body');

            for (const method of ['POST', 'PUT', 'DELETE']) {
                const h = await request(whPort, method, '/health', method === 'DELETE' ? undefined : '{}', method === 'DELETE' ? {} : jsonHeaders());
                assert.strictEqual(h.status, 405, method + ' /health answered ' + h.status + ': ' + h.text.slice(0, 120));
                assert.strictEqual(h.headers.allow, 'GET, HEAD', method + ' /health Allow=' + h.headers.allow);
                assertJson(h, method + ' /health');
                assert.strictEqual(h.json.error, 'Method not allowed', method + ' /health body=' + h.text.slice(0, 120));
            }

            const info = await request(whPort, 'GET', '/info/' + NAME);
            assert.strictEqual(info.status, 200, 'GET /info answered ' + info.status);
            assertJson(info, 'GET /info');
            assert.ok(!info.text.includes(SECRET), '/info leaked the route secret');
            const infoHead = await request(whPort, 'HEAD', '/info/' + NAME);
            assert.strictEqual(infoHead.status, 200, 'HEAD /info answered ' + infoHead.status);
            assert.strictEqual(infoHead.text, '', 'HEAD /info sent a body');
            const infoPost = await request(whPort, 'POST', '/info/' + NAME, '{}', jsonHeaders());
            assert.strictEqual(infoPost.status, 405, 'POST /info answered ' + infoPost.status + ': ' + infoPost.text.slice(0, 120));
            assert.strictEqual(infoPost.headers.allow, 'GET, HEAD', 'POST /info Allow=' + infoPost.headers.allow);
            assertJson(infoPost, 'POST /info');

            const unknownInfo = await request(whPort, 'GET', '/info/wave18-missing-' + process.pid);
            assert.strictEqual(unknownInfo.status, 404, 'unknown /info answered ' + unknownInfo.status);
            assertJson(unknownInfo, 'unknown /info');
            assert.strictEqual(unknownInfo.json.error, 'Not found', 'unknown /info body=' + unknownInfo.text.slice(0, 120));
        });

        await check('W3 webhook route methods: GET on a registered route is 405, unknown routes stay 404/401', async () => {
            for (const method of ['GET', 'DELETE', 'PUT']) {
                const r = await request(whPort, method, '/' + NAME, method === 'PUT' ? '{}' : undefined, method === 'PUT' ? jsonHeaders() : {});
                assert.strictEqual(r.status, 405, method + ' /' + NAME + ' answered ' + r.status + ': ' + r.text.slice(0, 120));
                assert.strictEqual(r.headers.allow, 'POST', method + ' registered Allow=' + r.headers.allow);
                assertJson(r, method + ' registered');
                assert.strictEqual(r.json.error, 'Method not allowed', method + ' registered body=' + r.text.slice(0, 120));
            }

            const getUnknown = await request(whPort, 'GET', '/wave18-unknown-' + process.pid);
            assert.strictEqual(getUnknown.status, 404, 'GET unknown answered ' + getUnknown.status);
            assertJson(getUnknown, 'GET unknown');
            assert.strictEqual(getUnknown.json.error, 'Not found', 'GET unknown body=' + getUnknown.text.slice(0, 120));

            const postUnknown = await request(whPort, 'POST', '/wave18-unknown-' + process.pid, '{}', jsonHeaders());
            assert.strictEqual(postUnknown.status, 401, 'POST unknown answered ' + postUnknown.status);
            assertJson(postUnknown, 'POST unknown');
            assert.strictEqual(postUnknown.json.error, 'Invalid signature', 'POST unknown body=' + postUnknown.text.slice(0, 120));

            const options = await request(whPort, 'OPTIONS', '/health');
            assert.strictEqual(options.status, 204, 'OPTIONS /health answered ' + options.status);
        });

        await check('W4 webhook bad signatures, bad JSON, non-object bodies and missing events are typed 4xx', async () => {
            const envelope = JSON.stringify({ event: 'wave18.bad', ts: Date.now(), n: 1 });
            const signatureFor = (body) => ({ ...jsonHeaders({ 'X-Signature-256': Encrypt.hmacSign(body, SECRET) }) });

            const unsigned = await request(whPort, 'POST', '/' + NAME, envelope, jsonHeaders());
            assert.strictEqual(unsigned.status, 401, 'unsigned answered ' + unsigned.status + ': ' + unsigned.text.slice(0, 120));
            assertJson(unsigned, 'unsigned');
            assert.strictEqual(unsigned.json.error, 'Invalid signature', 'unsigned body=' + unsigned.text.slice(0, 120));

            const wrongSig = await request(whPort, 'POST', '/' + NAME, envelope, jsonHeaders({ 'X-Signature-256': 'deadbeef' }));
            assert.strictEqual(wrongSig.status, 401, 'wrong signature answered ' + wrongSig.status);
            assertJson(wrongSig, 'wrong signature');
            assert.strictEqual(wrongSig.json.error, 'Invalid signature', 'wrong signature body=' + wrongSig.text.slice(0, 120));
            assert.strictEqual(wrongSig.text, unsigned.text, 'known and unknown unsigned refusals differ');

            const badJson = await request(whPort, 'POST', '/' + NAME, '{bad', signatureFor('{bad'));
            assert.strictEqual(badJson.status, 400, 'signed bad JSON answered ' + badJson.status + ': ' + badJson.text.slice(0, 120));
            assertJson(badJson, 'signed bad JSON');
            assert.strictEqual(badJson.json.error, 'Malformed JSON body', 'bad JSON body=' + badJson.text.slice(0, 120));
            assert.ok(!/Unexpected token|position \d+|SyntaxError/.test(badJson.text), 'parser detail leaked: ' + badJson.text.slice(0, 120));

            for (const body of ['null', '[]', '"text"', '42']) {
                const r = await request(whPort, 'POST', '/' + NAME, body, signatureFor(body));
                assert.strictEqual(r.status, 400, body + ' answered ' + r.status + ': ' + r.text.slice(0, 120));
                assertJson(r, body);
                assert.strictEqual(r.json.error, 'Body must be a JSON object', body + ' body=' + r.text.slice(0, 120));
                assertNotInternal(r, body);
            }

            const noEvent = JSON.stringify({ ts: Date.now(), n: 1 });
            const missingEvent = await request(whPort, 'POST', '/' + NAME, noEvent, signatureFor(noEvent));
            assert.strictEqual(missingEvent.status, 400, 'missing event answered ' + missingEvent.status + ': ' + missingEvent.text.slice(0, 120));
            assertJson(missingEvent, 'missing event');
            assert.ok(/no event/i.test(missingEvent.json.error || ''), 'missing event body=' + missingEvent.text.slice(0, 120));
        });

        await check('W5 webhook replay is 409 and oversized bodies are 413 without a server fault', async () => {
            const body = JSON.stringify({ event: 'wave18.replay', ts: Date.now(), nonce: 'w5-' + process.pid });
            const sig = Encrypt.hmacSign(body, SECRET);
            const headers = jsonHeaders({ 'X-Signature-256': sig });

            const first = await request(whPort, 'POST', '/' + NAME, body, headers);
            assert.strictEqual(first.status, 200, 'first signed envelope answered ' + first.status + ': ' + first.text.slice(0, 160));
            assertJson(first, 'first signed envelope');
            assert.strictEqual(first.json.received, true, 'first ack=' + first.text.slice(0, 160));

            const replay = await request(whPort, 'POST', '/' + NAME, body, headers);
            assert.strictEqual(replay.status, 409, 'replay answered ' + replay.status + ': ' + replay.text.slice(0, 160));
            assertJson(replay, 'replay');
            assert.ok(/replay/i.test(replay.json.error || ''), 'replay body=' + replay.text.slice(0, 160));

            const huge = JSON.stringify({ event: 'wave18.huge', pad: 'x'.repeat(1024 * 1024 + 32) });
            const oversized = await request(whPort, 'POST', '/' + NAME, huge, jsonHeaders(), { timeout: 5000 });
            assert.strictEqual(oversized.status, 413, 'oversized answered ' + oversized.status + ': ' + oversized.text.slice(0, 160));
            assertJson(oversized, 'oversized');
            assert.ok(/too large/i.test(oversized.json.error || ''), 'oversized body=' + oversized.text.slice(0, 160));
            assertNotInternal(oversized, 'oversized');

            const declared = await request(whPort, 'POST', '/' + NAME, '{}', jsonHeaders({ 'Content-Length': '2000000' }), { timeout: 4000 });
            assert.strictEqual(declared.status, 413, 'declared oversized answered ' + declared.status + ': ' + declared.text.slice(0, 160));
            assertJson(declared, 'declared oversized');
            assert.ok(/too large/i.test(declared.json.error || ''), 'declared body=' + declared.text.slice(0, 160));
        });
    } finally {
        await new Promise((resolve) => wh.close(resolve));
    }

    console.log(`\n=== T1231-VANT-EAA77 REST/webhook surface pins: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
