#!/usr/bin/env node
/**
 * T1229-VANT-KRDTE — data CLI argument and side-effect pins.
 *
 * Every case runs the real bin in a throwaway cwd. The suite pins:
 *   - brain-registry, lineage, stream, genesis and export reject unknown flags
 *     and extra positionals before any read/write action;
 *   - carrier plate/list refuse unknown flags and missing option values before
 *     defining a plate;
 *   - transform refuses unknown flags on gather/status/extract;
 *   - stego refuses missing option values and unknown flags before reading;
 *   - snapshot refuses a value flag with no value instead of taking the next
 *     flag as the output path;
 *   - traveler --help, unknown commands and read-only finger do not create the
 *     pin-ledger directory.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wave17-data-'));

function run(bin, args, opts = {}) {
    const cwd = opts.cwd || TMP;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        input: opts.input,
        env: {
            ...process.env,
            VANT_GATE_STRICT: '0',
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: 'wavev17data',
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            ...(opts.env || {})
        }
    });
    const out = (r.stdout || '') + (r.stderr || '');
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out };
}

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}
function refusal(name, bin, args, pattern, opts) {
    pin(name, () => {
        const r = run(bin, args, opts);
        assert.strictEqual(r.status, 2, `exit ${r.status} (want 2): ${r.out.slice(-240)}`);
        assert.ok(pattern.test(r.out), 'missing refusal text: ' + r.out.slice(-240));
    });
}

console.log('\nT1229-VANT-KRDTE wave v17 data CLI pins\n');

try {
    refusal('brain-registry list rejects an unknown flag',
        'brain-registry.js', ['list', '--bogus'], /Unknown option: --bogus/);
    refusal('brain-registry rejects an extra positional',
        'brain-registry.js', ['status', 'extra'], /Unexpected argument: extra/);
    pin('brain-registry list control still exits 0', () => {
        const r = run('brain-registry.js', ['list']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
    });

    refusal('lineage rejects an unknown flag',
        'lineage.js', ['trace', 'id', '--bogus'], /Unknown option: --bogus/);
    refusal('lineage rejects an extra positional',
        'lineage.js', ['trace', 'id', 'extra'], /Unexpected argument: extra/);
    pin('lineage trace control still reports absent lineage with exit 1', () => {
        const r = run('lineage.js', ['trace', 'id']);
        assert.strictEqual(r.status, 1, r.out.slice(-200));
        assert.ok(/no lineage recorded/.test(r.out), r.out.slice(-200));
    });

    refusal('stream list rejects an unknown flag',
        'stream.js', ['list', '--bogus'], /Unknown option: --bogus/);
    refusal('stream create rejects an extra positional',
        'stream.js', ['create', 's1', 'extra'], /Unexpected argument: extra/);
    refusal('stream push refuses a flag as data',
        'stream.js', ['push', 's1', '--bogus'], /Unknown option: --bogus/);
    refusal('stream delete refuses an unknown flag before deleting',
        'stream.js', ['delete', 'ghost', '--bogus'], /Unknown option: --bogus/);
    pin('stream list control still exits 0', () => {
        const r = run('stream.js', ['list']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
    });

    refusal('genesis status rejects an unknown flag',
        'genesis.js', ['status', '--bogus'], /Unknown option: --bogus/);
    refusal('genesis refuses a flag with no value',
        'genesis.js', ['create', '--name'], /Option --name needs a value/);
    refusal('genesis refuses an unknown flag before loading the lib',
        'genesis.js', ['create', '--name', 'n', '--bogus'], /Unknown option: --bogus/);
    refusal('genesis refuses an invalid port value',
        'genesis.js', ['create', '--name', 'n', '--joiner', 'j', '--port', 'nope'], /--port must be a whole number/);
    pin('genesis status control still exits 0', () => {
        const r = run('genesis.js', ['status']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
    });

    refusal('export verify rejects an unknown flag',
        'export.js', ['verify', 'missing', '--bogus'], /Unknown option: --bogus/);
    pin('export bundle rejects an unknown flag before creating the directory', () => {
        const outDir = path.join(TMP, 'export-out');
        const r = run('export.js', ['bundle', '--out', 'export-out', '--bogus']);
        assert.strictEqual(r.status, 2, `exit ${r.status}: ${r.out.slice(-200)}`);
        assert.ok(/Unknown option: --bogus/.test(r.out), r.out.slice(-200));
        assert.ok(!fs.existsSync(outDir), 'bundle directory was created on refusal');
    });
    pin('export verify control still runs and reports E_BUNDLE_ABSENT', () => {
        const r = run('export.js', ['verify', 'missing']);
        assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.out.slice(-200)}`);
        assert.ok(/E_BUNDLE_ABSENT/.test(r.out), r.out.slice(-200));
    });

    refusal('carrier list rejects an unknown flag',
        'carrier.js', ['list', '--bogus'], /Unknown option: --bogus/);
    refusal('carrier plate rejects an unknown flag before defining a plate',
        'carrier.js', ['plate', 'p1', 'full-object', '--bogus'], /Unknown option: --bogus/);
    refusal('carrier plate refuses an option with no value',
        'carrier.js', ['plate', 'p2', 'full-object', '--prefix'], /Option --prefix needs a value/);
    pin('carrier list control still exits 0', () => {
        const r = run('carrier.js', ['list']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
        assert.ok(/Carrier roster/.test(r.out), r.out.slice(-200));
    });

    refusal('transform status rejects an unknown flag',
        'transform.js', ['status', '--bogus'], /Unknown option: --bogus/);
    refusal('transform gather rejects an unknown flag before gathering',
        'transform.js', ['gather', '--bogus'], /Unknown option: --bogus/);
    refusal('transform extract rejects an unknown flag',
        'transform.js', ['extract', 'some.svg', '--bogus'], /Unknown option: --bogus/);
    pin('transform status control still exits 0', () => {
        const r = run('transform.js', ['status']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
        assert.ok(/SECURITY STATUS/.test(r.out), r.out.slice(-200));
    });

    refusal('stego snapshot refuses --output with no value',
        'stego.js', ['snapshot', '--output'], /Option --output needs a value/);
    refusal('stego capacity refuses an unknown flag before reading the image',
        'stego.js', ['capacity', '--image', 'nope.png', '--bogus'], /Unknown option: --bogus/);
    refusal('stego recover refuses short -i with no value',
        'stego.js', ['recover', '-i'], /Option -i needs a value/);

    pin('snapshot refuses --output followed by another flag without writing a stone', () => {
        const dir = fs.mkdtempSync(path.join(TMP, 'snap-'));
        const r = run('snapshot.js', ['--output', '--no-verify'], { cwd: dir });
        assert.strictEqual(r.status, 2, `exit ${r.status}: ${r.out.slice(-200)}`);
        assert.ok(/Option --output needs a value/.test(r.out), r.out.slice(-200));
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'snapshot left files behind: ' + fs.readdirSync(dir).join(','));
    });
    pin('snapshot --help control still exits 0', () => {
        const r = run('snapshot.js', ['--help']);
        assert.strictEqual(r.status, 0, r.out.slice(-200));
    });

    pin('traveler --help creates no pin-ledger directory', () => {
        const dir = fs.mkdtempSync(path.join(TMP, 'trav-help-'));
        const r = run('traveler.js', ['--help'], { cwd: dir });
        assert.strictEqual(r.status, 0, r.out.slice(-200));
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'traveler --help wrote: ' + fs.readdirSync(dir).join(','));
    });
    pin('traveler unknown command exits 2 and creates no directory', () => {
        const dir = fs.mkdtempSync(path.join(TMP, 'trav-unknown-'));
        const r = run('traveler.js', ['zzz-not-a-subcommand'], { cwd: dir });
        assert.strictEqual(r.status, 2, r.out.slice(-200));
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'traveler refusal wrote: ' + fs.readdirSync(dir).join(','));
    });
    pin('traveler read-only finger creates no pin-ledger directory', () => {
        const dir = fs.mkdtempSync(path.join(TMP, 'trav-finger-'));
        const r = run('traveler.js', ['finger'], { cwd: dir });
        assert.strictEqual(r.status, 0, r.out.slice(-200));
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'traveler finger wrote: ' + fs.readdirSync(dir).join(','));
    });
} finally {
    fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n=== T1229-VANT-KRDTE data CLI pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed ? 1 : 0);
