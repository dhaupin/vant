#!/usr/bin/env node
/**
 * `vant test-all` must survive the at-rest posture a fresh install writes.
 *
 * Measured on the packed artifact (the release rehearsal's first full run): a
 * fresh `vant init` writes `VANT_STORAGE_ENCRYPT=required` into `.env`, the CLI
 * loads it, and `vant test-all` inherited it into every child. The checks grade
 * the PACKAGE's own tree, whose `models/public` template is plaintext source, so
 * the at-rest guard refused every corpus read:
 *
 *     Error: Plaintext at-rest file .../models/public/vant/_succession.json
 *     under encryption-on posture: refusing to read it in the clear.
 *
 * Five checks failed (`load` plus the four `search` ones) and `vant test-all`
 * exited 1 - on the documented release path, on every fresh encrypted install.
 * The posture of an INSTALL is `vant doctor`'s and `vant health`'s subject; a
 * self-test of the shipped package grades the package.
 *
 *   T1  posture on (the fresh-install shape): exit 0, `Failed: 0`   [fails pre-fix]
 *   T2  posture off (the plaintext shape): unchanged                [control]
 *   T3  the guard itself still refuses a plaintext read             [control]
 *
 * Run: node tests/test-all-encrypted-install.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TEST_ALL = path.join(ROOT, 'bin', 'test-all.js');
const TIMEOUT_MS = 180000;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + '\n      ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

// The child env is built here, not inherited: `VANT_BRAIN` from the runner would
// point the checks at an empty scratch brain and hide the template read this
// suite is about.
function childEnv({ posture }) {
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    if (posture) {
        env.VANT_STORAGE_ENCRYPT = 'required';
        env.VANT_STORAGE_KEY = crypto.randomBytes(32).toString('hex');
    }
    return env;
}

function runTestAll(env) {
    const r = spawnSync(process.execPath, [TEST_ALL], { encoding: 'utf8', timeout: TIMEOUT_MS, cwd: ROOT, env });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

(async () => {
    console.log('\n=== test-all under an at-rest posture ===\n');

    // test-all's own summary is `Passed: N/N` and a `Failed: N` block only when
    // something failed, so the verdict is the exit code plus N === M.
    const allPassed = (r) => {
        const m = r.out.match(/Passed: (\d+)\/(\d+)/);
        assert.ok(m, 'no Passed: N/M summary line in the output');
        return Number(m[1]) === Number(m[2]);
    };

    await test('T1 an encryption-on posture does not fail the package self-test', () => {
        const r = runTestAll(childEnv({ posture: true }));
        const failures = (r.out.match(/^\s+\u2717 .*$/gm) || []);
        assert.strictEqual(r.status, 0,
            'vant test-all exited ' + r.status + ' under VANT_STORAGE_ENCRYPT=required; failing checks: '
            + failures.slice(0, 6).join(' | '));
        assert.ok(allPassed(r), 'test-all reported failures under an encryption-on posture');
    });

    await test('T2 the plaintext posture is unchanged (control)', () => {
        const r = runTestAll(childEnv({ posture: false }));
        assert.strictEqual(r.status, 0, 'vant test-all exited ' + r.status + ' without an encryption posture');
        assert.ok(allPassed(r), 'test-all reported failures without an encryption posture');
    });

    // The fix must not widen the guard: a corpus read under the posture still
    // refuses, and the same read without the posture still works. Two directions,
    // because a guard that stopped refusing and a guard that always refuses are
    // both invisible to one.
    const searchUnder = (posture) => {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'search', 'github', '--mode', 'basic'],
            { encoding: 'utf8', timeout: 60000, cwd: ROOT, env: childEnv({ posture }) });
        return (r.stdout || '') + (r.stderr || '');
    };

    await test('T3 the at-rest guard still refuses a plaintext corpus read (control)', () => {
        assert.match(searchUnder(true), /Plaintext at-rest file/,
            'the guard no longer refuses a plaintext read under VANT_STORAGE_ENCRYPT=required');
        assert.doesNotMatch(searchUnder(false), /Plaintext at-rest file/,
            'the guard refuses a plaintext read with no posture set');
    });

    console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed > 0 ? 1 : 0);
})();
