#!/usr/bin/env node
/**
 * The three surfaces `vant doctor` reported as uncapped are capped, and the
 * refusal is what a caller actually meets (T1270-VANT-M4Q2Z).
 *
 * `lib/limits.js` listed `rest.headers`, `rest.response` and `stream.queue` in
 * `UNCAPPED` with a reason each: the REST door left its header block to Node's
 * process flag, wrote its answer with no size cap, and the stream queue had no
 * depth cap at all (rate limiting bounds enqueue RATE, not the queued total).
 * The reason was honest and the surface was still unbounded, which is the state
 * `vant doctor` reported as a warning.
 *
 * Each surface now has a policy row and a refusal:
 *
 *   H1/H2  `rest.headers`  - over the cap answers 431 with the surface and the
 *                            measured size; under the cap still answers 200.
 *                            Run in a CHILD with `--max-http-header-size=65536`,
 *                            because the point is that the bound is VANT's and
 *                            not the runtime's: pre-fix, a 20 KiB header block
 *                            sailed through at 200 under that flag.
 *   R1/R2  `rest.response` - a handler answer over the cap answers 413 with
 *                            `LIMIT_EXCEEDED` and the surface name, and the
 *                            oversize body is never written; an answer under the
 *                            cap still lands. Both writer paths are graded: the
 *                            door's own `result` serialization and the mounted
 *                            route wrapper's `.json()`.
 *   Q1/Q2  `stream.queue`  - an enqueue past the depth cap returns a typed
 *                            refusal and adds no row; one under the cap lands.
 *   P1     the policy rows themselves (units, caps, and `UNCAPPED` empty).
 *
 * Discrimination: H1, R1a, R1b and Q1 fail against the pre-fix tree (the header
 * block answers 200, the oversize answer is written whole, the queue grows).
 * H2/R2/Q2 are the controls that hold on both trees - a cap that also refused a
 * legal payload would pass the finding pins and break every real caller.
 */

'use strict';

const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const limits = require(path.join(ROOT, 'lib', 'limits'));

let passed = 0;
let failed = 0;
const queue = [];

// The house runner law: an async pin body must be AWAITED, or a rejection is
// reported as a pass. Bodies are queued and drained in declaration order so a
// shared server or queue cannot interleave with a neighbouring pin.
function pin(name, fn) {
    queue.push({ name, fn });
}

function ok(cond, message) {
    if (!cond) throw new Error(message);
    return true;
}

function httpGet(port, requestPath, headers) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, path: requestPath, method: 'GET', headers: headers || {} },
            (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { body += c; });
                res.on('end', () => resolve({ status: res.statusCode, body }));
            }
        );
        req.on('error', reject);
        req.setTimeout(20000, () => { req.destroy(new Error('client timeout')); });
        req.end();
    });
}

async function withServer(fn) {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const server = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, authRequired: false });
    await server.listen();
    const port = server._server.address().port;
    try {
        return await fn(server, port);
    } finally {
        await server.stop();
    }
}

// ---- the policy rows ------------------------------------------------------
pin('P1: the three former-uncapped surfaces are capped rows with real units', () => {
    const want = {
        'rest.headers': { unit: 'bytes', min: 1024 },
        'rest.response': { unit: 'chars', min: 1024 },
        'stream.queue': { unit: 'items', min: 1 }
    };
    for (const [surface, expect] of Object.entries(want)) {
        const row = limits.capOf(surface);
        ok(row, surface + ' is still not a capped surface');
        ok(row.unit === expect.unit, surface + ' unit is ' + row.unit + ', expected ' + expect.unit);
        ok(Number.isInteger(row.bytes) && row.bytes >= expect.min,
            surface + ' cap ' + row.bytes + ' is not a usable ceiling');
        ok(String(row.source).includes('lib/'), surface + ' does not name the module that owns the number');
        ok(limits.uncappedReason(surface) === null, surface + ' is still listed as uncapped');
    }
    ok(Object.keys(limits.UNCAPPED).length === 0, 'UNCAPPED grew a surface again: ' + Object.keys(limits.UNCAPPED).join(', '));
    return true;
});

pin('P2: a refusal names the surface, the measurement and the cap', () => {
    const cap = limits.capOf('rest.response').bytes;
    let err = null;
    try { limits.enforce('rest.response', cap + 1, { requestId: 'r-p2' }); } catch (e) { err = e; }
    ok(err, 'an oversize response body was accepted by the policy');
    ok(err.code === limits.CODES.EXCEEDED, 'code is ' + err.code);
    ok(err.details.surface === 'rest.response', 'the refusal does not name the surface');
    ok(err.details.cap === cap && err.details.measured === cap + 1, 'the refusal does not carry measured/cap');
    ok(err.details.requestId === 'r-p2', 'caller details were dropped');
    return true;
});

