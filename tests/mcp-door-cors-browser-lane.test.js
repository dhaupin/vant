#!/usr/bin/env node
/**
 * The pod door's browser lane (T1279).
 *
 * The dashboard docs promise a "direct pod address": a page calls the pod door
 * straight from the browser (`docs/dashboard/runbook-connect.md` step 2, and
 * `docs/dashboard/index.md` line 60). Measured on a live door before this
 * suite existed:
 *
 *   OPTIONS /mcp/exec   -> 404 {"error":"not found","endpoints":[...]}
 *   POST    /mcp/exec   with Origin: https://elsewhere.example -> 403
 *   GET     /mcp/tools  (any answer)  -> no Access-Control-Allow-Origin
 *
 * So a browser could never complete the documented path: the preflight said the
 * route does not exist, and no answer was readable cross-origin. The Settings
 * card told the operator to "add this site's address to the pod's allowed
 * sites" for a list no module read - the copy named a control that did not
 * exist (the same class as `installLock.forceReclaim()` before it had a verb).
 *
 * Every pin below drives a REAL door on a REAL port (`mcp.start({ port: 0 })`)
 * with the env the operator would set. No fetch is mocked.
 *
 * Discrimination: D1-D4 fail against the pre-fix door (404 preflight, no ACAO,
 * 403 for an allow-listed origin, no knob in the refusal). D5-D7 are controls
 * that hold on both trees: an origin-less OPTIONS is not a 404-or-200 lie, a
 * non-listed origin still gets no ACAO, and the default posture still refuses a
 * cross-origin POST.
 */

'use strict';

const assert = require('assert');
const http = require('http');

const scratch = require('./scratch-brain');
scratch.scratchBrain('mcp-cors');

const ALLOWED = 'https://dash.example.test';
const OTHER = 'https://elsewhere.example.test';

let passed = 0;
const failures = [];
function pin(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            return r.then(
                () => { passed += 1; console.log('  ok   ' + name); },
                (e) => { failures.push(name + ': ' + e.message); console.log('  FAIL ' + name + ': ' + e.message); },
            );
        }
        passed += 1;
        console.log('  ok   ' + name);
    } catch (e) {
        failures.push(name + ': ' + e.message);
        console.log('  FAIL ' + name + ': ' + e.message);
    }
    return Promise.resolve();
}

/** One real HTTP request against the live door. */
function request(port, method, path, headers) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, method, path, headers: headers || {}, timeout: 8000 },
            (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
            },
        );
        req.on('timeout', () => req.destroy(new Error('door request timed out after 8000ms')));
        req.on('error', reject);
        req.end();
    });
}

async function bootDoor(env) {
    const saved = {};
    for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k];
        process.env[k] = v;
    }
    const mcp = require('../lib/mcp');
    const door = await mcp.start({ port: 0 });
    const port = (door && (door.port || (door.server && door.server.address() && door.server.address().port)));
    if (!port) throw new Error('the door did not report a port');
    return {
        port,
        stop: () => new Promise((resolve) => {
            try { (door.close || door.stop || (() => door.server.close()))(); } catch (e) { /* closed */ }
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k]; else process.env[k] = v;
            }
            setTimeout(resolve, 50);
        }),
    };
}

