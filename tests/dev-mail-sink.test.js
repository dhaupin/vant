#!/usr/bin/env node
/**
 * Dev mail sink pins (follow-up #7): the preview stack's local OTP mailbox.
 *
 *   M1  GET /latest starts as { ok: true, mail: null }
 *   M2  POST /otp stores the latest message; GET /latest returns it with at
 *   M3  POST /otp prints one dev-only line and never echoes the code
 *   M4  unknown route -> 404; wrong methods -> 405 with Allow
 *   M5  bad JSON / missing fields -> 400
 *   M6  oversized body -> 413 (64 KiB cap)
 *
 * Run: node tests/dev-mail-sink.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { startMailSink, MAX_BODY_BYTES } = require(path.join(ROOT, 'scripts', 'dev-mail-sink.js'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('✓ ' + name);
    } catch (err) {
        failed++;
        failures.push(name + ': ' + err.message);
        console.log('✗ ' + name + ' :: ' + err.message);
    }
}

function request(port, method, pathname, body, headers) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
        const req = http.request({
            host: '127.0.0.2',
            port,
            path: pathname,
            method,
            headers: Object.assign(
                payload === null ? {} : {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                },
                headers || {},
            ),
        }, (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (e) { /* non-JSON answer */ }
                resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

(async () => {
    const lines = [];
    const sink = await startMailSink({ port: 0, log: (line) => lines.push(line) });
    try {
        await test('M1: GET /latest starts with mail:null', async () => {
            const res = await request(sink.port, 'GET', '/latest');
            assert.strictEqual(res.status, 200);
            assert.deepStrictEqual(res.json, { ok: true, mail: null });
        });

        await test('M2: POST /otp stores the latest message for GET /latest', async () => {
            const mail = { to: 'viewer@example.test', subject: 'Your Bolete dashboard sign-in code', text: 'code 123456' };
            const sent = await request(sink.port, 'POST', '/otp', mail);
            assert.strictEqual(sent.status, 200);
            assert.deepStrictEqual(sent.json, { ok: true });
            const latest = await request(sink.port, 'GET', '/latest');
            assert.strictEqual(latest.status, 200);
            assert.strictEqual(latest.json.ok, true);
            assert.strictEqual(latest.json.mail.to, mail.to);
            assert.strictEqual(latest.json.mail.subject, mail.subject);
            assert.strictEqual(latest.json.mail.text, mail.text);
            assert.strictEqual(typeof latest.json.mail.at, 'number');
        });

        await test('M3: the sink logs one dev line and not the message body', async () => {
            assert.strictEqual(lines.length, 1);
            assert.strictEqual(lines[0], '[dev-mail] OTP requested for viewer@example.test');
            assert.ok(!lines[0].includes('123456'));
        });

        await test('M4: unknown routes 404 and wrong methods 405 with Allow', async () => {
            const missing = await request(sink.port, 'GET', '/nope');
            assert.strictEqual(missing.status, 404);
            assert.strictEqual(missing.json.error, 'E_NOT_FOUND');
            const getOtp = await request(sink.port, 'GET', '/otp');
            assert.strictEqual(getOtp.status, 405);
            assert.strictEqual(getOtp.headers.allow, 'POST');
            const postLatest = await request(sink.port, 'POST', '/latest', {});
            assert.strictEqual(postLatest.status, 405);
            assert.strictEqual(postLatest.headers.allow, 'GET');
        });

        await test('M5: bad JSON and missing fields are 400', async () => {
            const bad = await request(sink.port, 'POST', '/otp', '{not json');
            assert.strictEqual(bad.status, 400);
            assert.strictEqual(bad.json.error, 'E_BAD_BODY');
            const missing = await request(sink.port, 'POST', '/otp', { to: 'a@b.co' });
            assert.strictEqual(missing.status, 400);
            assert.strictEqual(missing.json.error, 'E_BAD_BODY');
        });

        await test('M6: oversized body is refused with 413', async () => {
            const huge = JSON.stringify({
                to: 'a@b.co',
                subject: 'x',
                text: 'x'.repeat(MAX_BODY_BYTES + 128),
            });
            const res = await request(sink.port, 'POST', '/otp', huge);
            assert.strictEqual(res.status, 413);
            assert.strictEqual(res.json.error, 'E_MAIL_TOO_LARGE');
            const latest = await request(sink.port, 'GET', '/latest');
            assert.strictEqual(latest.json.mail.to, 'viewer@example.test');
        });
    } finally {
        await sink.close();
    }

    console.log(`\n=== dev-mail-sink: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((err) => {
    console.error('SUITE ERROR:', err && err.stack ? err.stack : err);
    process.exit(1);
});
