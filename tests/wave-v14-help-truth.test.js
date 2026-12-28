#!/usr/bin/env node
/**
 * Wave v14 help/output truth receipts (T1213-VANT-KVFGC).
 *
 * C1  `vant transform --help` lists extract, restore and status verbs
 * C2  `vant health --quiet` renders only the verdict line, not the full report
 * C3  `vant update` no-network failure is human-readable, actionable and exits 1
 * C4  `vant audit` report derives the Node requirement from package.json/.nvmrc
 * C5  `scripts/release-dir-verify.js --help` names itself, not release-verify.js
 * C6  `scripts/history-paths.js` header states the real default exit on growth
 *
 * Run: node tests/wave-v14-help-truth.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function stripAnsi(text) {
    return String(text || '').replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'), '');
}

function runNode(args, opts) {
    return cp.spawnSync(process.execPath, args, {
        cwd: (opts && opts.cwd) || ROOT,
        encoding: 'utf8',
        timeout: 20000,
        env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }, (opts && opts.env) || {})
    });
}

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

console.log('\nWave v14 help/output truth receipts (T1213-VANT-KVFGC)\n');

test('C1 transform --help lists extract, restore and status', () => {
    const r = runNode([path.join(ROOT, 'bin', 'transform.js'), '--help']);
    const out = stripAnsi((r.stdout || '') + (r.stderr || ''));
    assert(r.status === 0, 'transform --help should exit 0, got ' + r.status);
    for (const verb of ['extract', 'restore', 'status']) {
        assert(new RegExp('\\b' + verb + '\\b').test(out), 'transform --help omits ' + verb + ':\n' + out);
    }
});

test('C2 health --quiet renders only the verdict line', () => {
    const { render } = require(path.join(ROOT, 'lib', 'health-human'));
    const report = {
        brainPath: '/private/vant',
        brainSource: 'models/state.json',
        brainPinned: false,
        checks: [
            { id: 'brain', status: 'ok', detail: 'Brain exists at /private/vant', data: { path: '/private/vant', markers: true } },
            { id: 'dirs', status: 'ok', detail: 'Directories OK' }
        ]
    };
    const full = stripAnsi(render(report).text);
    const quiet = stripAnsi(render(report, { quiet: true }).text);
    assert(full.includes('Model:'), 'control: the default report prints section details');
    assert(quiet.includes('Health: OK'), 'quiet output must still carry the verdict:\n' + quiet);
    assert(!quiet.includes('Model:'), 'quiet output must omit section details:\n' + quiet);
    assert(quiet.trim().split('\n').length === 1, 'quiet output must be one line:\n' + quiet);
    const dir = tempDir('vant-hq-');
    try {
        const cli = runNode([path.join(ROOT, 'bin', 'health.js'), '--quiet'], { cwd: dir });
        const lines = stripAnsi(cli.stdout || '').trim().split('\n').filter(Boolean);
        assert(lines.length === 1 && /Health:/.test(lines[0]), 'CLI --quiet must print one verdict line, got: ' + lines.join(' | '));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('C3 update no-network failure is readable with a next step and exit 1', () => {
    const dir = tempDir('vant-upd-');
    try {
        const r = runNode([path.join(ROOT, 'bin', 'update.js')], { cwd: dir });
        const out = (r.stdout || '') + (r.stderr || '');
        assert(r.status === 1, 'update failure should exit 1, got ' + r.status + ': ' + out);
        assert(/could not check for updates/i.test(out), 'failure must say what went wrong:\n' + out);
        assert(/Next step:/i.test(out), 'failure must give a next step:\n' + out);
        assert(!/\{"error":/.test(out), 'failure must not print the raw logger JSON:\n' + out);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('C4 audit report derives Node requirement from package.json and .nvmrc', () => {
    const { generateAuditReport } = require(path.join(ROOT, 'lib', 'audit-report'));
    const real = generateAuditReport({ root: ROOT, date: '2026-12-28' });
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const nvmrc = fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    const expected = '| Node | ' + pkg.engines.node + ' (.nvmrc ' + nvmrc + ') |';
    assert(real.report.includes(expected), 'report should contain ' + expected + '\nnode row: ' + (real.report.match(/^\| Node .*$/m) || ['missing'])[0]);
    assert(!/Node \| 18\+/.test(real.report), 'report must not carry the stale Node 18+ row');

    const fake = tempDir('vant-audit-node-');
    try {
        fs.mkdirSync(path.join(fake, 'lib'));
        fs.mkdirSync(path.join(fake, 'bin'));
        fs.writeFileSync(path.join(fake, 'lib', 'solo.js'), 'module.exports = 1;\n');
        fs.writeFileSync(path.join(fake, 'bin', 'tool.js'), '#!/usr/bin/env node\n');
        fs.writeFileSync(path.join(fake, 'package.json'), JSON.stringify({
            name: 'fake-vant', version: '9.9.9', engines: { node: '>=22 <25' }, dependencies: {}, repository: 'https://github.com/example/fake.git'
        }));
        fs.writeFileSync(path.join(fake, '.nvmrc'), '22\n');
        const out = generateAuditReport({ root: fake, date: '2026-12-28' });
        assert(out.report.includes('| Node | >=22 <25 (.nvmrc 22) |'), 'isolated report should use its own package.json and .nvmrc:\n' + out.report);
    } finally {
        fs.rmSync(fake, { recursive: true, force: true });
    }
});

test('C5 release-dir-verify --help names itself', () => {
    const r = runNode([path.join(ROOT, 'scripts', 'release-dir-verify.js'), '--help']);
    const out = stripAnsi((r.stdout || '') + (r.stderr || ''));
    assert(r.status === 0, 'release-dir-verify --help should exit 0, got ' + r.status);
    assert(out.includes('scripts/release-dir-verify.js'), 'help must name release-dir-verify.js:\n' + out);
    assert(!out.includes('scripts/release-verify.js'), 'help must not name the other script:\n' + out);
});

test('C6 history-paths header states the default exit on growth', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'history-paths.js'), 'utf8');
    assert(!/node scripts\/history-paths\.js\s+# report, exit 0/.test(src), 'header must not claim report mode exits 0');
    assert(/node scripts\/history-paths\.js\s+# report; exit 1 on growth or rot/.test(src), 'header should state the real default exit');
});

// C3 returns a Promise; run after the synchronous checks.
(async () => {
    const { checkForUpdate } = require(path.join(ROOT, 'lib', 'update'));
    const result = await checkForUpdate();
    if (!(result.ok === false && typeof result.error === 'string' && result.error.length > 0)) {
        console.log('  \u2717 C3b checkForUpdate reports failure details: ' + JSON.stringify(result));
        failed++;
        failures.push('C3b checkForUpdate reports failure details');
    } else {
        passed++;
        console.log('  \u2713 C3b checkForUpdate reports failure details');
    }
    console.log('\nRESULTS: ' + passed + ' passed, ' + failed + ' failed');
    if (failed) console.error('failed: ' + failures.join('; '));
    process.exit(failed ? 1 : 0);
})();
