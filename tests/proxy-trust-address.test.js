#!/usr/bin/env node
/**
 * PROXY TRUST: who is the client? (round 348, T1070-VANT-2QPWE)
 *
 * The embedded vaf middleware resolved the client from `x-forwarded-for` FIRST,
 * so a caller could mint a fresh rate-limit bucket per request (the budget
 * bounded nothing) and aim a block at a third party's address. The MCP door's
 * limiter had already learned this in round 20 and opted in explicitly
 * (`VANT_MCP_TRUST_PROXY`); the middleware never did, and the two surfaces had
 * two answers to one question.
 *
 * Now `vaf.getClientAddress(req)` is the ONE decision: the socket peer unless
 * the deployment opts into a trusted proxy, and `lib/mcp.js` calls the same
 * helper. Pins:
 *   P1 (control) no forwarded header -> the socket address
 *   P2 a spoofed header is IGNORED while untrusted, and a block on the SOCKET
 *      address still refuses the request through the real middleware
 *      (discriminating: pre-fix the spoof chose the address and next() ran)
 *   P3 the opt-in trusts the left-most hop (`VANT_TRUST_PROXY=1`)
 *   P4 the historic alias `VANT_MCP_TRUST_PROXY` still works
 *   P5 `lib/mcp.js` asks the shared helper (shape pin: the dedupe cannot drift)
 *   P6 the MCP page does not claim the lockout is unwired (round 344 wired it)
 *
 * Run: node tests/proxy-trust-address.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const { Auth } = require(path.join(ROOT, 'lib', 'auth'));

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message); }
}

function req(ip, headers) {
    return { headers: headers || {}, socket: { remoteAddress: ip }, connection: { remoteAddress: ip }, path: '/x' };
}
function fakeRes() {
    const out = { status: 200, body: null, headers: {}, ended: false };
    out.setHeader = (k, v) => { out.headers[k] = v; };
    out.status = (n) => { out.status = n; return out; };
    out.json = (b) => { out.body = b; return out; };
    return out;
}
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
function clearBlocks() { for (const ip of LOOPBACK) { try { vaf.clearBlocked(ip); } catch (e) { /* absent */ } } }

(async () => {
    const saved = { trust: process.env.VANT_TRUST_PROXY, mcp: process.env.VANT_MCP_TRUST_PROXY };
    delete process.env.VANT_TRUST_PROXY;
    delete process.env.VANT_MCP_TRUST_PROXY;
    clearBlocks();

    try {
        await test('P1 (control): with no forwarded header the socket address is the client', () => {
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', {})), '127.0.0.1');
            assert.strictEqual(vaf.getClientAddress({ headers: {} }), 'unknown', 'a request with no socket must not throw');
        });

        await test('P2: a spoofed header is ignored, and a block on the SOCKET address still refuses the middleware', async () => {
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), '127.0.0.1',
                'an untrusted forwarded header chose the client address');
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', { 'x-real-ip': '203.0.113.9' })), '127.0.0.1',
                'an untrusted x-real-ip chose the client address');

            const auth = new Auth();
            for (let i = 0; i < 8; i++) auth.validateAttempt('wrong-' + i, '127.0.0.1');
            assert.strictEqual(vaf.isBlocked('127.0.0.1').blocked, true, 'the pin could not create the block it grades');

            const res = fakeRes();
            let nexted = false;
            vaf.middleware()(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }), res, () => { nexted = true; });
            assert.strictEqual(nexted, false, 'a spoofed header walked a BLOCKED address past the middleware');
            assert.strictEqual(res.status, 403, 'the blocked request answered ' + res.status);
            assert.strictEqual(res.body && res.body.code, 'BLOCKED_IP', 'blocked body: ' + JSON.stringify(res.body));
        });

        await test('P3: the opt-in trusts the left-most hop (VANT_TRUST_PROXY=1)', () => {
            process.env.VANT_TRUST_PROXY = '1';
            assert.strictEqual(vaf.trustProxyEnabled(), true, 'the knob did not register');
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' })), '203.0.113.9',
                'the left-most hop is not the client behind a trusted proxy');
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', {})), '127.0.0.1', 'a trusted proxy with no header must fall back to the socket');
            delete process.env.VANT_TRUST_PROXY;
        });

        await test('P4: the historic alias VANT_MCP_TRUST_PROXY still works', () => {
            process.env.VANT_MCP_TRUST_PROXY = 'true';
            assert.strictEqual(vaf.getClientAddress(req('127.0.0.1', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4',
                'the alias stopped being honoured - an existing deployment would silently lose its client identity');
            delete process.env.VANT_MCP_TRUST_PROXY;
        });

        await test('P5: the MCP limiter asks the same helper (the two surfaces cannot drift)', () => {
            const src = fs.readFileSync(path.join(ROOT, 'lib', 'mcp.js'), 'utf8');
            const key = src.slice(src.indexOf('function _rateClientKey'));
            const body = key.slice(0, key.indexOf('\n        }'));
            assert.ok(/V\.getClientAddress\(req\)/.test(body),
                'the MCP limiter builds its own client key again: ' + body.slice(0, 200));
            const code = body.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
            assert.ok(!/x-forwarded-for/.test(code),
                'the MCP limiter reads the forwarded header itself instead of the shared decision: ' + code);
        });

        await test('P6: the MCP page does not claim the lockout is unwired', () => {
            const page = fs.readFileSync(path.join(ROOT, 'docs', 'runtime', 'mcp.md'), 'utf8');
            assert.ok(!/not wired to the `Auth` lockout/.test(page),
                'docs/runtime/mcp.md still says the door is not wired to the lockout (round 344 wired it)');
            assert.ok(/vaf unblock/.test(page), 'the page does not name the escape hatch for a block');
        });
    } finally {
        clearBlocks();
        if (saved.trust === undefined) delete process.env.VANT_TRUST_PROXY; else process.env.VANT_TRUST_PROXY = saved.trust;
        if (saved.mcp === undefined) delete process.env.VANT_MCP_TRUST_PROXY; else process.env.VANT_MCP_TRUST_PROXY = saved.mcp;
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
})();
