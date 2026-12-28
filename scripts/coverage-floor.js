#!/usr/bin/env node
/**
 * Coverage floor for the security-critical modules (vant#653) -
 * `node scripts/coverage-floor.js`
 *
 * THE PROBLEM: the suite count says how much work happened, not how deep it
 * went. A module that carries a security claim at 20% function coverage is a
 * liability dressed as a feature, and nothing in the tree said so out loud.
 *
 * THE ANSWER, without a dependency: Node writes V8 process coverage to the
 * directory named by NODE_V8_COVERAGE. Each listed module names the suites that
 * exercise it; this gate runs those suites as child processes with that
 * variable set, reads the reports back, and counts FUNCTIONS, not lines:
 *
 *   a function is COVERED when its outermost V8 range has a non-zero count.
 *
 * Function coverage is the crude but honest measure here. It does not claim
 * every branch ran. It does make "this module was never called" impossible to
 * hide behind an aggregate suite count.
 *
 * THE FLOORS are measured on this tree, not invented. Each row CARRIES the
 * measurement it sits under (`measured`) and the floor is at most
 * MAX_SLACK_POINTS (2) below it. The margin used to be a 20 percent RATIO,
 * which let a real regression hide: at 9.5 percent a ratio margin of 2.5 points
 * is a quarter of the covered surface, and deleting mcp's whole error path
 * would still pass. Two POINTS is the same allowance where the module is
 * almost covered (100 -> 98) and a much smaller one where it is thin. A row
 * whose floor is looser than that allowance is refused as FLOOR_TOO_LOOSE, so
 * the table cannot drift back open. The ratchet only turns one way: a floor is
 * raised when the number improves, never lowered to make a red build green. A
 * floor that has to fall is a finding to write down, not an edit to make
 * quietly.
 *
 * HONEST LIMITS:
 *   - a driver that exits non-zero REFUSES the measurement (DRIVER_FAILED).
 *     A suite that fails halfway would otherwise report a smaller denominator
 *     and look better than it is.
 *   - a module that no driver loads is NOT_LOADED, never "0% but passing".
 *   - coverage measures what ran in THIS child tree. A module exercised only
 *     through a separate daemon that is already running is not measured.
 *
 * Usage:
 *   node scripts/coverage-floor.js                   report and exit 0/1
 *   node scripts/coverage-floor.js --json            machine-readable report
 *   node scripts/coverage-floor.js --modules lib/memory.js,lib/taint.js
 *   node scripts/coverage-floor.js --floor 90        one floor for every module
 *   node scripts/coverage-floor.js --root DIR        scan another tree
 *   node scripts/coverage-floor.js --config FILE     another module table
 *
 * A tree may carry its own `coverage-floor.json` at its root; when it does,
 * that file replaces the built-in table (the pin suites use this to measure
 * fixture modules). Shape: { "modules": [{ "file", "floor", "drivers" }] }.
 *
 * Exit: 0 every module at or above its floor, 1 a floor missed or the
 * measurement refused, 2 usage error.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const CONFIG_NAME = 'coverage-floor.json';
const METRIC = 'function';
const DEFAULT_TIMEOUT_MS = 120000;
// (round 81) The widest an honest floor may sit under its recorded measurement.
// A RATIO was tried and read backwards: it was generous exactly where coverage
// was thin. Two points is an absolute allowance, so a module at 9.5 percent
// cannot lose a quarter of its covered surface and still pass.
const MAX_SLACK_POINTS = 2;

/**
 * The built-in table. `floor` is a percentage and `measured` is the number it
 * was set from on 2026-12-12, measured on Node 20.20.2, 22.24.0 and 24.22.1
 * (all three agreed to the tenth). The floor is MAX_SLACK_POINTS under it. A
 * row without `measured` cannot be checked for slack, so validateModule()
 * refuses one rather than trusting a bare number.
 * `drivers` are the suites whose run defines the number; adding a suite can only
 * raise it.
 */
