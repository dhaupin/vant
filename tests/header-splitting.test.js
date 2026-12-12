#!/usr/bin/env node
/**
 * Header and response splitting at the relay boundary (vant#664).
 *
 * THE MEASUREMENT. The relay builds no caller-supplied header: `relaySend`
 * sends a fixed `content-type` plus the HMAC signature (a hex value), and
 * `relay.hop` forwards only `content-type` to the origin. The one place a
 * caller-built header map reaches the wire is `network.fetch(headers)`, which
 * the relay, `webhooks.sendWebhook` and the adapters all ride.
 *
 * Pre-fix, Node's own check refused a CR, LF or NUL there - but as a RAW
 * TypeError (`ERR_INVALID_CHAR` / `ERR_INVALID_HTTP_TOKEN`). The peer saw zero
 * requests, so no injected header ever left the process; what was missing was
 * a typed refusal (`E_HEADER_INVALID`, 400) and a written grammar. The finding
 * pins below therefore fail pre-fix on the CODE, not on an injected request -
 * H4 is the control that proves no over-reach, and H1/H2/H5/H6 assert the peer
 * was never contacted.
 *
 *   H1  a CRLF in a forwarded VALUE is refused typed, peer never contacted
 *   H2  a CRLF in a header NAME is refused typed, peer never contacted
 *   H3  NUL and DEL in a value are refused typed
 *   H4  CONTROL: SP, HTAB and obs-text (0xE9) are legal and arrive intact
 *   H5  `sendWebhook` keeps the typed code (pre-fix it answers a bare error)
 *   H6  a repeated header (array) is graded item by item
 *   H7  the grammar's own edges (SHAPE GUARD: the module is new, so this pin
 *       can only pass post-fix; it is not counted as discrimination)
 *
 * Run: node tests/header-splitting.test.js
 */

'use strict';

