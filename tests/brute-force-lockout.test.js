#!/usr/bin/env node
/**
 * (round 344, vant#815) THE BRUTE-FORCE LOCKOUT THAT NOTHING CALLED.
 *
 * `lib/auth.js` kept a durable per-identity lockout (`recordFailedAttempt`,
 * persisted, pinned) and `lib/vaf.js` kept a per-IP block with a 5-minute
 * penalty. NEITHER was called by any door: `lib/server.js` and `lib/mcp.js`
 * asked `validateApiKey()` - a pure compare - once per request and moved on.
 * A wrong key was refused per-request and forgotten, so an address could guess
 * at wire speed forever, and `API.getAuthStatus().locked` reported a lockout
 * that did not exist (`_lockedAt` was never assigned by anything).
 *
 * PINS:
 *   B1 (unit, DISCRIMINATING) `validateAttempt` counts a refusal and blocks the
 *      identifier; once blocked, a CORRECT key is refused too (a blocked
 *      address learns nothing from guessing right).
 *   B2 (control) `validateApiKey` with no identifier still answers
 *      `invalid_api_key` every time and never blocks - single-argument callers
 *      are unchanged.
 *   B3 (unit, DISCRIMINATING) `API.authenticate` refuses the good key while
 *      locked, `getAuthStatus().locked` is true, and the window EXPIRES: after
 *      `lockoutDuration` the counter resets and the good key is accepted.
 *   B4 (wire, DISCRIMINATING) the MCP door: six bad POSTs answer 401, then the
 *      CORRECT key answers 403 `BLOCKED_IP` with a Retry-After.
 *   B5 (control) one bad key then a good key still answers 200 - the gate
 *      counts, it does not over-lock.
 *   B6 (control, round 346) a MISSING credential never counts: eight keyless
 *      POSTs answer 401 and block nothing. Counting them let an anonymous
 *      client lock the operator's own loopback address out of the pod.
 *   B8 (round 346) a block that lives only ON DISK (a peer's row) is lifted by
 *      `clearBlocked` - the merge-based save used to re-adopt it immediately,
 *      so the CLI printed "Unblocked" while the store still held the row.
 *   B9 (round 346) an IDENTITY TOKEN in the key header never counts: the door
 *      validates vguest_/vopcap_/vant_ on its own path, and counting them meant
 *      a dashboard seat token blocked the operator's host after six calls.
 *   R1 (round 347) the REST door blocks too: repeated wrong keys answer 401,
 *      then the CORRECT key answers 403 `BLOCKED_IP` with a retry hint. Round
 *      344 wired both doors and only the MCP one was pinned.
 *   R2 (control) a keyless REST request answers 401 and blocks nothing.
 *   B7 (round 346) the block lifts: `vaf.clearBlocked` (the `vant vaf unblock`
 *      verb the refusal names) makes the correct key work again, and the suite
 *      ALWAYS clears its own block - the store lives under models/.locks-global,
 *      which every later suite shares.
 *
 * Discrimination: stash lib/auth.js + lib/server.js + lib/mcp.js + lib/api.js,
 * B1/B3/B4 fail (B1 with "not a function"), B2/B5 hold both ways.
 *
 * Run: node tests/brute-force-lockout.test.js
 */

'use strict';

