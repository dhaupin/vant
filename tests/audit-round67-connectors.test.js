#!/usr/bin/env node
/**
 * Round 67 - connector answers that graded a refusal as a success.
 *
 * The S3-API client (`lib/connectors/s3.js`) normalized HTTP 404 to `null` for
 * EVERY method. On a real S3-compatible store 404 does not only mean "this key
 * is absent":
 *
 *   - PUT into a bucket that does not exist answers 404 (NoSuchBucket), and
 *     `put()` resolved TRUE - a refused write reported as landed;
 *   - a bucket-root GET (ListObjects) answers 404 for the same reason, and
 *     `list()` resolved [] - a refused read reported as an empty corpus;
 *   - a 200 that is not a ListBucketResult (a proxy/interstitial page, an
 *     empty body) was parsed to [] - "no keys" for an unreadable answer.
 *
 * `BaseConnector.getStatus()` had the same shape on a different axis: it put
 * the PROMISE from `ping()` into `available`, so the field was truthy for a
 * missing interpreter and `JSON.stringify` printed `{}`.
 *
 * The pins below fail on the pre-fix files (measured: T1 put returned true,
 * T2-T4 list returned [], T7 and T8 the field was a Promise). T5 and T6 are
 * the controls: the honest 404 shapes and a real listing must not change.
 *
 * No live network: every pin uses a loopback server on port 0 (closed in
 * every path) with the client's endpoint override.
 *
 * Run: node tests/audit-round67-connectors.test.js
 */

'use strict';

const http = require('http');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const s3 = require(path.join(ROOT, 'lib/connectors/s3'));
const { BaseConnector } = require(path.join(ROOT, 'lib/connectors/base'));

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        } else {
            results.failed++;
            console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${(e && e.message) || e}`);
    }
}

const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

/** Serve one canned answer, hand the client to fn, always close the server. */
async function withServer(status, body, contentType, fn) {
    const srv = http.createServer((req, res) => {
        res.writeHead(status, { 'content-type': contentType || 'application/xml' });
        res.end(body || '');
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
        const { port } = srv.address();
        const client = s3.createClient({
            provider: 'minio',
            bucket: 'vant',
            endpoint: 'http://127.0.0.1:' + port,
            accessKeyId: 'AK',
            secretAccessKey: 'SK',
            timeoutMs: 3000
        });
        return await fn(client);
    } finally {
        await new Promise((resolve) => srv.close(resolve));
    }
}

/** Did the call throw a typed VantError? Returns the code or null. */
async function codeOf(promise) {
    try {
        await promise;
        return null;
    } catch (e) {
        return e && e.code ? e.code : 'NO_CODE:' + ((e && e.message) || e);
    }
}

const LISTING = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
    + '<Name>vant</Name><Prefix>a/</Prefix><KeyCount>2</KeyCount>'
    + '<Contents><Key>a/one.txt</Key><Size>3</Size><ETag>&quot;e1&quot;</ETag></Contents>'
    + '<Contents><Key>a/two.txt</Key><Size>5</Size></Contents>'
    + '</ListBucketResult>';

(async () => {
    console.log('\n🔌 CONNECTOR ANSWERS: A REFUSAL IS NOT A SUCCESS\n');

    // ---- S3-API: a write must never read 404 as "landed" -------------------
    await test('R67-L4-T1 put into a missing bucket refuses (no such bucket is a 404)', async () => {
        const r = await withServer(404, '<Error><Code>NoSuchBucket</Code></Error>', null,
            (client) => codeOf(client.put('a/b.txt', 'x')));
        return r === 'API_RESPONSE_ERROR' ? ok() : bad('put answered ' + r);
    });

    // ---- S3-API: a listing must never read 404 as "empty" ------------------
    await test('R67-L4-T2 list of a missing bucket refuses instead of answering []', async () => {
        const r = await withServer(404, '<Error><Code>NoSuchBucket</Code></Error>', null,
            (client) => codeOf(client.list('a/')));
        return r === 'API_RESPONSE_ERROR' ? ok() : bad('list answered ' + r);
    });

    await test('R67-L4-T3 list of a 200 non-XML body refuses instead of answering []', async () => {
        const r = await withServer(200, '<html><body>proxy interstitial</body></html>', 'text/html',
            (client) => codeOf(client.list('a/')));
        return r === 'API_RESPONSE_ERROR' ? ok() : bad('list answered ' + r);
    });

    await test('R67-L4-T4 list of a 200 empty body refuses instead of answering []', async () => {
        const r = await withServer(200, '', null, (client) => codeOf(client.list('a/')));
        return r === 'API_RESPONSE_ERROR' ? ok() : bad('list answered ' + r);
    });

    // ---- controls: the honest 404 shapes must not change -------------------
    await test('R67-L4-T5 CONTROL a 404 on one key is still absence for get/stat/delete', async () => {
        return withServer(404, '', null, async (client) => {
            const got = await client.get('a/missing.txt');
            const stat = await client.stat('a/missing.txt');
            const del = await client.delete('a/missing.txt');
            if (got !== null) return bad('get answered ' + JSON.stringify(got));
            if (stat !== null) return bad('stat answered ' + JSON.stringify(stat));
            if (del !== false) return bad('delete answered ' + JSON.stringify(del));
            return ok();
        });
    });

    await test('R67-L4-T6 CONTROL a real ListBucketResult still lists its keys', async () => {
        return withServer(200, LISTING, null, async (client) => {
            const keys = await client.list('a/');
            if (!Array.isArray(keys)) return bad('list answered ' + typeof keys);
            const ids = keys.map((k) => k.key);
            if (ids.length !== 2 || ids[0] !== 'a/one.txt' || ids[1] !== 'a/two.txt') {
                return bad('listed ' + JSON.stringify(ids));
            }
            if (keys[0].size !== 3) return bad('size not carried: ' + JSON.stringify(keys[0]));
            return ok();
        });
    });

    // ---- BaseConnector: availability is a measurement, not a promise -------
    await test('R67-L4-T7 getStatus().available is a boolean, false before any ping', () => {
        const c = new BaseConnector();
        const st = c.getStatus();
        if (st.available !== false) {
            return bad('available is ' + Object.prototype.toString.call(st.available) + ' (truthy for a language that never ran)');
        }
        return ok();
    });

    await test('R67-L4-T8 a successful ping reports true and a failed one reports false', async () => {
        class Always extends BaseConnector {
            getLang() { return 'always'; }
            async execute() { return { code: 0, stdout: '1', stderr: '', success: true }; }
        }
        class Never extends BaseConnector {
            getLang() { return 'never'; }
            async execute() { return { code: 1, stdout: '', stderr: 'no', success: false }; }
        }
        const a = new Always();
        const n = new Never();
        if (await a.ping() !== true) return bad('Always.ping() did not answer true');
        if (await n.ping() !== false) return bad('Never.ping() did not answer false');
        if (a.getStatus().available !== true) return bad('Always.getStatus().available is ' + a.getStatus().available);
        if (n.getStatus().available !== false) return bad('Never.getStatus().available is ' + n.getStatus().available);
        return ok();
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})();
