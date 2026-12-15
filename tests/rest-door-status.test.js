#!/usr/bin/env node
/**
 * (round 110) THE REST DOOR'S STATUS TABLE: a caller's mistake is never a 500.
 *
 * Round 109 did this for the MCP door. This is the same audit over the REST
 * door in `lib/server.js` and the route layer it mounts (`lib/api.js`).
 *
 * MEASURED ON THE PRE-FIX TREE (2026-12-15):
 *   - `lib/server.js`'s own throws all name a mapped code. The one exception,
 *     `CONFIG_MISSING` at bind time, never answers a request: the server
 *     refuses to start.
 *   - NO bare `throw new Error` / `throw Error(` in `lib/server.js`,
 *     `lib/api.js` or the chain modules it calls (vaf, qos, escrow, limits,
 *     header-value, vant). That half of the audit is clean; the pins below
 *     keep it so.
 *   - `lib/api.js` throws `INPUT_VALIDATION_FAILED` (api.execute with no tool)
 *     and that code was NOT in the table -> 500. The same code is thrown by
 *     the vaf/crew-bus/regex-safety collaborators on the request path, so the
 *     class reached the wire from many places.
 *   - `RATE_LIMITED` (the pipeline QoS refusal, lib/pipeline.js) was not in
 *     the table either -> a rate-limited `POST /call` answered 500, not 429.
 *   - `E_RELAY_GATE_REQUIRED` is a literal code, but it carries
 *     `statusCode: 400`, which the table honours. Left as it is.
 *
 * PINS:
 *   R1  every code thrown in lib/server.js maps below 500, or is the bind-time
 *       refusal (allowlisted with its reason). Holds both ways: a guard.
 *   R2  no bare `throw new Error` in lib/server.js or lib/api.js (a code-less
 *       error has no status but the fallback). Holds both ways: a guard.
 *   R3  every code thrown in lib/api.js maps below 500, or carries an explicit
 *       4xx statusCode. Fails pre-fix on INPUT_VALIDATION_FAILED.
 *   R4  the table rows this turn added (INPUT_VALIDATION_FAILED 400,
 *       RATE_LIMITED 429) and the statusCode escape (relay gate -> 400).
 *       Fails pre-fix on the two rows.
 *   R5  the LIVE REST door: a success, a bent body, and a refusal the table
 *       must map - none of them answers "Internal error".
 *   R6  CONTROL: a plain Error (no code) is still a 500 fault.
 *   R7  (round 115) SANDBOX_BUDGET_EXCEEDED answers 429 with Retry-After 60.
 *   R8  (round 116) E_DAILY_CAP_EXCEEDED answers 429 with Retry-After = the
 *       seconds until the configured escrow.dayReset boundary (not 1s).
 *
 * Run: node tests/rest-door-status.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r110-rest-status');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});
// POST /call charges the escrow 'request' budget; this suite must not run dry.
const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
new escrowMod.Escrow().setBudgetLimit('request', 100000);

const errors = require(path.join(ROOT, 'lib', 'error'));
const api = require(path.join(ROOT, 'lib', 'api'));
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
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

/**
 * The one thrown code that may stay above 500 here, with its reason.
 * A boot refusal has no request and therefore no wire body: it is a startup
 * verdict on the operator's configuration, not an answer to a caller.
 */
const FAULT_CODES = {
    CONFIG_MISSING: 'the bind-time TLS refusal: the server refuses to start, so no request ever gets a response'
};

const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'server.js'), 'utf8');
const API_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'api.js'), 'utf8');

/**
 * Every code a `throw` in `src` carries, plus an explicit 4xx statusCode when
 * the block names one (the relay gate's shape).
 */
