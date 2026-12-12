#!/usr/bin/env node
/**
 * Coverage floor pins (vant#653)
 *
 * THE CONTRACT: scripts/coverage-floor.js measures FUNCTION coverage from V8
 * process coverage (NODE_V8_COVERAGE) for a declared list of security-critical
 * modules, and refuses when a module falls under its floor - or when the
 * measurement itself cannot be trusted (a driver that fails, a module no suite
 * loads).
 *
 * DISCRIMINATION, stated honestly: before this change the script did not
 * exist, so every pin here fails pre-fix with an empty stdout (the child exits
 * on MODULE_NOT_FOUND and there is no JSON to parse). That is a missing
 * contract, not a behavioural flip. The behavioural half is the PAIRS, which
 * differ only in the floor or the fixture and flip on the gate's own rule:
 *
 *   P1/P2  the same 100% fixture passes, and fails at floor 90 with one
 *          function uncalled (66.7%)
 *   P2/P6  the same 66.7% measurement fails at floor 90 and passes at --floor 50
 *   P4     a module no driver loads is NOT_LOADED, never "0% but green"
 *   P5     a driver that exits 1 REFUSES the number (DRIVER_FAILED)
 *   P11    a floor 40 points under its own recorded measurement is refused as
 *          FLOOR_TOO_LOOSE (round 81: the 20-percent-ratio hole, closed)
 *   P12    the SAME measured/floor pair at 1.3 points of slack is accepted, so
 *          P11 grades the allowance rather than refusing every row
 *
 * The fixtures are tiny trees this test builds itself (scripts/, lib/, tests/)
 * with their own `coverage-floor.json` table, so the real module list and the
 * operator's brain are never read and never written.
 *
 * Run: node tests/coverage-floor.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'coverage-floor.js');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

// The module under measurement: three V8 functions (the script wrapper plus
// the two named ones), so calling both is exactly 100% and calling one is 66.7%.
const TINY = [
    "'use strict';",
    'function hit() { return 1; }',
    'function missed() { return 2; }',
    'module.exports = { hit, missed };',
    ''
].join('\n');

const DRIVER_ALL = [
    "'use strict';",
    "const { hit, missed } = require('../lib/tiny');",
    'if (hit() !== 1 || missed() !== 2) process.exit(1);',
    'process.exit(0);',
    ''
].join('\n');

const DRIVER_ONE = [
    "'use strict';",
    "const { hit } = require('../lib/tiny');",
    'if (hit() !== 1) process.exit(1);',
    'process.exit(0);',
    ''
].join('\n');

const roots = [];

function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-coverage-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'coverage-floor.js'));
    for (const [rel, body] of Object.entries(files)) {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    }
    return root;
}

function table(root, modules) {
    // Round 81: every row states the measurement its floor was set from, so the
    // slack rule can read it. A fixture whose floor IS its measurement states a
    // 0-point allowance; P11/P12 set the pair explicitly to grade the rule.
    const rows = modules.map((m) => ({ measured: m.floor, ...m }));
    fs.writeFileSync(path.join(root, 'coverage-floor.json'), JSON.stringify({ modules: rows }, null, 2) + '\n');
}

function run(root, args = []) {
    const r = cp.spawnSync(
        process.execPath,
        [path.join(root, 'scripts', 'coverage-floor.js'), '--root', root, ...args],
        { encoding: 'utf8', timeout: 120000 }
    );
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

function codes(json) {
    return (json && json.problems || []).map((p) => p.code);
}

/** The 100% fixture: both functions called by one driver. */
function fullFixture(floor) {
    const root = fixture({
        'lib/tiny.js': TINY,
        'tests/all.test.js': DRIVER_ALL
    });
    table(root, [{ file: 'lib/tiny.js', floor, drivers: ['tests/all.test.js'] }]);
    return root;
}

/** The one-of-two fixture: 66.7% of functions, driver exits 0. */
function partialFixture(floor) {
    const root = fixture({
        'lib/tiny.js': TINY,
        'tests/one.test.js': DRIVER_ONE
    });
    table(root, [{ file: 'lib/tiny.js', floor, drivers: ['tests/one.test.js'] }]);
    return root;
}

