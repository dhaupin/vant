#!/usr/bin/env node
/**
 * Round 25 (third finding) - a client's bad bytes answered as a server fault.
 *
 * The webhook intake is an UNAUTHENTICATED surface. A POST whose body is not
 * JSON reached `JSON.parse(payload)` inside the handler's generic try/catch, so
 * the caller got **500** carrying the parser's own text
 * (`Expected property name or '}' in JSON at position 1`). A client error was
 * reported as a server error, and the same catch echoed `e.message` for every
 * other failure - the internals of a failed request handed to a stranger.
 *
 * The URL base was derived from the `port` ARGUMENT
 * (`new URL(req.url, 'http://localhost:' + port)`), so a caller who passed the
 * natural object shape (`startServer({ port: 0 })`) produced an invalid base and
 * the throw landed BEFORE the try block: every request became an uncaught
 * exception instead of a served refusal. Only the pathname is read, so the base
 * is now a constant.
 *
 * `stego.parseBootstrap` is the same shape in the same module that already
 * states the law ("a decoder answers; it never throws on a hostile document"):
 * a non-JSON bootstrap threw a raw SyntaxError. It now answers null. A wrong
 * PASSWORD still throws from decrypt - that is a caller error, not a bad
 * document, and an existing pin owns it.
 *
 * Pins:
 *   1. malformed body -> 400, fixed message, no parser text;
 *   2. empty body -> 400 (was 500);
 *   3. a route that fails internally -> 500 with a fixed message, no internals;
 *   4. the base does not depend on the port argument (a bad call cannot turn
 *      every request into an uncaught throw);
 *   5. parseBootstrap answers null for a corrupt document and still parses a
 *      real one.
 *
 * Run: node tests/webhook-body-verdict.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('wh-verdict-' + process.pid);

const brain = require(path.join(ROOT, 'lib/brain'));
brain.setMode('private');
const webhooks = require(path.join(ROOT, 'lib/webhooks'));
const stego = require(path.join(ROOT, 'lib/stego'));
const Encrypt = require(path.join(ROOT, 'lib/encrypt'));

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

// The door looks a route up by the pathname WITHOUT its leading slash, so the
// route lives at /<name> (a /webhook/<name> path 404s).
const PROBE_NAME = 'verdictprobe-' + process.pid;

// (round-38) These probes now carry a SIGNATURE: the intake judges the raw-byte
// credential before the body shape, so an UNSIGNED bad body is a 401 by design
// (an unsigned caller must not learn whether the route exists). A credentialed
// bad body is still the 400 this suite exists to pin — no 500, no parser text.
function post(port, body, extraHeaders = {}) {
    return new Promise((resolve) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/' + PROBE_NAME,
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, extraHeaders),
        }, (res) => {
            let out = '';
            res.on('data', (d) => { out += d; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('error', (e) => resolve({ status: 0, body: e.message }));
        req.end(body);
    });
}

(async () => {
    webhooks.register({
        name: PROBE_NAME,
        source: 'verdictprobe',
        secret: 'verdict-probe-secret',
        handler: async () => ({ ok: true }),
    });
    const server = webhooks.startServer(0);
    await new Promise((r) => server.on('listening', r));
    const port = server.address().port;

    const SIGNED = (body) => ({ 'X-Signature-256': Encrypt.hmacSign(body, 'verdict-probe-secret') });

    await test('a malformed body is a 400 with a fixed message', async () => {
        const r = await post(port, '{not json', SIGNED('{not json'));
        assert.strictEqual(r.status, 400, `status ${r.status}: ${r.body}`);
        assert.ok(/Malformed JSON body/.test(r.body), `message: ${r.body}`);
        assert.ok(!/position|Unexpected|Expected/.test(r.body), `the parser text leaked: ${r.body}`);
    });

    await test('an empty body is a 400, not a server fault', async () => {
        const r = await post(port, '', SIGNED(''));
        assert.strictEqual(r.status, 400, `status ${r.status}: ${r.body}`);
    });

    // The outer 500 catch is hard to reach by design (the event emit, the route
    // dispatch and the body parse each guard themselves), so the info-leak half
    // is pinned STRUCTURALLY: the catch must not hand `e.message` to an
    // unauthenticated caller.
    await test('the outer catch does not echo an internal error string', async () => {
        const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'webhooks.js'), 'utf8');
        // Only the REQUEST handler's catch matters: sendWebhook's `{ ok:false,
        // error }` is a local API result handed back to a caller in-process.
        assert.ok(!/\[Webhook\] Server error[\s\S]{0,240}error:\s*e\.message/.test(src),
            'the request handler still echoes e.message to the caller');
        assert.ok(/error: 'Internal webhook error'/.test(src), 'expected a fixed message');
    });

    await test('the request base does not depend on the port argument', async () => {
        const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'webhooks.js'), 'utf8');
        assert.ok(!/new URL\(req\.url,\s*`http:\/\/localhost:\$\{port\}`\)/.test(src),
            'the URL base is still built from the port argument');
        assert.ok(/new URL\(req\.url,\s*'http:\/\/localhost'\)/.test(src), 'expected a constant base');
    });

    server.close();

    await test('parseBootstrap answers null for a corrupt document', async () => {
        assert.strictEqual(stego.parseBootstrap('not-json'), null);
        assert.strictEqual(stego.parseBootstrap(''), null);
    });

    await test('control: a real bootstrap still parses', async () => {
        const manifest = { version: 1, type: 'bootstrap', hello: 'world' };
        const raw = JSON.stringify(manifest);
        assert.deepStrictEqual(stego.parseBootstrap(raw), manifest);
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
