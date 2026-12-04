#!/usr/bin/env node
/**
 * ONE VERDICT, EVERY DOOR (wave-2 health doors).
 *
 * bb20c627 unified the two CLI surfaces: `vant health` and `vant health
 * --json` both exit from `lib/health-verdict.js`. Three other doors still
 * judged for themselves:
 *
 *   D1  lib/mcp.js `vant_health`        — returned the LITERAL `status: 'ok'`,
 *                                         even when the stack probe threw.
 *   D2  lib/server.js `/health?deep=1`  — streamed `collect()`, but its
 *                                         timeout/error branches answered
 *                                         `{ok:false}` with no verdict fields.
 *   D3  lib/health.js `/health/ready`   — reduced its OWN probe list
 *                                         (`every(c => c.status === 'ok')`),
 *                                         so a diverged brain was "ready".
 *                                         (It could not even start: `express`
 *                                         was a bare identifier and express is
 *                                         not a dependency.)
 *
 * The pin: in ONE deliberately broken install, every door answers the same
 * verdict — fail / exitCode 1 — and the CLI's own judge agrees. The scratch
 * brain is the CONTROL: the same doors must not fail a working install.
 *
 * Run: node tests/health-doors.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const REPORT = path.join(ROOT, 'lib', 'health-report');

let passed = 0;
let failed = 0;
async function asyncTest(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n🚪 ONE VERDICT, EVERY HEALTH DOOR\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-health-doors-'));
// A tree that cannot be a brain: no markers, no content, no anchor. This is
// the `MODEL_PATH` a legacy script would pin, with no ambient VANT_BRAIN.
const BROKEN = path.join(TMP, 'missing-brain');
fs.mkdirSync(BROKEN, { recursive: true });

const ENV_KEYS = ['VANT_BRAIN', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH', 'MODEL_PATH'];
const SAVED_ENV = {};
for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];

function useBrokenTree() {
    delete process.env.VANT_BRAIN;
    delete process.env.VANT_BRAIN_PATH;
    delete process.env.VANT_STORAGE_PATH;
    process.env.MODEL_PATH = BROKEN;
}

// ---- the two HTTP doors are driven with a fake socket (health-report H10) --

function fakePair(o) {
    const EventEmitter = require('events');
    const req = new EventEmitter();
    req.url = o.url;
    req.method = o.method || 'GET';
    req.headers = o.headers || {};
    req.socket = { remoteAddress: '127.0.0.1' };
    req.setTimeout = function () { /* the pins never run the clock */ };
    const res = {
        headers: {}, status: null, body: '',
        setHeader(k, v) { this.headers[k] = v; },
        writeHead(s, h) { this.status = s; Object.assign(this.headers, h || {}); },
        end(d) { this.body = String(d); }
    };
    return { req, res };
}
async function drive(server, pair) {
    const p = server._handleRequest(pair.req, pair.res);
    pair.req.emit('end');
    await p;
    for (let i = 0; i < 300 && pair.res.status === null; i++) await new Promise((r) => setTimeout(r, 10));
    return pair.res;
}

