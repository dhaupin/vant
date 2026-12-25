#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-cli-compute-legal');

/**
 * Compute and Legal CLI regression pins.
 *
 * `bin/compute.js` used to call `compute.run(lang, code)` - a script-path API -
 * with a language name and source text, so every invocation failed. It now
 * routes both `run` and `eval` through `compute.evaluate(code, { lang })`,
 * handles `help`, and refuses an unknown verb with exit 2.
 *
 * `bin/legal.js` used to print placeholder lines for every action. It is now a
 * thin wrapper over `lib/legal`: status, gate checks, compliance audit, quick
 * reference, report, and LEGAL.md text. The legal module is dormant by default,
 * so every valid gate answers `allowed: true` with exit 0.
 *
 * The shipped LEGAL.md has no section headings, so help offers only the full
 * `legal text` document. The full document is the success path; an unknown
 * section argument is refused with exit 1.
 *
 * Run: node tests/cli-compute-legal.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-compute-legal-cli-'));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function cli(bin, args) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: CWD,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
    if (r.error) throw r.error;
    return r;
}

function parseStdout(r) {
    try {
        return JSON.parse(r.stdout);
    } catch (e) {
        throw new Error('stdout is not JSON: ' + JSON.stringify(String(r.stdout).slice(0, 200)));
    }
}

console.log('\n▶ COMPUTE + LEGAL CLI PINS\n');

// ---------------------------------------------------------------- compute ---

test('compute help exits 0 and names run, eval, list, and status', () => {
    for (const argv of [['--help'], ['help']]) {
        const r = cli('compute.js', argv);
        assert.strictEqual(r.status, 0, 'exit status for ' + argv.join(' ') + ': ' + r.stderr);
        assert.ok(/Usage:/.test(r.stdout), 'help lost its Usage block');
        assert.ok(/compute eval <lang> <code>/.test(r.stdout), 'help does not show eval');
        assert.ok(/compute run <lang> <code>/.test(r.stdout), 'help does not show run');
        assert.ok(/compute list/.test(r.stdout) && /compute status/.test(r.stdout), 'help does not show list/status');
    }
});

test('compute eval node returns the evaluated output', () => {
    const r = cli('compute.js', ['eval', 'node', '1+2']);
    assert.strictEqual(r.status, 0, 'eval failed: ' + r.stderr.slice(-300));
    const result = parseStdout(r);
    assert.strictEqual(result.success, true, 'eval did not succeed: ' + JSON.stringify(result));
    assert.strictEqual(String(result.stdout).trim(), '3', 'eval stdout mismatch: ' + JSON.stringify(result.stdout));
});

test('compute run node also returns evaluated output (not the broken script-path call)', () => {
    const r = cli('compute.js', ['run', 'node', 'console.log(6*7)']);
    assert.strictEqual(r.status, 0, 'run failed: ' + r.stderr.slice(-300));
    const result = parseStdout(r);
    assert.strictEqual(result.success, true, 'run did not succeed: ' + JSON.stringify(result));
    assert.strictEqual(String(result.stdout).trim(), '42', 'run stdout mismatch: ' + JSON.stringify(result.stdout));
});

test('compute list exits 0 and lists the node connector', () => {
    const r = cli('compute.js', ['list']);
    assert.strictEqual(r.status, 0, 'list failed: ' + r.stderr.slice(-300));
    assert.ok(/^Available connectors: /.test(r.stdout), 'list output shape: ' + r.stdout.slice(0, 120));
    assert.ok(/(?:^|, )node(?:,|$)/.test(r.stdout.trim()), 'list omitted node: ' + r.stdout.slice(0, 120));
});

test('compute status exits 0 and returns the compute status object', () => {
    const r = cli('compute.js', ['status']);
    assert.strictEqual(r.status, 0, 'status failed: ' + r.stderr.slice(-300));
    const prefix = 'Compute status: ';
    assert.ok(r.stdout.startsWith(prefix), 'status output shape: ' + r.stdout.slice(0, 120));
    const status = JSON.parse(r.stdout.slice(prefix.length));
    assert.strictEqual(status.name, 'Compute', 'status lost its name');
    assert.ok(Array.isArray(status.available) && status.available.includes('node'), 'status omitted node from available');
});

test('compute unknown subcommand exits 2 with a stderr refusal', () => {
    const r = cli('compute.js', ['bogus']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert.ok(/Unknown subcommand: bogus/.test(r.stderr), 'stderr did not name the unknown verb: ' + r.stderr.slice(-200));
    assert.strictEqual(r.stdout.trim(), '', 'refusal wrote to stdout');
});

test('compute missing language or code exits 2 with usage on stderr', () => {
    for (const argv of [['eval'], ['eval', 'node'], ['run']]) {
        const r = cli('compute.js', argv);
        assert.strictEqual(r.status, 2, argv.join(' ') + ': expected exit 2, got ' + r.status);
        assert.ok(/Usage: vant compute <run\|eval> <lang> <code>/.test(r.stderr),
            argv.join(' ') + ': stderr lost usage: ' + r.stderr.slice(-200));
        assert.strictEqual(r.stdout.trim(), '', argv.join(' ') + ': refusal wrote to stdout');
    }
});

// ------------------------------------------------------------------ legal ---

test('legal help exits 0 and prints usage', () => {
    for (const argv of [['--help'], ['help']]) {
        const r = cli('legal.js', argv);
        assert.strictEqual(r.status, 0, 'exit status for ' + argv.join(' ') + ': ' + r.stderr);
        assert.ok(/Usage:/.test(r.stdout), 'help lost its Usage block');
        assert.ok(/legal status/.test(r.stdout), 'help does not show status');
        assert.ok(/legal check <gate>/.test(r.stdout), 'help does not show check');
        assert.ok(/legal text/.test(r.stdout), 'help does not show text');
    }
});

test('legal status returns the JSON status object', () => {
    const r = cli('legal.js', ['status']);
    assert.strictEqual(r.status, 0, 'status failed: ' + r.stderr.slice(-300));
    const status = parseStdout(r);
    assert.strictEqual(status.name, 'Legal', 'status lost its name');
    assert.strictEqual(status.version, '1.1', 'status version mismatch');
    assert.strictEqual(status.active, false, 'legal module must stay dormant by default');
    assert.strictEqual(status.blockLevel, 'none', 'blockLevel mismatch');
    assert.ok(status.gates && status.gates.canUse && status.gates.canUse.allowed === true, 'canUse gate missing');
    assert.ok(status.gates.canDistribute && status.gates.canDistribute.allowed === true, 'canDistribute gate missing');
    assert.ok(status.gates.canCommercial && status.gates.canCommercial.allowed === true, 'canCommercial gate missing');
});

test('legal report returns the same JSON status object', () => {
    const status = parseStdout(cli('legal.js', ['status']));
    const r = cli('legal.js', ['report']);
    assert.strictEqual(r.status, 0, 'report failed: ' + r.stderr.slice(-300));
    const report = parseStdout(r);
    assert.deepStrictEqual(Object.keys(report).sort(), Object.keys(status).sort(), 'report shape differs from status');
    assert.strictEqual(report.name, 'Legal', 'report name mismatch');
    assert.strictEqual(report.active, false, 'report active mismatch');
});

test('legal audit prints the compliance verdict', () => {
    const r = cli('legal.js', ['audit']);
    assert.strictEqual(r.status, 0, 'audit failed: ' + r.stderr.slice(-300));
    const audit = parseStdout(r);
    assert.strictEqual(audit.legalExists, true, 'LEGAL.md not found');
    assert.strictEqual(audit.licenseExists, true, 'LICENSE not found');
    assert.strictEqual(audit.status, 'DORMANT', 'audit status must be DORMANT by default');
    assert.strictEqual(audit.enforcing, false, 'audit enforcing must be false by default');
    assert.strictEqual(audit.version, '1.1', 'audit version mismatch');
});

test('legal license prints the quick reference object', () => {
    const r = cli('legal.js', ['license']);
    assert.strictEqual(r.status, 0, 'license failed: ' + r.stderr.slice(-300));
    const ref = parseStdout(r);
    assert.strictEqual(ref.openSource, true, 'quick ref openSource mismatch');
    assert.strictEqual(ref.publicForkRebrand, false, 'quick ref publicForkRebrand mismatch');
    assert.strictEqual(ref.attribution, true, 'quick ref attribution mismatch');
});

test('legal check accepts all four gates and returns JSON with gate and allowed', () => {
    for (const gate of ['use', 'distribute', 'commercial', 'compliant']) {
        const r = cli('legal.js', ['check', gate]);
        assert.strictEqual(r.status, 0, gate + ': check failed: ' + r.stderr.slice(-200));
        assert.deepStrictEqual(parseStdout(r), { gate, allowed: true }, gate + ': unexpected check answer');
    }
});

test('legal check refuses a missing or unknown gate with exit 2', () => {
    for (const argv of [['check'], ['check', 'bogus']]) {
        const r = cli('legal.js', argv);
        assert.strictEqual(r.status, 2, argv.join(' ') + ': expected exit 2, got ' + r.status);
        assert.ok(/Usage: vant legal check <use\|distribute\|commercial\|compliant>/.test(r.stderr),
            argv.join(' ') + ': stderr lost usage: ' + r.stderr.slice(-200));
        assert.strictEqual(r.stdout.trim(), '', argv.join(' ') + ': refusal wrote to stdout');
    }
});

test('legal text prints the full LEGAL.md document', () => {
    const r = cli('legal.js', ['text']);
    assert.strictEqual(r.status, 0, 'text failed: ' + r.stderr.slice(-300));
    assert.ok(/^# License Agreement & Legal Framework/.test(r.stdout), 'text did not start with the LEGAL.md heading');
    assert.ok(r.stdout.length > 1000, 'text output looks truncated: ' + r.stdout.length);
});

test('legal text refuses a missing section with exit 1', () => {
    const r = cli('legal.js', ['text', '9999']);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
    assert.ok(/Section not found/.test(r.stderr), 'stderr lost the refusal: ' + r.stderr.slice(-200));
    assert.strictEqual(r.stdout.trim(), '', 'refusal wrote to stdout');
});

test('legal unknown subcommand exits 2 and writes usage to stderr', () => {
    const r = cli('legal.js', ['bogus']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert.ok(/Vant Legal CLI/.test(r.stderr), 'stderr lost usage: ' + r.stderr.slice(0, 200));
    assert.ok(/Usage:/.test(r.stderr), 'stderr lost Usage block');
    assert.strictEqual(r.stdout.trim(), '', 'refusal wrote to stdout');
});

console.log('\n=== compute + legal CLI pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
try { fs.rmSync(CWD, { recursive: true, force: true }); } catch (e) { /* best effort */ }
process.exit(failed ? 1 : 0);