const SCRATCH = 'r344-brute-' + process.pid;
require('./scratch-brain').scratchBrain(SCRATCH);

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TOOL_TIER = 'all';
process.env.VANT_MCP_REQUIRE_KEY = 'true';
process.env.VANT_AUTH_KEY = 'round-344-good-key';
process.env.VANT_MCP_RATE_LIMIT = '5000';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Auth } = require(path.join(ROOT, 'lib', 'auth'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const { API } = require(path.join(ROOT, 'lib', 'api'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const GOOD = process.env.VANT_AUTH_KEY;

// Every address form a loopback client can present. The block store
// (models/private/<brain>/.circuit-vaf.json and the global mirror) is shared by
// every suite in the wall, so this pin lifts what it blocks at BOTH ends.
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
function clearLoopbackBlocks() {
    for (const ip of LOOPBACK) { try { vaf.clearBlocked(ip); } catch (e) { /* store absent */ } }
}
clearLoopbackBlocks();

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

function startPort(srv) {
    return (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);
}

async function main() {
    console.log('\n=== the brute-force lockout every door asked nothing of (round 344) ===\n');

    // ------------------------------------------------------------------ B1/B2
    await test('B1: validateAttempt counts a refusal and blocks, and a blocked identifier is refused even with the RIGHT key', () => {
        const id = 'b1-' + process.pid;
        const auth = new Auth();
        let last = null;
        for (let i = 0; i < 7; i++) {
            last = auth.validateAttempt('wrong-' + i, id);
            assert.strictEqual(last.valid, false, 'attempt ' + i + ' answered valid');
        }
        assert.strictEqual(last.reason, 'ip_blocked',
            'the 7th refusal did not answer ip_blocked: ' + JSON.stringify(last));
        const withRight = auth.validateAttempt(GOOD, id);
        assert.strictEqual(withRight.valid, false,
            'a BLOCKED address authenticated with the correct key: ' + JSON.stringify(withRight));
        assert.strictEqual(withRight.reason, 'ip_blocked', 'blocked reason: ' + JSON.stringify(withRight));
        assert.ok(vaf.isBlocked(id).blocked, 'vaf does not hold the block the door reported');
    });

    await test('B2 (control): validateApiKey with no identifier counts nothing and never blocks', () => {
        const auth = new Auth();
        for (let i = 0; i < 10; i++) {
            const r = auth.validateApiKey('wrong-' + i);
            assert.strictEqual(r.valid, false, 'a wrong key answered valid');
            assert.notStrictEqual(r.reason, 'ip_blocked',
                'a single-argument validateApiKey answered ip_blocked (it has no identifier to block)');
        }
        assert.strictEqual(auth.validateApiKey(GOOD).valid, true,
            'the pure compare stopped accepting the configured key');
    });

    // -------------------------------------------------------------------- B3
    await test('B3: API.authenticate enforces the lockout, reports it, and the window expires', () => {
        const api = new API({ requireAuth: true, maxAuthFailures: 3, lockoutDuration: 60000 });
        assert.strictEqual(api.authenticate(GOOD).allowed, true, 'the good key was refused before any failure');
        for (let i = 0; i < 3; i++) api.authenticate('wrong-' + i);
        const st = api.getAuthStatus();
        assert.strictEqual(st.locked, true, 'getAuthStatus did not report the lockout it now enforces');
        const after = api.authenticate(GOOD);
        assert.strictEqual(after.allowed, false,
            'the correct key was ACCEPTED during a lockout (the lockout is decorative): ' + JSON.stringify(after));
        assert.strictEqual(after.reason, 'locked_out', 'reason: ' + JSON.stringify(after));
        assert.ok(after.retryAfterSeconds >= 1, 'no retry hint on the lockout refusal');

        // The window EXPIRES: rewind the stamp past the duration.
        api._lockedAt = Date.now() - (api._lockoutDuration + 1000);
        assert.strictEqual(api.getAuthStatus().locked, false, 'an expired window still reported locked');
        assert.strictEqual(api.authenticate(GOOD).allowed, true, 'the good key was still refused after the window');
        assert.strictEqual(api.getAuthStatus().authFailures, 0, 'the failure counter did not reset after the window');
    });

    await test('B3b (control): lockoutDuration 0 is "no window" (zero is a value), not the 60s default', () => {
        const api = new API({ requireAuth: true, maxAuthFailures: 1, lockoutDuration: 0 });
        assert.strictEqual(api._lockoutDuration, 0, 'the falsy default replaced an explicit 0');
        api.authenticate('wrong');
        assert.strictEqual(api.getAuthStatus().locked, false, 'a zero-duration lockout held anyway');
        assert.strictEqual(api.authenticate(GOOD).allowed, true, 'a zero-duration lockout refused the good key');
    });

    await test('B8: a block that exists only on disk (a peer row) is lifted and STAYS lifted', () => {
        const fs = require('fs');
        const storeFile = path.join(require(path.join(ROOT, 'lib', 'anchor')).getRepoRoot(), '.circuit-vaf.json');
        const ip = 'b8-peer-' + process.pid;
        let disk = {};
        try { disk = JSON.parse(fs.readFileSync(storeFile, 'utf8')) || {}; } catch (e) { disk = {}; }
        disk[ip] = { until: Date.now() + 300000, reason: 'peer block' };
        fs.writeFileSync(storeFile, JSON.stringify(disk, null, 2));
        const out = vaf.clearBlocked(ip);
        assert.strictEqual(out.stillBlocked, false, 'clearBlocked left the address blocked: ' + JSON.stringify(out));
        const after = JSON.parse(fs.readFileSync(storeFile, 'utf8')) || {};
        assert.ok(!(ip in after),
            'the merge-based save re-adopted the deleted row (the tombstone is missing): ' + JSON.stringify(Object.keys(after)));
    });

    await test('B9: an identity token in the key header is not a guess - eight vopcap_/vguest_ values never block', () => {
        const auth = new Auth();
        const id = 'b9-' + process.pid;
        for (let i = 0; i < 8; i++) {
            const r = auth.validateAttempt(i % 2 ? 'vopcap_seat_deadbeef' : 'vguest_issued_deadbeef', id);
            assert.strictEqual(r.valid, false, 'an identity token validated as the shared key');
            assert.notStrictEqual(r.reason, 'ip_blocked',
                'an identity token was counted as a brute-force guess and blocked the address');
        }
        assert.strictEqual(vaf.isBlocked(id).blocked, false, 'identity tokens produced a block');
    });

    // ------------------------------------------------------------------ B4/B5
    const srv = await mcp.start({ port: 0 });
    const port = startPort(srv);
    assert(port, 'mcp.start returned no port');
    const body = { tool: 'vant_version', args: {} };
    let blockedIp = null;
    try {
        await test('B5 (control): one bad key then the good key still answers 200', async () => {
            const bad = await req(port, 'POST', '/mcp/exec', body, { 'x-api-key': 'wrong-once' });
            assert.strictEqual(bad.status, 401, 'a wrong key answered ' + bad.status + ': ' + bad.body.slice(0, 160));
            const ok = await req(port, 'POST', '/mcp/exec', body, { 'x-api-key': GOOD });
            assert.strictEqual(ok.status, 200, 'the good key after ONE failure answered ' + ok.status + ': ' + ok.body.slice(0, 200));
        });

        await test('B6 (control): a MISSING credential never counts - eight keyless POSTs answer 401 and block nothing', async () => {
            const before = JSON.stringify(vaf.getStatus().blockedIPs || vaf.getStatus());
            for (let i = 0; i < 8; i++) {
                const r = await req(port, 'POST', '/mcp/exec', body, {});
                assert.strictEqual(r.status, 401,
                    'a keyless POST answered ' + r.status + ' (a block on a missing key is a self-lockout): ' + r.body.slice(0, 160));
            }
            const after = JSON.stringify(vaf.getStatus().blockedIPs || vaf.getStatus());
            assert.strictEqual(after, before, 'a keyless request changed the block table');
        });

        await test('B4: the MCP door blocks the address after repeated failures - the correct key is refused with BLOCKED_IP', async () => {
            let last = null;
            for (let i = 0; i < 8; i++) {
                last = await req(port, 'POST', '/mcp/exec', body, { 'x-api-key': 'flood-' + i });
                if (last.status === 403) break;
            }
            assert.strictEqual(last.status, 403,
                'the flood was never blocked (last status ' + last.status + '): ' + last.body.slice(0, 200));
            assert.strictEqual(last.json && last.json.code, 'BLOCKED_IP', 'blocked body: ' + last.body.slice(0, 200));
            const wait = Number(last.headers && last.headers['retry-after']);
            assert.ok(Number.isInteger(wait) && wait >= 1, 'no Retry-After on the block: ' + JSON.stringify(last.headers));

            const withRight = await req(port, 'POST', '/mcp/exec', body, { 'x-api-key': GOOD });
            assert.strictEqual(withRight.status, 403,
                'a BLOCKED address authenticated with the correct key (' + withRight.status + '): ' + withRight.body.slice(0, 200));
            assert.strictEqual(withRight.json && withRight.json.code, 'BLOCKED_IP', 'right-key block body: ' + withRight.body.slice(0, 200));
            assert.ok(/vant vaf unblock/.test(withRight.body),
                'the refusal does not name the escape hatch the operator has: ' + withRight.body.slice(0, 240));
            blockedIp = (String(withRight.body).match(/vant vaf unblock ([^)\"']+)/) || [])[1] || null;
        });

        await test('B7: the block lifts - vaf.clearBlocked (the `vant vaf unblock` verb) restores the correct key', async () => {
            assert.ok(blockedIp, 'B4 did not report the blocked address, so nothing can be lifted');
            const out = vaf.clearBlocked(blockedIp);
            assert.strictEqual(out.cleared, true, 'clearBlocked answered ' + JSON.stringify(out) + ' for ' + blockedIp);
            const ok = await req(port, 'POST', '/mcp/exec', body, { 'x-api-key': GOOD });
            assert.strictEqual(ok.status, 200, 'the good key still answered ' + ok.status + ' after the unblock: ' + ok.body.slice(0, 200));
        });
    } finally {
        // The block store lives under models/.locks-global, which every later
        // suite in the wall shares: a pin that floods the loopback door MUST
        // lift what it blocks (round 346 - this is what reddened three suites).
        // `getStatus().state.blockedIPs` is a COUNT, not a map - clearing by
        // iterating it cleared nothing and left three addresses blocked for the
        // rest of the wall (round 346).
        clearLoopbackBlocks();
        if (blockedIp) { try { vaf.clearBlocked(blockedIp); } catch (e) { /* absent */ } }
        // The unit pins block synthetic identifiers; lift them too, or the
        // repo-root store accumulates rows for the next five minutes.
        for (const id of ['b1-' + process.pid, 'b8-peer-' + process.pid, 'b9-' + process.pid]) {
            try { vaf.clearBlocked(id); } catch (e) { /* absent */ }
        }
        if (srv && typeof srv.close === 'function') await new Promise((r) => srv.close(r));
        else if (srv && srv.server && typeof srv.server.close === 'function') await new Promise((r) => srv.server.close(r));
    }

    // ------------------------------------------------------------------- R1/R2
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const rest = new Server({ port: 0, face: 'r347-lockout', allowInsecure: true, authRequired: true });
    await rest.listen();
    const restPort = rest.address().port;
    try {
        await test('R2 (control): a keyless REST request answers 401 and blocks nothing', async () => {
            for (let i = 0; i < 8; i++) {
                const r = await req(restPort, 'POST', '/call', { tool: 'vant_version', args: {} });
                assert.strictEqual(r.status, 401, 'keyless REST answered ' + r.status + ': ' + r.body.slice(0, 160));
            }
        });

        await test('R1: the REST door blocks after repeated wrong keys - the correct key is refused with BLOCKED_IP', async () => {
            let last = null;
            for (let i = 0; i < 8; i++) {
                last = await req(restPort, 'POST', '/call', { tool: 'vant_version', args: {} }, { 'x-api-key': 'rest-flood-' + i });
                if (last.status === 403) break;
            }
            assert.strictEqual(last.status, 403,
                'the REST flood was never blocked (last status ' + last.status + '): ' + last.body.slice(0, 200));
            assert.strictEqual(last.json && last.json.code, 'BLOCKED_IP', 'blocked body: ' + last.body.slice(0, 240));
            assert.ok(/vant vaf unblock/.test(last.body), 'the refusal does not name the escape hatch: ' + last.body.slice(0, 240));
            const withRight = await req(restPort, 'POST', '/call', { tool: 'vant_version', args: {} }, { 'x-api-key': GOOD });
            assert.strictEqual(withRight.status, 403,
                'a BLOCKED address authenticated on the REST door (' + withRight.status + '): ' + withRight.body.slice(0, 200));
        });
    } finally {
        await rest.stop();
        clearLoopbackBlocks();
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exitCode = 1;
});
