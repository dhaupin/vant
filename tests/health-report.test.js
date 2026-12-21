#!/usr/bin/env node
/**
 * Health truthfulness pins (issues #443, #450, #451, #452).
 *
 * The lane: `vant health` could not tell an operator WHICH posture their
 * install is in, could not name WHY a brain was active, and offered nothing
 * machine-readable; the REST `/health` probe answered "the process is up" and
 * nothing else.
 *
 *   H1  the report library      — lib/health-report.collect() returns the
 *                                 {ok, version, checks[]} shape with ids.
 *   H2  an empty brain FAILS    — not-initialized is ok:false, id 'brain'.
 *   H3  a diverged anchor FAILS — content that moved since the anchor is
 *                                 ok:false, id 'brain-integrity'.
 *   H4  `--json` exits 1        — a broken tree prints parseable JSON on
 *                                 stdout (nothing else) and exits 1.
 *   H5  `--json` exits 0        — a healthy tree exits 0 with ok:true.
 *   H6  human output (CONTROL)  — no flag: the human sections still print,
 *                                 no JSON leaks onto stdout.
 *   H7  the source (issue #451)— VANT_BRAIN is named, and MODEL_PATH
 *                                 disagreeing is a CONFLICT, not a silent win
 *                                 (the pre-fix bug: health measured
 *                                 MODEL_PATH while the libraries used
 *                                 VANT_BRAIN).
 *   H8  sandbox posture (#443)  — allow-by-default before configuration,
 *                                 ENFORCING after setCapabilities().
 *   H9  liveness keeps its shape — GET /health is {face, version, status,
 *                                 uptime}: still a cheap ping, now with the
 *                                 identity fields #459 added.
 *   H10 the deep door (#452)    — GET /health?deep=1 carries the report.
 *   H11 deep is auth-gated      — authRequired + no key is 401, never 200.
 *   H12 deep has a budget       — a sleeping report answers 'timeout'.
 *   H13 the backup row's `brains` keeps ONE shape (the array) in every
 *                                 branch, so the human renderer can iterate it.
 *
 * Run: node tests/health-report.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'health.js');
const scratchBrain = require('./scratch-brain').scratchBrain;

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}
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

console.log('\n🩺 HEALTH REPORT / POSTURE PINS (#443, #450, #451, #452)\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-health-'));
const tmp = (...p) => path.join(TMP, ...p);

function mkBrain(name) {
    const dir = tmp(name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), 'NAME: test\nMODEL: pin\n');
    return dir;
}
function checkOf(report, id) {
    return (report.checks || []).find((c) => c.id === id);
}

// ---- H1/H2/H3: the report library -----------------------------------------

test('H1 the report is {ok, version, checks[]} with stable ids', () => {
    const report = require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: mkBrain('h1') });
    assert.strictEqual(typeof report.ok, 'boolean');
    assert.strictEqual(typeof report.version, 'string');
    assert.ok(Array.isArray(report.checks) && report.checks.length >= 8, 'expected the deep check set, got ' + report.checks.length);
    for (const id of ['brain', 'brain-integrity', 'config', 'env', 'sandbox', 'backup', 'debris', 'lock', 'migration']) {
        assert.ok(checkOf(report, id), 'missing check id: ' + id);
    }
    for (const c of report.checks) {
        assert.ok(['ok', 'warn', 'fail'].includes(c.status), 'bad status on ' + c.id + ': ' + c.status);
    }
});

test('H2 an empty brain is ok:false with id "brain"', () => {
    const empty = tmp('h2');
    fs.mkdirSync(empty, { recursive: true });
    const report = require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: empty });
    assert.strictEqual(report.ok, false, 'an empty brain must fail the report');
    assert.strictEqual(checkOf(report, 'brain').status, 'fail', 'brain check did not fail');
});

test('H3 content that moved since the anchor is ok:false with id "brain-integrity"', () => {
    const dir = mkBrain('h3');
    const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
    new BrainVerifier(dir).anchorNow('health-report pin');
    const before = require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: dir });
    assert.strictEqual(checkOf(before, 'brain-integrity').status, 'ok', 'an anchored, unchanged brain must verify');
    fs.appendFileSync(path.join(dir, 'identity.md'), '\nCHANGED AFTER ANCHOR\n');
    const after = require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: dir });
    assert.strictEqual(after.ok, false, 'divergence must fail the report');
    assert.strictEqual(checkOf(after, 'brain-integrity').status, 'fail', 'integrity check did not fail');
});

test('H13 the backup row keeps one `brains` shape, so the renderer can iterate it', () => {
    const empty = tmp('h13');
    fs.mkdirSync(empty, { recursive: true });
    const report = require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: empty });
    const row = checkOf(report, 'backup');
    assert.ok(row, 'no backup row in the report');
    assert.ok(Array.isArray(row.data && row.data.brains),
        'backup data.brains must be the array of rows, got ' + typeof (row.data && row.data.brains));
    const { render } = require(path.join(ROOT, 'lib', 'health-human'));
    assert.doesNotThrow(() => render(report), 'the human renderer must not throw on a report with no findings');
});

// ---- H4/H5/H6: the CLI contract -------------------------------------------

function runHealth(argv, opts = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    for (const [k, v] of Object.entries(opts.env || {})) {
        if (v === null) delete env[k];
        else env[k] = v;
    }
    if (opts.cwd) fs.mkdirSync(opts.cwd, { recursive: true });
    return spawnSync(process.execPath, [BIN, ...argv], {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
}

test('H4 --json on a broken tree: parseable stdout, exit 1, failing id named', () => {
    const cwd = tmp('h4-cwd');
    fs.mkdirSync(cwd, { recursive: true });
    const r = runHealth(['--json'], { cwd });
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
    const report = JSON.parse(r.stdout); // throws if anything but JSON reached stdout
    assert.strictEqual(report.ok, false);
    const brain = checkOf(report, 'brain');
    assert.ok(brain && brain.status === 'fail', 'expected a failing brain check, got ' + JSON.stringify(brain));
});

test('H5 --json on a healthy tree: exit 0, ok:true', () => {
    const name = scratchBrain('hr-health-ok');
    fs.mkdirSync(path.join(ROOT, 'models', 'private', name), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'models', 'private', name, 'identity.md'), 'NAME: pin\n');
    const r = runHealth(['--json'], { env: { VANT_BRAIN: name } });
    assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + ': ' + (r.stderr || '').slice(0, 300) + ' stdout=' + r.stdout.slice(0, 300));
    const report = JSON.parse(r.stdout);
    assert.strictEqual(report.ok, true);
});

test('H6 CONTROL: without --json the human sections still print and no JSON leaks', () => {
    const r = runHealth([], { cwd: tmp('h6-cwd') });
    assert.ok(r.stdout.includes('Health Check'), 'human header missing');
    assert.ok(r.stdout.includes('📦 Model:'), 'human model section missing');
    assert.ok(r.stdout.includes('Capabilities:'), 'the posture section never printed');
    assert.ok(!r.stdout.includes('"checks"'), 'JSON leaked into the human path');
});

// ---- H7: which input chose the brain (issue #451) --------------------------

test('H7a the resolver names VANT_BRAIN when it is set', () => {
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const saved = process.env.VANT_BRAIN;
    const savedSource = process.env.VANT_BRAIN_SOURCE;
    try {
        process.env.VANT_BRAIN = 'vant';
        delete process.env.VANT_BRAIN_SOURCE;
        const resolved = brain.getBrainPathSource();
        assert.strictEqual(resolved.source, 'VANT_BRAIN', 'source was ' + resolved.source);
        assert.ok(resolved.path.endsWith(path.join('models', 'private', 'vant')), 'path was ' + resolved.path);
    } finally {
        if (saved === undefined) delete process.env.VANT_BRAIN; else process.env.VANT_BRAIN = saved;
        if (savedSource === undefined) delete process.env.VANT_BRAIN_SOURCE; else process.env.VANT_BRAIN_SOURCE = savedSource;
    }
});

test('H7b without a pin the source is state.json (or default) and matches getBrainPath', () => {
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const saved = process.env.VANT_BRAIN;
    try {
        delete process.env.VANT_BRAIN;
        const resolved = brain.getBrainPathSource();
        assert.ok(['models/state.json', 'default'].includes(resolved.source), 'source was ' + resolved.source);
        assert.strictEqual(resolved.path, brain.getBrainPath());
    } finally {
        if (saved !== undefined) process.env.VANT_BRAIN = saved;
    }
});

test('H7c VANT_BRAIN wins and a disagreeing MODEL_PATH is a named CONFLICT', () => {
    const r = runHealth([], { env: { VANT_BRAIN: 'vant', MODEL_PATH: 'models/private/axolotl' } });
    assert.ok(/Source: VANT_BRAIN/.test(r.stdout), 'health never named VANT_BRAIN as the source:\n' + r.stdout.slice(0, 1200));
    assert.ok(/CONFLICT: MODEL_PATH=models\/private\/axolotl/.test(r.stdout), 'a disagreeing MODEL_PATH was not named:\n' + r.stdout.slice(0, 1200));
    assert.ok(!/Brain exists at models\/private\/axolotl/.test(r.stdout), 'health measured MODEL_PATH while the libraries use VANT_BRAIN');
});

// ---- H8: sandbox posture (issue #443) -------------------------------------

test('H8a an untouched sandbox reports allow-by-default', () => {
    const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
    const posture = sandbox.capabilityPosture();
    assert.strictEqual(posture.configured, false, 'a fresh sandbox reported configured');
    assert.strictEqual(posture.source, 'allow-by-default');
    assert.strictEqual(typeof posture.capabilities.write, 'boolean');
});

test('H8b setCapabilities flips the same accessor to enforcing', () => {
    const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
    sandbox.defaultSandbox.setCapabilities({ canWrite: true });
    const posture = sandbox.capabilityPosture();
    assert.strictEqual(posture.configured, true, 'setCapabilities did not mark the sandbox configured');
    assert.strictEqual(posture.enforcing, true);
    assert.strictEqual(posture.source, 'config');
    assert.strictEqual(posture.capabilities.write, true);
});

// ---- H9/H10/H11/H12: the REST doors (issue #452) --------------------------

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

    await asyncTest('H9 GET /health stays the cheap liveness ping ({face, version, status, uptime})', async () => {
        const s = new Server({ port: 0, requestTimeout: 60000 });
        const r = await drive(s, fakePair({ url: '/health' }));
        assert.strictEqual(r.status, 200);
        const body = JSON.parse(r.body);
        // (issue #459) identity joined the liveness shape: face + version say
        // WHICH door answered. Nothing else may have crept in - this must stay
        // a ping, not a report.
        assert.deepStrictEqual(Object.keys(body).sort(), ['face', 'status', 'uptime', 'version']);
        assert.strictEqual(body.status, 'ok');
        assert.strictEqual(typeof body.uptime, 'number');
        assert.strictEqual(body.face, 'server');
        assert.strictEqual(body.version, require(path.join(ROOT, 'lib', 'version')));
    });

    await asyncTest('H10 GET /health?deep=1 carries the report', async () => {
        const s = new Server({ port: 0, requestTimeout: 60000 });
        const r = await drive(s, fakePair({ url: '/health?deep=1' }));
        assert.strictEqual(r.status, 200);
        const body = JSON.parse(r.body);
        assert.strictEqual(typeof body.ok, 'boolean');
        assert.ok(Array.isArray(body.checks) && body.checks.length > 0, 'deep report had no checks');
        assert.ok(body.checks.some((c) => c.id === 'brain'), 'deep report had no brain check');
    });

    await asyncTest('H11 deep is auth-gated: no key is 401, never a silent 200', async () => {
        const s = new Server({ port: 0, requestTimeout: 60000, authRequired: true });
        const r = await drive(s, fakePair({ url: '/health?deep=1' }));
        assert.ok(r.status === 401 || r.status === 403, 'expected an auth refusal, got ' + r.status + ' ' + r.body.slice(0, 160));
        assert.ok(!/"ok":true/.test(r.body), 'the deep report leaked through an unauthenticated request');
    });

    await asyncTest('H12 the deep path honors its budget (a sleeping report answers timeout)', async () => {
        const modPath = require.resolve(path.join(ROOT, 'lib', 'health-report'));
        const mod = require(modPath);
        const original = mod.collect;
        mod.collect = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 60000));
        try {
            const s = new Server({ port: 0, requestTimeout: 60000 });
            const out = await s._deepHealth(50);
            assert.strictEqual(out.ok, false, 'a sleeping report returned ok');
            assert.strictEqual(out.error, 'timeout', 'expected error:timeout, got ' + JSON.stringify(out).slice(0, 160));
        } finally {
            mod.collect = original;
        }
    });

    // -----------------------------------------------------------------------
    // (T1045) `vant start` must REPEAT health's verdict, not re-derive one from
    // the exit code: warn is exit 0 by design, so the old
    // `healthCode === 0 ? 'OK'` printed `[Start] Health: OK` directly under a
    // report whose own last line said `Health: WARN - backup, sandbox`.
    // -----------------------------------------------------------------------
    await asyncTest('V1 parseVerdictLine reads all four verdicts out of the rendered report', async () => {
        const { parseVerdictLine } = require(path.join(ROOT, 'lib', 'health-verdict'));
        const cases = [
            ['  \u26a0 Health: WARN \u2014 backup, sandbox (18 checks)', 'warn'],
            ['\u001b[32m  \u2713 Health: OK (18 checks)\u001b[0m', 'ok'],
            ['  \u2717 Health: FAIL \u2014 secret-file-permissions (11 checks)', 'fail'],
            ['  ? Health: UNKNOWN \u2014 2 probes past deadline (18 checks)', 'unknown']
        ];
        for (const [text, want] of cases) {
            const got = parseVerdictLine(text);
            assert.ok(got, 'no verdict parsed from ' + JSON.stringify(text));
            assert.strictEqual(got.status, want, 'wrong verdict for ' + JSON.stringify(text) + ': ' + got.status);
        }
        assert.strictEqual(parseVerdictLine('nothing here'), null, 'a report with no verdict line answered one');
        assert.strictEqual(parseVerdictLine(null), null, 'null text answered a verdict');
    });

    await asyncTest('V2 bin/start.js repeats health\'s verdict instead of guessing from the exit code', async () => {
        const fs = require('fs');
        const src = fs.readFileSync(path.join(ROOT, 'bin', 'start.js'), 'utf8');
        assert.ok(/parseVerdictLine/.test(src), 'start does not parse the verdict health printed');
        assert.ok(!/healthCode === 0 \? 'OK'/.test(src),
            "start still derives 'OK' from the exit code (a WARN is exit 0)");
        assert.ok(/healthVerdict/.test(src),
            'no later line names the verdict health reached');
    });

    console.log(`\n=== health-report: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
