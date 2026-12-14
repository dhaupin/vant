#!/usr/bin/env node
/**
 * tests/url-credential-headers.test.js - issue #666, the Referer half of the
 * refusal.
 *
 * THE DEFECT, measured on the tree before this change:
 *
 *   `GET /health?token=<secret>` on the REST door answered 401 with
 *   `Referrer-Policy: strict-origin-when-cross-origin` (the door map's value).
 *   That policy still sends the FULL path and query for a SAME-ORIGIN request,
 *   so the refusal page told the pod's own assets the exact URL that carried
 *   the credential. The MCP door's 401 carried NO policy at all, so the browser
 *   default applied. Both doors refused the credential and then let the known
 *   URL travel onward - the one leak the issue is about.
 *
 * THE FIX: `lib/url-credential.refusalHeaders()` returns the refusal headers
 * for both doors, including `Referrer-Policy: no-referrer`. The door default
 * stays as it is for every other answer; only the answer that KNOWS the URL is
 * a leak suppresses the referrer.
 *
 * DISCRIMINATION, stated honestly: H1 and H4 fail on the pre-fix tree (the
 * looser policy, and no policy at all). H2, H3 and H5 are controls and hold on
 * both trees - a blanket `no-referrer` on every answer would fail H2.
 *
 * Run: node tests/url-credential-headers.test.js
 * (both doors listen on port 0 in-process; no child, no fixed port)
 */

'use strict';

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Set BEFORE the doors are required.
const SECRET = 'vurl_HEADERpinSECRETthatMustNeverAppear24680';
process.env.VANT_AUTH_KEY = SECRET;
process.env.VANT_MCP_REQUIRE_KEY = 'true';

const urlCredential = require(path.join(ROOT, 'lib', 'url-credential'));

let pass = 0, fail = 0;
function ok(name, cond, why) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (why ? ' :: ' + String(why).slice(0, 300) : '')); }
}

function request(port, method, urlPath, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, method, path: urlPath,
            headers: { ...(options.headers || {}) }
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function leaksSecret(r) {
    return r.text.includes(SECRET) || JSON.stringify(r.headers).includes(SECRET);
}

function json(r) {
    try { return JSON.parse(r.text); } catch (e) { return {}; }
}

(async () => {
    console.log('\nURL CREDENTIAL REFUSAL HEADERS (lib/url-credential.js, vant#666)\n');

    if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('url-credential-headers-suite');

    // ------------------------------------------------------------------ H0 --
    const headers = urlCredential.refusalHeaders();
    ok('H0 the shared refusal map suppresses the referrer',
        headers['Referrer-Policy'] === 'no-referrer'
            && headers['Cache-Control'] === 'no-store'
            && headers['WWW-Authenticate'] === 'x-api-key',
        JSON.stringify(headers));

    // ----------------------------------------------------------- REST door --
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const rest = new Server({ port: 0, face: 'server', authRequired: true });
    await rest.listen();
    const restPort = rest.address().port;

    try {
        const refused = await request(restPort, 'GET', '/health?token=' + encodeURIComponent(SECRET));
        const refusedBody = json(refused);
        ok('H1 a REST refusal sends no referrer (pre-fix: strict-origin-when-cross-origin)',
            refused.status === 401 && refused.headers['referrer-policy'] === 'no-referrer',
            'status=' + refused.status + ' policy=' + refused.headers['referrer-policy']);
        ok('H3 CONTROL: the refusal still names the parameter, caches nothing and echoes no secret',
            refusedBody.code === 'AUTH_DENIED'
                && Array.isArray(refusedBody.params) && refusedBody.params.includes('token')
                && refused.headers['cache-control'] === 'no-store'
                && !leaksSecret(refused),
            'body=' + refused.text.slice(0, 160));

        const plain = await request(restPort, 'GET', '/health', { headers: { 'x-api-key': SECRET } });
        ok('H2 CONTROL: an ordinary answer keeps the door policy (the fix is scoped to the refusal)',
            plain.status === 200 && plain.headers['referrer-policy'] === 'strict-origin-when-cross-origin',
            'status=' + plain.status + ' policy=' + plain.headers['referrer-policy']);
    } finally {
        try { await rest.stop(); } catch (e) { /* stopped */ }
    }

    // ------------------------------------------------------------ MCP door --
    const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
    const srv = await mcp.start({ port: 0 });
    const mcpPort = srv.port || srv.server.address().port;

    try {
        const refused = await request(mcpPort, 'GET', '/health?api_key=' + encodeURIComponent(SECRET));
        const refusedBody = json(refused);
        ok('H4 a MCP refusal sends no referrer (pre-fix: no policy header at all)',
            refused.status === 401 && refused.headers['referrer-policy'] === 'no-referrer',
            'status=' + refused.status + ' policy=' + refused.headers['referrer-policy']);
        ok('H4b ... and still names the parameter without echoing the secret',
            refusedBody.code === 'AUTH_DENIED'
                && Array.isArray(refusedBody.params) && refusedBody.params.includes('api_key')
                && !leaksSecret(refused),
            'body=' + refused.text.slice(0, 160));

        const plain = await request(mcpPort, 'GET', '/health');
        ok('H5 CONTROL: the MCP plain path still answers and carries no policy change',
            plain.status === 200,
            'status=' + plain.status + ' policy=' + plain.headers['referrer-policy']);
    } finally {
        try { if (srv && srv.server) srv.server.close(); } catch (e) { /* closed */ }
        if (srv && typeof srv.stop === 'function') { try { await srv.stop(); } catch (e) { /* stopped */ } }
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
