#!/usr/bin/env node
/**
 * tests/url-token-refusal.test.js - issue #666, the MCP door's half.
 *
 * The REST door refuses a credential-shaped query parameter with 401
 * AUTH_DENIED (`tests/token-url-leak.test.js`, U1-U7). The MCP door parsed its
 * own request and was not covered: it never READ a query key, so nothing worked
 * through it, but it also never refused one. A caller that appended `?token=`
 * got the honest 404 - after the secret had already travelled in the URL, in
 * `Referer`, in every proxy log on the path, and in the browser history.
 *
 * Both doors now ask one module (`lib/url-credential.js`) for the vocabulary,
 * the message and the log rule. These pins grade the MCP door live, on port 0:
 *
 *   V1  POST /mcp/exec with `?token=` is REFUSED 401 AUTH_DENIED, names the
 *       parameter, and echoes no value (DISCRIMINATING: 404 pre-fix)
 *   V2  GET /health with `?api_key=` is refused the same way - the vocabulary,
 *       not one parameter name (DISCRIMINATING: 404 pre-fix)
 *   V3  CONTROL: the plain path still answers and the header key still
 *       authenticates under `mcp.requireKey` (holds on both trees)
 *
 * Run: node tests/url-token-refusal.test.js
 * (in-process listener on port 0; no child process, no fixed port)
 */

'use strict';

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Set BEFORE lib/config is required, so the auth resolver sees them first.
const SECRET = 'vurl_MCPdoorsecretVALUEthatMustNeverAppear987654';
process.env.VANT_AUTH_KEY = SECRET;
process.env.VANT_MCP_REQUIRE_KEY = 'true';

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

function json(r) {
    try { return JSON.parse(r.text); } catch (e) { return {}; }
}

function leaksSecret(r) {
    return r.text.includes(SECRET) || JSON.stringify(r.headers).includes(SECRET)
        || r.text.includes('PLANTED') || r.text.includes('MustNeverAppear');
}

(async () => {
    console.log('\nURL CREDENTIAL REFUSAL (lib/mcp.js, vant#666)\n');

    // A door test must not read or write the operator's brain.
    if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('url-token-refusal-suite');

    const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
    const srv = await mcp.start({ port: 0 });
    const port = srv.port || srv.server.address().port;

    try {
        // ---------------------------------------------------------------- V1 --
        const exec = await request(port, 'POST', '/mcp/exec?token=' + encodeURIComponent(SECRET), {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tool: 'brain_list', args: {} })
        });
        const execBody = json(exec);
        report('V1 POST /mcp/exec with ?token= is refused 401 AUTH_DENIED and echoed nowhere',
            exec.status === 401 && execBody.code === 'AUTH_DENIED'
                && Array.isArray(execBody.params) && execBody.params.includes('token')
                && !leaksSecret(exec),
            'status=' + exec.status + ' body=' + exec.text.slice(0, 200));

        // ---------------------------------------------------------------- V2 --
        const health = await request(port, 'GET', '/health?api_key=' + encodeURIComponent(SECRET));
        const healthBody = json(health);
        report('V2 GET /health with ?api_key= is refused the same way (the vocabulary, not one name)',
            health.status === 401 && healthBody.code === 'AUTH_DENIED'
                && Array.isArray(healthBody.params) && healthBody.params.includes('api_key')
                && !leaksSecret(health),
            'status=' + health.status + ' body=' + health.text.slice(0, 200));

        // ---------------------------------------------------------------- V3 --
        // CONTROL: the refusal did not become a wall on the working paths.
        const plain = await request(port, 'GET', '/health');
        const keyed = await request(port, 'POST', '/mcp/exec', {
            headers: { 'Content-Type': 'application/json', 'x-api-key': SECRET },
            body: JSON.stringify({ tool: 'brain_list', args: {} })
        });
        report('V3 CONTROL: the plain path answers and the header key still authenticates',
            plain.status === 200 && keyed.status === 200 && 'result' in json(keyed),
            'plain=' + plain.status + ' keyed=' + keyed.status + ' body=' + keyed.text.slice(0, 160));
    } finally {
        try { if (srv && srv.server) srv.server.close(); } catch (e) { /* closed */ }
        if (srv && typeof srv.stop === 'function') { try { await srv.stop(); } catch (e) { /* stopped */ } }
    }

    console.log('\nResults: ' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('FATAL: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
