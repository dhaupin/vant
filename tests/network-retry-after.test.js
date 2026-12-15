#!/usr/bin/env node
/**
 * (round 123) OUTBOUND HTTP 429/503 RETRY-AFTER.
 *
 * The network transport used to answer a non-2xx with statusCode/status/body
 * and ignore the response `Retry-After` header. A caller could not tell how
 * long the upstream asked it to wait. Now a 429 or 503 with a valid header
 * carries the parsed wait on the error (`err.retryAfterSeconds` and
 * `err.details.retryAfterSeconds`), and network.retry() uses that wait as its
 * delay (bounded by maxBackoff). Missing/invalid headers add no field.
 *
 * PINS:
 *   N1  429 `Retry-After: 7` -> err.retryAfterSeconds 7, details 7, status 429,
 *       retryable true, code NETWORK_HTTP_ERROR
 *   N2  429 HTTP-date ~10s ahead -> integer wait near 10
 *   N3  429 with no header / garbage / past date -> no retryAfterSeconds field
 *       on err or details
 *   N4  503 with valid header -> carried; 400 with a Retry-After header -> NOT
 *       carried (control); 200 with a header -> resolves body (control)
 *   N5  retry(): server wait overrides exponential backoff (onRetry delay 1000
 *       for retryAfterSeconds 1, backoff 5) and the second attempt succeeds
 *   N6  retry(): without a hint the exponential delay is unchanged
 *   N7  retry(): retryAfterSeconds 60 with maxBackoff 50 -> capped at 50
 *
 * Run: node tests/network-retry-after.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' exceeded ' + ms + 'ms')), ms);
        if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function main() {
    console.log('\n=== outbound Retry-After handling (round 123): pins ===\n');

    // One local server whose path picks the answer.
    const server = http.createServer((req, res) => {
        if (req.url === '/429-7') {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '7' });
            res.end('slow down');
        } else if (req.url === '/429-date') {
            const at = new Date(Date.now() + 10000).toUTCString();
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': at });
            res.end('slow down');
        } else if (req.url === '/429-none') {
            res.writeHead(429, { 'Content-Type': 'text/plain' });
            res.end('slow down');
        } else if (req.url === '/429-garbage') {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': 'soon-ish' });
            res.end('slow down');
        } else if (req.url === '/429-past') {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': new Date(Date.now() - 60000).toUTCString() });
            res.end('slow down');
        } else if (req.url === '/503-5') {
            res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' });
            res.end('unavailable');
        } else if (req.url === '/400-hint') {
            res.writeHead(400, { 'Content-Type': 'text/plain', 'Retry-After': '9' });
            res.end('bad request');
        } else {
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Retry-After': '9' });
            res.end('ok');
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const previous = network.getAllowedDomains();
    network.setAllowedDomains(['127.0.0.1']);

    const get = (p) => withTimeout(
        network.fetch(base + p, { system: true, cache: false, circuit: false }),
        10000, 'fetch ' + p
    );
    const getErr = async (p) => {
        try {
            await get(p);
        } catch (e) {
            return e;
        }
        throw new Error('expected a refusal from ' + p);
    };

    try {
        await test('N1: 429 Retry-After 7 is carried on err and details', async () => {
            const e = await getErr('/429-7');
            assert.strictEqual(e.code, 'NETWORK_HTTP_ERROR', 'code ' + e.code);
            assert.strictEqual(e.status, 429, 'status ' + e.status);
            assert.strictEqual(e.retryable, true, 'retryable lost');
            assert.strictEqual(e.retryAfterSeconds, 7, 'err.retryAfterSeconds ' + e.retryAfterSeconds);
            assert.strictEqual(e.details && e.details.retryAfterSeconds, 7,
                'details.retryAfterSeconds ' + JSON.stringify(e.details));
            assert.strictEqual(e.details.status, 429, 'details.status lost');
            assert.ok(typeof e.details.body === 'string' && e.details.body.includes('slow down'), 'body lost');
        });

        await test('N2: 429 HTTP-date ~10s ahead parses to whole seconds', async () => {
            const e = await getErr('/429-date');
            assert.strictEqual(e.code, 'NETWORK_HTTP_ERROR');
            const w = e.retryAfterSeconds;
            assert.ok(Number.isInteger(w) && w >= 9 && w <= 12,
                'expected an integer wait near 10s, got ' + w);
            assert.strictEqual(e.details.retryAfterSeconds, w, 'details wait differs from err wait');
        });

        await test('N3: 429 with no header, garbage or a past date invents no wait', async () => {
            for (const p of ['/429-none', '/429-garbage', '/429-past']) {
                const e = await getErr(p);
                assert.strictEqual(e.code, 'NETWORK_HTTP_ERROR', p + ' code');
                assert.ok(!Object.prototype.hasOwnProperty.call(e, 'retryAfterSeconds'),
                    p + ' carries err.retryAfterSeconds: ' + e.retryAfterSeconds);
                assert.ok(!Object.prototype.hasOwnProperty.call(e.details || {}, 'retryAfterSeconds'),
                    p + ' carries details.retryAfterSeconds: ' + JSON.stringify(e.details));
            }
        });

        await test('N4: 503 carries the wait; 400 with a header and 200 do not', async () => {
            const e503 = await getErr('/503-5');
            assert.strictEqual(e503.retryAfterSeconds, 5, '503 wait ' + e503.retryAfterSeconds);
            assert.strictEqual(e503.details.retryAfterSeconds, 5, '503 details wait');

            const e400 = await getErr('/400-hint');
            assert.strictEqual(e400.status, 400, '400 status');
            assert.ok(!Object.prototype.hasOwnProperty.call(e400, 'retryAfterSeconds'),
                'a 400 carried a wait: ' + e400.retryAfterSeconds);
            assert.ok(!Object.prototype.hasOwnProperty.call(e400.details || {}, 'retryAfterSeconds'),
                'a 400 details carried a wait');

            const body = await get('');
            assert.strictEqual(body, 'ok', 'a 200 with Retry-After did not resolve its body');
        });

        await test('N5: retry() uses retryAfterSeconds instead of exponential backoff', async () => {
            const delays = [];
            let calls = 0;
            const value = await withTimeout(network.retry(async () => {
                calls++;
                if (calls === 1) {
                    const e = new Error('HTTP 429');
                    e.code = 'NETWORK_HTTP_ERROR';
                    e.retryAfterSeconds = 1;
                    throw e;
                }
                return 'second-attempt';
            }, {
                retries: 1,
                backoff: 5,
                maxBackoff: 5000,
                onRetry: (i, err, delay) => delays.push({ i, code: err.code, delay })
            }), 5000, 'retry N5');
            assert.strictEqual(value, 'second-attempt', 'retry returned ' + value);
            assert.strictEqual(calls, 2, 'calls ' + calls);
            assert.deepStrictEqual(delays, [{ i: 0, code: 'NETWORK_HTTP_ERROR', delay: 1000 }],
                'expected the server wait 1000ms, got ' + JSON.stringify(delays));
        });

        await test('N6: retry() without a hint keeps the exponential delay', async () => {
            const delays = [];
            let calls = 0;
            const value = await withTimeout(network.retry(async () => {
                calls++;
                if (calls === 1) throw new Error('plain failure');
                return 'ok';
            }, {
                retries: 1,
                backoff: 5,
                maxBackoff: 100,
                onRetry: (i, _err, delay) => delays.push(delay)
            }), 3000, 'retry N6');
            assert.strictEqual(value, 'ok');
            assert.deepStrictEqual(delays, [5], 'expected exponential 5ms, got ' + JSON.stringify(delays));
        });

        await test('N7: retry() caps a large server wait at maxBackoff', async () => {
            const delays = [];
            let calls = 0;
            const value = await withTimeout(network.retry(async () => {
                calls++;
                if (calls === 1) {
                    const e = new Error('HTTP 429');
                    e.retryAfterSeconds = 60;
                    throw e;
                }
                return 'capped';
            }, {
                retries: 1,
                backoff: 5,
                maxBackoff: 50,
                onRetry: (_i, _err, delay) => delays.push(delay)
            }), 3000, 'retry N7');
            assert.strictEqual(value, 'capped');
            assert.deepStrictEqual(delays, [50], 'expected the 50ms cap, got ' + JSON.stringify(delays));
        });
    } finally {
        network.setAllowedDomains(previous);
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
