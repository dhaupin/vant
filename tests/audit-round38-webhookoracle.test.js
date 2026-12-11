#!/usr/bin/env node
/**
 * Audit round 38 pins - the webhook intake must not be a route-existence oracle.
 *
 * Pre-fix, an unauthenticated POST answered differently depending on whether
 * the route existed:
 *
 *   unknown route + valid JSON   -> 404 {"error":"Webhook not found"}
 *   known route   + valid JSON   -> 401 {"error":"Invalid signature"}
 *   unknown route + broken JSON  -> 400 {"error":"Malformed JSON body"}
 *   known route   + broken JSON  -> 400 {"error":"Malformed JSON body"}
 *
 * so a stranger could enumerate registered route names (which encode the
 * source/tenant) without holding any secret. The intake now resolves the route
 * first (an unknown route answers the same 401 as a badly-signed known one,
 * before a byte is parsed) and judges the RAW-byte signature before the body is
 * interpreted (so an unsigned caller never gets a body-shape verdict).
 *
 *   R38-1  unknown vs known-but-unsigned are indistinguishable (same status + body)
 *   R38-2  an unknown route with a broken body answers the SAME thing as one
 *          with a valid body (no 400 oracle) — and reads nothing
 *   R38-3  a KNOWN route with an unsigned broken body is 401, not 400
 *   R38-4  a correctly signed broken body still answers 400 (the body verdict
 *          exists, behind the credential)
 *   R38-5  CONTROL: a signed envelope dispatches; the same envelope replayed is 409
 *   R38-6  CONTROL: /info still returns non-secret metadata; unknown /info is 404
 *
 * Run: node tests/audit-round38-webhookoracle.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('r38wh-' + process.pid);

// (stability/mesh #536) The R38-5 control posts a signed body that carries no
// `ts`, so this fixture declares the ts-less exception it depends on; the
// default posture is REFUSE (pinned in tests/replay-watermark.test.js).
process.env.VANT_WEBHOOK_TSLESS_ALLOW = process.env.VANT_WEBHOOK_TSLESS_ALLOW || '*';

const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const SECRET = 'r38-' + 'k'.repeat(30);
const NAME = 'r38route-' + process.pid;
const SIG_HEADER = 'X-Signature-256';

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

function post(port, routePath, body, headers = {}) {
    return new Promise((resolve) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: routePath,
            method: 'POST',
            headers: Object.assign({
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }, headers)
        }, (res) => {
            let out = '';
            res.on('data', (d) => { out += d; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.code }));
        req.end(body);
    });
}

function get(port, routePath) {
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: routePath, method: 'GET' }, (res) => {
            let out = '';
            res.on('data', (d) => { out += d; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.code }));
        req.end();
    });
}

(async () => {
    let dispatched = 0;
    webhooks.register({
        name: NAME,
        source: 'r38src',
        eventKeyExpr: 'event',
        secret: SECRET
    });
    // The intake emits `webhook:<event>` on the event bus; that is the
    // dispatch surface (a route's `handler` is only the reply-capable hook).
    const ev = require(path.join(ROOT, 'lib', 'event'));
    const onEvent = () => { dispatched++; };
    ev.on('webhook:r38.test', onEvent);

    const server = webhooks.startServer(0);
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;

    const valid = JSON.stringify({ event: 'r38.test', n: 1 });
    const broken = '{not json';

    const unknownValid = await post(port, '/r38-no-such-route-' + process.pid, valid);
    const knownUnsigned = await post(port, '/' + NAME, valid);
    const unknownBroken = await post(port, '/r38-no-such-route-' + process.pid, broken);
    const knownBroken = await post(port, '/' + NAME, broken);

    await check('R38-1 an unknown route and an unsigned known route are indistinguishable', () => {
        console.log('     unknown=' + unknownValid.status + ' ' + unknownValid.body +
            ' | known=' + knownUnsigned.status + ' ' + knownUnsigned.body);
        assert.strictEqual(unknownValid.status, knownUnsigned.status,
            'status differs: unknown ' + unknownValid.status + ' vs known ' + knownUnsigned.status);
        assert.strictEqual(unknownValid.body, knownUnsigned.body,
            'body differs: ' + unknownValid.body + ' vs ' + knownUnsigned.body);
        assert.strictEqual(knownUnsigned.status, 401,
            'an unsigned known route is not 401: ' + knownUnsigned.status);
    });

    await check('R38-2 an unknown route with a broken body answers the SAME 401 (no 400 oracle)', () => {
        console.log('     unknown+broken=' + unknownBroken.status + ' ' + unknownBroken.body);
        assert.strictEqual(unknownBroken.status, unknownValid.status,
            'broken body changed the verdict on an unknown route: ' +
            unknownBroken.status + ' vs ' + unknownValid.status);
        assert.strictEqual(unknownBroken.body, unknownValid.body,
            'body differs: ' + unknownBroken.body + ' vs ' + unknownValid.body);
        assert.notStrictEqual(unknownBroken.status, 400,
            'a 400 on an unknown route is a route-existence oracle');
    });

    await check('R38-3 a KNOWN route with an unsigned broken body is 401, not 400', () => {
        console.log('     known+broken=' + knownBroken.status + ' ' + knownBroken.body);
        assert.strictEqual(knownBroken.status, 401,
            'an unsigned caller got a body-shape verdict: ' + knownBroken.status + ' ' + knownBroken.body);
        assert.strictEqual(knownBroken.body, unknownBroken.body,
            'the known-route 401 body differs from the unknown-route one');
    });

    await check('R38-4 a correctly signed broken body still answers 400', async () => {
        const sig = Encrypt.hmacSign(broken, SECRET);
        const r = await post(port, '/' + NAME, broken, { [SIG_HEADER]: sig });
        console.log('     signed+broken=' + r.status + ' ' + r.body);
        assert.strictEqual(r.status, 400, 'a credentialed malformed body is not 400: ' + r.status + ' ' + r.body);
        assert.ok(/Malformed JSON body/.test(r.body), 'the fixed message is gone: ' + r.body);
        assert.ok(!/position|Unexpected|Expected/.test(r.body), 'the parser text leaked: ' + r.body);
    });

    await check('R38-5 CONTROL: a signed envelope dispatches and its replay is 409', async () => {
        const sig = Encrypt.hmacSign(valid, SECRET);
        const first = await post(port, '/' + NAME, valid, { [SIG_HEADER]: sig });
        assert.strictEqual(first.status, 200, 'a signed envelope was not accepted: ' + first.status + ' ' + first.body);
        const ack = JSON.parse(first.body);
        assert.ok(ack.handlers >= 1, 'the intake reported no subscriber: ' + first.body);
        assert.strictEqual(dispatched, 1, 'the handler did not run exactly once (' + dispatched + ')');
        const again = await post(port, '/' + NAME, valid, { [SIG_HEADER]: sig });
        assert.strictEqual(again.status, 409, 'a replayed envelope was not refused: ' + again.status + ' ' + again.body);
        assert.strictEqual(dispatched, 1, 'the replay dispatched again (' + dispatched + ')');
    });

    await check('R38-6 CONTROL: /info stays non-secret; unknown /info is 404', async () => {
        const info = await get(port, '/info/' + NAME);
        assert.strictEqual(info.status, 200, '/info/<known> not 200: ' + info.status);
        assert.ok(!info.body.includes(SECRET), '/info leaked the route secret');
        assert.ok(!/"secret"|sealKeys/.test(info.body), '/info leaked a secret field: ' + info.body.slice(0, 160));
        const missing = await get(port, '/info/r38-nope-' + process.pid);
        assert.strictEqual(missing.status, 404, 'unknown /info is ' + missing.status);
    });

    try { ev.off('webhook:r38.test', onEvent); } catch (e) { /* best effort */ }
    try { server.close(); } catch (e) { /* closed */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
