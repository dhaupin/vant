#!/usr/bin/env node
/**
 * Door honesty: an HTTP door may never answer 200 for a refusal it RAISES (#601).
 * A refusal a tool RETURNS keeps its 200 - that is a result, not a transport
 * failure, and round 114 decided it with its own pin
 * (tests/door-returned-status.test.js, docs/reference/errors.md).
 *
 * The MCP door's tool-execution catch was
 *
 *     } catch (e) { res.end(JSON.stringify({ error: e.message })); }
 *
 * i.e. **every** throw became HTTP 200 with the raw internal message in the
 * body. Measured on the live door before the fix:
 *
 *   compute_eval          -> 200  {"error":"EPERM: compute_eval requires sudo escalation"}
 *   vant_storage_read ../../etc/passwd
 *                         -> 200  {"error":"Security: Path blocked"}
 *   vant_brain_restore /nonexistent/dir/backup.tar
 *                         -> 200  {"error":"<the internal fs message, path included>"}
 *
 * A client that branches on status reads a sudo refusal and a path-traversal
 * block as SUCCESS; a genuine fault hands out an errno plus an absolute path.
 * The REST door had already learned this (crashtest #215, round 38); the MCP
 * door never did, and the two mappings had no reason to stay equal.
 *
 * Now both doors ask `errors.httpStatusFor(e)` - one table - and a 5xx answers
 * a generic body with a correlation id while the detail goes to the log.
 *
 *   H1  a sudo refusal is 403, not 200 (DISCRIMINATING)
 *   H2  a path-traversal block is 400 with its code (DISCRIMINATING)
 *   H3  a missing brain is 404, not 200 null (DISCRIMINATING)
 *   H4  a genuine fault is 500 with a GENERIC body (DISCRIMINATING)
 *   H5  a successful call is still 200 {result} (CONTROL)
 *   H6  the table itself: plain errors are 500, a bent body is 400 (unit)
 *
 * Run: node tests/door-error-honesty.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// A door test must not read or write the operator's brain.
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('door-error-suite');
// (vant#684) this suite drives non-core tools through the door on purpose.
process.env.VANT_TOOL_TIER = 'all';

const errors = require(path.join(ROOT, 'lib', 'error.js'));
const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function post(port, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const r = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(b); } catch (e) { json = null; }
                resolve({ status: res.statusCode, body: b, json });
            });
        });
        r.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, json: null }));
        r.write(data);
        r.end();
    });
}

(async () => {
    const srv = await mcp.start({ port: 0 });
    const port = (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);

    const sudo = await post(port, { tool: 'compute_eval', args: { language: 'python', code: 'print(1)' } });
    test('H1: a sudo refusal answers 403, not 200', () => {
        assert.notStrictEqual(sudo.status, 200, 'a refusal was answered as success: ' + sudo.body.slice(0, 160));
        assert.strictEqual(sudo.status, 403, 'expected 403, got ' + sudo.status + ': ' + sudo.body.slice(0, 160));
        assert.ok(sudo.json && sudo.json.code, 'the refusal carries no code: ' + sudo.body.slice(0, 160));
        assert.ok(sudo.json && sudo.json.requestId, 'the refusal carries no correlation id');
    });

    const trav = await post(port, { tool: 'vant_storage_read', args: { path: '../../etc/passwd' } });
    test('H2: a path-traversal block answers 400 with its code', () => {
        assert.strictEqual(trav.status, 400, 'expected 400, got ' + trav.status + ': ' + trav.body.slice(0, 160));
        assert.strictEqual(trav.json && trav.json.code, 'VAF_PATH_BLOCKED', 'wrong code: ' + trav.body.slice(0, 160));
    });

    const missing = await post(port, { tool: 'brain_load', args: { brains: 'no-such-brain-at-all' } });
    test('H3: a missing brain answers 404, not 200 null', () => {
        assert.strictEqual(missing.status, 404, 'expected 404, got ' + missing.status + ': ' + missing.body.slice(0, 160));
        assert.strictEqual(missing.json && missing.json.code, 'NOT_FOUND', 'wrong code: ' + missing.body.slice(0, 160));
    });

    // (round 109) A MISSING image is a typed miss now (404, catalogue text);
    // the fault specimen is a file that EXISTS and is not an image, so this
    // pin still grades the 5xx surface and not a caller's wrong path.
    const badImage = path.join(os.tmpdir(), 'r109-bad-image-h4-' + process.pid + '.tar');
    fs.writeFileSync(badImage, 'not an image');
    const fault = await post(port, { tool: 'vant_brain_restore', args: { path: badImage } });
    test('H4: a genuine fault answers 500 with a generic body', () => {
        assert.strictEqual(fault.status, 500, 'expected 500, got ' + fault.status + ': ' + fault.body.slice(0, 160));
        assert.strictEqual(fault.json && fault.json.error, 'Internal error', 'the fault body is not generic: ' + fault.body.slice(0, 200));
        assert.ok(fault.json && fault.json.requestId, 'the fault carries no correlation id');
        assert.ok(!/ENOENT|no such file|\/nonexistent|\/workspace/.test(fault.body),
            'the fault body quotes internals: ' + fault.body.slice(0, 200));
        try { fs.rmSync(badImage, { force: true }); } catch (e) { /* best-effort */ }
    });

    const ok = await post(port, { tool: 'brain_list', args: {} });
    test('H5: a successful call is still 200 {result}', () => {
        assert.strictEqual(ok.status, 200, 'a healthy call answered ' + ok.status + ': ' + ok.body.slice(0, 160));
        assert.ok(ok.json && 'result' in ok.json, 'the success body lost its result shape: ' + ok.body.slice(0, 160));
    });

    test('H6: the one table maps the classes (unit)', () => {
        const plain = new Error('ENOENT: no such file or directory, open \'/workspace/secret\'');
        assert.strictEqual(errors.httpStatusFor(plain), 500, 'a plain fault must be 500');
        assert.strictEqual(errors.httpStatusFor(new SyntaxError('bent body')), 400, 'a bent body must be 400');
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('no', { code: errors.CODES.NOT_FOUND })), 404);
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('no', { code: errors.CODES.AUTH_DENIED })), 401);
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('no', { code: errors.CODES.CAPABILITY_DENIED })), 403);
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('slow down', { code: errors.CODES.RATE_LIMIT_EXCEEDED })), 429);
    });

    try { if (srv && srv.server) srv.server.close(); } catch (e) { /* already closed */ }
    if (srv && typeof srv.stop === 'function') { try { await srv.stop(); } catch (e) { /* already stopped */ } }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
