#!/usr/bin/env node
/**
 * tests/token-url-leak.test.js - issue #666 (tokens in URLs leak through
 * Referer and logs)
 *
 * The REST door authenticated from the `x-api-key` header only, so a token in
 * the query string was never ACCEPTED. It still leaked: `server:request`
 * carried `req.url` whole, so any query value - credential or not - was copied
 * into the event stream and every log that consumes it. A URL also travels
 * where a header does not: browsers send it in `Referer`, and every proxy on
 * the path keeps it.
 *
 * These pins grade the two seams, live, against a real listener on port 0:
 *
 *   U1  control: the header key still works, and a plain path is unaffected
 *   U2  `?token=` with no header is REFUSED (401, AUTH_DENIED), not routed
 *   U3  `?api_key=` is refused the same way (the vocabulary, not one name)
 *   U4  the refusal body and headers never echo the secret; it names the
 *       parameter NAMES only
 *   U5  the `server:request` event carries the path and query KEY names, never
 *       a query value (so no URL query value can reach a log)
 *   U6  a request with a `Referer` gets no echo, and the authenticated answer
 *       carries no secret in any header or body
 *   U7  control: a benign query (`?deep=1`-style) still routes normally and its
 *       key name IS reported in the event
 *
 * Discriminator, measured: U2, U3 and U5 fail against the pre-fix
 * lib/server.js (the URL was logged whole, so `leaked=true`, and the refusal was
 * the generic VAF_REQUIRED_FIELD rather than the URL rule). U1, U4 and U6 are
 * controls and hold on both trees - the pre-fix door did not echo the query
 * either, which is why the LOG seam (U5), not the response, was the real hole.
 * U7 is a control on routing plus a shape guard on the new `queryKeys` field,
 * so it also fails pre-fix by construction.
 *
 * Run: node tests/token-url-leak.test.js
 * (in-process listener on port 0; no child process, no fixed port)
 */

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The transport key the door will compare against. Set BEFORE lib/config is
// required so the resolver sees it on the first read.
const SECRET = 'vurl_PLANTEDsecretVALUEthatMustNeverAppear123456';
process.env.VANT_AUTH_KEY = SECRET;

const results = { passed: 0, failed: 0 };

function report(name, ok, why) {
    if (ok) { results.passed++; console.log('  ok   ' + name); }
    else { results.failed++; console.log('  FAIL ' + name + ': ' + (why === undefined ? 'assertion failed' : why)); }
}

