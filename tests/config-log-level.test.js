#!/usr/bin/env node
/**
 * Round 25 (fourth finding) - a declared knob with no reader: the log level.
 *
 * `lib/config.js` declares VANT_LOG_LEVEL in the env map AND `log.level` in the
 * settings table, and exports `logLevel()`. Nothing ever called it:
 * `lib/audit.js` (the logger) held `_logLevel = 'info'` and only `setLevel()`
 * could move it, and no caller passed the config value. So an operator who set
 * `VANT_LOG_LEVEL=debug` - or `vant config set log.level debug` - got exactly
 * the same silence, and `VANT_LOG_LEVEL=error` still printed `[INFO]` lines.
 * Same class as pass 394's escrow budget: declared, stored, never consulted.
 *
 * The logger now resolves its level lazily from config (config requires audit,
 * so the require cannot be static) with a recursion guard; `setLevel()` still
 * wins, and an unrecognized value falls back to 'info' instead of silencing the
 * log.
 *
 * Run: node tests/config-log-level.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('log-level-' + process.pid);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

// The child runs with a CLEAN level env unless the case sets one.
function log(env, body) {
    const childEnv = { ...process.env, VANT_GATE_QUIET: '1' };
    delete childEnv.VANT_LOG_LEVEL;
    Object.assign(childEnv, env || {});
    const r = spawnSync(process.execPath, ['-e', `const a = require('./lib/audit'); ${body}`], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '', env: childEnv,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    return {
        code: r.status,
        out,
        debug: /\[DEBUG\]/.test(out),
        info: /\[INFO\]/.test(out),
        error: /\[ERROR\]/.test(out),
    };
}

const ALL = "a.debug('d'); a.info('i'); a.warn('w'); a.error('e');";

test('VANT_LOG_LEVEL=debug lets [DEBUG] through (was silently dropped)', () => {
    const r = log({ VANT_LOG_LEVEL: 'debug' }, ALL);
    assert.ok(r.debug, 'no [DEBUG] line with VANT_LOG_LEVEL=debug');
    assert.ok(r.info && r.error, 'debug must not suppress the higher levels');
});

test('VANT_LOG_LEVEL=error silences [INFO] and [DEBUG] (was ignored)', () => {
    const r = log({ VANT_LOG_LEVEL: 'error' }, ALL);
    assert.ok(!r.debug, '[DEBUG] leaked at level error');
    assert.ok(!r.info, '[INFO] leaked at level error - the knob is still unread');
    assert.ok(r.error, '[ERROR] must always print');
});

test('control: no knob keeps the info default', () => {
    const r = log({}, ALL);
    assert.ok(r.info, 'the default level lost [INFO]');
    assert.ok(!r.debug, 'the default level started printing [DEBUG]');
});

test('control: an unrecognized value falls back to info, never silences the log', () => {
    const r = log({ VANT_LOG_LEVEL: 'loud' }, ALL);
    assert.ok(r.info, 'a bogus level silenced the log');
    assert.ok(!r.debug, 'a bogus level turned on debug');
});

test('control: setLevel still wins over the config knob', () => {
    const r = log({ VANT_LOG_LEVEL: 'error' }, "a.setLevel('debug'); a.debug('after-set-level');");
    assert.ok(r.debug, 'setLevel no longer overrides the resolved level');
});

test('config.logLevel() validates its answer', () => {
    const config = require(path.join(ROOT, 'lib/config'));
    const good = spawnSync(process.execPath, ['-e', "console.log(require('./lib/config').logLevel())"], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '',
        env: { ...process.env, VANT_LOG_LEVEL: 'warn', VANT_GATE_QUIET: '1' },
    });
    assert.strictEqual((good.stdout || '').trim(), 'warn', `logLevel() answered ${(good.stdout || '').trim()}`);
    const bogus = spawnSync(process.execPath, ['-e', "console.log(require('./lib/config').logLevel())"], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '',
        env: { ...process.env, VANT_LOG_LEVEL: 'loud', VANT_GATE_QUIET: '1' },
    });
    assert.strictEqual((bogus.stdout || '').trim(), 'info', `a bogus level answered ${(bogus.stdout || '').trim()}`);
    assert.strictEqual(typeof config.logLevel(), 'string');
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