// ---- rest.headers ---------------------------------------------------------
const HEADER_CHILD = `
'use strict';
const http = require('http');
const { Server } = require(${JSON.stringify(path.join(ROOT, 'lib', 'server'))});
function get(port, headers) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', headers }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.setTimeout(20000, () => req.destroy(new Error('client timeout')));
        req.end();
    });
}
(async () => {
    const s = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, authRequired: false });
    await s.listen();
    const port = s._server.address().port;
    const big = await get(port, { 'X-Big': 'x'.repeat(20 * 1024) });
    const small = await get(port, { 'X-Small': 'x'.repeat(4 * 1024) });
    console.log('RESULT ' + JSON.stringify({ big, small }));
    await s.stop();
    process.exit(0);
})().catch((e) => { console.log('CHILD_ERROR ' + (e && e.message)); process.exit(3); });
`;

let _headerRun = null;
function headerVerdict() {
    if (_headerRun) return _headerRun;
    // The runtime's own header limit is raised on purpose: with Node's default
    // (16 KiB) the runtime would refuse first and the pin would grade Node, not
    // vant. Under `--max-http-header-size=65536` the only bound left is the
    // policy's, which is exactly the posture this cap exists for.
    const r = spawnSync(process.execPath, ['--max-http-header-size=65536', '-e', HEADER_CHILD], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000
    });
    ok(r.error === undefined, 'the header child did not run: ' + (r.error && r.error.message));
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    ok(line, 'the header child printed no verdict (stdout: ' + String(r.stdout).slice(0, 400)
        + ' stderr: ' + String(r.stderr).slice(0, 400) + ')');
    _headerRun = JSON.parse(line.slice('RESULT '.length));
    return _headerRun;
}

pin('H1: a header block over the cap answers 431 with the surface and the measured size', () => {
    const out = headerVerdict();
    ok(out.big.status === 431, 'a 20 KiB header block answered ' + out.big.status + ' (expected 431)');
    let refusal = null;
    try { refusal = JSON.parse(out.big.body); } catch (e) { refusal = null; }
    ok(refusal, 'the 431 body is not JSON: ' + String(out.big.body).slice(0, 200));
    ok(refusal.code === 'E_REST_HEADERS_TOO_LARGE', 'the 431 body code is ' + refusal.code);
    ok(refusal.surface === 'rest.headers', 'the 431 body does not name the surface');
    ok(refusal.cap === limits.capOf('rest.headers').bytes, 'the 431 body does not name the policy cap');
    ok(refusal.measured > refusal.cap, 'the 431 body does not report the measured size');
    return true;
});

pin('H2: a header block under the cap still answers 200 (control)', () => {
    const out = headerVerdict();
    ok(out.small.status === 200, 'a 4 KiB header block answered ' + out.small.status + ' (expected 200)');
    return true;
});

pin('H3: the refusal is total - a request object with no resume/rawHeaders still gets its 431', async () => {
    // The in-process door shims (crashtest's `rest-request` arm, adapters) hand
    // the chain a plain object. An unguarded `req.resume()` on the refusal path
    // turned a correct 431 into a raw TypeError, the chain answered nothing, and
    // the caller read a 500 - found by `vant-rest/urlencoded-depth-floor` firing
    // a 60 KiB query at this door from the outside.
    const events = require('events');
    const { Server } = require(path.join(ROOT, 'lib', 'server.js'));
    const chain = new Server({ port: 0, host: '127.0.0.1' });
    const req = new events.EventEmitter();
    req.method = 'GET';
    req.url = '/?q=' + 'x'.repeat(limits.capOf('rest.headers').bytes + 1024);
    req.headers = { host: '127.0.0.1' };
    req.ip = '203.0.113.77';
    // deliberately NO req.rawHeaders, NO req.resume, NO req.setTimeout
    let status = null;
    let body = '';
    let settle;
    const settled = new Promise((r) => { settle = r; });
    const res = {
        setHeader: () => {},
        writeHead: (st) => { status = st; },
        end: (d) => { body = String(d || ''); settle(); }
    };
    chain._handleRequest(req, res).catch(() => {});
    req.emit('end');
    await Promise.race([settled, new Promise((r) => setTimeout(r, 5000))]);
    ok(status === 431, 'a plain request object answered ' + status + ' (expected 431, never a throw)');
    ok(JSON.parse(body).surface === 'rest.headers', 'the refusal does not name the surface');
    return true;
});

// ---- rest.response --------------------------------------------------------
// (round-295 law) resolved lazily: a module-level read of a policy row that does
// not exist yet crashes at require time on the pre-fix tree, and then every pin
// reports as a crash instead of grading its own behaviour.
function bigChars() {
    const row = limits.capOf('rest.response');
    return (row ? row.bytes : 1024 * 1024) + 4096;
}