const MODULES = [
    {
        file: 'lib/delegation.js',
        measured: 100,
        floor: 98,
        drivers: ['tests/delegation-attenuation.test.js', 'tests/delegation-ledger.test.js']
    },
    {
        file: 'lib/taint.js',
        measured: 96.4,
        floor: 94.4,
        drivers: ['tests/taint-authority.test.js']
    },
    {
        file: 'lib/memory.js',
        measured: 85.3,
        floor: 83.3,
        // (vant#627) memory-conflict and memory-rev drive the merge, the CAS
        // and the resolver - without them the row measures a thinner module
        // than the one that ships (the TLS-row lesson).
        // (vant#582) The provenance work added the quarantine, distrust and
        // export/import paths, and the suite that OWNS them drives them now.
        // Measured 101/102 (99.0%) on Node 24.22.1 with this driver, which is
        // 13 points over the row; the floor and `measured` stay at the last
        // CI-graded numbers for the same reason the network row does - the
        // ratchet moves on a measurement the gate itself took. The one
        // uncovered function is `_getSandbox`, a helper no path calls.
        drivers: ['tests/memory.test.js', 'tests/clock-callers-wave2.test.js',
            'tests/memory-conflict.test.js', 'tests/memory-rev.test.js',
            'tests/memory-provenance.test.js']
    },
    {
        file: 'lib/escrow.js',
        measured: 59.2,
        floor: 57.2,
        drivers: ['tests/escrow.test.js', 'tests/clock-callers-wave2.test.js']
    },
    {
        // Measured 36/65 (55.4%) on a local Node 20/22/24 run and 30/61 (49.2%)
        // on the CI runner of the same commit: the runner loads four fewer
        // functions and covers one fewer, which is an environment difference,
        // not a drop. The floor is set from the LOWER number, because that is
        // the one the gate will grade in CI (measured on the 2026-12-12 run).
        // (round 86, vant#663) The TLS work added five functions (the graded
        // CA bundle, the lazy agent, `tlsPolicy`), and they are exercised by the
        // suite that OWNS them - so `tests/tls-policy.test.js` is a driver now.
        // Without it the denominator grew and the row read 45.5% in CI. The
        // floor and `measured` stay at the last CI-graded numbers: the ratchet
        // moves on a measurement taken by the gate that grades it, not on a
        // local run, and this row passes at 59.2% locally with the driver.
        file: 'lib/network.js',
        measured: 49.2,
        floor: 47.2,
        drivers: ['tests/ssrf-redirect-hops.test.js', 'tests/audit-round29-netgate.test.js',
            'tests/clock-callers-wave2.test.js', 'tests/tls-policy.test.js']
    },
    {
        file: 'lib/audit.js',
        measured: 36.9,
        floor: 34.9,
        drivers: ['tests/audit-lib-net.test.js']
    },
    {
        file: 'lib/server.js',
        measured: 26.3,
        floor: 24.3,
        drivers: ['tests/server.test.js']
    },
    {
        file: 'lib/sandbox.js',
        measured: 21.6,
        floor: 19.6,
        drivers: ['tests/sandbox.test.js']
    },
    {
        // The floor says the quiet part: a 9.5% measurement is a gap with a
        // number on it, not a pass mark. It exists so the number cannot fall -
        // and at two points the fall it allows is 0.8 of a covered function,
        // not a quarter of the module.
        file: 'lib/mcp.js',
        measured: 9.5,
        floor: 7.5,
        drivers: ['tests/mcp.test.js', 'tests/mcp-schema.test.js']
    }
];