const http = require('http');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));
const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const errors = require(path.join(ROOT, 'lib', 'error'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

async function rejects(promise) {
    try { await promise; } catch (e) { return e; }
    return null;
}

(async () => {
    console.log('\n=== header-splitting ===\n');

    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(req.rawHeaders.slice());
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/relay';
    const baseOpts = {
        method: 'POST',
        skipDomainCheck: true,
        system: true,
        circuit: false,
        cache: false,
        timeout: 3000
    };

    try {
        await pin('H1 a CRLF in a forwarded value is refused typed, peer never contacted', async () => {
            seen.length = 0;
            const err = await rejects(network.fetch(base, { ...baseOpts, headers: { 'x-test': 'a\r\nX-Injected: yes' } }));
            assert.ok(err, 'a CRLF header value was sent instead of refused');
            assert.strictEqual(err.code, 'E_HEADER_INVALID', 'the refusal is not typed: ' + err.code + ' (' + err.message + ')');
            assert.strictEqual(errors.httpStatusFor(err), 400, 'the door status is ' + errors.httpStatusFor(err) + ' instead of 400');
            assert.strictEqual(err.details && err.details.reason, 'control-character', 'the refusal names: ' + JSON.stringify(err.details));
            assert.doesNotMatch(String(err.message), /X-Injected/, 'the refusal echoes the injected text');
            assert.strictEqual(seen.length, 0, 'the peer received ' + seen.length + ' request(s), so a header left the process');
        });

        await pin('H2 a CRLF in a header NAME is refused typed, peer never contacted', async () => {
            seen.length = 0;
            const err = await rejects(network.fetch(base, { ...baseOpts, headers: { 'x-te\r\nst': 'a' } }));
            assert.ok(err, 'a CRLF header name was sent instead of refused');
            assert.strictEqual(err.code, 'E_HEADER_INVALID', 'the refusal is not typed: ' + err.code);
            assert.strictEqual(err.details && err.details.reason, 'not-a-token', 'the refusal names: ' + JSON.stringify(err.details));
            assert.doesNotMatch(String(err.message), /\r|\n/, 'the refusal message carries a raw newline');
            assert.strictEqual(seen.length, 0, 'the peer received ' + seen.length + ' request(s)');
        });

        await pin('H3 NUL and DEL in a value are refused typed', async () => {
            for (const bad of ['a\u0000b', 'a\u007fb', 'a\u000bb']) {
                seen.length = 0;
                const err = await rejects(network.fetch(base, { ...baseOpts, headers: { 'x-test': bad } }));
                assert.ok(err, 'a control character was sent instead of refused: ' + JSON.stringify(bad));
                assert.strictEqual(err.code, 'E_HEADER_INVALID', 'the refusal is not typed for ' + JSON.stringify(bad) + ': ' + err.code);
                assert.strictEqual(seen.length, 0, 'the peer received ' + seen.length + ' request(s)');
            }
        });

        await pin('H4 (control) SP, HTAB and obs-text are legal and arrive intact', async () => {
            seen.length = 0;
            const out = await network.fetch(base, { ...baseOpts, headers: { 'x-test': 'a b\tc', 'x-name': 'J\u00f6hn' } });
            assert.strictEqual(out, '{"ok":true}', 'the request did not complete: ' + out);
            assert.strictEqual(seen.length, 1, 'the peer received ' + seen.length + ' requests');
            const flat = seen[0].map((v) => String(v).toLowerCase());
            assert.ok(flat.includes('x-test'), 'the legal header was dropped');
            assert.strictEqual(seen[0][flat.indexOf('x-test') + 1], 'a b\tc', 'the value changed on the wire');
            assert.ok(!flat.includes('x-injected'), 'an injected header appeared: ' + JSON.stringify(seen[0]));
        });

        await pin('H5 sendWebhook keeps the typed code instead of a bare error', async () => {
            // The transport is stubbed so the grade is the SENDER's mapping, not
            // the sandbox posture of this tree (pre-fix, a fresh tree refuses
            // network before the header is ever graded).
            const real = network.fetch;
            network.fetch = async () => {
                throw new errors.VantError('refused', { code: 'E_HEADER_INVALID', statusCode: 400 });
            };
            let out;
            try { out = await webhooks.sendWebhook('https://example.invalid/r664', 'POST', {}, { a: 1 }); }
            finally { network.fetch = real; }
            assert.strictEqual(out.ok, false, 'a refused header was reported as delivered: ' + JSON.stringify(out));
            assert.strictEqual(out.code, 'E_HEADER_INVALID', 'the webhook answer carries: ' + JSON.stringify(out));
        });

        await pin('H6 a repeated header (array) is graded item by item', async () => {
            seen.length = 0;
            const err = await rejects(network.fetch(base, { ...baseOpts, headers: { 'x-test': ['ok', 'a\r\nX-Injected: yes'] } }));
            assert.ok(err, 'an array with one CRLF item was sent instead of refused');
            assert.strictEqual(err.code, 'E_HEADER_INVALID', 'the refusal is not typed: ' + err.code);
            assert.strictEqual(seen.length, 0, 'the peer received ' + seen.length + ' request(s)');
        });

        await pin('H7 the grammar is the documented one (HTAB, SP, 0x21-0x7E, 0x80-0xFF)', async () => {
            const headerValue = require(path.join(ROOT, 'lib', 'header-value'));
            assert.strictEqual(headerValue.assertHeaderValue('x', 'a\tb'), 'a\tb');
            for (const bad of ['\r', '\n', '\u0000', '\u007f']) {
                assert.throws(() => headerValue.assertHeaderValue('x', 'a' + bad + 'b'),
                    (e) => e.code === 'E_HEADER_INVALID', 'the grammar admitted ' + JSON.stringify(bad));
            }
            assert.throws(() => headerValue.assertHeaderName('x y'), (e) => e.code === 'E_HEADER_INVALID');
            assert.strictEqual(headerValue.assertHeaderName('x-test_1'), 'x-test_1');
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})();