try {
    // ---------------------------------------------------------------- P1 ---
    // A clean measurement passes, and the number is the real one.
    {
        const root = fullFixture(90);
        const r = run(root, ['--json']);
        const m = r.json && r.json.modules && r.json.modules[0];
        report('P1 a fully covered module passes, at 100% function coverage',
            r.status === 0 && r.json && r.json.ok === true && m && m.pct === 100 && m.covered === m.total,
            JSON.stringify({ status: r.status, module: m, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P2 ---
    // Same tree, floor above the measurement: one uncalled function is enough.
    {
        const root = partialFixture(90);
        const r = run(root, ['--json']);
        const m = r.json && r.json.modules && r.json.modules[0];
        report('P2 one uncalled function fails a 90% floor at 66.7%, named with its number',
            r.status === 1 && m && m.pct === 66.7 && codes(r.json).includes('BELOW_FLOOR')
                && /66\.7%/.test((r.json.problems.find((p) => p.code === 'BELOW_FLOOR') || {}).message || ''),
            JSON.stringify({ status: r.status, module: m, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P3 ---
    // The machine report carries what CI needs to aggregate: the metric, the
    // fraction, the floor and the drivers per module. `--modules` by basename.
    {
        const root = fullFixture(90);
        const r = run(root, ['--json', '--modules', 'tiny']);
        const m = r.json && r.json.modules && r.json.modules[0];
        report('P3 --json names the metric, the fraction, the floor and the drivers',
            r.status === 0 && r.json && r.json.metric === 'function' && m
                && m.file === 'lib/tiny.js' && m.covered === 3 && m.total === 3 && m.floor === 90
                && Array.isArray(m.drivers) && m.drivers.length === 1,
            JSON.stringify({ status: r.status, json: r.json }));
    }

    // ---------------------------------------------------------------- P4 ---
    // A module nobody loads is UNKNOWN, not zero: reporting it as 0% would be a
    // lie, and reporting it as passing would be a worse one.
    {
        const root = fixture({
            'lib/tiny.js': TINY,
            'lib/idle.js': "'use strict';\nfunction never() { return 3; }\nmodule.exports = { never };\n",
            'tests/all.test.js': DRIVER_ALL
        });
        table(root, [
            { file: 'lib/tiny.js', floor: 90, drivers: ['tests/all.test.js'] },
            { file: 'lib/idle.js', floor: 90, drivers: ['tests/all.test.js'] }
        ]);
        const r = run(root, ['--json']);
        const idle = (r.json && r.json.modules || []).find((m) => m.file === 'lib/idle.js');
        report('P4 a module no driver loads is NOT_LOADED, not 0% and not green',
            r.status === 1 && codes(r.json).includes('NOT_LOADED') && idle && idle.total === 0 && idle.ok === false,
            JSON.stringify({ status: r.status, idle, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P5 ---
    // A failing driver refuses the measurement: a suite that dies halfway
    // reports a smaller denominator, which reads as BETTER coverage.
    {
        const root = fixture({
            'lib/tiny.js': TINY,
            'tests/broken.test.js': "'use strict';\nprocess.exit(1);\n"
        });
        table(root, [{ file: 'lib/tiny.js', floor: 10, drivers: ['tests/broken.test.js'] }]);
        const r = run(root, ['--json']);
        report('P5 a driver that exits 1 refuses the number (DRIVER_FAILED)',
            r.status === 1 && codes(r.json).includes('DRIVER_FAILED') && r.json.ok === false,
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P6 ---
    // The floor is the gate's own rule: the same 66.7% measurement passes when
    // --floor lowers the bar. This is the behavioural pair with P2.
    {
        const root = partialFixture(90);
        const r = run(root, ['--json', '--floor', '50']);
        const m = r.json && r.json.modules && r.json.modules[0];
        report('P6 --floor 50 passes the same 66.7% measurement that P2 fails at 90',
            r.status === 0 && m && m.pct === 66.7 && m.floor === 50 && m.ok === true,
            JSON.stringify({ status: r.status, module: m, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P7 ---
    // A table entry that names a suite which is gone refuses: the gate must not
    // silently grade a module with fewer drivers than declared.
    {
        const root = fixture({ 'lib/tiny.js': TINY });
        table(root, [{ file: 'lib/tiny.js', floor: 90, drivers: ['tests/gone.test.js'] }]);
        const r = run(root, ['--json']);
        report('P7 a driver that is gone refuses (DRIVER_MISSING)',
            r.status === 1 && codes(r.json).includes('DRIVER_MISSING'),
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P8 ---
    // Shape guard: usage, unknown flag, a floor outside 0..100, a bad table.
    {
        const root = fullFixture(90);
        const help = run(root, ['--help']);
        const bad = run(root, ['--wat']);
        const high = run(root, ['--floor', '101']);
        table(root, [{ file: 'lib/tiny.js', floor: 140, drivers: ['tests/all.test.js'] }]);
        const invalid = run(root, ['--json']);
        report('P8 --help exits 0, bad input exits 2, a 140% floor is an INVALID_ENTRY',
            help.status === 0 && /NODE_V8_COVERAGE/.test(help.stdout)
                && bad.status === 2 && high.status === 2
                && invalid.status === 1 && codes(invalid.json).includes('INVALID_ENTRY'),
            JSON.stringify({ help: help.status, bad: bad.status, high: high.status, invalid: invalid.status }));
    }

    // ---------------------------------------------------------------- P9 ---
    // The built-in table must stay real: every module exists, every declared
    // driver exists, and the floor is a percentage. A table that names a suite
    // the tree does not carry is the drift this gate exists to prevent.
    {
        const { MODULES, MAX_SLACK_POINTS } = require(SCRIPT);
        const missingModules = MODULES.filter((m) => !fs.existsSync(path.join(ROOT, m.file))).map((m) => m.file);
        const missingDrivers = [];
        const badFloors = [];
        const loose = [];
        const unmeasured = [];
        for (const m of MODULES) {
            for (const d of m.drivers) if (!fs.existsSync(path.join(ROOT, d))) missingDrivers.push(d);
            if (!(m.floor >= 0 && m.floor <= 100)) badFloors.push(m.file);
            if (!Number.isFinite(m.measured)) unmeasured.push(m.file);
            else if (m.measured - m.floor > MAX_SLACK_POINTS || m.floor > m.measured) loose.push(m.file);
        }
        report('P9 the built-in table names real modules, real drivers and real floors',
            MODULES.length >= 6 && missingModules.length === 0 && missingDrivers.length === 0 && badFloors.length === 0,
            JSON.stringify({ count: MODULES.length, missingModules, missingDrivers, badFloors }));
        report('P9b every built-in row carries its measurement and sits within the 2-point allowance',
            unmeasured.length === 0 && loose.length === 0,
            JSON.stringify({ unmeasured, loose, maxSlackPoints: MAX_SLACK_POINTS,
                rows: MODULES.map((m) => m.file + ' ' + m.measured + '->' + m.floor) }));
    }

    // --------------------------------------------------------------- P10 ---
    // On the real tree, a single module still measures: the mechanism is not a
    // fixture-only trick.
    {
        const r = cp.spawnSync(
            process.execPath,
            [SCRIPT, '--root', ROOT, '--json', '--modules', 'lib/taint.js'],
            { encoding: 'utf8', timeout: 120000, env: { ...process.env, VANT_BRAIN: '' } }
        );
        let json = null;
        try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
        const m = json && json.modules && json.modules[0];
        report('P10 the real tree measures a named module (lib/taint.js) above zero',
            r.status === 0 && m && m.file === 'lib/taint.js' && m.total > 0 && m.pct >= m.floor,
            JSON.stringify({ status: r.status, module: m, stderr: (r.stderr || '').slice(-300) }));
    }
    // --------------------------------------------------------------- P11 ---
    // ROUND 81: THE RATIO MARGIN WAS THE HOLE. A row may sit at most two points
    // under its own recorded measurement; a 40-point allowance is refused by
    // name, so a table cannot hide a regression behind a wide margin.
    {
        const root = partialFixture(90);
        table(root, [{ file: 'lib/tiny.js', floor: 50, measured: 90, drivers: ['tests/one.test.js'] }]);
        const r = run(root, ['--json']);
        report('P11 a floor 40 points under its measurement is refused (FLOOR_TOO_LOOSE)',
            r.status === 1 && codes(r.json).includes('FLOOR_TOO_LOOSE') && r.json.ok === false,
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- P12 ---
    // The accepted side of the same rule: 1.3 points of slack passes, and the
    // measurement is reported beside the floor so the allowance is visible.
    {
        const root = partialFixture(90);
        table(root, [{ file: 'lib/tiny.js', floor: 66.7, measured: 68, drivers: ['tests/one.test.js'] }]);
        const r = run(root, ['--json']);
        const m = r.json && r.json.modules && r.json.modules[0];
        report('P12 a 1.3-point allowance is accepted, and the report names measured and slack',
            r.status === 0 && m && m.pct === 66.7 && m.measured === 68 && m.slack === 1.3 && m.ok === true,
            JSON.stringify({ status: r.status, module: m, problems: r.json && r.json.problems }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\nPassed: ${results.passed}`);
console.log(`Failed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
