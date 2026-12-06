#!/usr/bin/env node
/**
 * Round 52 — the usage-exit scan attributed the wrong branch.
 *
 * `tests/cli-usage-exit.test.js` U1 has been red on a clean tree since before
 * round 50: it flagged `bin/notices.js:98`, a `bridge refused (not_found)` exit
 * 1 that sits two lines under a different branch's `Usage: vant notices bridge
 * <topic>` site. The scan looked back a flat three lines for any usage print,
 * so an unrelated branch's usage line made a runtime refusal look like a
 * usage-exit-1. The bin is right (measured: unknown subcommand -> 2, bridge
 * refusal -> 1, --help -> 0); the attribution was wrong.
 *
 * The fix lives in `tests/_cli-usage-scan.js` (one owner for the class scan and
 * these pins): the lookback stops at a statement boundary, so a usage print is
 * attributed to an exit only when they are in the same block or the same line
 * — the actual shape of the bug the sweep closed.
 *
 *   R52-C1 adjacent usage + exit 1 is still an offender (the class cannot reopen)
 *   R52-C2 same-line usage + exit 1 is still an offender
 *   R52-C3 ASI-style adjacent lines (no semicolons) are still offenders
 *   R52-C4 CONTROL an unrelated usage branch above a refusal exit is NOT an offender
 *   R52-C5 CONTROL a named runtime condition above the exit is exempt
 *   R52-C6 CONTROL usage exits 2 are never offenders
 *   R52-C7 the real bin/ tree scans clean, and notices.js is not in the list
 *   R52-C8 measured behaviour: notices usage=2, help=0, runtime refusal=1
 *
 * Run: node tests/audit-round52-cliusage.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { scanUsageExits, scanBinDir } = require('./_cli-usage-scan');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const NOTICES = path.join(BIN_DIR, 'notices.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message.split('\n')[0]);
    }
}

function notices(argv) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    return spawnSync(process.execPath, [NOTICES, ...argv], {
        cwd: ROOT, env, encoding: 'utf8', timeout: 30000
    });
}

console.log('\n=== round 52: usage-exit attribution ===\n');

test('R52-C1 adjacent usage + exit 1 is still an offender', () => {
    const src = [
        'if (!x) {',
        "    console.error('Usage: vant thing <arg>');",
        '    process.exit(1);',
        '}'
    ].join('\n');
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), ['fx.js:3']);
});

test('R52-C2 same-line usage + exit 1 is still an offender', () => {
    const src = "if (!x) { console.error('Usage: vant thing'); process.exit(1); }";
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), ['fx.js:1']);
});

test('R52-C3 ASI-style adjacent lines are still offenders', () => {
    const src = [
        "if (!x) console.error('Usage: vant thing')",
        'process.exit(1)'
    ].join('\n');
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), ['fx.js:2']);
});

test('R52-C4 CONTROL an unrelated usage branch above a refusal is not an offender', () => {
    const src = [
        "if (sub === 'bridge') {",
        "    if (!topic) { console.error('Usage: vant notices bridge <topic>'); process.exit(2); }",
        '    const r = bridgeDecision(topic);',
        "    if (!r.bridged) { console.error('bridge refused (' + r.reason + ')'); process.exit(1); }",
        '}'
    ].join('\n');
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), []);
});

test('R52-C5 CONTROL a named runtime condition above the exit is exempt', () => {
    const src = [
        'if (!file) {',
        "    console.error('Usage: vant img <file>'); // Input image not found",
        '    process.exit(1);',
        '}'
    ].join('\n');
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), []);
});

test('R52-C6 CONTROL usage exits 2 are never offenders', () => {
    const src = [
        'if (!x) {',
        "    console.error('Usage: vant thing <arg>');",
        '    process.exit(2);',
        '}'
    ].join('\n');
    assert.deepStrictEqual(scanUsageExits(src, 'fx.js'), []);
});

test('R52-C7 the real bin/ tree scans clean (no notices.js)', () => {
    const offenders = scanBinDir(BIN_DIR);
    assert.deepStrictEqual(offenders, [], 'offenders: ' + offenders.join(', '));
    assert(!offenders.some((o) => o.startsWith('notices.js:')), 'notices.js must not be an offender');
});

test('R52-C8 measured behaviour: notices usage=2, help=0, runtime refusal=1', () => {
    const help = notices(['--help']);
    assert.strictEqual(help.status, 0, '--help must exit 0, got ' + help.status);

    const unknown = notices(['frobnicate']);
    assert.strictEqual(unknown.status, 2, 'unknown subcommand must exit 2, got ' + unknown.status);
    assert(/Unknown subcommand/.test(unknown.stdout + unknown.stderr), 'unknown subcommand must say so');

    const missing = notices(['bridge']);
    assert.strictEqual(missing.status, 2, 'a missing <topic> must exit 2, got ' + missing.status);

    const refused = notices(['bridge', 'no-such-topic-xyz']);
    assert.strictEqual(refused.status, 1, 'a runtime refusal must exit 1, got ' + refused.status);
    assert(/bridge refused \(not_found\)/.test(refused.stdout + refused.stderr),
        'the refusal must name its reason: ' + (refused.stdout + refused.stderr).trim());
    assert(!/^Usage:/m.test(refused.stdout + refused.stderr), 'a runtime refusal is not a usage error');
});

console.log('\n=== round 52 cli-usage: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
