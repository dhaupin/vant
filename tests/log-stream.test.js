#!/usr/bin/env node
/**
 * The log stream law: diagnostics go to stderr, stdout is the data channel.
 *
 * `lib/audit.js` defaulted `_logOutput` to `process.stdout`, so every
 * `audit.info/warn/error` line landed in the middle of whatever the process
 * was emitting as data. Two live symptoms:
 *
 *   - `bin/play --json` printed `[INFO] [CircuitBreaker] OPEN for ...` before
 *     its JSON, so the documented machine-readable output could not be parsed
 *     (world-reconnect R6 caught it).
 *   - an MCP stdio server uses stdout AS its JSON-RPC wire, so a single
 *     diagnostic line there desynchronises the client's framing.
 *
 * `bin/carrier.js` already reached for the fix by hand
 * (`setOutput(process.stderr)`); this makes stderr the default for everyone.
 *
 *   L1  a log line lands on stderr and stdout stays empty (DISCRIMINATING)
 *   L2  setOutput() still redirects - the override is intact (CONTROL)
 *   L3  a JSON payload plus a log line still parses as JSON (the contract)
 *
 * Run: node tests/log-stream.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function runChild(body) {
    const r = spawnSync(process.execPath, ['-e', body], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_LOG_LEVEL: 'debug' },
    });
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('L1: a log line lands on stderr, stdout stays empty', () => {
    const out = runChild("require('./lib/audit').info('breaker opened');");
    assert.ok(/breaker opened/.test(out.stderr), 'the log line did not reach stderr: ' + JSON.stringify(out.stderr.slice(0, 200)));
    assert.strictEqual(out.stdout, '', 'a diagnostic polluted stdout: ' + JSON.stringify(out.stdout.slice(0, 200)));
});

test('L2: setOutput() still redirects the log (CONTROL)', () => {
    const out = runChild("const a = require('./lib/audit'); a.setOutput(process.stdout); a.info('routed');");
    assert.ok(/routed/.test(out.stdout), 'setOutput no longer overrides the default');
});

test('L3: a JSON payload plus a log line still parses as JSON', () => {
    const out = runChild(
        "const a = require('./lib/audit'); a.info('noise before the payload');" +
        "process.stdout.write(JSON.stringify({ ok: true, acts: 1 }) + '\\n');" +
        "a.warn('noise after the payload');"
    );
    const lines = out.stdout.split('\n').filter((l) => l.trim());
    assert.strictEqual(lines.length, 1, 'stdout carried ' + lines.length + ' lines, expected only the payload: ' + JSON.stringify(out.stdout.slice(0, 300)));
    const parsed = JSON.parse(lines[0]);
    assert.strictEqual(parsed.ok, true, 'the payload did not survive the log lines');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
