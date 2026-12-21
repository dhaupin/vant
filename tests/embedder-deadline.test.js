#!/usr/bin/env node
/**
 * (vant#814) A provider call with no deadline is a promise held forever.
 *
 * `lib/embedders/openai.js` posted with the global `fetch` and no signal, so a
 * provider that accepted the socket and never answered blocked `generate()`
 * until the process died. The `scan-deadlines` report named both call sites.
 * Each instance now carries a `timeoutMs` (30s default) and every POST passes
 * `AbortSignal.timeout(...)`; a timeout answers a TYPED `NETWORK_TIMEOUT`
 * instead of leaking the raw DOMException.
 *
 * The server here is REAL (a loopback HTTP server that accepts and never
 * answers), because the defect is "nothing bounds the wait" and only a socket
 * that actually hangs can show that. The suite bounds its own wait so a
 * regression fails in seconds instead of hanging the wall.
 *
 * WHICH PINS DISCRIMINATE: E1 (pre-fix the call never settles - the pin's own
 * bound is what reports it). E2 (a normal answer) and E3 (a 500) are CONTROLS.
 *
 * Run: node tests/embedder-deadline.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const { OpenAIEmbedder } = require(path.join(ROOT, 'lib', 'embedders', 'openai.js'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

/** A loopback server whose behaviour each pin chooses. */
function serve(handler) {
    return new Promise((resolve) => {
        const sockets = new Set();
        const server = http.createServer(handler);
        server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
        server.listen(0, '127.0.0.1', () => {
            resolve({
                url: `http://127.0.0.1:${server.address().port}/v1`,
                close: () => new Promise((r) => {
                    for (const s of sockets) s.destroy();
                    server.close(() => r());
                })
            });
        });
    });
}

const embedder = (url, timeoutMs) => new OpenAIEmbedder({ apiKey: 'sk-test', baseUrl: url, timeoutMs });

(async () => {
    console.log('\n⏱  EMBEDDER DEADLINE (vant#814)\n');

    await pin('E1 a provider that never answers is refused on the deadline', async () => {
        const srv = await serve(() => { /* accept, never answer */ });
        try {
            const started = Date.now();
            let refusal = null;
            let settled = false;
            const call = embedder(srv.url, 250).generate('hello')
                .then(() => { settled = true; })
                .catch((e) => { settled = true; refusal = e; });
            // The suite bounds its OWN wait: pre-fix the promise never settles,
            // and a pin that hangs is not a pin.
            await Promise.race([call, new Promise((r) => setTimeout(r, 5000))]);
            const elapsed = Date.now() - started;
            assert.ok(settled, 'the embed never settled (no deadline) after ' + elapsed + 'ms');
            assert.ok(refusal, 'the embed resolved against a server that never answered');
            assert.strictEqual(refusal.code, 'NETWORK_TIMEOUT', 'the refusal code was ' + refusal.code);
            assert.ok(elapsed < 4000, 'the deadline took ' + elapsed + 'ms for a 250ms bound');
        } finally {
            await srv.close();
        }
    });

    await pin('E2 (control) a normal answer still returns the vector', async () => {
        const srv = await serve((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }));
            });
        });
        try {
            const vec = await embedder(srv.url, 3000).generate('hello');
            assert.deepStrictEqual(vec, [0.1, 0.2, 0.3], 'the vector changed: ' + JSON.stringify(vec));
        } finally {
            await srv.close();
        }
    });

    await pin('E3 (control) a 500 is still the provider error, not a timeout', async () => {
        const srv = await serve((req, res) => {
            req.on('data', () => {});
            req.on('end', () => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); });
        });
        try {
            let refusal = null;
            try { await embedder(srv.url, 3000).generate('hello'); } catch (e) { refusal = e; }
            assert.ok(refusal, 'a 500 resolved');
            assert.strictEqual(refusal.code, 'API_RESPONSE_ERROR', 'the refusal code was ' + refusal.code);
            assert.strictEqual(refusal.statusCode, 500, 'the status was lost: ' + refusal.statusCode);
        } finally {
            await srv.close();
        }
    });

    console.log(`\n=== embedder deadline: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