(async () => {
    console.log('=== mcp-door-cors-browser-lane ===');

    // ---- the operator opted in: the documented browser path must work ----
    const on = await bootDoor({ VANT_MCP_CORS_ORIGINS: ALLOWED + ', https://second.example.test' });
    try {
        const pre = await request(on.port, 'OPTIONS', '/mcp/exec', { Origin: ALLOWED, 'Access-Control-Request-Method': 'POST' });
        await pin('D1 an allow-listed origin gets a real preflight (204 + ACAO), not 404 not-found', () => {
            assert.strictEqual(pre.status, 204, 'expected 204, got ' + pre.status + ' body=' + pre.body.slice(0, 120));
            assert.strictEqual(String(pre.headers['access-control-allow-origin']), ALLOWED);
            assert.match(String(pre.headers['access-control-allow-headers'] || ''), /authorization/i);
            assert.match(String(pre.headers['access-control-allow-methods'] || ''), /POST/);
            assert.strictEqual(String(pre.headers['vary'] || '').toLowerCase().includes('origin'), true, 'a per-origin answer must Vary: Origin');
        });

        const post = await request(on.port, 'POST', '/mcp/exec', {
            Origin: ALLOWED, 'Content-Type': 'application/json',
        });
        await pin('D2 an allow-listed origin can POST cross-origin (no 403) and read the answer (ACAO present)', () => {
            assert.notStrictEqual(post.status, 403, 'the allow-listed origin was refused: ' + post.body.slice(0, 120));
            assert.strictEqual(String(post.headers['access-control-allow-origin']), ALLOWED);
        });

        const tools = await request(on.port, 'GET', '/mcp/tools', { Origin: ALLOWED });
        await pin('D3 GET /mcp/tools carries ACAO for an allow-listed origin (the panel\'s second check can read it)', () => {
            assert.strictEqual(tools.status, 200);
            assert.strictEqual(String(tools.headers['access-control-allow-origin']), ALLOWED);
        });

        const second = await request(on.port, 'OPTIONS', '/mcp/exec', { Origin: 'https://second.example.test' });
        await pin('D4 a second listed origin is matched on its own (the list is not one string)', () => {
            assert.strictEqual(second.status, 204);
            assert.strictEqual(String(second.headers['access-control-allow-origin']), 'https://second.example.test');
        });

        const caseAndSlash = await request(on.port, 'GET', '/mcp/tools', { Origin: 'https://DASH.example.test/' });
        await pin('D5 the matcher tolerates case and a trailing slash, and echoes the origin the caller sent', () => {
            // The echo is the CALLER's spelling, never the configured one: a
            // browser compares the header to its own origin string, so
            // rewriting it would break the match. This is the REST door's rule
            // too (lib/server.js `_allowedCorsOrigin` returns `origin`).
            const echoed = String(caseAndSlash.headers['access-control-allow-origin'] || '');
            assert.strictEqual(echoed.toLowerCase().replace(/\/+$/, ''), ALLOWED);
        });
    } finally {
        await on.stop();
    }

    // ---- an origin that is NOT listed: still no browser access, and a fact ----
    const off = await bootDoor({ VANT_MCP_CORS_ORIGINS: ALLOWED });
    try {
        const preOther = await request(off.port, 'OPTIONS', '/mcp/exec', { Origin: OTHER });
        await pin('D6 a non-listed origin gets a typed refusal that NAMES the knob (never a 404, never an ACAO)', () => {
            assert.notStrictEqual(preOther.status, 404, 'the path exists; a 404 sends the operator hunting for a route');
            assert.strictEqual(preOther.status, 403);
            assert.strictEqual(preOther.headers['access-control-allow-origin'], undefined);
            const body = JSON.parse(preOther.body);
            assert.strictEqual(body.code, 'PERMISSION_DENIED');
            assert.match(body.hint, /VANT_MCP_CORS_ORIGINS/);
        });

        const postOther = await request(off.port, 'POST', '/mcp/exec', {
            Origin: OTHER, 'Content-Type': 'application/json',
        });
        await pin('D7 a non-listed origin is still refused a cross-origin POST', () => {
            assert.strictEqual(postOther.status, 403);
            assert.strictEqual(postOther.headers['access-control-allow-origin'], undefined);
        });
    } finally {
        await off.stop();
    }

    // ---- the default posture: nothing widened, and OPTIONS tells the truth ----
    const dflt = await bootDoor({ VANT_MCP_CORS_ORIGINS: '' });
    try {
        const pre = await request(dflt.port, 'OPTIONS', '/mcp/exec', {});
        await pin('D8 an origin-less OPTIONS answers 405 + Allow (the route is known; the method is not served)', () => {
            assert.strictEqual(pre.status, 405, 'expected 405, got ' + pre.status);
            assert.match(String(pre.headers.allow || ''), /POST/);
        });
        const preO = await request(dflt.port, 'OPTIONS', '/mcp/exec', { Origin: OTHER });
        await pin('D9 with no allow-list, a browser preflight gets a typed 403 and no ACAO (default unchanged)', () => {
            assert.strictEqual(preO.status, 403);
            assert.strictEqual(preO.headers['access-control-allow-origin'], undefined);
        });
        const loop = await request(dflt.port, 'POST', '/mcp/exec', {
            Origin: 'http://localhost:5173', 'Content-Type': 'application/json',
        });
        await pin('D10 a loopback dev origin still reaches the door with no allow-list (the local lane is unchanged)', () => {
            assert.notStrictEqual(loop.status, 403, 'a loopback origin must not need the allow-list: ' + loop.body.slice(0, 120));
        });
        const read = await request(dflt.port, 'GET', '/mcp/tools', { Origin: OTHER });
        await pin('D11 a default-posture GET echoes no ACAO (a browser page cannot read the tool surface)', () => {
            assert.strictEqual(read.status, 200);
            assert.strictEqual(read.headers['access-control-allow-origin'], undefined);
        });
    } finally {
        await dflt.stop();
    }

    console.log('=== mcp-door-cors-browser-lane: ' + passed + ' passed, ' + failures.length + ' failed ===');
    if (failures.length) {
        for (const f of failures) console.log('  - ' + f);
        process.exitCode = 1;
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exitCode = 1;
});
