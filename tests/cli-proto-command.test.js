#!/usr/bin/env node
/**
 * CLI command lookup pins (barrage fix).
 *
 * `COMMANDS[cmd]` used to resolve inherited Object.prototype members:
 * `vant constructor`, `vant toString` and `vant __proto__` passed the length
 * check, then crashed with a raw TypeError instead of the unknown-command
 * path. The dispatcher now uses an own-property lookup.
 *
 * Run: node tests/cli-proto-command.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');

let passed = 0;
let failed = 0;

function runCli(name) {
    return spawnSync(process.execPath, [BIN, name], {
        cwd: ROOT,
        env: { ...process.env, VANT_GATE_QUIET: '1' },
        encoding: 'utf8',
        timeout: 20000,
    });
}

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

(async () => {
    console.log('\nCLI COMMAND LOOKUP PINS\n');

    for (const name of ['constructor', 'toString', '__proto__']) {
        await pin('prototype member `' + name + '` takes the unknown-command path', () => {
            const r = runCli(name);
            const out = String(r.stdout || '') + '\n' + String(r.stderr || '');
            assert.strictEqual(r.status, 1, 'exit status was ' + r.status + ' output: ' + out.slice(0, 200));
            assert.ok(out.includes('Unknown command: ' + name), 'missing unknown-command line: ' + out.slice(0, 200));
            assert.ok(out.includes('vant help'), 'missing help hint: ' + out.slice(0, 200));
            assert.ok(!/TypeError|ERR_INVALID_ARG_TYPE/.test(out), 'raw TypeError leaked: ' + out.slice(0, 300));
            assert.ok(!/\n\s+at\s/.test(out), 'stack trace leaked: ' + out.slice(0, 300));
        });
    }

    await pin('control: an ordinary unknown command takes the same path', () => {
        const r = runCli('zz-not-a-command');
        const out = String(r.stdout || '') + '\n' + String(r.stderr || '');
        assert.strictEqual(r.status, 1, 'exit status was ' + r.status);
        assert.ok(out.includes('Unknown command: zz-not-a-command'), 'missing unknown-command line');
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
