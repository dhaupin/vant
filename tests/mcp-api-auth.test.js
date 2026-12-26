#!/usr/bin/env node
/**
 * REST MCP face pins (api.startMCP):
 * - /mcp/exec obeys mcp.requireKey for the shared key (x-api-key or a real
 *   Authorization: Bearer; other schemes/headers are ignored).
 * - Identity tokens (guest, operator seat, habitat) are refused here: this
 *   face has no guest role, seat allowlist, or RLS subject binding, so it
 *   never treats one as the shared key. The real MCP door accepts them.
 * - repeated wrong keys block the address (403 BLOCKED_IP + Retry-After).
 * - default (requireKey off) stays open.
 * - vant_call cannot bypass the tool-tier exposure check, including deep
 *   nesting (one hop only), and a visible target still works through it.
 *
 * Run: node tests/mcp-api-auth.test.js
 */

'use strict';

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const api = require(path.join(ROOT, 'lib', 'api'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const operatorSeat = require(path.join(ROOT, 'lib', 'operator-seat'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const scratch = require('./scratch-brain');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

function post(port, raw, headers = {}) {
    return new Promise((resolve) => {
        const h = Object.assign({
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(raw)
        }, headers);
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec', headers: h }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch (_e) { json = null; }
                resolve({ status: res.statusCode, headers: res.headers, json, raw: data });
            });
        });
        req.on('error', (e) => resolve({ status: 0, json: null, raw: 'ERR ' + e.message }));
        req.end(raw);
    });
}

function nestCall(levels, target, args = {}) {
    let inner = { name: target, args };
    for (let i = 0; i < levels; i++) inner = { name: 'vant_call', args: inner };
    return { tool: 'vant_call', args: inner };
}