function usage() {
    return [
        'Usage: node scripts/coverage-floor.js [options]',
        '',
        '  --json                 machine-readable report',
        '  --modules a,b          measure only these modules (path or basename)',
        '  --floor N              use N as the floor for every measured module',
        '  --root DIR             scan another tree, or DIR in --config resolves',
        '  --config FILE          read the module table from FILE',
        '  --timeout MS           per-suite timeout (default ' + DEFAULT_TIMEOUT_MS + ')',
        '',
        'Measures FUNCTION coverage from V8 process coverage (NODE_V8_COVERAGE).',
        'Exit: 0 every module at or above its floor, 1 a floor missed, 2 usage.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        json: false,
        root: DEFAULT_ROOT,
        modules: null,
        floor: null,
        config: null,
        timeout: DEFAULT_TIMEOUT_MS,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--root') {
            const next = argv[i + 1];
            if (!next) return { error: '--root needs a directory' };
            opts.root = path.resolve(next);
            i++;
        } else if (a === '--config') {
            const next = argv[i + 1];
            if (!next) return { error: '--config needs a file' };
            opts.config = next;
            i++;
        } else if (a === '--modules') {
            const next = argv[i + 1];
            if (!next) return { error: '--modules needs a comma-separated list' };
            opts.modules = next.split(',').map((s) => s.trim()).filter(Boolean);
            if (!opts.modules.length) return { error: '--modules needs at least one module' };
            i++;
        } else if (a === '--floor') {
            const next = argv[i + 1];
            if (next === undefined) return { error: '--floor needs a percentage' };
            const n = Number(next);
            if (!Number.isFinite(n) || n < 0 || n > 100) return { error: '--floor must be 0..100' };
            opts.floor = n;
            i++;
        } else if (a === '--timeout') {
            const next = argv[i + 1];
            const n = Number(next);
            if (!Number.isFinite(n) || n <= 0) return { error: '--timeout needs milliseconds' };
            opts.timeout = n;
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

function isTestPath(value) {
    return typeof value === 'string' && /^tests\/.+\.test\.(js|mjs|cjs)$/.test(value);
}

/** Validate one table row. Returns a problem object or null. */
function validateModule(entry, index) {
    const where = 'module entry ' + (index + 1);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { code: 'INVALID_ENTRY', message: where + ': must be an object' };
    }
    if (typeof entry.file !== 'string' || !/^lib\/.+\.js$/.test(entry.file)) {
        return {
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "file" must be a path under lib/ ending in .js'
        };
    }
    const floor = Number(entry.floor);
    if (!Number.isFinite(floor) || floor < 0 || floor > 100) {
        return {
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "floor" must be a percentage, 0..100'
        };
    }
    // A floor with no recorded measurement is an assertion nobody can check, so
    // it is refused. A floor looser than MAX_SLACK_POINTS under its own
    // measurement is the 20-percent-margin hole wearing a new name: refused.
    if (!Number.isFinite(Number(entry.measured)) || Number(entry.measured) < 0 || Number(entry.measured) > 100) {
        return {
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "measured" must be the percentage the floor was set from, 0..100'
        };
    }
    const measured = Number(entry.measured);
    if (floor > measured) {
        return {
            code: 'FLOOR_ABOVE_MEASUREMENT',
            file: entry.file,
            measured,
            floor,
            message: entry.file + ' has a ' + floor + '% floor above its ' + measured +
                '% measurement: a floor the tree never met fails on the first run'
        };
    }
    if (measured - floor > MAX_SLACK_POINTS) {
        return {
            code: 'FLOOR_TOO_LOOSE',
            file: entry.file,
            measured,
            floor,
            message: entry.file + ' floor ' + floor + '% sits ' + (Math.round((measured - floor) * 10) / 10) +
                ' points under its ' + measured + '% measurement: the allowance is ' + MAX_SLACK_POINTS +
                ' points, because a wider one lets a real regression pass'
        };
    }
    if (!Array.isArray(entry.drivers) || entry.drivers.length === 0) {
        return {
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "drivers" must name at least one suite'
        };
    }
    for (const d of entry.drivers) {
        if (!isTestPath(d)) {
            return {
                code: 'INVALID_ENTRY',
                file: entry.file,
                message: where + ': driver "' + d + '" must be a path under tests/ ending in .test.js'
            };
        }
    }
    return null;
}

function readTable(opts) {
    let file = opts.config;
    if (!file) {
        const local = path.join(opts.root, CONFIG_NAME);
        if (fs.existsSync(local)) file = local;
    }
    if (!file) return { modules: MODULES.map((m) => ({ ...m, drivers: m.drivers.slice() })), problems: [], source: 'built-in' };
    const abs = path.isAbsolute(file) ? file : path.resolve(opts.root, file);
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
        return {
            modules: [],
            source: abs,
            problems: [{ code: 'CONFIG_UNREADABLE', message: abs + ' cannot be read as JSON: ' + e.message }]
        };
    }
    const list = Array.isArray(parsed) ? parsed : parsed && parsed.modules;
    if (!Array.isArray(list)) {
        return {
            modules: [],
            source: abs,
            problems: [{ code: 'CONFIG_UNREADABLE', message: abs + ' must hold a "modules" array' }]
        };
    }
    return { modules: list, problems: [], source: abs };
}

