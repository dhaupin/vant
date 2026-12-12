#!/usr/bin/env node
/**
 * Quarantine flake lane pins (vant#654)
 *
 * THE CONTRACT: `scripts/quarantine-flake.js` runs every suite the register
 * names, records the run in a JSONL store under a ceiling, and reports a rate
 * per suite. It never blocks: a failing quarantined suite is the reason the
 * entry exists, so the lane exits 0 and only refuses on unreadable bytes.
 *
 * DISCRIMINATION, stated honestly: before this change the script did not
 * exist, so F1 to F9 fail pre-fix with an empty stdout, because the child exits
 * 1 on MODULE_NOT_FOUND and there is no JSON to parse. That is a missing
 * contract, not a behavioural flip. The behavioural half lives in the pairs
 * that differ only in their fixture or their store: F2/F3 (a pass then a fail
 * move the rate from 1.0 to 0.5), F4 (three runs under a ceiling of two keep
 * two lines) and F7 (a failing suite still exits 0, which is the lane's whole
 * point).
 *
 * Every fixture tree is built by this test, so the real repository's register
 * and store are never read and never written.
 *
 * Run: node tests/quarantine-flake.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'quarantine-flake.js');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

const PASS_BODY = ['#!/usr/bin/env node', 'process.exit(0);', ''].join('\n');
const FAIL_BODY = ['#!/usr/bin/env node', 'process.exit(1);', ''].join('\n');

const roots = [];

function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-flake-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'quarantine-flake.js'));
    for (const [rel, body] of Object.entries(files)) {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    }
    return root;
}

const entry = (over = {}) => ({
    file: 'tests/flaky.test.js',
    owner: 'dhaupin',
    reason: 'the fixture proves the lane records a run',
    opened: '2026-12-11',
    expires: '2027-01-09',
    ...over
});

function register(root, entries) {
    fs.writeFileSync(path.join(root, 'tests', 'quarantine.json'), JSON.stringify(entries, null, 2) + '\n');
}

function storePath(root) {
    return path.join(root, 'tests', 'quarantine-runs.jsonl');
}

function storeLines(root) {
    const file = storePath(root);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function run(root, args = []) {
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    const r = cp.spawnSync(
        process.execPath,
        [path.join(root, 'scripts', 'quarantine-flake.js'), '--root', root, ...args],
        { encoding: 'utf8', timeout: 60000, env }
    );
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, json, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function codes(json) {
    return json && Array.isArray(json.problems) ? json.problems.map((p) => p.code) : [];
}

try {
    console.log('\n🧪 QUARANTINE FLAKE LANE (scripts/quarantine-flake.js)\n');

    // ----------------------------------------------------------------- F1 ---
    // No entry, nothing to run, and no store file invented.
    {
        const root = fixture({});
        const r = run(root, ['--json']);
        report('F1 an empty register reports zero and writes no store',
            r.status === 0 && r.json && r.json.ok === true && r.json.registered === 0
                && r.json.suites.length === 0 && !fs.existsSync(storePath(root)),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 200) }));
    }

    // ----------------------------------------------------------------- F2 ---
    // One lodged suite that passes: one run, one line, rate 1.
    {
        const root = fixture({ 'tests/flaky.test.js': PASS_BODY });
        register(root, [entry()]);
        const r = run(root, ['--json']);
        const suite = r.json && r.json.suites && r.json.suites[0];
        report('F2 a passing quarantined suite is recorded once with rate 1',
            r.status === 0 && suite && suite.runs === 1 && suite.passes === 1
                && suite.failures === 0 && suite.rate === 1 && storeLines(root).length === 1,
            JSON.stringify({ status: r.status, suite, lines: storeLines(root).length }));
    }

    // ----------------------------------------------------------------- F3 ---
    // Behavioural pair with F2: the same fixture, now failing, moves the rate
    // to 0.5 and names the failure time. Rate is measured, not asserted.
    {
        const root = fixture({ 'tests/flaky.test.js': PASS_BODY });
        register(root, [entry()]);
        run(root, ['--json']);
        fs.writeFileSync(path.join(root, 'tests', 'flaky.test.js'), FAIL_BODY);
        const r = run(root, ['--json']);
        const suite = r.json && r.json.suites && r.json.suites[0];
        report('F3 a pass then a fail reports rate 0.5 and the last failure',
            r.status === 0 && suite && suite.runs === 2 && suite.passes === 1
                && suite.failures === 1 && suite.rate === 0.5 && typeof suite.lastFailure === 'string',
            JSON.stringify({ status: r.status, suite }));
    }

    // ----------------------------------------------------------------- F4 ---
    // The ceiling bounds the store by dropping the oldest lines first.
    {
        const root = fixture({ 'tests/flaky.test.js': PASS_BODY });
        register(root, [entry()]);
        run(root, ['--json']);
        run(root, ['--json']);
        const r = run(root, ['--json', '--ceiling', '2']);
        const lines = storeLines(root);
        report('F4 three runs under a ceiling of two keep two store lines',
            r.status === 0 && r.json && r.json.runs === 2 && lines.length === 2,
            JSON.stringify({ status: r.status, runs: r.json && r.json.runs, lines: lines.length }));
    }

    // ----------------------------------------------------------------- F5 ---
    // A torn store refuses. Reading it as empty would report "no failures".
    {
        const root = fixture({ 'tests/flaky.test.js': PASS_BODY });
        register(root, [entry()]);
        fs.writeFileSync(storePath(root), '{"at":"2026-12-12T00:00:00Z","file":"x",\n');
        const r = run(root, ['--json']);
        report('F5 a corrupt store refuses instead of reporting a clean rate',
            r.status === 1 && r.json && r.json.ok === false && codes(r.json).includes('STORE_UNREADABLE')
                && r.json.suites.length === 0,
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // ----------------------------------------------------------------- F6 ---
    // Shape guard: help, an unknown flag and a bad ceiling.
    {
        const root = fixture({});
        const help = run(root, ['--help']);
        const bad = run(root, ['--wat']);
        const ceiling = run(root, ['--ceiling', '0']);
        report('F6 --help exits 0, an unknown flag and a zero ceiling exit 2',
            help.status === 0 && /quarantine-runs\.jsonl/.test(help.stdout)
                && bad.status === 2 && ceiling.status === 2,
            JSON.stringify({ help: help.status, bad: bad.status, ceiling: ceiling.status }));
    }

    // ----------------------------------------------------------------- F7 ---
    // CONTROL, and the lane's whole point: a failing quarantined suite still
    // exits 0. The gate blocks; this lane reports.
    {
        const root = fixture({ 'tests/flaky.test.js': FAIL_BODY });
        register(root, [entry()]);
        const r = run(root, ['--json']);
        const suite = r.json && r.json.suites && r.json.suites[0];
        report('F7 CONTROL: a failing quarantined suite does not fail the lane',
            r.status === 0 && r.json && r.json.ok === true && suite && suite.failures === 1
                && !/QUARANTINE FLAKE: FAIL/.test(r.stdout),
            JSON.stringify({ status: r.status, suite }));
    }

    // ----------------------------------------------------------------- F8 ---
    // A registered suite that no longer exists is recorded as a failed run, not
    // silently dropped: the entry is stale, and the record says so.
    {
        const root = fixture({});
        register(root, [entry({ file: 'tests/gone.test.js' })]);
        const r = run(root, ['--json']);
        const suite = r.json && r.json.suites && r.json.suites[0];
        report('F8 a registered suite that is missing is recorded as one failed run',
            r.status === 0 && suite && suite.file === 'tests/gone.test.js'
                && suite.runs === 1 && suite.failures === 1 && suite.rate === 0,
            JSON.stringify({ status: r.status, suite }));
    }

    // ----------------------------------------------------------------- F9 ---
    // A register that is not JSON refuses: the lane cannot name a suite it
    // cannot read.
    {
        const root = fixture({});
        fs.writeFileSync(path.join(root, 'tests', 'quarantine.json'), '{not json');
        const r = run(root, ['--json']);
        report('F9 an unreadable register refuses with REGISTER_UNREADABLE',
            r.status === 1 && codes(r.json).includes('REGISTER_UNREADABLE'),
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\nPassed: ${results.passed}`);
console.log(`Failed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
