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
 * THE POD'S OWN RESPONSE HEADERS (the named gap closed here). `lib/server.js`
 * handed every configured and route-built header to Node, which refused a
 * control character with a raw TypeError that the door's catch read as a 500
 * fault. The grammar is now applied at two points, and H8-H11 grade them:
 *
 *   H8  a boot CORS entry that cannot be a header line refuses construction
 *       (DISCRIMINATING: pre-fix the server is built and serves)
 *   H9  a route-built response header is refused typed AT THE SET POINT, and
 *       the header never reaches the wire (DISCRIMINATING: pre-fix the code is
 *       Node's `ERR_INVALID_CHAR`)
 *   H10 CONTROL: a legal route header is emitted, and the security map too
 *   H11 an uncaught bad response header answers a typed 400 with
 *       `E_HEADER_INVALID`, not a 5xx fault (DISCRIMINATING: pre-fix the body
 *       carries no `code`)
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
const { Server } = require(path.join(ROOT, 'lib', 'server'));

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
        // ---- the pod's own response headers (vant#664, the named gap) ----

        await pin('H8 a boot CORS entry that cannot be a header line refuses construction', async () => {
            let err = null;
            try { new Server({ port: 0, corsOrigins: ['https://ok.example\r\nX-Injected: yes'] }); }
            catch (e) { err = e; }
            assert.ok(err, 'the server was constructed with an allowlist entry that cannot be a header line');
            assert.strictEqual(err.code, 'E_HEADER_INVALID', 'the boot refusal is not typed: ' + err.code + ' (' + err.message + ')');
            assert.strictEqual(err.details && err.details.where, 'server.corsOrigins',
                'the refusal does not name the option: ' + JSON.stringify(err.details));
            assert.doesNotMatch(String(err.message), /X-Injected/, 'the boot refusal echoes the injected text');
        });

        const doorBad = [];
        const door = new Server({ port: 0, host: '127.0.0.1', requestTimeout: 5000, requestLimit: 65536 });
        door.route('/echo-bad-typed', async (req, res) => {
            try { res.setHeader('X-Echo', 'a\r\nX-Injected: yes'); }
            catch (e) { doorBad.push(e); }
            return { ok: true };
        }, 'get');
        door.route('/echo-bad', async (req, res) => {
            // Uncaught: the door must answer the refusal, not a fault.
            res.setHeader('X-Echo', 'a\u0000b');
            return { ok: true };
        }, 'get');
        door.route('/echo-ok', async (req, res) => {
            res.setHeader('X-Echo', 'ok value');
            return { ok: true };
        }, 'get');
        await door.listen(0, '127.0.0.1');
        const doorBase = 'http://127.0.0.1:' + door._server.address().port;
        const get = async (p) => {
            const r = await fetch(doorBase + p, { signal: AbortSignal.timeout(5000) });
            return { status: r.status, headers: r.headers, raw: [...r.headers.entries()], body: await r.text() };
        };

        try {
            await pin('H9 a route-built response header is refused typed at the set point', async () => {
                const out = await get('/echo-bad-typed');
                assert.strictEqual(out.status, 200, 'the door answered ' + out.status + ': ' + out.body.slice(0, 160));
                assert.strictEqual(doorBad.length, 1, 'the bad header was not refused (' + doorBad.length + ' refusal(s))');
                const e = doorBad[0];
                assert.strictEqual(e.code, 'E_HEADER_INVALID', 'the set-point refusal is not typed: ' + e.code + ' (' + e.message + ')');
                assert.strictEqual(e.details && e.details.where, 'response', 'the refusal does not name the set point: ' + JSON.stringify(e.details));
                assert.doesNotMatch(String(e.message), /X-Injected/, 'the refusal echoes the injected text');
                const flat = out.raw.map(([k, v]) => (k + ': ' + v).toLowerCase());
                assert.ok(!flat.some((h) => h.includes('x-injected')), 'an injected header reached the wire: ' + JSON.stringify(out.raw));
                assert.ok(!flat.some((h) => h.startsWith('x-echo:')), 'the refused header was emitted anyway: ' + JSON.stringify(out.raw));
            });

            await pin('H10 (control) a legal route header is emitted, with the security map', async () => {
                const out = await get('/echo-ok');
                assert.strictEqual(out.status, 200, 'the control route answered ' + out.status);
                assert.strictEqual(out.headers.get('x-echo'), 'ok value', 'the legal header changed or vanished: ' + JSON.stringify(out.raw));
                assert.strictEqual(out.headers.get('x-content-type-options'), 'nosniff',
                    'the security headers stopped being sent: ' + JSON.stringify(out.raw));
            });

            await pin('H11 an uncaught bad response header answers a typed 400, not a 5xx fault', async () => {
                const out = await get('/echo-bad');
                assert.strictEqual(out.status, 400, 'the refusal answered ' + out.status + ' instead of 400: ' + out.body.slice(0, 160));
                const body = JSON.parse(out.body);
                assert.strictEqual(body.code, 'E_HEADER_INVALID', 'the refusal body carries: ' + out.body.slice(0, 160));
                assert.doesNotMatch(JSON.stringify(body), /at .*\.js:/, 'the refusal body carries a stack frame');
            });
        } finally {
            try { await door.stop(); } catch (e) { /* already down */ }
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})();
