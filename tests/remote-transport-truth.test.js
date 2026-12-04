#!/usr/bin/env node
/**
 * Shared transport TRUTH gates (lib/remote.js _requestJson, 2026-12-04)
 *
 * The residual the connectors lane named as "not mine": _requestJson returns raw
 * TEXT when a response body does not parse, so a caller that expected an object
 * reads properties off a string. Walking the module for that one class (a
 * transport outcome the caller cannot distinguish) measured four more:
 *
 *   - a 2xx body that is not JSON reached the caller as a string, so
 *     github.getFile's `data.encoding` was undefined and `data.content` was
 *     undefined: a provider error page read as an empty file.
 *   - a 204 / empty 200 answered the empty STRING, which is falsy but typed, so
 *     `data && data.x` silently lost the fact instead of saying "no body".
 *   - the HTTP status was recovered with an UNANCHORED /HTTP (\d{3})/ over the
 *     whole error message, so a wall refusal whose URL text contained "HTTP 500"
 *     was reported as a retryable provider error and the real cause (the
 *     domain wall, permanent) was lost. Measured before the fix.
 *   - the thrown error carried the status only inside details, so every caller
 *     that needs it regexes the message: github.getFile does
 *     `e.message.includes('404')`, which treats ANY failure mentioning 404 (a
 *     URL path, a blocked host) as "the file does not exist".
 *
 * And one bound: the body was parsed and handed on at any size.
 *
 * Pins T1..T5 each fail on the reverted lib/remote.js (values in the report);
 * C1..C4 are controls that must hold on both trees.
 *
 * Run: node tests/remote-transport-truth.test.js
 * (real local HTTP server on port 0 - never a pid-derived port)
 */

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));
const { GitProvider } = require(path.join(ROOT, 'lib', 'remote'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

// The wall admits loopback only when the operator says so; every other test
// that talks to a local peer does the same (crew-bus, webhook delivery).
network.setAllowedDomains(['127.0.0.1']);

const provider = new GitProvider({ type: 'probe' });

async function rejects(fn) {
    try { await fn(); return null; } catch (e) { return e; }
}

const server = http.createServer((req, res) => {
    switch (req.url) {
        case '/json':
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ owner: { login: 'octo' } }));
            return;
        case '/html':
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html><body>gateway error</body></html>');
            return;
        case '/empty':
            res.writeHead(204);
            res.end();
            return;
        case '/pad':
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ pad: 'x'.repeat(4000) }));
            return;
        case '/401':
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end('{"message":"Bad credentials"}');
            return;
        case '/429':
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end('{"message":"slow down"}');
            return;
        case '/500':
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('boom');
            return;
        case '/slow':
            return; // never answers
        default:
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end('{"message":"Not Found"}');
    }
});