(async () => {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const healthDoor = require(path.join(ROOT, 'lib', 'health'));

    let brokenReport = null;

    useBrokenTree();

    // ---- D0: the judge itself ---------------------------------------------

    await asyncTest('D0 the shared report FAILS on a brain that does not exist', async () => {
        brokenReport = require(REPORT).collect();
        assert.strictEqual(brokenReport.status, 'fail', 'report.status was ' + brokenReport.status);
        assert.strictEqual(brokenReport.exitCode, 1);
        assert.ok(brokenReport.checks.some((c) => c.id === 'brain' && c.status === 'fail'),
            'the brain check did not fail: ' + JSON.stringify(brokenReport.checks.find((c) => c.id === 'brain')));
    });

    // ---- D1: the MCP tool --------------------------------------------------

    await asyncTest('D1 vant_health carries the shared verdict, not a literal ok', async () => {
        const r = await mcp.execute('vant_health', {});
        assert.strictEqual(r.status, 'fail', 'vant_health said ' + r.status + ' over a missing brain');
        assert.strictEqual(r.exitCode, 1);
        assert.strictEqual(r.ok, false);
        assert.ok(Array.isArray(r.failing) && r.failing.includes('brain'),
            'failing did not name the brain check: ' + JSON.stringify(r.failing));
        // additive: the stack facts survive
        assert.ok(Array.isArray(r.brains), 'brains stopped being an array');
        assert.strictEqual(typeof r.pid, 'number');
    });

    // ---- D2: the deep REST door -------------------------------------------

    await asyncTest('D2 GET /health?deep=1 answers the shared verdict', async () => {
        const s = new Server({ port: 0, requestTimeout: 60000 });
        const r = await drive(s, fakePair({ url: '/health?deep=1' }));
        assert.strictEqual(r.status, 200, 'the deep door changed its transport status: ' + r.status);
        const body = JSON.parse(r.body);
        assert.strictEqual(body.status, 'fail', 'deep door said ' + body.status);
        assert.strictEqual(body.exitCode, 1);
        assert.strictEqual(body.ok, false);
    });

    await asyncTest('D2b a budget miss is a failed VERDICT, not a bare ok:false', async () => {
        const modPath = require.resolve(REPORT);
        const mod = require(modPath);
        const original = mod.collect;
        mod.collect = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 60000));
        try {
            const s = new Server({ port: 0, requestTimeout: 60000 });
            const out = await s._deepHealth(50);
            assert.strictEqual(out.ok, false);
            assert.strictEqual(out.error, 'timeout', 'the timeout shape changed: ' + JSON.stringify(out).slice(0, 160));
            assert.strictEqual(out.status, 'fail', 'a timed-out door reported status ' + out.status);
            assert.strictEqual(out.exitCode, 1);
            assert.ok(Array.isArray(out.checks) && out.checks.some((c) => c.id === 'deep-health'));
        } finally {
            mod.collect = original;
        }
    });

    // ---- D3: the express readiness door ------------------------------------

    await asyncTest('D3 the readiness aggregate answers the shared verdict', async () => {
        const r = await healthDoor.readinessVerdict({ probes: [] });
        assert.strictEqual(r.ready, false, 'readiness said ready over a missing brain');
        assert.strictEqual(r.verdict.status, 'fail');
        assert.strictEqual(r.verdict.exitCode, 1);
    });

    await asyncTest('D3b the express door refuses clearly when express is absent (no ReferenceError)', async () => {
        let hasExpress = true;
        try { require.resolve('express'); } catch (e) { hasExpress = false; }
        if (hasExpress) {
            console.log('    (express installed here — the refusal branch is not the live path)');
            return;
        }
        assert.throws(() => healthDoor.start(3468), /express is not installed/,
            'start() did not name the missing dependency');
    });

    // ---- THE PIN: every door, one verdict ---------------------------------

    await asyncTest('D4 all doors return the SAME verdict for the same broken tree', async () => {
        const s = new Server({ port: 0, requestTimeout: 60000 });
        const deep = await s._deepHealth(5000);
        const tool = await mcp.execute('vant_health', {});
        const ready = await healthDoor.readinessVerdict({ probes: [] });
        const report = require(REPORT).collect();
        const answers = {
            report: { status: report.status, exitCode: report.exitCode },
            mcp: { status: tool.status, exitCode: tool.exitCode },
            rest: { status: deep.status, exitCode: deep.exitCode },
            readiness: { status: ready.verdict.status, exitCode: ready.verdict.exitCode }
        };
        for (const [door, a] of Object.entries(answers)) {
            assert.deepStrictEqual(a, { status: 'fail', exitCode: 1 }, door + ' disagreed: ' + JSON.stringify(a));
        }
    });

    // ---- CONTROL: a working install is not failed -------------------------

    await asyncTest('D5 CONTROL a working brain is not reported as failing', async () => {
        const name = require('./scratch-brain').scratchBrain('door-pin-' + Date.now().toString(36));
        fs.writeFileSync(path.join(ROOT, 'models', 'private', name, 'identity.md'), 'NAME: door pin\nMODEL: test\n');
        delete process.env.MODEL_PATH;
        try {
            const report = require(REPORT).collect();
            assert.notStrictEqual(report.status, 'fail', 'a seeded brain failed: ' + JSON.stringify(report.checks.filter((c) => c.status === 'fail')));
            const tool = await mcp.execute('vant_health', {});
            assert.notStrictEqual(tool.status, 'fail', 'vant_health failed a working brain');
            assert.strictEqual(tool.ok, true);
            const ready = await healthDoor.readinessVerdict({ probes: [] });
            assert.strictEqual(ready.ready, true, 'readiness refused a working brain: ' + JSON.stringify(ready.verdict));
        } finally {
            process.env.MODEL_PATH = BROKEN;
        }
    });

    // ---- restore and report ------------------------------------------------

    for (const k of ENV_KEYS) {
        if (SAVED_ENV[k] === undefined) delete process.env[k];
        else process.env[k] = SAVED_ENV[k];
    }

    console.log(`\n=== health-doors: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
