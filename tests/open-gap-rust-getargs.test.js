#!/usr/bin/env node
/**
 * Open gap pin: legacy RustConnector getArgs/execute path.
 *
 * Rust has no interpreter for BaseConnector.execute()'s codeOrFile contract.
 * The old getArgs() returned rustc argv with a predictable
 * /tmp/vant-rust-<pid>-<ms> output path that was never cleaned up. The legacy
 * path now refuses typed; eval()/run() keep their private mkdtemp workflow.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RustConnector } = require('../lib/connectors/rust');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ' :: ' + ((e && e.stack) || e));
    }
}

(async () => {
    console.log('\nRust legacy getArgs/execute gap\n');

    await test('R1 getArgs refuses typed with NOT_IMPLEMENTED and names eval/run', () => {
        const r = new RustConnector();
        assert.throws(() => r.getArgs('/tmp/whatever.rs'), (e) => {
            assert.strictEqual(e.code, 'NOT_IMPLEMENTED');
            assert.match(e.message, /eval\(\) or run\(\)/);
            assert.match(e.message, /private temporary directory/);
            return true;
        });
    });

    await test('R2 direct execute rejects before spawning anything', async () => {
        const r = new RustConnector();
        const origLaunch = r._launch;
        let launched = false;
        try {
            r._launch = async () => {
                launched = true;
                return { code: 0, stdout: '', stderr: '', success: true };
            };
            await assert.rejects(() => r.execute('untrusted.rs'), (e) => e && e.code === 'NOT_IMPLEMENTED');
            assert.strictEqual(launched, false, 'execute reached _launch');
        } finally {
            r._launch = origLaunch;
        }
    });

    await test('R3 no predictable /tmp binary helper remains', () => {
        const r = new RustConnector();
        assert.strictEqual(typeof r._tmpBin, 'undefined',
            'predictable shared /tmp binary helper still exists');
    });

    await test('R4 control: run() still compiles into a removed mkdtemp dir', async () => {
        const r = new RustConnector();
        const origSpawn = r._spawn;
        let compileArgs = null;
        try {
            r._spawn = async (_cmd, args) => {
                compileArgs = args.slice();
                return { code: 1, stdout: '', stderr: 'control compile', success: false };
            };
            const res = await r.run('/tmp/control.rs', [], { timeout: 1000 });
            assert.strictEqual(res.success, false);
            const outIdx = compileArgs.indexOf('-o');
            const bin = compileArgs[outIdx + 1];
            const dir = path.dirname(bin);
            assert.notStrictEqual(dir, os.tmpdir(), 'run binary landed in shared /tmp');
            assert.ok(path.basename(dir).startsWith('vant-rust-run-'));
            assert.strictEqual(fs.existsSync(dir), false, 'run temp dir survived');
        } finally {
            r._spawn = origSpawn;
        }
    });

    console.log('\n  Passed: ' + passed + '  Failed: ' + failed);
    process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error(e && e.stack || e);
    process.exit(1);
});
