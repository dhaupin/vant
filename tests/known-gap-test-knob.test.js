#!/usr/bin/env node
/**
 * Known gap T1130-VANT-3R5HV: VANT_TEST / test.mode gates nothing.
 *
 * The knob was declared in ENV_REGISTRY and read by config.isTest(), but no
 * lib or bin module called isTest(). The retired surface is pinned here:
 *   - config has no isTest export;
 *   - test.mode is not in the registered environment inventory;
 *   - VANT_TEST is reported as an unknown env var, not a supported setting;
 *   - the config-reader scanner reports zero gaps.
 */
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const config = require(path.join(ROOT, 'lib', 'config'));
const { scan } = require(path.join(ROOT, 'scripts', 'scan-config-readers'));

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message.split('\n')[0]); }
}

test('config no longer exports the dead isTest() reader', () => {
    assert.strictEqual(typeof config.isTest, 'undefined');
});

test('test.mode is absent from ENV_REGISTRY', () => {
    const rows = config.envRegistry();
    assert.ok(!rows.some((r) => r.key === 'test.mode'), 'test.mode is still declared');
    assert.ok(!rows.some((r) => r.env === 'VANT_TEST'), 'VANT_TEST is still declared');
});

test('VANT_TEST is rejected as an unknown env var when set', () => {
    const out = execFileSync(process.execPath, ['-e',
        "process.stdout.write(JSON.stringify(require('./lib/config').unknownEnvVars().map(u=>u.env)))"
    ], {
        cwd: ROOT,
        env: { ...process.env, VANT_TEST: '1' },
        encoding: 'utf8',
        timeout: 30000
    });
    const flagged = JSON.parse(out.trim());
    assert.ok(flagged.includes('VANT_TEST'), 'VANT_TEST was silently accepted: ' + out);
});

test('the config-reader scan reports zero gaps', () => {
    const report = scan({ target: ROOT });
    assert.strictEqual(report.ok, true, JSON.stringify(report.findings));
    assert.deepStrictEqual((report.gaps || []).map((g) => g.key), []);
    assert.strictEqual(report.counts.unread, 0);
});

console.log('\n=== known-gap test knob: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