function throwsIn(src) {
    const lines = src.split('\n');
    const out = [];
    lines.forEach((line, i) => {
        if (!/\bthrow\b/.test(line)) return;
        if (/^\/\//.test(line.trim())) return;
        const block = lines.slice(i, i + 10).join(' ');
        const m = block.match(/code:\s*((?:errors|error|rErrors|_e)\.CODES\.([A-Z0-9_]+)|'([A-Z0-9_]+)'|"([A-Z0-9_]+)")/);
        const sc = block.match(/statusCode:\s*([0-9]{3})/);
        if (!m) return; // a rethrow (`throw e;`) or a dynamic code
        out.push({ line: i + 1, name: m[2] || m[3] || m[4], statusCode: sc ? Number(sc[1]) : null });
    });
    return out;
}

function statusOf(entry) {
    const known = errors.CODES[entry.name];
    const code = known !== undefined ? known : entry.name;
    const opts = { code };
    if (entry.statusCode) opts.statusCode = entry.statusCode;
    return errors.httpStatusFor(new errors.VantError('pin', opts));
}

function post(port, body, routePath = '/call') {
    return new Promise((resolve) => {
        const data = typeof body === 'string' ? body : JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: routePath,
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

async function main() {
    console.log('\n🚪 REST DOOR STATUS TABLE (round 110)\n');

    await test('R1: every code thrown in lib/server.js maps below 500 (or is the bind refusal)', () => {
        const bad = [];
        for (const entry of throwsIn(SERVER_SRC)) {
            if (statusOf(entry) < 500) continue;
            if (Object.prototype.hasOwnProperty.call(FAULT_CODES, entry.name)) continue;
            bad.push(`line ${entry.line}: ${entry.name} -> ${statusOf(entry)}`);
        }
        assert.strictEqual(bad.length, 0, 'server.js throws that answer 500: ' + bad.join('; '));
    });

    await test('R2: no bare `throw new Error` on the REST request path', () => {
        for (const [file, src] of [['lib/server.js', SERVER_SRC], ['lib/api.js', API_SRC]]) {
            const bare = [];
            src.split('\n').forEach((l, i) => {
                if (/throw\s+new\s+Error\s*\(|throw\s+Error\s*\(/.test(l)) bare.push(file + ':' + (i + 1));
            });
            assert.strictEqual(bare.length, 0, 'code-less errors (a 500 with no status table row): ' + bare.join(', '));
        }
    });

    await test('R3: every code thrown in lib/api.js maps below 500 or carries a 4xx statusCode', () => {
        const bad = [];
        for (const entry of throwsIn(API_SRC)) {
            const st = statusOf(entry);
            if (st < 500) continue;
            if (entry.statusCode && entry.statusCode >= 400 && entry.statusCode < 500) continue;
            bad.push(`line ${entry.line}: ${entry.name} -> ${st}`);
        }
        assert.strictEqual(bad.length, 0, 'api.js throws that answer 500: ' + bad.join('; '));
    });

    await test('R4: the table maps the codes this door throws', () => {
        const rows = [
            ['INPUT_VALIDATION_FAILED', 400],
            ['RATE_LIMITED', 429],
            ['RATE_LIMIT_EXCEEDED', 429]
        ];
        const bad = [];
        for (const [name, want] of rows) {
            const got = errors.httpStatusFor(new errors.VantError('pin', { code: errors.CODES[name] }));
            if (got !== want) bad.push(`${name} -> ${got} (want ${want})`);
        }
        assert.strictEqual(bad.length, 0, bad.join('; '));
        const relay = errors.httpStatusFor(new errors.VantError('pin', { code: 'E_RELAY_GATE_REQUIRED', statusCode: 400 }));
        assert.strictEqual(relay, 400, 'an explicit 4xx statusCode is not honoured: got ' + relay);
    });

    // ---- the live door, with the real route table mounted ----
    const server = new Server({ port: 0, face: 'api' });
    await server.listen();
    for (const r of api.REST_ROUTES) server.route(r.path, r.handler, r.method);
    const port = server.address().port;

    try {
        await test('R5a CONTROL: a routed write succeeds through the real table', async () => {
            const r = await post(port, { tool: 'market_list', args: { type: 'knowledge', title: 'rest door control' } });
            assert.strictEqual(r.status, 200, 'POST /call failed: ' + r.body.slice(0, 200));
            assert.ok(r.json && r.json.id, 'no listing id in the answer: ' + r.body.slice(0, 200));
        });

        await test('R5b: a bent body answers 400, not 500', async () => {
            const r = await post(port, 'not json');
            assert.strictEqual(r.status, 400, 'bent body status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.notStrictEqual(r.json && r.json.message, 'Internal error', 'a SyntaxError was graded a fault');
        });

        await test('R5c: a refusal the table maps answers 400, not "Internal error"', async () => {
            const r = await post(port, { tool: 'vant_config_set', args: { key: 'mcp.apiKey', value: 'pin' } });
            assert.strictEqual(r.status, 400, 'refusal status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.notStrictEqual(r.json && r.json.message, 'Internal error', 'the caller still gets the generic fault body');
        });
    } finally {
        await server.stop();
    }

    await test('R6 CONTROL: a plain Error (no code) is still a 500 fault', () => {
        const built = errors.doorErrorBody(new Error('boom'), { requestId: 'pin' });
        assert.strictEqual(built.status, 500, 'a plain error mapped to ' + built.status);
        assert.strictEqual(built.body.message, 'Internal error', 'fault body: ' + built.body.message);
        assert.strictEqual(built.body.code, undefined, 'a 5xx body must not carry a code');
    });

    await test('R7: a sandbox budget refusal answers 429 with Retry-After 60, not the 1s default', async () => {
        // (round 115) SANDBOX_BUDGET_EXCEEDED is the escrow `reserve('exec', 1)`
        // refusal in lib/shell.js - the same replenishing budget as ESCROW_DENIED,
        // so it carries the same 60s hint. Before the fix it fell to the 1s default.
        const s = new Server({ port: 0, face: 'api' });
        s.route('/r115-sandbox-budget', async () => {
            throw new errors.VantError('EBUDGET: insufficient budget', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
        }, 'post');
        await s.listen();
        try {
            const r = await post(s.address().port, {}, '/r115-sandbox-budget');
            assert.strictEqual(r.status, 429, 'the sandbox budget refusal answered ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(String(r.headers && r.headers['retry-after']), '60',
                'Retry-After is ' + JSON.stringify(r.headers && r.headers['retry-after']) + ' (want 60)');
            assert.strictEqual(r.json && r.json.code, 'SANDBOX_BUDGET_EXCEEDED', 'wrong code: ' + r.body.slice(0, 200));
        } finally {
            await s.stop();
        }
    });

    await test('R8: a daily cap refusal answers 429 with Retry-After = seconds to the configured reset', async () => {
        // (round 116) E_DAILY_CAP_EXCEEDED is the daily calendar window
        // (escrow.dayReset / VANT_ESCROW_DAY_RESET), not a per-second limit
        // and not the replenishing escrow budget. The honest hint is the
        // seconds until the next boundary; before the fix it was the 1s default.
        const prev = process.env.VANT_ESCROW_DAY_RESET;
        process.env.VANT_ESCROW_DAY_RESET = '+05:30';
        const now = Date.now();
        // The test's own arithmetic: next midnight in +05:30, in seconds.
        const shifted = new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
        const want = Math.max(1, Math.ceil((Date.parse(shifted + 'T00:00:00Z') + 86400000 - 5.5 * 3600 * 1000 - now) / 1000));
        const s = new Server({ port: 0, face: 'api' });
        s.route('/r116-daily-cap', async () => {
            throw new errors.VantError('daily spend cap reached', { code: errors.CODES.E_DAILY_CAP_EXCEEDED, retryable: true });
        }, 'post');
        await s.listen();
        try {
            const r = await post(s.address().port, {}, '/r116-daily-cap');
            assert.strictEqual(r.status, 429, 'the daily cap refusal answered ' + r.status + ': ' + r.body.slice(0, 200));
            const got = Number(r.headers && r.headers['retry-after']);
            assert.ok(Number.isFinite(got), 'Retry-After is not a number: ' + JSON.stringify(r.headers && r.headers['retry-after']));
            assert.ok(got > 60, 'Retry-After is still the 1s default: ' + got);
            assert.ok(Math.abs(got - want) <= 5, 'Retry-After ' + got + ' is not seconds to the +05:30 reset (' + want + ')');
            assert.strictEqual(r.json && r.json.code, 'E_DAILY_CAP_EXCEEDED', 'wrong code: ' + r.body.slice(0, 200));
        } finally {
            await s.stop();
            if (prev === undefined) delete process.env.VANT_ESCROW_DAY_RESET;
            else process.env.VANT_ESCROW_DAY_RESET = prev;
        }
    });

    console.log(`\n=== REST door status table: ${passed} passed, ${failed} failed ===\n`);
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
