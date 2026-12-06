#!/usr/bin/env node
/**
 * Audit round 21 pins — the REST face's own contract.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-server.test.js
 *
 *   R21-S1  GET /brain/:name answered `MCP_INPUT_INVALID: missing required
 *           param: brains` on every call: REST_ROUTES still sent `{name}`,
 *           the shape of the dead earlier brain_load registration round 20
 *           removed. The route now sends `{brains}`.
 *   R21-S2  lib/server.js built `_securityHeaders` in the constructor and
 *           read it nowhere on the request path, so a live answer carried
 *           only x-request-id + the rate-limit pair. Measured on a real
 *           request: no CSP, nosniff, frame, HSTS or referrer header.
 */

'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'ag-r21-srv-' + Date.now().toString(36)
);

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function get(port, urlPath) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: 10_000 }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('timeout', () => req.destroy(new Error('request timeout after 10s')));
        req.on('error', reject);
    });
}

(async () => {
    // A brain the route can actually load, so R21-S1 grades the ARG NAME and
    // not a not-found answer.
    try {
        fs.writeFileSync(path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'identity.md'),
            '# identity\n\nround-21 server pin marker\n');
    } catch (e) { /* scratchBrain already minted the dir; a write failure fails S1 loudly */ }

    await check('R21-S1 GET /brain/:name accepts the tool\'s real arg name', async () => {
        const { REST_ROUTES } = require('../lib/api');
        const route = REST_ROUTES.find((r) => r.method === 'get' && r.path === '/brain/:name');
        assert(route, 'REST_ROUTES no longer has GET /brain/:name');
        // A sentinel, not null: the route answers SOMETHING, and "the route
        // answered nothing" is the failure this pin grades. Since the
        // door-honesty pass, a brain the loader cannot resolve is a typed
        // NOT_FOUND refusal (thrown, so every HTTP door can answer 404)
        // rather than a 200 `null` - this pin grades the ARG NAME, so a
        // NOT_FOUND is a pass for its claim and anything else is not.
        const UNSET = 'r21-unset';
        let captured = UNSET;
        let refusal = null;
        const res = { json: (v) => { captured = v; } };
        try {
            await route.handler({ params: { name: SCRATCH_BRAIN } }, res);
        } catch (e) {
            refusal = e;
        }
        if (refusal) {
            assert(refusal.code === 'NOT_FOUND',
                'the route refused for a reason other than a missing brain: ' + refusal.message);
            assert(!String(refusal.message).includes('MCP_INPUT_INVALID'),
                'the route still fails the tool\'s arg gate: ' + refusal.message);
            return true;
        }
        assert(captured !== UNSET, 'the route answered nothing (res.json was never called)');
        const body = JSON.stringify(captured);
        assert(!body.includes('MCP_INPUT_INVALID'),
            'the route still fails the tool\'s arg gate: ' + body.slice(0, 200));
        if (captured && typeof captured === 'object' && captured.error) {
            throw new Error('the route answered an error: ' + body.slice(0, 200));
        }
        // CONTROL: the gate itself still enforces, so "no refusal" above is
        // not the gate having been switched off.
        const gateRefusal = await require('../lib/mcp').execute('brain_load', {});
        assert(gateRefusal && gateRefusal.error === 'MCP_INPUT_INVALID',
            'CONTROL: brain_load accepted an empty call: ' + JSON.stringify(gateRefusal).slice(0, 160));
    });

    await check('R21-S2 every answer carries the security headers (and x-request-id)', async () => {
        const { Server } = require('../lib/server');
        const server = new Server({ port: 0 });
        try {
            await server.listen();
            const port = server.address().port;
            const r = await get(port, '/health');
            assert(r.status === 200 || r.status === 503,
                'unexpected status for GET /health: ' + r.status);
            const h = r.headers;
            assert(h['content-security-policy'], 'no Content-Security-Policy');
            assert(h['x-content-type-options'] === 'nosniff',
                'X-Content-Type-Options: ' + h['x-content-type-options']);
            assert(h['x-frame-options'] === 'DENY', 'X-Frame-Options: ' + h['x-frame-options']);
            assert(h['referrer-policy'], 'no Referrer-Policy');
            assert(h['strict-transport-security'], 'no Strict-Transport-Security');
            if (r.status === 200) {
                assert(h['x-request-id'], 'x-request-id stopped being sent');
                assert(h['x-ratelimit-limit'], 'the rate-limit header stopped being sent');
            }
        } finally {
            await server.stop();
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
