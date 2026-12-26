#!/usr/bin/env node
/**
 * Known-gaps close pins (T1128-VANT-F0VRG).
 *
 * The old row said no HTTP door called the durable lockout. REST, MCP and the
 * REST MCP face call Auth.validateAttempt now; the upgrade door in
 * lib/server.js still called validateApiKey (a pure compare). These pins grade
 * the real upgrade socket and the threshold crossing that every door shares:
 *
 *   L1 (unit, DISCRIMINATING) the sixth wrong attempt crosses the vaf
 *      threshold and returns `ip_blocked` with `until` immediately, not on the
 *      next request; a correct key is refused while blocked.
 *   L2 (wire, DISCRIMINATING) repeated wrong x-api-key upgrades are blocked:
 *      the crossing request answers 403 `BLOCKED_IP` with Retry-After, and the
 *      correct key is refused while blocked, then reaches the normal 501 once
 *      `vaf.clearBlocked` lifts the block.
 *   L3 (control) repeated identity tokens on the upgrade door never count or
 *      block the address.
 *   L4 (zero-default pins, DISCRIMINATING) CORS maxAge 0 and Server
 *      requestTimeout 0 are preserved instead of replaced by defaults.
 *
 * Always clear loopback blocks: the vaf block store is shared by all suites.
 * Run: node tests/known-gap-lockout.test.js
 */

'use strict';

const SCRATCH = 'kg-lockout-' + process.pid;
require('./scratch-brain').scratchBrain(SCRATCH);

process.env.VANT_GATE_QUIET = '1';
delete process.env.VANT_API_KEY;
delete process.env.VANT_MCP_API_KEY;
delete process.env.MCP_API_KEY;
process.env.VANT_AUTH_KEY = 'kg-lockout-key-' + process.pid;

const assert = require('assert');
const net = require('net');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Auth } = require(path.join(ROOT, 'lib', 'auth'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const server = require(path.join(ROOT, 'lib', 'server'));
const { Server } = server;
const GOOD = process.env.VANT_AUTH_KEY;
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function clearLoopbackBlocks() {
    for (const ip of LOOPBACK) {
        try { vaf.clearBlocked(ip); } catch (e) { /* store absent */ }
    }
}

let passed = 0;
let failed = 0;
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

function rawUpgrade(port, extraHeaders) {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        let data = '';
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try { socket.destroy(); } catch (e) { /* gone */ }
            resolve(data);
        };
        socket.setTimeout(4000, finish);
        socket.on('connect', () => {
            socket.write('GET /mcp/events HTTP/1.1\r\n'
                + 'Host: 127.0.0.1:' + port + '\r\n'
                + 'Connection: Upgrade\r\n'
                + 'Upgrade: websocket\r\n'
                + 'Sec-WebSocket-Version: 13\r\n'
                + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
                + (extraHeaders || '')
                + '\r\n');
        });
        socket.on('data', (b) => { data += b.toString('latin1'); });
        socket.on('close', finish);
        socket.on('error', finish);
    });
}

function parseRaw(raw) {
    const at = raw.indexOf('\r\n\r\n');
    const head = at === -1 ? raw : raw.slice(0, at);
    const bodyText = at === -1 ? '' : raw.slice(at + 4);
    const lines = head.split('\r\n');
    const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(lines[0] || '') || [])[1] || 0);
    const headers = {};
    for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    let body = null;
    try { body = JSON.parse(bodyText); } catch (e) { body = null; }
    return { status, headers, body, raw };
}