/** True when `want` selects `file` (full relative path or basename). */
function selected(file, want) {
    const base = path.basename(file);
    return want === file || want === base || want === base.replace(/\.js$/, '');
}

function makeCoverageDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cov-'));
}

function removeDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

/** Child environment: coverage on, the operator's brain pointer out. */
function childEnv(dir) {
    const env = { ...process.env, NODE_V8_COVERAGE: dir, VANT_GATE_STRICT: process.env.VANT_GATE_STRICT ?? '0' };
    delete env.VANT_BRAIN;
    return env;
}

/**
 * Read every V8 report in `dir` and return Map(absoluteFile -> Map(key -> covered)).
 * A function is keyed by name and start offset: two anonymous closures in one
 * file must not collapse into one.
 */
function collect(dir) {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
    const byFile = new Map();
    for (const name of files) {
        let report;
        try {
            report = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        } catch (e) {
            continue;
        }
        for (const res of report.result || []) {
            if (typeof res.url !== 'string' || !res.url.startsWith('file://')) continue;
            const file = res.url.slice('file://'.length);
            if (!byFile.has(file)) byFile.set(file, new Map());
            const seen = byFile.get(file);
            for (const fn of res.functions || []) {
                const first = fn.ranges && fn.ranges[0];
                if (!first) continue;
                const key = (fn.functionName || '(anonymous)') + '@' + first.startOffset;
                const covered = first.count > 0;
                const prev = seen.get(key);
                seen.set(key, covered || (prev === true));
            }
        }
    }
    return { byFile, reports: files.length };
}

