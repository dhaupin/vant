#!/usr/bin/env node
/**
 * Network transport TRUTH gates (lib/network.js, 2026-12-04)
 *
 * Two residuals the shared-transport lane named as "not mine", plus what walking
 * the module for their class found. Measured on the pre-fix tree:
 *
 *   - fetch() READ a non-2xx body and then discarded it: a 401's
 *     {"message":"Bad credentials"} never reached the caller, which got a bare
 *     `HTTP 401` with no code, no status and no body and had to regex the
 *     message (the provider transport upstream was doing exactly that).
 *   - fetchJson() answered the RAW TEXT when the body did not parse, so every
 *     caller read properties off a string - a 200 HTML error page became
 *     `data.ok === undefined`, which reads as "no".
 *   - the body accumulated with NO bound: `maxBodyChars: 1000` was ignored and a
 *     2 MiB response resolved 2097152 chars.
 *   - every refusal (capability, domain, DNS rebinding, timeout, redirects) was
 *     a bare Error, so none of them could be branched on.
 *
 * Pins N1..N4 each fail on the reverted lib/network.js; C1..C3 are controls that
 * must hold on both trees (the internal-IP table, allowStatus still resolving a
 * protocol body, and a clean 2xx still returning its body and caching it).
 *
 * Run: node tests/network-truth.test.js
 * (real local HTTP server on port 0 - never a pid-derived port)
 */

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

async function rejects(fn) {
    try { const v = await fn(); return { resolved: v }; }
    catch (e) { return { error: e }; }
}

const SYSTEM = { system: true }; // system-initiated transport: the per-call sandbox gate is not the subject