function request(port, method, urlPath, options = {}) {
    return new Promise((resolve, reject) => {
        const headers = { ...(options.headers || {}) };
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function bodyMentionsSecret(r, secret) {
    const headerBlob = JSON.stringify(r.headers);
    return r.text.includes(secret) || headerBlob.includes(secret);
}

(async () => {
    console.log('\nTOKEN URL LEAK (lib/server.js, vant#666)\n');

    // The door reads the brain for some routes; give this suite a throwaway one
    // exactly as tests/rest-faces.test.js does.
    if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('token-url-leak-suite');

    const event = require(path.join(ROOT, 'lib', 'event'));
    const { Server } = require(path.join(ROOT, 'lib', 'server'));

    const seen = [];
    const seenRefusals = [];
    const onRequest = (payload) => seen.push(payload);
    const onRefusal = (payload) => seenRefusals.push(payload);
    event.on('server:request', onRequest);
    event.on('server:auth-url-credential-refused', onRefusal);

    const server = new Server({ port: 0, face: 'server', authRequired: true });
    await server.listen();
    const port = server.address().port;

    try {
        // ---------------------------------------------------------------- U1 --
        const control = await request(port, 'GET', '/health');
        const headerOk = await request(port, 'GET', '/health', { headers: { 'x-api-key': SECRET } });
        report('U1 control: the header key authenticates and a plain path is unauthenticated-401',
            control.status === 401 && headerOk.status === 200,
            'no-header=' + control.status + ' header=' + headerOk.status);

        // ---------------------------------------------------------------- U2 --
        seen.length = 0;
        const urlToken = await request(port, 'GET', '/health?token=' + encodeURIComponent(SECRET));
        let urlTokenBody = {};
        try { urlTokenBody = JSON.parse(urlToken.text); } catch (e) { urlTokenBody = {}; }
        report('U2 `?token=` with no header is refused 401 AUTH_DENIED (not routed, not ignored)',
            urlToken.status === 401 && urlTokenBody.code === 'AUTH_DENIED'
                && Array.isArray(urlTokenBody.params) && urlTokenBody.params.includes('token'),
            'status=' + urlToken.status + ' code=' + urlTokenBody.code + ' body=' + urlToken.text.slice(0, 160));

        // ---------------------------------------------------------------- U3 --
        const urlApiKey = await request(port, 'GET', '/health?api_key=' + encodeURIComponent(SECRET));
        let apiKeyBody = {};
        try { apiKeyBody = JSON.parse(urlApiKey.text); } catch (e) { apiKeyBody = {}; }
        report('U3 `?api_key=` is refused the same way (a vocabulary, not one parameter name)',
            urlApiKey.status === 401 && apiKeyBody.code === 'AUTH_DENIED'
                && Array.isArray(apiKeyBody.params) && apiKeyBody.params.includes('api_key'),
            'status=' + urlApiKey.status + ' code=' + apiKeyBody.code);

        // ---------------------------------------------------------------- U4 --
        report('U4 the refusal echoes neither the secret nor any query value',
            !bodyMentionsSecret(urlToken, SECRET) && !bodyMentionsSecret(urlApiKey, SECRET)
                && !urlToken.text.includes('PLANTED'),
            'token-body=' + urlToken.text.slice(0, 120) + ' api_key-body=' + urlApiKey.text.slice(0, 120));

        // ---------------------------------------------------------------- U5 --
        // The event stream is the log seam: no query VALUE may appear in it,
        // whatever the parameter is called (a hostile name is not on any list).
        const hostile = await request(port, 'GET', '/health?totally_custom=' + encodeURIComponent(SECRET));
        const blob = JSON.stringify(seen) + JSON.stringify(seenRefusals);
        const tokenEvent = seen.filter((e) => Array.isArray(e.queryKeys) && e.queryKeys.includes('token')).pop();
        const customEvent = seen.filter((e) => Array.isArray(e.queryKeys) && e.queryKeys.includes('totally_custom')).pop();
        report('U5 `server:request` carries the path and query KEY names, never a query value',
            !blob.includes(SECRET) && !blob.includes('PLANTED')
                && !!tokenEvent && tokenEvent.url === '/health'
                && !!customEvent && customEvent.url === '/health'
                && customEvent.queryKeys.join(',') === 'totally_custom',
            'token-event=' + JSON.stringify(tokenEvent) + ' custom-event=' + JSON.stringify(customEvent)
                + ' hostile=' + hostile.status + ' leaked=' + blob.includes(SECRET));

        // ---------------------------------------------------------------- U6 --
        const referer = await request(port, 'GET', '/health', {
            headers: { 'x-api-key': SECRET, Referer: 'https://evil.example/page?leaked=1' }
        });
        const refererEchoed = Object.keys(referer.headers).some((k) => String(referer.headers[k]).includes('evil.example'));
        report('U6 a Referer is not echoed and an authenticated answer carries no secret',
            referer.status === 200 && !refererEchoed && !bodyMentionsSecret(referer, SECRET),
            'status=' + referer.status + ' echoed=' + refererEchoed
                + ' headers=' + JSON.stringify(referer.headers).slice(0, 200));

        // ---------------------------------------------------------------- U7 --
        // Control: a benign query still routes, and its KEY name is reported.
        const benign = await request(port, 'GET', '/health?lite=1', { headers: { 'x-api-key': SECRET } });
        const benignEvent = seen.filter((e) => Array.isArray(e.queryKeys) && e.queryKeys.includes('lite')).pop();
        report('U7 control: a benign query routes normally and its key name is reported',
            benign.status === 200 && !!benignEvent && benignEvent.url === '/health',
            'status=' + benign.status + ' event=' + JSON.stringify(benignEvent));
    } finally {
        event.off('server:request', onRequest);
        event.off('server:auth-url-credential-refused', onRefusal);
        await server.stop();
    }

    console.log('\nResults: ' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('FATAL: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