async function main() {
    console.log('\n=== known-gap lockout pins (T1128-VANT-F0VRG) ===\n');

    await test('L1: the crossing wrong attempt answers ip_blocked immediately with until; the correct key is then refused', () => {
        const id = 'kg-cross-' + process.pid;
        try { vaf.clearBlocked(id); } catch (e) { /* absent */ }
        const auth = new Auth();
        let last = null;
        for (let i = 0; i < 5; i++) {
            last = auth.validateAttempt('kg-wrong-' + i, id);
            assert.strictEqual(last.valid, false, 'wrong attempt ' + i + ' validated');
            assert.notStrictEqual(last.reason, 'ip_blocked', 'blocked before the threshold: ' + JSON.stringify(last));
        }
        const crossing = auth.validateAttempt('kg-wrong-5', id);
        assert.strictEqual(crossing.valid, false, 'the crossing attempt validated');
        assert.strictEqual(crossing.reason, 'ip_blocked',
            'the crossing attempt did not answer ip_blocked: ' + JSON.stringify(crossing));
        assert.ok(crossing.until > Date.now(), 'the lockout verdict carried no future until: ' + JSON.stringify(crossing));
        const withRight = auth.validateAttempt(GOOD, id);
        assert.strictEqual(withRight.valid, false, 'a blocked identifier accepted the correct key');
        assert.strictEqual(withRight.reason, 'ip_blocked', 'blocked right-key reason: ' + JSON.stringify(withRight));
    });

    const door = new Server({ port: 0, host: '127.0.0.1', authRequired: true, requestTimeout: 5000 });
    await door.listen(0, '127.0.0.1');
    const port = door.address().port;
    try {
        await test('L3 (control): repeated identity tokens on the upgrade door never count or block', async () => {
            clearLoopbackBlocks();
            for (let i = 0; i < 8; i++) {
                const r = parseRaw(await rawUpgrade(port, 'Authorization: Bearer vguest_kg_identity_' + i + '\r\n'));
                assert.strictEqual(r.status, 403, 'identity token upgrade answered ' + r.status + ': ' + r.raw.slice(0, 180));
                assert.strictEqual(r.body && r.body.code, 'E_UPGRADE_FORBIDDEN',
                    'identity token upgrade code: ' + r.raw.slice(0, 200));
            }
            for (let i = 0; i < 8; i++) {
                const r = parseRaw(await rawUpgrade(port, 'x-api-key: vguest_kg_identity_' + i + '\r\n'));
                assert.strictEqual(r.status, 401, 'identity token in x-api-key answered ' + r.status + ': ' + r.raw.slice(0, 180));
            }
            for (const ip of LOOPBACK) {
                assert.strictEqual(vaf.isBlocked(ip).blocked, false, 'identity tokens blocked ' + ip);
            }
        });

        await test('L2: the upgrade door counts wrong keys, blocks with 403 BLOCKED_IP + Retry-After, and lifts', async () => {
            clearLoopbackBlocks();
            for (let i = 0; i < 5; i++) {
                const r = parseRaw(await rawUpgrade(port, 'x-api-key: kg-upgrade-wrong-' + i + '\r\n'));
                assert.strictEqual(r.status, 401, 'wrong upgrade ' + i + ' answered ' + r.status + ': ' + r.raw.slice(0, 180));
                assert.strictEqual(r.body && r.body.code, 'E_UPGRADE_UNAUTHORIZED',
                    'wrong upgrade code: ' + r.raw.slice(0, 180));
            }
            const crossing = parseRaw(await rawUpgrade(port, 'x-api-key: kg-upgrade-wrong-5\r\n'));
            assert.strictEqual(crossing.status, 403,
                'the crossing upgrade answered ' + crossing.status + ': ' + crossing.raw.slice(0, 220));
            assert.strictEqual(crossing.body && crossing.body.code, 'BLOCKED_IP',
                'crossing body: ' + crossing.raw.slice(0, 240));
            assert.strictEqual(crossing.body && crossing.body.reason, 'ip_blocked',
                'crossing reason: ' + crossing.raw.slice(0, 240));
            const wait = Number(crossing.headers['retry-after']);
            assert.ok(Number.isInteger(wait) && wait >= 1,
                'no Retry-After on the crossing refusal: ' + JSON.stringify(crossing.headers));
            assert.strictEqual(crossing.body && crossing.body.retryAfterSeconds, wait,
                'body wait does not match Retry-After: ' + crossing.raw.slice(0, 240));
            assert.ok(/vant vaf unblock/.test(crossing.raw),
                'the refusal does not name the unblock verb: ' + crossing.raw.slice(0, 240));

            const blockedRight = parseRaw(await rawUpgrade(port, 'x-api-key: ' + GOOD + '\r\n'));
            assert.strictEqual(blockedRight.status, 403,
                'a blocked address authenticated on upgrade (' + blockedRight.status + '): ' + blockedRight.raw.slice(0, 200));
            assert.strictEqual(blockedRight.body && blockedRight.body.code, 'BLOCKED_IP',
                'blocked right-key upgrade body: ' + blockedRight.raw.slice(0, 220));
            const rightWait = Number(blockedRight.headers['retry-after']);
            assert.ok(Number.isInteger(rightWait) && rightWait >= 1, 'no Retry-After on the blocked right key');

            clearLoopbackBlocks();
            const recovered = parseRaw(await rawUpgrade(port, 'x-api-key: ' + GOOD + '\r\n'));
            assert.strictEqual(recovered.status, 501,
                'after unblocking, an authorised upgrade answered ' + recovered.status + ': ' + recovered.raw.slice(0, 200));
            assert.strictEqual(recovered.body && recovered.body.code, 'E_UPGRADE_NO_SURFACE',
                'recovered upgrade body: ' + recovered.raw.slice(0, 200));
        });
    } finally {
        clearLoopbackBlocks();
        try { await door.stop(); } catch (e) { /* best effort */ }
    }

    await test('L4: CORS maxAge 0 and Server requestTimeout 0 are preserved; defaults still apply when absent', () => {
        const cors = new server.CORS({ maxAge: 0 });
        assert.strictEqual(cors.options.maxAge, 0, 'CORS maxAge 0 was replaced by the default');
        const headers = {};
        cors.handle({
            headers: { origin: 'https://caller.example' },
            setHeader: (k, v) => { headers[k] = v; }
        });
        assert.strictEqual(headers['Access-Control-Max-Age'], 0,
            'the wire header replaced an explicit maxAge 0: ' + JSON.stringify(headers));
        assert.strictEqual(new server.CORS().options.maxAge, 86400, 'the CORS maxAge default changed');

        const zero = new Server({ port: 0, requestTimeout: 0 });
        assert.strictEqual(zero.options.requestTimeout, 0, 'requestTimeout 0 was replaced by the default');
        assert.strictEqual(new Server({ port: 0 }).options.requestTimeout, 30000, 'the requestTimeout default changed');
        assert.strictEqual(new Server({ port: 0, requestTimeout: null }).options.requestTimeout, 30000,
            'a null requestTimeout did not take the default');
    });

    try { vaf.clearBlocked('kg-cross-' + process.pid); } catch (e) { /* absent */ }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exitCode = 1;
});