(async () => {
    console.log('\n🌐 NETWORK TRANSPORT TRUTH (lib/network.js)\n');

    const server = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/401') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Bad credentials' }));
            return;
        }
        if (url === '/503') {
            res.writeHead(503, { 'Content-Type': 'text/plain' });
            res.end('upstream down');
            return;
        }
        if (url === '/409') {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ refusal: 'duplicate' }));
            return;
        }
        if (url === '/allow500') {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('upstream error body');
            return;
        }
        if (url === '/text') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('plain text body');
            return;
        }
        if (url === '/empty') {
            res.writeHead(204);
            res.end();
            return;
        }
        if (url === '/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, n: 1 }));
            return;
        }
        if (url === '/big') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('x'.repeat(2 * 1024 * 1024));
            return;
        }
        if (url === '/loop') {
            res.writeHead(302, { Location: '/loop' });
            res.end();
            return;
        }
        if (url === '/hang') {
            return; // never answers: the deadline is the subject
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port;
    network.setAllowedDomains(['127.0.0.1']);

    // ------------------------------------------------------------------ N1 ---
    // A non-2xx body used to be read and thrown away.
    const n1 = await rejects(() => network.fetch(base + '/401', { cache: false, circuit: false, ...SYSTEM }));
    const e1 = n1.error || {};
    report('N1 a non-2xx carries its code, status and body to the caller',
        !n1.resolved && e1.code === 'NETWORK_HTTP_ERROR' && e1.status === 401
            && typeof e1.body === 'string' && /Bad credentials/.test(e1.body)
            && e1.retryable === false,
        JSON.stringify({ code: e1.code, status: e1.status, body: e1.body, retryable: e1.retryable, msg: e1.message }));

    // 5xx stays retryable, and the message text does not change.
    const n1b = await rejects(() => network.fetch(base + '/503', { cache: false, circuit: false, ...SYSTEM }));
    const e1b = n1b.error || {};
    report('N1b a 5xx is named retryable, a 4xx is not',
        e1b.code === 'NETWORK_HTTP_ERROR' && e1b.status === 503 && e1b.retryable === true
            && e1b.message === 'HTTP 503',
        JSON.stringify({ code: e1b.code, status: e1b.status, retryable: e1b.retryable, msg: e1b.message }));

    // ------------------------------------------------------------------ N2 ---
    // fetchJson used to answer the raw text when the body did not parse.
    const n2 = await rejects(() => network.fetchJson(base + '/text', { cache: false, circuit: false, ...SYSTEM }));
    const e2 = n2.error || {};
    report('N2 fetchJson refuses a non-JSON body instead of handing text to callers',
        !n2.resolved && e2.code === 'NETWORK_BAD_JSON' && typeof e2.details === 'object'
            && e2.details.reason === 'unparseable' && e2.details.bytes > 0,
        n2.resolved !== undefined ? 'RESOLVED ' + JSON.stringify(n2.resolved) : JSON.stringify({ code: e2.code, details: e2.details }));

    const n2b = await rejects(() => network.fetchJson(base + '/empty', { cache: false, circuit: false, ...SYSTEM }));
    const e2b = n2b.error || {};
    report('N2b fetchJson names an empty body rather than answering ""',
        !n2b.resolved && e2b.code === 'NETWORK_BAD_JSON' && e2b.details && e2b.details.reason === 'empty-body',
        n2b.resolved !== undefined ? 'RESOLVED ' + JSON.stringify(n2b.resolved) : JSON.stringify(e2b.details));

    // ------------------------------------------------------------------ N3 ---
    // No bound at all: 2 MiB resolved even with a 1000-char cap asked for.
    const n3 = await rejects(() => network.fetch(base + '/big', { cache: false, circuit: false, maxBodyChars: 1000, ...SYSTEM }));
    const e3 = n3.error || {};
    report('N3 maxBodyChars is a real bound, not an ignored option',
        !n3.resolved && e3.code === 'NETWORK_BODY_TOO_LARGE' && e3.details && e3.details.maxBodyChars === 1000,
        n3.resolved !== undefined ? 'RESOLVED ' + String(n3.resolved).length + ' chars' : JSON.stringify({ code: e3.code, details: e3.details }));

    // ------------------------------------------------------------------ N4 ---
    // Refusals used to be bare Errors, so a caller could not branch on WHY.
    network.setAllowedDomains([]);
    const n4 = await rejects(() => network.fetch('http://169.254.169.254/latest/meta-data', { cache: false, circuit: false, ...SYSTEM }));
    const e4 = n4.error || {};
    report('N4a a domain refusal is coded (NETWORK_BLOCKED + reason), not a bare message',
        !n4.resolved && e4.code === 'NETWORK_BLOCKED' && e4.reason === 'domain'
            && /domain not allowed/.test(String(e4.message)),
        JSON.stringify({ code: e4.code, reason: e4.reason, msg: String(e4.message).slice(0, 80) }));
    network.setAllowedDomains(['127.0.0.1']);

    // (round-21 pin truth) This pin asserted `message === 'Request timeout'`,
    // the SOCKET-IDLE arm's wording. Round 13 deliberately stopped trusting
    // that arm: `reqOpts.timeout` is an idle timer a peer resets by dripping
    // one byte per interval (and `timeout: 0` disabled it outright), so it armed
    // a real DEADLINE at the same value and destroys the request with a typed
    // refusal. Against a server that never answers, the deadline is armed when
    // the request is created while the socket timer only starts at connect, so
    // the deadline always wins: for a caller-supplied `timeout` the socket
    // arm's 'Request timeout' is unreachable, and 'Request deadline exceeded
    // after 150ms' is the honest answer (it names the bound the caller set).
    // Grade the typed facts - code, retryable, the caller's 150ms, the url -
    // rather than one arm's prose, so a future rewording cannot hide a
    // regression in what the caller can branch on.
    const n4b = await rejects(() => network.fetch(base + '/hang', { cache: false, circuit: false, timeout: 150, ...SYSTEM }));
    const e4b = n4b.error || {};
    report('N4b a request that never answers is refused as a coded deadline (NETWORK_TIMEOUT)',
        !n4b.resolved
            && e4b.code === 'NETWORK_TIMEOUT'
            && /deadline exceeded/i.test(String(e4b.message))
            && /150ms/.test(String(e4b.message))
            && e4b.retryable === true
            && e4b.details && e4b.details.timeout === 150 && e4b.details.url === base + '/hang',
        JSON.stringify({ code: e4b.code, retryable: e4b.retryable, msg: String(e4b.message).slice(0, 90), details: e4b.details }));

    const n4c = await rejects(() => network.fetch(base + '/loop', { cache: false, circuit: false, ...SYSTEM }));
    const e4c = n4c.error || {};
    report('N4c a redirect loop is coded (NETWORK_TOO_MANY_REDIRECTS)',
        !n4c.resolved && e4c.code === 'NETWORK_TOO_MANY_REDIRECTS',
        JSON.stringify({ code: e4c.code, msg: String(e4c.message).slice(0, 80) }));

    const n4d = await rejects(() => network.withTimeout(new Promise(() => {}), 50));
    const e4d = n4d.error || {};
    report('N4d withTimeout is coded (NETWORK_TIMEOUT)', e4d.code === 'NETWORK_TIMEOUT', JSON.stringify({ code: e4d.code }));

    // ------------------------------------------------------------------ C1 ---
    // Control: the internal-IP table was ALREADY complete; a fix here must not
    // narrow it. Every row holds on both trees.
    const internal = {
        '127.0.0.1': true, '127.9.9.9': true, '10.1.2.3': true, '172.17.0.1': true,
        '192.168.1.1': true, '169.254.169.254': true, '0.0.0.0': true, '224.0.0.1': true,
        '::1': true, 'fe80::1': true, 'fd00::1': true, '[::ffff:127.0.0.1]': true,
        'fec0::1': true, 'fec1::1': true, 'feff::1': true,
        'fec0:0:0:0:0:0:0:1': true, 'fd0::1': false, 'fe8::1': false,
        '172.32.0.1': false, '8.8.8.8': false, 'example.com': false
    };
    const wrong = Object.entries(internal).filter(([h, want]) => network.isInternalIP(h) !== want);
    report('C1 the internal-IP table keeps its coverage (control)', wrong.length === 0,
        'wrong: ' + JSON.stringify(wrong));

    // ------------------------------------------------------------------ C2 ---
    // Control: allowStatus still resolves a protocol body (synmergia's refusal
    // shape), and the caller gets the parsed value, not a rejection.
    const c2 = await rejects(() => network.fetch(base + '/409', { cache: false, circuit: false, allowStatus: [409], ...SYSTEM }));
    let c2ok = false;
    try { c2ok = !c2.resolved && false; } catch (e) { c2ok = false; }
    c2ok = !!(c2.resolved && /duplicate/.test(c2.resolved));
    report('C2 allowStatus still resolves the opted-in body (control)', c2ok,
        c2.error ? 'THREW ' + c2.error.code + ' ' + c2.error.message : String(c2.resolved).slice(0, 60));

    // ------------------------------------------------------------------ N5 ---
    // An allowed 5xx still resolves its body (the allowStatus promise) but
    // counts against the peer's circuit like any other 5xx. Before the fix the
    // resolved fetch called recordSuccess for every allowStatus answer, so a
    // peer returning 500 repeatedly never opened the circuit.
    const threshold = Number(network.CONFIG.CIRCUIT_THRESHOLD) || 3;
    const allow500Opts = { cache: false, circuit: true, allowStatus: [500], ...SYSTEM };
    network.resetCircuit(base + '/allow500');
    const allowed5xx = [];
    for (let i = 0; i < threshold; i++) {
        allowed5xx.push(await rejects(() => network.fetch(base + '/allow500', allow500Opts)));
    }
    const allowed5xxBodiesOk = allowed5xx.every((r) => !r.error && r.resolved === 'upstream error body');
    const afterAllowed5xx = await rejects(() => network.fetch(base + '/allow500', allow500Opts));
    const openedErr = afterAllowed5xx.error || {};
    report('N5 allowed 5xx resolves its body but still opens the circuit after the failure threshold',
        allowed5xxBodiesOk && !afterAllowed5xx.resolved && openedErr.code === 'NETWORK_CIRCUIT_OPEN',
        JSON.stringify({
            bodiesOk: allowed5xxBodiesOk,
            probe: afterAllowed5xx.resolved ? 'RESOLVED' : openedErr.code,
            threshold
        }));

    // ------------------------------------------------------------------ C4 ---
    // Control: an allowed 4xx is a domain answer, not a peer failure. After
    // more than the failure threshold of allowed 409s the circuit stays closed
    // and the next request on the origin still resolves.
    network.resetCircuit(base + '/409');
    let allowed4xxOk = true;
    for (let i = 0; i < threshold + 1; i++) {
        const r = await rejects(() => network.fetch(base + '/409', { cache: false, circuit: true, allowStatus: [409], ...SYSTEM }));
        if (r.error || !r.resolved || !/duplicate/.test(r.resolved)) allowed4xxOk = false;
    }
    const afterAllowed4xx = await rejects(() => network.fetch(base + '/text', { cache: false, circuit: true, ...SYSTEM }));
    report('C4 allowed 4xx answers stay circuit success (control)',
        allowed4xxOk && !afterAllowed4xx.error && afterAllowed4xx.resolved === 'plain text body',
        JSON.stringify({ allowed4xxOk, probe: afterAllowed4xx.error ? afterAllowed4xx.error.code : 'ok' }));
    network.resetCircuit(base + '/');

    // ------------------------------------------------------------------ C3 ---
    // Control: a clean 2xx still returns its body, and a GET is still cached.
    const c3a = await rejects(() => network.fetch(base + '/json', { circuit: false, ...SYSTEM }));
    const c3b = await rejects(() => network.fetch(base + '/json', { circuit: false, ...SYSTEM }));
    const c3c = await rejects(() => network.fetchJson(base + '/json', { cache: false, circuit: false, ...SYSTEM }));
    report('C3 a clean 2xx resolves its body, caches a GET, and fetchJson parses (control)',
        !c3a.error && /"ok":true/.test(c3a.resolved)
            && !c3b.error && c3b.resolved === c3a.resolved
            && !c3c.error && c3c.resolved && c3c.resolved.ok === true,
        JSON.stringify({ a: c3a.error ? 'ERR' : 'ok', b: c3b.error ? 'ERR' : 'ok', c: c3c.error ? 'ERR' : 'ok' }));

    server.close();
    console.log(`\n=== network transport truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
