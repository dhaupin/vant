#!/usr/bin/env node
/**
 * Door error bodies are catalogue sentences, not internal text (vant#686).
 *
 * THE DEFECT, measured on this tree before the fix (MCP door, /mcp/exec):
 *
 *   compute_eval                 403  {"error":"EPERM: compute_eval requires sudo escalation",...}
 *   vant_storage_read ../../etc  400  {"error":"Security: Path blocked",...}
 *   brain_load no-such-brain     404  {"error":"brain not found: no-such-brain-at-all",...}
 *
 * A 5xx was already generic; a 4xx echoed the raw message. Error text is free
 * reconnaissance: a path reveals the layout, a module name the architecture,
 * and an echoed input confirms what the caller sent. It is also the text most
 * likely to be pasted into a public bug report.
 *
 * THE FIX. `lib/error.js` owns ONE catalogue (`DOOR_MESSAGES` + a total status
 * fallback) and ONE body builder (`doorErrorBody`). Both HTTP doors call it:
 * the body is `{ code, message, correlationId }` (plus the historical `error`
 * and `requestId` aliases with the same values), a 4xx keeps its typed code, a
 * 5xx is `Internal error` with no code, and the raw detail stays in the log
 * keyed by the same correlation id.
 *
 * THE PINS
 *   E1  the catalogue is TOTAL: every CODES value answers a sentence, and no
 *       sentence carries `/`, `\`, `at `, a newline or a stack frame.
 *   E2  no stale catalogue key (every key is a real code).
 *   E3  the body shape and the status/code rules (4xx keeps its code, 5xx does
 *       not, `error === message`, `requestId === correlationId`).
 *   E4  a hostile corpus is never echoed: absolute paths, errno text, a stack
 *       frame and the caller's own input all disappear from the wire body.
 *   E5  the LIVE MCP door: three refusals + one missing record + one fault
 *       answer catalogue text, the right status, a code on 4xx and the
 *       correlation id. (Round 109: a restore of a MISSING image is that
 *       missing record, 404; the fault specimen is a file that exists and is
 *       not an image.)
 *   E6  the LIVE REST door: a 4xx that carried a path is catalogue text, and
 *       the raw detail reaches the `server:error` event with the same id.
 *
 * E1 is the census the issue asks for. E5/E6 are the behavioural half: the
 * bodies are read off real sockets, not off the builder.
 *
 * Run: node tests/error-surface.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('door-error-surface');
// (vant#684) this suite grades the whole door surface; the default door is core.
process.env.VANT_TOOL_TIER = 'all';

const errors = require(path.join(ROOT, 'lib', 'error.js'));
const { CODES } = errors;

let passed = 0, failed = 0;
const failures = [];
function pin(name, fn) {
    try {
        const out = fn();
        if (out && typeof out.then === 'function') return out.then(
            () => { passed++; console.log('  \u2713 ' + name); },
            (e) => fail(name, e));
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) { fail(name, e); }
}
function fail(name, e) {
    failed++;
    failures.push(name + ': ' + (e && e.message ? e.message : e));
    console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
}

// A wire body may not carry these, in any field: a path, a stack frame, a
// newline (a second line in a log), or the raw errno class.
const FORBIDDEN = ['/', '\\', 'at ', '\n', 'ENOENT', 'errno', 'node_modules'];
function assertClean(body, label) {
    const text = JSON.stringify(body);
    for (const bad of FORBIDDEN) {
        assert.ok(!text.includes(bad), label + ' body carries ' + JSON.stringify(bad) + ': ' + text.slice(0, 240));
    }
}

function vantError(code, message) {
    return new errors.VantError(message || 'internal detail /workspace/secret/config.json', { code, retryable: false });
}

function post(port, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec', timeout: 8000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(b); } catch (e) { json = null; }
                resolve({ status: res.statusCode, body: b, json });
            });
        });
        req.on('timeout', () => { req.destroy(new Error('door timeout')); });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, json: null }));
        req.write(data);
        req.end();
    });
}

console.log('\n\ud83d\udd12 DOOR ERROR BODIES (#686)\n');

// ---------------------------------------------------------------- E1 ---
pin('E1 the catalogue is TOTAL over CODES and every sentence is wire-safe', () => {
    const values = Object.values(CODES);
    assert.ok(values.length > 100, 'CODES shrunk unexpectedly: ' + values.length);
    for (const code of values) {
        const status = errors.httpStatusFor(vantError(code));
        const message = errors.doorMessageFor(code, status);
        assert.ok(typeof message === 'string' && message.trim().length >= 8, code + ' has no sentence: ' + JSON.stringify(message));
        assert.ok(message.length <= 160, code + ' sentence is too long: ' + message.length);
        assertClean({ message }, code);
    }
    console.log('    (' + values.length + ' codes, ' + Object.keys(errors.DOOR_MESSAGES).length + ' explicit sentences)');
});

// ---------------------------------------------------------------- E2 ---
pin('E2 no stale catalogue key and no undefined key', () => {
    const known = new Set(Object.values(CODES));
    for (const key of Object.keys(errors.DOOR_MESSAGES)) {
        assert.ok(known.has(key), 'catalogue names a code CODES does not define: ' + key);
    }
});

// ---------------------------------------------------------------- E3 ---
pin('E3 body shape: 4xx keeps its code, 5xx does not, aliases agree', () => {
    const cases = [
        [vantError(CODES.SECURITY_PATH_TRAVERSAL), 400, CODES.SECURITY_PATH_TRAVERSAL],
        [vantError(CODES.AUTH_DENIED), 401, CODES.AUTH_DENIED],
        [vantError(CODES.SANDBOX_EXEC_DENIED), 403, CODES.SANDBOX_EXEC_DENIED],
        [vantError(CODES.NOT_FOUND), 404, CODES.NOT_FOUND],
        [vantError(CODES.RATE_LIMIT_EXCEEDED), 429, CODES.RATE_LIMIT_EXCEEDED],
        [new SyntaxError('bent body at offset 3'), 400, null],
        [new Error('ENOENT: /workspace/x'), 500, null]
    ];
    for (const [err, wantStatus, wantCode] of cases) {
        const built = errors.doorErrorBody(err, { requestId: 'r-' + wantStatus });
        assert.strictEqual(built.status, errors.httpStatusFor(err), 'status drifted from the one table');
        assert.strictEqual(built.status, wantStatus, 'wrong status for ' + (err.code || err.name));
        assert.strictEqual(built.body.error, built.body.message, 'the historical alias is not the same sentence');
        assert.strictEqual(built.body.requestId, built.body.correlationId, 'requestId and correlationId disagree');
        if (wantCode) assert.strictEqual(built.body.code, wantCode, 'a 4xx dropped its code');
        else assert.strictEqual(built.body.code, undefined, 'a code leaked onto a body that must not carry one');
        assertClean(built.body, String(err.code || err.name));
    }
});

// ---------------------------------------------------------------- E4 ---
pin('E4 a hostile corpus is never echoed on the wire', () => {
    const secrets = [
        '/workspace/chats/secret/models/private/vant/identity.md',
        '/etc/passwd',
        '../../etc/shadow',
        'ENOENT: no such file or directory, open /root/.ssh/id_rsa',
        'at Object.restoreFromImage (lib/transform.js:4541:19)',
        'no-such-brain-at-all',
        '<script>alert(1)</script>'
    ];
    for (const raw of secrets) {
        const err = new errors.VantError(raw, { code: CODES.VAF_INPUT_INVALID, retryable: false });
        const built = errors.doorErrorBody(err, { requestId: 'corpus' });
        assertClean(built.body, 'corpus');
        assert.ok(!JSON.stringify(built.body).includes(raw.slice(0, 20)), 'the body echoed the raw text: ' + built.body.message);
        assert.strictEqual(built.body.code, CODES.VAF_INPUT_INVALID);
    }
});

(async () => {
    // ------------------------------------------------------------ E5 ---
    const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
    const srv = await mcp.start({ port: 0 });
    const port = (srv && srv.port) || (srv && srv.server && srv.server.address().port);

    const live = [
        ['sudo refusal', { tool: 'compute_eval', args: { language: 'python', code: 'print(1)' } }, 403, CODES.SANDBOX_EXEC_DENIED],
        ['path traversal', { tool: 'vant_storage_read', args: { path: '../../etc/passwd' } }, 400, CODES.VAF_PATH_BLOCKED],
        ['missing record', { tool: 'brain_load', args: { brains: 'no-such-brain-at-all' } }, 404, CODES.NOT_FOUND]
    ];
    for (const [label, body, wantStatus, wantCode] of live) {
        const out = await post(port, body);
        pin('E5 MCP door: ' + label + ' answers ' + wantStatus + ' with catalogue text', () => {
            assert.strictEqual(out.status, wantStatus, label + ' status ' + out.status + ': ' + out.body.slice(0, 200));
            assert.ok(out.json, label + ' body is not JSON: ' + out.body.slice(0, 200));
            assert.strictEqual(out.json.message, out.json.error, label + ' aliases disagree');
            assert.strictEqual(out.json.code, wantCode, label + ' lost its typed code');
            assert.ok(/^[0-9a-f-]{8,}$/.test(String(out.json.correlationId)), label + ' carries no correlation id');
            assert.strictEqual(out.json.correlationId, out.json.requestId, label + ' ids disagree');
            assertClean(out.json, label);
        });
    }

    // (round 109) A MISSING image is now a typed miss (404, catalogue text):
    // the caller named a record this pod does not hold. The FAULT specimen is
    // a file that EXISTS and is not an image - the pod's own data is what is
    // wrong, and that is the case this pin exists to grade.
    const badImage = path.join(os.tmpdir(), 'r109-bad-image-' + process.pid + '.tar');
    fs.writeFileSync(badImage, 'not an image');
    const fault = await post(port, { tool: 'vant_brain_restore', args: { path: badImage } });
    const gone = await post(port, { tool: 'vant_brain_restore', args: { path: '/nonexistent/dir/backup.tar' } });

    pin('E5 MCP door: a missing image answers 404 with catalogue text', () => {
        assert.strictEqual(gone.status, 404, 'missing image status ' + gone.status + ': ' + gone.body.slice(0, 200));
        assert.strictEqual(gone.json && gone.json.message, 'The requested record was not found. Check the name and try again.', 'missing image body: ' + gone.body.slice(0, 200));
        assert.strictEqual(gone.json && gone.json.code, CODES.STORAGE_NOT_FOUND, 'missing image lost its code');
        assertClean(gone.json, 'missing image');
    });

    pin('E5 MCP door: a genuine fault is 500, generic, with an id', () => {
        assert.strictEqual(fault.status, 500, 'fault status ' + fault.status + ': ' + fault.body.slice(0, 200));
        assert.strictEqual(fault.json && fault.json.message, 'Internal error', 'fault body is not generic');
        assert.ok(fault.json && fault.json.correlationId, 'fault carries no correlation id');
        assertClean(fault.json, 'fault');
        try { fs.rmSync(badImage, { force: true }); } catch (e) { /* best-effort */ }
    });

    // ------------------------------------------------------------ E6 ---
    const { Server } = require(path.join(ROOT, 'lib', 'server.js'));
    const event = require(path.join(ROOT, 'lib', 'event.js'));
    const s = new Server({ port: 0, host: '127.0.0.1' });
    s.route('/leak-400', async () => {
        const err = new errors.VantError('denied: /workspace/secret/config.json', { code: CODES.VAF_INPUT_INVALID, retryable: false });
        err.statusCode = 400;
        throw err;
    }, 'POST');
    s.route('/boom', async () => { throw new Error('ENOENT: no such file, open /workspace/secret/config.json'); }, 'POST');
    await s.listen(0, '127.0.0.1');
    const restBase = 'http://127.0.0.1:' + s._server.address().port;
    const captured = [];
    const tap = (d) => captured.push(d);
    event.on('server:error', tap);
    try {
        const r400 = await fetch(restBase + '/leak-400', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
        const b400 = await r400.json();
        pin('E6 REST door: a 4xx that carried a path answers catalogue text and keeps its code', () => {
            assert.strictEqual(r400.status, 400, 'status ' + r400.status);
            assert.strictEqual(b400.code, CODES.VAF_INPUT_INVALID, 'the 4xx lost its code');
            assert.ok(!/workspace|secret|config\.json/.test(JSON.stringify(b400)), 'the 4xx echoed the path: ' + JSON.stringify(b400));
            assertClean(b400, 'rest-400');
            const logged = captured.find((e) => e && e.requestId === b400.correlationId);
            assert.ok(logged, 'no server:error event carried the correlation id');
            assert.ok(/workspace/.test(String(logged.error)), 'the raw detail did not reach the log');
        });

        const r500 = await fetch(restBase + '/boom', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
        const b500 = await r500.json();
        pin('E6 REST door: a 5xx stays generic with no code', () => {
            assert.strictEqual(r500.status, 500);
            assert.strictEqual(b500.message, 'Internal error');
            assert.strictEqual(b500.code, undefined, 'the fault body leaked a code');
            assertClean(b500, 'rest-500');
            const logged = captured.find((e) => e && e.requestId === b500.correlationId && e.fault === true);
            assert.ok(logged && /workspace/.test(String(logged.error)), 'the fault detail did not reach the log');
        });
    } finally {
        event.off('server:error', tap);
        try { await s.stop(); } catch (e) { /* already down */ }
    }

    // ------------------------------------------------------------ E7 ---
    pin('E7 the status table is unchanged (spot checks)', () => {
        assert.strictEqual(errors.httpStatusFor(vantError(CODES.AUTH_DENIED)), 401);
        assert.strictEqual(errors.httpStatusFor(vantError(CODES.CAPABILITY_DENIED)), 403);
        assert.strictEqual(errors.httpStatusFor(vantError(CODES.NOT_FOUND)), 404);
        assert.strictEqual(errors.httpStatusFor(vantError(CODES.SECURITY_PATH_TRAVERSAL)), 400);
        assert.strictEqual(errors.httpStatusFor(new SyntaxError('x')), 400);
        assert.strictEqual(errors.httpStatusFor(new Error('x')), 500);
    });

    console.log('\n=== error-surface: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failures.length) for (const f of failures) console.log('  FAILED: ' + f);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE FAIL: ' + (e && e.stack || e));
    process.exit(1);
});