async function main() {
    const BRAIN = scratch.scratchBrain('mcp-api-auth-' + process.pid + '-' + Date.now().toString(36));
    const saved = {
        requireKey: process.env.VANT_MCP_REQUIRE_KEY,
        authKey: process.env.VANT_AUTH_KEY,
        tier: process.env.VANT_TOOL_TIER
    };
    let srv = null;
    try {
        process.env.VANT_AUTH_KEY = 'mcp-api-auth-key-0123456789abcdef';
        process.env.VANT_MCP_REQUIRE_KEY = 'true';
        delete process.env.VANT_TOOL_TIER;
        srv = await api.startMCP({ port: 0 });
        const port = srv.port;
        ok('0. startMCP binds an ephemeral port and returns the real number', typeof port === 'number' && port > 0, String(port));

        const health = JSON.stringify({ tool: 'vant_health', args: {} });
        const noCred = await post(port, health, {});
        ok('1. mcp.requireKey=true refuses /mcp/exec with no credential (401)',
            noCred.status === 401 && noCred.json && noCred.json.error && noCred.json.error.code === -32600,
            JSON.stringify(noCred));

        const withKey = await post(port, health, { 'x-api-key': process.env.VANT_AUTH_KEY });
        ok('2. mcp.requireKey=true accepts the shared key in x-api-key',
            withKey.status === 200 && withKey.json && withKey.json.result !== undefined && !withKey.json.result.error,
            JSON.stringify(withKey).slice(0, 180));

        const withBearer = await post(port, health, { Authorization: 'Bearer ' + process.env.VANT_AUTH_KEY });
        ok('3. mcp.requireKey=true accepts the shared key in Authorization: Bearer',
            withBearer.status === 200 && withBearer.json && withBearer.json.result !== undefined && !withBearer.json.result.error,
            JSON.stringify(withBearer).slice(0, 180));

        const wrongKey = await post(port, health, { 'x-api-key': 'wrong-shared-key-not-valid' });
        ok('3a. a wrong shared key is refused 401',
            wrongKey.status === 401 && wrongKey.json && wrongKey.json.error && wrongKey.json.error.code === -32600
            && !/does not accept identity tokens/i.test(String(wrongKey.json.error.message || '')),
            JSON.stringify(wrongKey).slice(0, 180));

        const lowerBearer = await post(port, health, { Authorization: 'bearer ' + process.env.VANT_AUTH_KEY });
        ok('3a1. Authorization: bearer is case-insensitive for the shared key',
            lowerBearer.status === 200 && lowerBearer.json && lowerBearer.json.result !== undefined && !lowerBearer.json.result.error,
            JSON.stringify(lowerBearer).slice(0, 180));

        const nonBearerCases = [
            ['Basic scheme', { Authorization: 'Basic ' + process.env.VANT_AUTH_KEY }],
            ['raw Authorization without Bearer', { Authorization: process.env.VANT_AUTH_KEY }],
            ['shared key in x-habitat-token', { 'x-habitat-token': process.env.VANT_AUTH_KEY }],
        ];
        for (const [label, headers] of nonBearerCases) {
            const r = await post(port, health, headers);
            const msg = r.json && r.json.error && r.json.error.message ? String(r.json.error.message) : '';
            ok('3a2. ' + label + ' is not accepted as the shared key (401)',
                r.status === 401 && r.json && r.json.error && r.json.error.code === -32600
                && r.json.result === undefined && !/does not accept identity tokens/i.test(msg),
                JSON.stringify(r).slice(0, 200));
        }

        // Issue real identity tokens in the scratch brain. This face must not
        // accept them as the shared key (no guest/seat/RLS gate runs here).
        const guest = guests.issue('api-auth-guest', { brain: BRAIN, role: 'human' });
        const seat = operatorSeat.issue('api-auth-seat', { brain: BRAIN, expires: '1h' });
        const identityCases = [
            ['guest token in Bearer', { Authorization: 'Bearer ' + guest.token }, true],
            ['guest token in x-api-key', { 'x-api-key': guest.token }, true],
            ['operator seat token in Bearer', { Authorization: 'Bearer ' + seat.token }, true],
            ['operator seat token in x-api-key', { 'x-api-key': seat.token }, true],
            ['habitat-shaped token in Bearer', { Authorization: 'Bearer vant_probe_not_a_real_token' }, true],
            ['habitat-shaped token in x-api-key', { 'x-api-key': 'vant_probe_not_a_real_token' }, true],
            ['guest token in x-habitat-token', { 'x-habitat-token': guest.token }, false],
        ];
        for (const [label, headers, wantsIdentityMessage] of identityCases) {
            const r = await post(port, health, headers);
            const msg = r.json && r.json.error && r.json.error.message ? String(r.json.error.message) : '';
            ok('3b. ' + label + ' is refused 401, never accepted as the shared key',
                r.status === 401 && r.json && r.json.error && r.json.error.code === -32600
                && r.json.result === undefined && (!wantsIdentityMessage || /does not accept identity tokens/i.test(msg)),
                JSON.stringify(r).slice(0, 200));
        }

        const xKeyWins = await post(port, health, { 'x-api-key': process.env.VANT_AUTH_KEY, Authorization: 'Bearer ' + guest.token });
        ok('3b1. a valid x-api-key wins over an identity token in Authorization',
            xKeyWins.status === 200 && xKeyWins.json && xKeyWins.json.result !== undefined && !xKeyWins.json.result.error,
            JSON.stringify(xKeyWins).slice(0, 180));
        const xKeyIdentityWins = await post(port, health, { 'x-api-key': guest.token, Authorization: 'Bearer ' + process.env.VANT_AUTH_KEY });
        const xKeyIdentityMsg = xKeyIdentityWins.json && xKeyIdentityWins.json.error && xKeyIdentityWins.json.error.message
            ? String(xKeyIdentityWins.json.error.message) : '';
        ok('3b2. an identity token in x-api-key is refused even when Bearer carries the shared key',
            xKeyIdentityWins.status === 401 && xKeyIdentityWins.json && xKeyIdentityWins.json.error
            && xKeyIdentityWins.json.error.code === -32600 && xKeyIdentityWins.json.result === undefined
            && /does not accept identity tokens/i.test(xKeyIdentityMsg),
            JSON.stringify(xKeyIdentityWins).slice(0, 220));

        // Repeated wrong keys block the address (the same auth ledger the
        // other doors use). Always lift loopback blocks in finally: the store
        // is repo-global and shared with later suites in the wall.
        const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
        try {
            for (const ip of LOOPBACK) vaf.clearBlocked(ip);
            let flood = null;
            for (let i = 0; i < 8; i++) {
                flood = await post(port, health, { 'x-api-key': 'mcp-api-flood-' + i });
                if (flood.status === 403) break;
            }
            const floodWait = Number(flood && flood.headers && flood.headers['retry-after']);
            ok('3c. repeated wrong keys block the address on the REST MCP face (403 BLOCKED_IP)',
                !!flood && flood.status === 403 && flood.json && flood.json.code === 'BLOCKED_IP'
                && flood.json.result === undefined && Number.isInteger(floodWait) && floodWait >= 1,
                JSON.stringify(flood).slice(0, 220));
            const blockedRight = await post(port, health, { 'x-api-key': process.env.VANT_AUTH_KEY });
            const blockedWait = Number(blockedRight && blockedRight.headers && blockedRight.headers['retry-after']);
            ok('3c1. a blocked address is refused even with the correct key',
                blockedRight.status === 403 && blockedRight.json && blockedRight.json.code === 'BLOCKED_IP'
                && blockedRight.json.result === undefined && Number.isInteger(blockedWait) && blockedWait >= 1,
                JSON.stringify(blockedRight).slice(0, 220));
            for (const ip of LOOPBACK) vaf.clearBlocked(ip);
            const recovered = await post(port, health, { 'x-api-key': process.env.VANT_AUTH_KEY });
            ok('3c2. after lifting the block (vaf.clearBlocked) the correct key works again',
                recovered.status === 200 && recovered.json && recovered.json.result !== undefined && !recovered.json.result.error,
                JSON.stringify(recovered).slice(0, 220));
        } finally {
            for (const ip of LOOPBACK) { try { vaf.clearBlocked(ip); } catch (_e) { /* store absent */ } }
        }

        delete process.env.VANT_MCP_REQUIRE_KEY;
        const open = await post(port, health, {});
        ok('4. with mcp.requireKey off the /mcp/exec default stays open',
            open.status === 200 && open.json && open.json.result !== undefined && !open.json.result.error,
            JSON.stringify(open).slice(0, 180));

        process.env.VANT_TOOL_TIER = 'extended';
        const direct = await post(port, JSON.stringify({ tool: 'guest_list', args: {} }), {});
        const wrapped = await post(port, JSON.stringify(nestCall(0, 'guest_list')), {});
        const nested = await post(port, JSON.stringify(nestCall(1, 'guest_list')), {});
        const hidden = (r) => r.status === 200 && r.json && r.json.result
            && r.json.result.error === 'not found' && r.json.result.tool === 'guest_list';
        ok('5. extended tier refuses guest_list directly and through vant_call (failure closed, no oracle)',
            hidden(direct) && hidden(wrapped) && hidden(nested),
            JSON.stringify({ direct: direct.json, wrapped: wrapped.json, nested: nested.json }).slice(0, 300));

        const deep = await post(port, JSON.stringify(nestCall(10, 'guest_list')), {});
        const deepResult = deep.json && deep.json.result;
        ok('5a. a deep nested vant_call chain cannot reach a hidden tool',
            deep.status === 200 && deepResult && typeof deepResult === 'object'
            && typeof deepResult.error === 'string' && /nested|not found/i.test(deepResult.error)
            && deepResult.guests === undefined,
            JSON.stringify(deep).slice(0, 240));

        const visible = await post(port, JSON.stringify(nestCall(0, 'vant_health')), {});
        ok('5b. a visible tool still runs through one vant_call hop',
            visible.status === 200 && visible.json && visible.json.result && typeof visible.json.result === 'object'
            && !visible.json.result.error,
            JSON.stringify(visible).slice(0, 200));

        process.env.VANT_TOOL_TIER = 'all';
        const nestedVisible = await post(port, JSON.stringify(nestCall(2, 'vant_health')), {});
        const deepVisible = await post(port, JSON.stringify(nestCall(10, 'vant_health')), {});
        const nestedRefused = (r) => r.status === 200 && r.json && r.json.result && r.json.result.isError === true
            && /nested/i.test(String(r.json.result.error));
        ok('5c. nested vant_call is refused even for a visible target at tier all',
            nestedRefused(nestedVisible) && nestedRefused(deepVisible),
            JSON.stringify({ nested: nestedVisible.json, deep: deepVisible.json }).slice(0, 260));
    } finally {
        if (saved.requireKey === undefined) delete process.env.VANT_MCP_REQUIRE_KEY; else process.env.VANT_MCP_REQUIRE_KEY = saved.requireKey;
        if (saved.authKey === undefined) delete process.env.VANT_AUTH_KEY; else process.env.VANT_AUTH_KEY = saved.authKey;
        if (saved.tier === undefined) delete process.env.VANT_TOOL_TIER; else process.env.VANT_TOOL_TIER = saved.tier;
        if (srv && srv.server && typeof srv.server.stop === 'function') await srv.server.stop();
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
