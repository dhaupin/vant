#!/usr/bin/env node
/**
 * T1240-VANT-XZK74 wave v20 hunt pins.
 *
 * Four concrete CLI bugs in commands outside the other wave-v20 owners:
 *   H1 format: options were accepted as content, --help after a verb was
 *      ignored, missing/invalid arguments exited without usage, and a missing
 *      pipeline file leaked a raw Node stack trace.
 *   H2 traveler: unknown options and extra positionals were ignored, missing
 *      option values fell through to defaults, and `open --help` persisted a
 *      traveler. Help and refusals must exit 0/2 and write nothing.
 *   H3 geometry: extra arguments were ignored on stats/retrieve/locate/generate
 *      and an unknown pattern type printed a fake success.
 *   H4 qos/rate: extra arguments and unknown flags were ignored (qos reset even
 *      reset the circuit on `--bogus`), and a qos runtime error exited 0.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v20-hunt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-w20-hunt-'));
process.once('exit', () => {
    try { fs.rmSync(BASE, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function tmp(prefix) {
    return fs.mkdtempSync(path.join(BASE, prefix + '-'));
}

function run(bin, argv, opts = {}) {
    const cwd = opts.cwd || tmp('cwd');
    const env = Object.assign({
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: cwd,
        TMPDIR: cwd,
        TMP: cwd,
        TEMP: cwd,
        VANT_NODE_PARITY: 'off',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1'
    }, opts.env || {});
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...argv], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function assertNoStack(r, label) {
    assert.ok(!/\n\s+at\s+/.test(r.out), label + ' leaked a stack trace: ' + r.out.slice(0, 300));
}

(async () => {
    console.log('\nT1240-VANT-XZK74 wave v20 hunt pins\n');

    await check('H1 format refuses options as data, uses help precedence, and reports file errors cleanly', () => {
        const dir = tmp('format');
        const bad = run('format.js', ['detect', '--bogus'], { cwd: dir });
        assert.strictEqual(bad.code, 2, 'detect --bogus exit ' + bad.code + ': ' + bad.out.slice(0, 200));
        assert.match(bad.stderr, /Unknown option: --bogus/);
        assert.match(bad.stderr, /Usage: vant format detect <string>/);
        assert.strictEqual(bad.stdout.trim(), '', 'refusal printed content');

        const help = run('format.js', ['detect', '--help'], { cwd: dir });
        assert.strictEqual(help.code, 0, 'detect --help exit ' + help.code);
        assert.match(help.stdout, /Vant Format CLI/);
        assert.match(help.stdout, /detect <string>/);

        const missingArg = run('format.js', ['serialize'], { cwd: dir });
        assert.strictEqual(missingArg.code, 2, 'serialize without argument exit ' + missingArg.code);
        assert.match(missingArg.stderr, /Usage: vant format serialize <obj>/);

        const invalid = run('format.js', ['serialize', '{bad'], { cwd: dir });
        assert.strictEqual(invalid.code, 2, 'invalid JSON exit ' + invalid.code);
        assert.match(invalid.stderr, /Invalid JSON:/);
        assert.strictEqual(invalid.stdout.trim(), '', 'invalid JSON printed output');

        const extra = run('format.js', ['detect-path', 'a.json', 'extra'], { cwd: dir });
        assert.strictEqual(extra.code, 2, 'detect-path extra exit ' + extra.code);
        assert.match(extra.stderr, /Unexpected argument: extra/);

        const missingFile = run('format.js', ['pipeline', path.join(dir, 'missing.json')], { cwd: dir });
        assert.strictEqual(missingFile.code, 1, 'missing pipeline file exit ' + missingFile.code);
        assert.match(missingFile.stderr, /Could not read file/);
        assert.match(missingFile.stderr, /Check the path and try again/);
        assertNoStack(missingFile, 'format pipeline missing file');

        const control = run('format.js', ['serialize', '{"a":1}'], { cwd: dir });
        assert.strictEqual(control.code, 0, 'serialize control exit ' + control.code + ': ' + control.out.slice(0, 200));
        assert.match(control.stdout, /"a": 1/);
    });

    await check('H2 traveler help and bad flags exit cleanly without writing a ledger', () => {
        const dir = tmp('traveler');
        const env = { VANT_BRAIN: 'w20-hunt-traveler' };
        const help = run('traveler.js', ['open', '--help'], { cwd: dir, env });
        assert.strictEqual(help.code, 0, 'open --help exit ' + help.code + ': ' + help.out.slice(0, 200));
        assert.match(help.stdout, /Usage: vant traveler/);
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'help wrote files: ' + fs.readdirSync(dir).join(','));

        const refusals = [
            [['open', '--bogus'], /unknown option "--bogus"/],
            [['open', '--title'], /option --title needs a value/],
            [['open', '--data', 'not-kv'], /wants key=value/],
            [['status', '--bogus'], /unknown option "--bogus"/],
            [['status', 'a', 'b'], /unexpected argument "b"/],
            [['ledger', 'a', 'b'], /unexpected argument "b"/],
            [['hop', '--file'], /option --file needs a value/]
        ];
        for (const [argv, pattern] of refusals) {
            const r = run('traveler.js', argv, { cwd: dir, env });
            assert.strictEqual(r.code, 2, 'traveler ' + argv.join(' ') + ' exit ' + r.code + ': ' + r.out.slice(0, 200));
            assert.match(r.stderr, pattern, 'traveler ' + argv.join(' ') + ' missing ' + pattern);
            assert.match(r.stderr, /Usage: vant traveler/);
            assert.deepStrictEqual(fs.readdirSync(dir), [], 'traveler ' + argv.join(' ') + ' wrote files: ' + fs.readdirSync(dir).join(','));
        }

        const opened = run('traveler.js', ['open', '--title', 'hunt job', '--data', 'k=v'], { cwd: dir, env });
        assert.strictEqual(opened.code, 0, 'traveler open control exit ' + opened.code + ': ' + opened.out.slice(0, 300));
        assert.match(opened.stdout, /traveler OPENED/);
        assert.ok(fs.existsSync(path.join(dir, 'models', 'private', 'w20-hunt-traveler', 'state', 'traveler-ledger.json')),
            'traveler open control wrote no ledger');
    });

    await check('H3 geometry refuses extra arguments and unknown pattern types', () => {
        const dir = tmp('geometry');
        const env = { VANT_BRAIN: 'w20-hunt-geometry' };
        const refusals = [
            [['stats', 'junk'], /Unexpected argument: junk/],
            [['retrieve', 'k', 'extra'], /Unexpected argument: extra/],
            [['locate', '1-12345-67890-5', 'extra'], /Unexpected argument: extra/],
            [['generate', 'x', 'nope'], /Unknown pattern type: nope/]
        ];
        for (const [argv, pattern] of refusals) {
            const r = run('geometry.js', argv, { cwd: dir, env });
            assert.strictEqual(r.code, 2, 'geometry ' + argv.join(' ') + ' exit ' + r.code + ': ' + r.out.slice(0, 200));
            assert.match(r.stderr, pattern);
            assert.strictEqual(r.stdout.trim(), '', 'geometry refusal printed success output');
        }
        const stats = run('geometry.js', ['stats'], { cwd: dir, env });
        assert.strictEqual(stats.code, 0, 'geometry stats control exit ' + stats.code + ': ' + stats.out.slice(0, 200));
        assert.match(stats.stdout, /Geometry modules:/);
        const gen = run('geometry.js', ['generate', 'x', 'spiral'], { cwd: dir, env });
        assert.strictEqual(gen.code, 0, 'geometry generate control exit ' + gen.code);
        assert.match(gen.stdout, /Generating spiral pattern: x/);
    });

    await check('H4 qos and rate refuse extra arguments and unknown options before doing work', () => {
        const dir = tmp('qos-rate');
        const qosCases = [
            [['status', 'junk'], /Unexpected argument: junk/],
            [['reset', '--bogus'], /Unknown option: --bogus/]
        ];
        for (const [argv, pattern] of qosCases) {
            const r = run('qos.js', argv, { cwd: dir });
            assert.strictEqual(r.code, 2, 'qos ' + argv.join(' ') + ' exit ' + r.code + ': ' + r.out.slice(0, 200));
            assert.match(r.stderr, pattern);
            assert.strictEqual(r.stdout.trim(), '', 'qos refusal printed output');
        }
        const qosStats = run('qos.js', ['stats'], { cwd: dir });
        assert.strictEqual(qosStats.code, 0, 'qos stats control exit ' + qosStats.code + ': ' + qosStats.out.slice(0, 200));
        assert.match(qosStats.stdout, /QoS statistics:/);

        const rateCases = [
            [['status', '--bogus'], /Unknown option: --bogus/],
            [['reset', '--bogus'], /Unknown option: --bogus/],
            [['reset', 'a', 'b'], /Unexpected argument: b/]
        ];
        for (const [argv, pattern] of rateCases) {
            const r = run('rate.js', argv, { cwd: dir });
            assert.strictEqual(r.code, 2, 'rate ' + argv.join(' ') + ' exit ' + r.code + ': ' + r.out.slice(0, 200));
            assert.match(r.stderr, pattern);
        }
        const rateStatus = run('rate.js', ['status'], { cwd: dir });
        assert.strictEqual(rateStatus.code, 0, 'rate status control exit ' + rateStatus.code + ': ' + rateStatus.out.slice(0, 200));
        assert.match(rateStatus.stdout, /Rate Limit Status/);
        const reset = run('rate.js', ['reset', 'client-a'], { cwd: dir });
        assert.strictEqual(reset.code, 0, 'rate reset control exit ' + reset.code);
        assert.match(reset.stdout, /Rate limit reset for: client-a/);
    });

    console.log('\n=== T1240-VANT-XZK74 wave v20 hunt pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
