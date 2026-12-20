#!/usr/bin/env node
/**
 * (round 200) A 403 THAT NAMES A RATE LIMIT IS A DEFERRAL, NOT A REFUSAL.
 *
 * GitHub answers a SECONDARY rate limit with 403 + `Retry-After`, a PRIMARY
 * limit with 403 + `x-ratelimit-remaining: 0` (+ a reset epoch), and a plain
 * permission refusal with neither. The transport classified by status alone,
 * so every one of them was `retryable: false` with no wait attached: a brain
 * that wrote too fast got a hard failure at the exact moment the correct
 * action was "wait 60 seconds and repeat the same write".
 *
 * The fix reads the RESPONSE (header, then remaining/reset, then body) and
 * leaves a permission 403 permanent. Both directions are pinned: a fix that
 * made every 403 retryable would turn an auth misconfiguration into a retry
 * storm, and would fail D4/D5.
 *
 * PINS:
 *   D1  403 + Retry-After: 7 -> retryable, wait 7, details.deferral retry-after
 *   D2  403 + remaining 0 + reset ~30s ahead -> retryable, wait near 30
 *   D3  403 + body "secondary rate limit", no headers -> retryable, wait 60
 *   D4  403 permission refusal, no signals -> PERMANENT, no wait, no deferral
 *   D5  403 + garbage Retry-After and no other signal -> PERMANENT (control)
 *   D6  429/503/500 unchanged; 429 still carries its wait
 *   D7  401/404 unchanged (permanent, no wait)
 *   D8  retry() uses a 403's wait instead of exponential backoff (end to end)
 *
 * Run: node tests/network-403-deferral.test.js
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

function withTimeout(promise, ms, label) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' exceeded ' + ms + 'ms')), ms);
        if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function main() {
    console.log('\n=== 403 deferral classification (round 200): pins ===\n');

    let flakyAttempts = 0;
    const server = http.createServer((req, res) => {
        if (req.url === '/403-retry-after') {
            res.writeHead(403, { 'Content-Type': 'text/plain', 'Retry-After': '7' });
            res.end('secondary rate limit');
        } else if (req.url === '/403-exhausted') {
            const reset = Math.floor(Date.now() / 1000) + 30;
            res.writeHead(403, {
                'Content-Type': 'text/plain',
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(reset)
            });
            res.end('API rate limit exceeded');
        } else if (req.url === '/403-body') {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }));
        } else if (req.url === '/403-permission') {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
        } else if (req.url === '/403-garbage') {
            res.writeHead(403, { 'Content-Type': 'text/plain', 'Retry-After': 'soon-ish' });
            res.end('nope');
        } else if (req.url === '/429') {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '3' });
            res.end('slow down');
        } else if (req.url === '/503') {
            res.writeHead(503, { 'Content-Type': 'text/plain' });
            res.end('unavailable');
        } else if (req.url === '/500') {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('boom');
        } else if (req.url === '/401') {
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('bad credentials');
        } else if (req.url === '/404') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('missing');
        } else if (req.url === '/flaky') {
            flakyAttempts++;
            if (flakyAttempts === 1) {
                res.writeHead(403, { 'Content-Type': 'text/plain', 'Retry-After': '1' });
                res.end('secondary rate limit');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('landed');
        } else {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    network.setAllowedDomains(['127.0.0.1']);

    const get = (p) => withTimeout(
        network.fetch(base + p, { system: true, cache: false, circuit: false }),
        10000, 'fetch ' + p
    );
    const getErr = async (p) => {
        try { await get(p); } catch (e) { return e; }
        throw new Error('expected a refusal from ' + p);
    };

    try {
        await test('D1: 403 + Retry-After 7 is a deferral carrying the wait', async () => {
            const e = await getErr('/403-retry-after');
            assert.strictEqual(e.code, 'NETWORK_HTTP_ERROR', 'code ' + e.code);
            assert.strictEqual(e.status, 403, 'status ' + e.status);
            assert.strictEqual(e.retryable, true, 'a rate-limited 403 must be retryable');
            assert.strictEqual(e.retryAfterSeconds, 7, 'err wait ' + e.retryAfterSeconds);
            assert.strictEqual(e.details.retryAfterSeconds, 7, 'details wait');
            assert.strictEqual(e.details.deferral, 'retry-after', 'reason ' + e.details.deferral);
        });

        await test('D2: 403 + remaining 0 + reset is a deferral waiting for the reset', async () => {
            const e = await getErr('/403-exhausted');
            assert.strictEqual(e.status, 403, 'status');
            assert.strictEqual(e.retryable, true, 'an exhausted primary limit must be retryable');
            assert.strictEqual(e.details.deferral, 'rate-limit-exhausted', 'reason ' + e.details.deferral);
            assert.ok(e.retryAfterSeconds >= 25 && e.retryAfterSeconds <= 35,
                'expected a wait near 30s, got ' + e.retryAfterSeconds);
        });

        await test('D3: a 403 whose body names a rate limit is a deferral', async () => {
            const e = await getErr('/403-body');
            assert.strictEqual(e.retryable, true, 'secondary-limit body must be retryable');
            assert.strictEqual(e.details.deferral, 'rate-limit-body', 'reason ' + e.details.deferral);
            assert.strictEqual(e.retryAfterSeconds, 60, 'default wait ' + e.retryAfterSeconds);
        });

        await test('D4: a permission 403 stays PERMANENT (no wait, no deferral)', async () => {
            const e = await getErr('/403-permission');
            assert.strictEqual(e.status, 403, 'status');
            assert.strictEqual(e.retryable, false, 'a permission 403 became retryable');
            assert.ok(!has(e, 'retryAfterSeconds'), 'a permission 403 carried a wait');
            assert.ok(!has(e.details || {}, 'deferral'), 'a permission 403 carried a deferral reason');
        });

        await test('D5: a 403 with a garbage Retry-After and no other signal stays permanent', async () => {
            const e = await getErr('/403-garbage');
            assert.strictEqual(e.retryable, false, 'garbage header made a 403 retryable');
            assert.ok(!has(e, 'retryAfterSeconds'), 'garbage header invented a wait');
        });

        await test('D6: 429/503/500 keep their existing verdicts', async () => {
            const e429 = await getErr('/429');
            assert.strictEqual(e429.retryable, true, '429 retryable');
            assert.strictEqual(e429.retryAfterSeconds, 3, '429 wait');
            assert.strictEqual(e429.details.deferral, 'status', '429 reason');
            const e503 = await getErr('/503');
            assert.strictEqual(e503.retryable, true, '503 retryable');
            assert.ok(!has(e503, 'retryAfterSeconds'), '503 invented a wait');
            const e500 = await getErr('/500');
            assert.strictEqual(e500.retryable, true, '500 retryable');
            assert.ok(!has(e500.details || {}, 'deferral'), 'a 500 is not a rate-limit deferral');
        });

        await test('D7: 401/404 stay permanent', async () => {
            for (const p of ['/401', '/404']) {
                const e = await getErr(p);
                assert.strictEqual(e.retryable, false, p + ' became retryable');
                assert.ok(!has(e, 'retryAfterSeconds'), p + ' carried a wait');
            }
        });

        await test('D8: retry() uses a 403 deferral wait instead of exponential backoff', async () => {
            const delays = [];
            const value = await withTimeout(network.retry(async () => get('/flaky'), {
                retries: 1,
                backoff: 5,
                maxBackoff: 5000,
                onRetry: (i, err, delay) => delays.push({ i, code: err.code, delay })
            }), 8000, 'retry D8');
            assert.strictEqual(value, 'landed', 'retry returned ' + value);
            assert.deepStrictEqual(delays, [{ i: 0, code: 'NETWORK_HTTP_ERROR', delay: 1000 }],
                'expected the 403 wait 1000ms, got ' + JSON.stringify(delays));
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    console.log(`\nRESULTS: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
        console.error('failed: ' + failures.join(' | '));
        process.exit(1);
    }
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