server.listen(0, '127.0.0.1', async () => {
    const base = 'http://127.0.0.1:' + server.address().port;
    console.log('\n🚚 SHARED TRANSPORT TRUTH (lib/remote.js)\n');

    // ---------------------------------------------------------------- T1 ---
    // A 2xx that is not JSON. Pre-fix: the caller got the STRING
    // '<html><body>gateway error</body></html>' and every field read on it was
    // undefined (a connector then reports an empty file, not a failure).
    const t1 = await rejects(() => provider._requestJson(base + '/html'));
    report('T1 a 2xx body that is not JSON refuses by name (never a raw string)',
        !!t1 && t1.code === 'NETWORK_BAD_JSON' && t1.retryable === false
            && t1.details && t1.details.bytes > 0,
        t1 ? 'code=' + t1.code + ' msg=' + t1.message.slice(0, 120) : 'resolved successfully (pre-fix shape)');

    // ---------------------------------------------------------------- T2 ---
    // 204 / empty 200: "no body" is null, not the empty string.
    let t2value = null;
    try { t2value = await provider._requestJson(base + '/empty'); } catch (e) { t2value = 'THREW:' + e.code; }
    report('T2 an empty 2xx body is null, not the empty string',
        t2value === null, 'answer=' + JSON.stringify(t2value));

    // ---------------------------------------------------------------- T3 ---
    // A WALL refusal whose URL text contains "HTTP 500" must stay a permanent
    // block. Pre-fix: NETWORK_HTTP_ERROR, retryable:true - a permanently blocked
    // request retried as if a server had a bad day, with the cause lost.
    const t3 = await rejects(() => provider._requestJson('http://blocked.invalid/HTTP 500'));
    report('T3 a wall refusal is never misread as a retryable HTTP status',
        !!t3 && t3.code === 'NETWORK_BLOCKED' && t3.retryable === false,
        t3 ? 'code=' + t3.code + ' retryable=' + t3.retryable + ' msg=' + t3.message.slice(0, 100) : 'resolved');

    // ---------------------------------------------------------------- T4 ---
    // The status is a typed field, so a caller does not have to regex a message.
    const t4 = await rejects(() => provider._requestJson(base + '/missing'));
    report('T4 an HTTP error carries err.status (a caller needs no message regex)',
        !!t4 && t4.code === 'NETWORK_HTTP_ERROR' && t4.status === 404 && t4.details.status === 404,
        t4 ? 'code=' + t4.code + ' e.status=' + t4.status + ' message=' + t4.message : 'resolved');

    // ---------------------------------------------------------------- T5 ---
    // A body past the cap is refused by name instead of parsed.
    const capBefore = process.env.VANT_HTTP_MAX_BODY_CHARS;
    process.env.VANT_HTTP_MAX_BODY_CHARS = '1000';
    const t5 = await rejects(() => provider._requestJson(base + '/pad'));
    if (capBefore === undefined) delete process.env.VANT_HTTP_MAX_BODY_CHARS;
    else process.env.VANT_HTTP_MAX_BODY_CHARS = capBefore;
    report('T5 a body past the cap refuses by name instead of being parsed',
        !!t5 && t5.code === 'NETWORK_BODY_TOO_LARGE' && t5.details.maxBodyChars === 1000,
        t5 ? 'code=' + t5.code + ' msg=' + t5.message.slice(0, 100) : 'parsed a 4KB body under a 1KB cap');

    // ---------------------------------------------------------------- C1 ---
    // Control: a clean JSON 200 is still the parsed object.
    let c1 = 'THREW';
    try { c1 = await provider._requestJson(base + '/json'); } catch (e) { c1 = 'THREW:' + e.code; }
    report('C1 a clean JSON 200 is still the parsed object (control)',
        !!c1 && c1 !== 'THREW' && c1.owner && c1.owner.login === 'octo', JSON.stringify(c1));

    // ---------------------------------------------------------------- C2 ---
    // Control: a hung socket is still a retryable NETWORK_TIMEOUT.
    const c2 = await rejects(() => provider._requestJson(base + '/slow', { timeoutMs: 250 }));
    report('C2 a hung request is still NETWORK_TIMEOUT and retryable (control)',
        !!c2 && c2.code === 'NETWORK_TIMEOUT' && c2.retryable === true,
        c2 ? 'code=' + c2.code + ' retryable=' + c2.retryable : 'resolved');

    // ---------------------------------------------------------------- C3 ---
    // Control: the retryable class is unchanged for the statuses that matter -
    // 401 no, 429 yes, 500 yes.
    // Deliberately does not assert err.status: T4 owns that fact, so this stays a
    // control that holds on both trees.
    const c3 = {};
    for (const route of ['/401', '/429', '/500']) {
        const e = await rejects(() => provider._requestJson(base + route));
        c3[route] = e ? e.code + ':' + e.retryable : 'resolved';
    }
    report('C3 401 is not retryable, 429 and 500 are (control)',
        c3['/401'] === 'NETWORK_HTTP_ERROR:false'
            && c3['/429'] === 'NETWORK_HTTP_ERROR:true'
            && c3['/500'] === 'NETWORK_HTTP_ERROR:true',
        JSON.stringify(c3));

    // ---------------------------------------------------------------- C4 ---
    // Control: an unblocked failure that mentions no status is rethrown as-is,
    // never dressed up as an HTTP error.
    const c4 = await rejects(() => provider._requestJson('http://127.0.0.1:1/nothing-listens'));
    report('C4 a connection failure keeps its own shape (control)',
        !!c4 && c4.code !== 'NETWORK_HTTP_ERROR' && String(c4.message).length > 0,
        c4 ? 'code=' + c4.code + ' msg=' + String(c4.message).slice(0, 80) : 'resolved');

    server.close();
    console.log(`\n=== shared transport truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
});