pin('R1a: an answer over the cap answers 413 with LIMIT_EXCEEDED and writes no body', () => withServer(async (server, port) => {
    server.route('/big', () => ({ blob: 'x'.repeat(bigChars()) }), 'get');
    const res = await httpGet(port, '/big');
    ok(res.status === 413, 'an oversize answer answered ' + res.status + ' (expected 413)');
    let body = null;
    try { body = JSON.parse(res.body); } catch (e) { body = null; }
    ok(body, 'the 413 body is not JSON: ' + res.body.slice(0, 200));
    ok(body.code === limits.CODES.EXCEEDED, 'the 413 body code is ' + body.code);
    ok(!res.body.includes('xxxx'), 'the oversize payload was written to the socket anyway');
    return true;
}));

pin('R1b: the mounted-route writer (.json) is capped the same way', () => withServer(async (server, port) => {
    server.route('/big-json', (req, res) => { res.json({ blob: 'y'.repeat(bigChars()) }); }, 'get');
    const res = await httpGet(port, '/big-json');
    ok(res.status === 413, 'an oversize .json() answer answered ' + res.status + ' (expected 413)');
    ok(!res.body.includes('yyyy'), 'the oversize payload was written to the socket anyway');
    return true;
}));

pin('R2: an answer under the cap still lands (control)', () => withServer(async (server, port) => {
    const size = 100 * 1024; // 100 KiB, well under the 1 MiB cap and far over any tiny default
    server.route('/ok', () => ({ blob: 'z'.repeat(size) }), 'get');
    const res = await httpGet(port, '/ok');
    ok(res.status === 200, 'a 100 KiB answer answered ' + res.status + ' (expected 200)');
    const parsed = JSON.parse(res.body);
    ok(parsed.blob.length === size, 'the answer was truncated: ' + parsed.blob.length + ' of ' + size);
    return true;
}));

// ---- stream.queue ---------------------------------------------------------
const SCRATCH = 'cap-closure-' + process.pid;
require(path.join(ROOT, 'tests', 'scratch-brain')).scratchBrain(SCRATCH);

pin('Q1: an enqueue past the depth cap refuses typed and adds no row', async () => {
    const stream = require(path.join(ROOT, 'lib', 'stream'));
    const cap = limits.capOf('stream.queue').bytes;
    const name = 'cap-closure-full';
    const seeded = stream._seedQueueForTest(name, cap);
    try {
        ok(seeded === cap, 'the seam seeded ' + seeded + ' rows, expected ' + cap);
        const out = await stream.enqueue(name, { task: 'one-too-many' });
        ok(out && out.error, 'an enqueue past the cap was accepted: ' + JSON.stringify(out).slice(0, 200));
        ok(out.code === limits.CODES.EXCEEDED, 'the refusal code is ' + out.code);
        ok(out.surface === 'stream.queue', 'the refusal does not name the surface');
        ok(out.queued === cap && out.cap === cap, 'the refusal does not report queued/cap: ' + JSON.stringify(out));
        const after = stream._seedQueueForTest(name, cap);
        ok(after === cap, 'the refused enqueue changed the queue length to ' + after);
    } finally {
        stream._seedQueueForTest(name, null);
    }
    return true;
});

pin('Q2: an enqueue under the cap still lands (control)', async () => {
    const stream = require(path.join(ROOT, 'lib', 'stream'));
    const cap = limits.capOf('stream.queue').bytes;
    const name = 'cap-closure-under';
    stream._seedQueueForTest(name, cap - 1);
    try {
        const out = await stream.enqueue(name, { task: 'the-last-legal-row' });
        ok(out && out.id, 'an enqueue one row under the cap was refused: ' + JSON.stringify(out).slice(0, 200));
        ok(!out.error, 'the last legal enqueue carried an error: ' + JSON.stringify(out).slice(0, 200));
    } finally {
        stream._seedQueueForTest(name, null);
    }
    return true;
});

// ---- drain ----------------------------------------------------------------
(async () => {
    console.log('\n🛡  UNCAPPED SURFACES CLOSED (T1270-VANT-M4Q2Z)\n');
    for (const { name, fn } of queue) {
        try {
            const r = await fn();
            if (r === false) throw new Error('returned false');
            passed++;
            console.log('  ✓ ' + name);
        } catch (e) {
            failed++;
            console.log('  ✗ ' + name + ' — ' + (e && e.message ? e.message : e));
        }
    }
    console.log(`\n=== uncapped closure: ${passed} passed, ${failed} failed ===`);
    if (failed) process.exit(1);
})();
