#!/usr/bin/env node
/**
 * S3 connector body-read hardening pins.
 *
 * THE GAPS measured before this change:
 *   - `_request()` cleared its abort timer as soon as `fetch()` resolved at
 *     response headers. A server that sent headers plus a partial body and
 *     stalled left `get()`/`getBuffer()`/`list()` hanging forever.
 *   - Response bodies were read with no byte cap, so a hostile/broken S3
 *     endpoint could buffer unbounded memory.
 *
 * Pins:
 *   N1 control: a normal small GET body still reads.
 *   N2 a stalled body aborts at timeoutMs with NETWORK_TIMEOUT (not a hang).
 *   N3 a body over maxBodyBytes rejects with API_RESPONSE_ERROR.
 *
 * Run: node tests/webhook-sync-network-hardening.test.js
 */
'use strict';

const http = require('http');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const s3 = require(path.join(ROOT, 'lib', 'connectors', 's3'));
const errors = require(path.join(ROOT, 'lib', 'error'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

(async () => {
    console.log('\n\u270d  S3 CONNECTOR BODY-READ HARDENING\n');
    const server = http.createServer((req, res) => {
        if (req.url.includes('/stall')) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.write('partial-body');
            return; // never end
        }
        if (req.url.includes('/big')) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(Buffer.alloc(256, 97));
            return;
        }
        if (req.url.includes('/five')) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('hello');
            return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('hello');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const endpoint = 'http://127.0.0.1:' + port;

    try {
        const client = s3.createClient({
            provider: 'minio', endpoint, bucket: 'vant',
            accessKeyId: 'AK-probe', secretAccessKey: 'SK-probe',
            timeoutMs: 5000
        });

        const hello = await client.get('hello');
        ok('N1 control: a normal GET body still reads', hello === 'hello', JSON.stringify(hello));

        // The successful GET above already paid any cold fetch cost. Use a
        // 500ms timeout and a generous lower/upper bound so load cannot turn a
        // slow first fetch into a false timeout, while an immediate abort (the
        // old headers-only timer) is still caught by the lower bound.
        const stallClient = s3.createClient({
            provider: 'minio', endpoint, bucket: 'vant',
            accessKeyId: 'AK-probe', secretAccessKey: 'SK-probe',
            timeoutMs: 500
        });
        let stallErr = null;
        const t0 = Date.now();
        try { await stallClient.get('stall'); } catch (e) { stallErr = e; }
        const elapsed = Date.now() - t0;
        ok('N2 a stalled response body aborts at timeoutMs with NETWORK_TIMEOUT',
            !!stallErr && stallErr.code === errors.CODES.NETWORK_TIMEOUT && elapsed >= 300 && elapsed < 3000,
            JSON.stringify({ code: stallErr && stallErr.code, message: stallErr && stallErr.message, elapsed }));

        const capped = s3.createClient({
            provider: 'minio', endpoint, bucket: 'vant',
            accessKeyId: 'AK-probe', secretAccessKey: 'SK-probe',
            timeoutMs: 2000, maxBodyBytes: 64
        });
        let capErr = null;
        try { await capped.get('big'); } catch (e) { capErr = e; }
        ok('N3 a body over maxBodyBytes rejects with API_RESPONSE_ERROR',
            !!capErr && capErr.code === errors.CODES.API_RESPONSE_ERROR && /exceeds/i.test(String(capErr.message)),
            JSON.stringify({ code: capErr && capErr.code, message: capErr && capErr.message }));

        const exactClient = s3.createClient({
            provider: 'minio', endpoint, bucket: 'vant',
            accessKeyId: 'AK-probe', secretAccessKey: 'SK-probe',
            timeoutMs: 2000, maxBodyBytes: 5
        });
        const atCap = await exactClient.get('five');
        ok('N4 a body exactly at maxBodyBytes is accepted', atCap === 'hello', JSON.stringify(atCap));
        const oneUnder = s3.createClient({
            provider: 'minio', endpoint, bucket: 'vant',
            accessKeyId: 'AK-probe', secretAccessKey: 'SK-probe',
            timeoutMs: 2000, maxBodyBytes: 4
        });
        let underErr = null;
        try { await oneUnder.get('five'); } catch (e) { underErr = e; }
        ok('N5 a body one byte over maxBodyBytes rejects with API_RESPONSE_ERROR',
            !!underErr && underErr.code === errors.CODES.API_RESPONSE_ERROR && /exceeds/i.test(String(underErr.message)),
            JSON.stringify({ code: underErr && underErr.code, message: underErr && underErr.message }));
    } finally {
        try { server.closeAllConnections && server.closeAllConnections(); } catch (e) { /* ignore */ }
        await new Promise((resolve) => server.close(resolve));
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