function measureModule(root, entry, opts) {
    const target = path.join(root, entry.file);
    const result = {
        file: entry.file,
        floor: Number(entry.floor),
        measured: Number(entry.measured),
        slack: Math.round((Number(entry.measured) - Number(entry.floor)) * 10) / 10,
        drivers: entry.drivers.slice(),
        covered: 0,
        total: 0,
        pct: 0,
        ok: false
    };
    const problems = [];
    if (!fs.existsSync(target)) {
        problems.push({
            code: 'MODULE_MISSING',
            file: entry.file,
            message: entry.file + ' does not exist, so its floor cannot be measured'
        });
        return { result, problems };
    }
    const dir = makeCoverageDir();
    try {
        for (const driver of entry.drivers) {
            const suite = path.join(root, driver);
            if (!fs.existsSync(suite)) {
                problems.push({
                    code: 'DRIVER_MISSING',
                    file: entry.file,
                    driver,
                    message: driver + ' does not exist: ' + entry.file + ' cannot be graded by a suite that is gone'
                });
                continue;
            }
            const run = cp.spawnSync(process.execPath, [suite], {
                cwd: root,
                env: childEnv(dir),
                encoding: 'utf8',
                timeout: opts.timeout
            });
            if (run.error || run.status !== 0) {
                // Name WHY it failed, not only that it did: a bare "exited 1"
                // sent one CI run hunting a floor that was never the problem.
                const detail = String((run.stderr || run.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '').slice(-300);
                problems.push({
                    code: 'DRIVER_FAILED',
                    file: entry.file,
                    driver,
                    status: run.status,
                    message: driver + ' exited ' + (run.error ? String(run.error.message) : String(run.status)) +
                        (detail ? ' (' + detail + ')' : '') +
                        ': a suite that fails halfway reports a smaller denominator, so the measurement is refused'
                });
            }
        }
        const { byFile, reports } = collect(dir);
        if (!reports) {
            problems.push({
                code: 'NO_COVERAGE_REPORT',
                file: entry.file,
                message: 'no V8 coverage report was written: this node does not honor NODE_V8_COVERAGE'
            });
            return { result, problems };
        }
        const seen = byFile.get(target);
        if (!seen || seen.size === 0) {
            problems.push({
                code: 'NOT_LOADED',
                file: entry.file,
                message: entry.file + ' was not loaded by any driver (' + entry.drivers.join(', ') +
                    '): measured coverage is unknown, not zero'
            });
            return { result, problems };
        }
        result.total = seen.size;
        result.covered = [...seen.values()].filter(Boolean).length;
        result.pct = Math.round((result.covered / result.total) * 1000) / 10;
        result.ok = problems.length === 0 && result.pct >= result.floor;
        if (problems.length === 0 && !result.ok) {
            problems.push({
                code: 'BELOW_FLOOR',
                file: entry.file,
                pct: result.pct,
                floor: result.floor,
                message: entry.file + ' is at ' + result.pct + '% function coverage (' +
                    result.covered + '/' + result.total + '), under its ' + result.floor + '% floor'
            });
        }
        return { result, problems };
    } finally {
        removeDir(dir);
    }
}

function printHuman(report) {
    if (report.ok) {
        console.log('COVERAGE: PASS (metric ' + report.metric + ', ' + report.modules.length +
            ' module(s), ' + report.suites + ' driver suite(s))');
    } else {
        console.log('COVERAGE: FAIL (' + report.problems.length + ' problem(s))');
    }
    for (const m of report.modules) {
        const mark = m.ok && !report.problems.some((p) => p.file === m.file) ? '✓' : '✗';
        console.log('  ' + mark + ' ' + m.file.padEnd(20) + String(m.covered).padStart(4) + '/' +
            String(m.total).padEnd(4) + String(m.pct).padStart(6) + '%  (floor ' + m.floor +
            '%, measured ' + m.measured + '%)');
    }
    for (const p of report.problems) {
        console.log('  ' + p.code + ': ' + p.message);
        // A CI reader sees the summary, not this log, so a refusal becomes an
        // annotation on the run and names the module and the number there.
        if (process.env.GITHUB_ACTIONS === 'true') {
            console.log('::error title=COVERAGE FLOOR::' + p.code + ': ' + String(p.message).replace(/\r?\n/g, ' '));
        }
    }
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) {
        console.error(opts.error + '\n\n' + usage());
        return 2;
    }
    if (opts.help) {
        console.log(usage());
        return 0;
    }
    const table = readTable(opts);
    const problems = table.problems.slice();
    const entries = [];
    table.modules.forEach((entry, index) => {
        const bad = validateModule(entry, index);
        if (bad) { problems.push(bad); return; }
        if (opts.modules && !opts.modules.some((want) => selected(entry.file, want))) return;
        entries.push(entry);
    });
    if (opts.modules && entries.length === 0 && problems.length === 0) {
        problems.push({
            code: 'NO_SUCH_MODULE',
            message: '--modules named nothing in the table: ' + opts.modules.join(', ')
        });
    }
    const modules = [];
    let suites = 0;
    for (const entry of entries) {
        const floor = opts.floor === null ? Number(entry.floor) : opts.floor;
        const outcome = measureModule(opts.root, { ...entry, floor }, opts);
        modules.push(outcome.result);
        suites += outcome.result.drivers.length;
        problems.push(...outcome.problems);
    }
    const report = {
        ok: problems.length === 0 && modules.every((m) => m.ok),
        metric: METRIC,
        maxSlackPoints: MAX_SLACK_POINTS,
        node: process.version,
        root: opts.root,
        table: table.source,
        suites,
        modules,
        problems
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = {
    MODULES,
    METRIC,
    DEFAULT_TIMEOUT_MS,
    MAX_SLACK_POINTS,
    collect,
    measureModule,
    validateModule,
    readTable,
    parseArgs,
    main
};
