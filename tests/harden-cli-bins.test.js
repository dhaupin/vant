#!/usr/bin/env node
/**
 * CLI hardening pins (T1096-VANT-NQSBT).
 *
 * Five classes found reading bin/:
 *
 *   A. Prototype lookup on a plain object map indexed by user input.
 *      `vant help constructor`, `vant error code toString`, `vant bump toString`,
 *      `vant conform --profile constructor`, `vant test constructor` and
 *      `vant tempo end constructor` all read inherited Object.prototype members
 *      instead of refusing the unknown name:
 *        - help printed "function Object() { [native code] }" or "[object Object]"
 *        - error printed "[Function: toString]" / native source
 *        - bump said "Would bump version (function toString() ...)" with exit 0
 *          (and `--yes` would fall through to the default patch bump)
 *        - conform crashed with ERR_INVALID_ARG_TYPE instead of usage exit 2
 *        - test-core crashed into a raw TypeError stack in the mode loop
 *        - tempo end called a prototype member "Budget not active"
 *      Each map lookup now asks own properties first.
 *
 *   B. A long help name printed the answer first, then threw a raw VantError
 *      stack from the trailing vaf.check. The length limit is now a usage
 *      refusal on stderr (exit 2) before any output.
 *
 *   C. `vant traveler <verb> --file <bad>` (verify, hop, attach, carry,
 *      replay) parsed the file without a guard, so malformed JSON or a
 *      missing file dumped Node's SyntaxError/ENOENT stack. `--stations` and
 *      `--template` had the same hole. One readJson helper now refuses typed
 *      with the file name and exit 1.
 *
 *   D. A brain file named `__proto__.json` set the prototype of the loaded
 *      model in bin/load.js and bin/node.js: `vant load public` printed an
 *      empty Files list and an inherited `Identity: pwn`. Both loaders now
 *      use null-prototype maps.
 *
 * All finding-shaped pins were measured against the pre-fix bins (they fail
 * there). Controls pin the help/error/bump/usage doors that must not move.
 *
 * Run: node tests/harden-cli-bins.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function run(bin, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(BIN_DIR, bin), ...args], {
        cwd: opts.cwd || ROOT,
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) },
        encoding: 'utf8',
        timeout: opts.timeout || 30000,
        input: opts.input
    });
    const stdout = r.stdout || '';
    const stderr = r.stderr || '';
    return { status: r.status, signal: r.signal, stdout, stderr, out: stdout + '\n' + stderr };
}

function tmpFixture() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-harden-'));
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* tmp */ }
}

function assertClean(output, label) {
    assert.ok(!/\n\s+at\s/.test(output), label + ' leaked a stack trace: ' + output.slice(0, 300));
    assert.ok(!/\b(SyntaxError|TypeError|VantError|ERR_INVALID_ARG_TYPE)\b/.test(output),
        label + ' leaked a raw error: ' + output.slice(0, 300));
}

(async () => {
    console.log('\n🛠  CLI BIN HARDENING PINS (T1096-VANT-NQSBT)\n');

    // ------------------------------------------------------------ A. help ---
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        pin('A1 vant help ' + name + ' answers the unknown name, not a prototype member', () => {
            const r = run('vant.js', ['help', name]);
            assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + ': ' + r.out.slice(0, 200));
            assert.ok(r.stdout.includes('No help entry for: vant ' + name),
                'missing unknown-name answer: ' + r.stdout.slice(0, 200));
            assert.ok(!/\[native code\]|\[object Object\]|\[Function:/.test(r.out),
                'prototype member leaked: ' + r.out.slice(0, 240));
            assertClean(r.out, 'help ' + name);
        });
    }

    pin('A1 control: vant help health still prints the health page', () => {
        const r = run('vant.js', ['help', 'health']);
        assert.strictEqual(r.status, 0);
        assert.ok(r.stdout.includes('Command: vant health'), 'missing command name');
        assert.ok(r.stdout.includes('vant health'), 'missing usage');
    });

    pin('B1 a help name over 20 chars is a usage refusal, not a printed answer plus a stack', () => {
        const name = 'a'.repeat(80);
        const r = run('vant.js', ['help', name]);
        assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status + ': ' + r.out.slice(0, 240));
        assert.ok(/too long|max 20/.test(r.stderr), 'missing refusal text: ' + r.stderr.slice(0, 200));
        assert.ok(!r.stdout.includes('No help entry'), 'printed an answer before refusing');
        assertClean(r.out, 'long help');
    });

    // -------------------------------------------------------- test-core ---
    for (const mode of ['constructor', 'toString', '__proto__']) {
        pin('A2 vant test ' + mode + ' is an unknown mode, not a prototype member', () => {
            const r = run('test-core.js', [mode]);
            assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status + ': ' + r.out.slice(0, 220));
            assert.ok(r.out.includes('Unknown mode: ' + mode), 'missing Unknown mode: ' + r.out.slice(0, 220));
            assert.ok(r.out.includes('Available modes: smoke, core, full'), 'missing mode list');
            assert.ok(r.out.includes('Usage: vant test [smoke|core|full]'), 'missing usage');
            assert.ok(r.out.includes('--help'), 'missing next step');
            assert.ok(!r.out.includes('No test files found'), 'prototype value was treated as a real mode');
            assertClean(r.out, 'test-core ' + mode);
        });
    }

    pin('A2 control: vant test --help still exits 0', () => {
        const r = run('test-core.js', ['--help']);
        assert.strictEqual(r.status, 0);
        assert.ok(r.stdout.includes('Usage: vant test [smoke|core|full]'));
    });

    // ----------------------------------------------------------- error ---
    pin('A3 vant error code/explain ignore prototype keys', () => {
        const code = run('vant.js', ['error', 'code', 'toString']);
        assert.strictEqual(code.status, 0);
        assert.ok(code.stdout.includes('Unknown code'), 'toString answered: ' + code.stdout.slice(0, 160));
        assert.ok(!/\[Function:|\[native code\]/.test(code.out), 'printable function leaked');

        const explain = run('vant.js', ['error', 'explain', 'constructor']);
        assert.strictEqual(explain.status, 0);
        assert.ok(explain.stdout.includes('Error constructor: Unknown - No description available'),
            'explain answered: ' + explain.stdout.slice(0, 180));
        assert.ok(!/\[native code\]/.test(explain.out), 'native source leaked');

        const proto = run('vant.js', ['error', 'code', '__proto__']);
        assert.strictEqual(proto.status, 0);
        assert.ok(proto.stdout.includes('Unknown code'), '__proto__ answered: ' + proto.stdout.slice(0, 160));
        assert.ok(!/\[Object:/.test(proto.out), 'prototype object leaked');
    });

    pin('A3 control: vant error code/explain still answer a real code', () => {
        const code = run('vant.js', ['error', 'code', 'NOT_FOUND']);
        assert.strictEqual(code.status, 0);
        assert.ok(code.stdout.includes('Error info: NOT_FOUND'));
        const explain = run('vant.js', ['error', 'explain', 'NOT_FOUND']);
        assert.strictEqual(explain.status, 0);
        assert.ok(explain.stdout.includes('Resource not found'));
    });

    // ------------------------------------------------------------ bump ---
    for (const name of ['toString', 'constructor']) {
        pin('A4 vant bump ' + name + ' refuses as an unknown bump type', () => {
            const r = run('bump.js', [name]);
            assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status + ': ' + r.out.slice(0, 200));
            assert.ok(r.stdout.includes('explicit bump type is required'), 'missing usage refusal: ' + r.out.slice(0, 200));
            assert.ok(!/\[native code\]|function /.test(r.out), 'prototype function leaked into the bump type');
        });
    }

    pin('A4 control: vant bump --major still previews the major bump', () => {
        const r = run('bump.js', ['--major']);
        assert.strictEqual(r.status, 0);
        assert.ok(r.stdout.includes('Would bump version (major)'));
    });

    // --------------------------------------------------------- conform ---
    pin('A5 vant conform --profile constructor is a usage refusal', () => {
        const r = run('conform.js', ['--profile', 'constructor']);
        assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status + ': ' + r.out.slice(0, 220));
        assert.ok(r.out.includes('unknown profile "constructor"'), 'missing unknown-profile text: ' + r.out.slice(0, 220));
        assert.ok(r.out.includes('iso9001, iso27001'), 'missing known profile list');
        assertClean(r.out, 'conform profile');
    });

    pin('A5 control: vant conform --profile nope still refuses with exit 2', () => {
        const r = run('conform.js', ['--profile', 'nope']);
        assert.strictEqual(r.status, 2);
        assert.ok(r.out.includes('unknown profile "nope"'));
    });

    // ---------------------------------------------------------- traveler ---
    pin('C1 traveler packet --file refuses malformed JSON without a SyntaxError stack', () => {
        const dir = tmpFixture();
        try {
            const bad = path.join(dir, 'bad.json');
            fs.writeFileSync(bad, '{bad json');
            const env = { VANT_BRAIN: '' };
            const commands = [
                ['hop', 'x', '--op', 'a', '--by', 'b', '--file', bad],
                ['verify', '--file', bad],
                ['attach', '--part', 'p', '--file', bad],
                ['carry', '--file', bad],
                ['replay', '--file', bad]
            ];
            for (const argv of commands) {
                const r = run('traveler.js', argv, { cwd: dir, env });
                const label = 'traveler ' + argv[0];
                assert.strictEqual(r.status, 1, label + ' expected exit 1, got ' + r.status + ': ' + r.out.slice(0, 200));
                assert.ok(r.out.includes('cannot read packet'), label + ' missing refusal: ' + r.out.slice(0, 200));
                assertClean(r.out, label);
            }
        } finally { cleanup(dir); }
    });

    pin('C1 traveler --stations and --template refuse malformed route files cleanly', () => {
        const dir = tmpFixture();
        try {
            const env = { VANT_BRAIN: '' };
            const open = run('traveler.js', ['open', '--title', 't'], { cwd: dir, env });
            assert.strictEqual(open.status, 0, 'traveler open failed: ' + open.out.slice(0, 200));

            const bad = path.join(dir, 'bad-route.json');
            fs.writeFileSync(bad, '{bad json');
            const stations = run('traveler.js', ['carry', '--stations', bad, '--stage', 'by=a,op=b'], { cwd: dir, env });
            assert.strictEqual(stations.status, 1, 'stations expected exit 1, got ' + stations.status);
            assert.ok(stations.out.includes('cannot read stations file'), 'missing stations refusal: ' + stations.out.slice(0, 200));
            assertClean(stations.out, 'traveler stations');

            const template = run('traveler.js', ['carry', '--template', bad, '--stage', 'by=a,op=b'], { cwd: dir, env });
            assert.strictEqual(template.status, 1, 'template expected exit 1, got ' + template.status);
            assert.ok(template.out.includes('cannot read template file'), 'missing template refusal: ' + template.out.slice(0, 200));
            assertClean(template.out, 'traveler template');
        } finally { cleanup(dir); }
    });

    pin('C1 control: traveler open still works in a clean tree', () => {
        const dir = tmpFixture();
        try {
            const r = run('traveler.js', ['open', '--title', 'control'], { cwd: dir, env: { VANT_BRAIN: '' } });
            assert.strictEqual(r.status, 0, 'traveler open failed: ' + r.out.slice(0, 200));
            assert.ok(r.stdout.includes('traveler OPENED'));
        } finally { cleanup(dir); }
    });

    // ------------------------------------------------------------ load ---
    pin('D1 a __proto__.json brain file is an own entry, not an inherited identity', () => {
        const dir = tmpFixture();
        try {
            fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'models', 'public', '__proto__.json'),
                JSON.stringify({ identity: { MODEL: 'pwn' } }));
            const r = run('load.js', ['public'], { cwd: dir, env: { VANT_BRAIN: '' } });
            assert.strictEqual(r.status, 0, 'load expected exit 0, got ' + r.status + ': ' + r.out.slice(0, 220));
            assert.ok(r.stdout.includes('Brain loaded: models/public'));
            assert.ok(/Files:\s*.*__proto__/.test(r.stdout), 'the file was not listed: ' + r.stdout.slice(0, 220));
            assert.ok(!/Identity:\s*pwn/.test(r.out), 'inherited identity spoofed the output: ' + r.out.slice(0, 220));
        } finally { cleanup(dir); }
    });

    pin('D1 VantNode.loadBrain keeps a __proto__.json file as an own entry', () => {
        const dir = tmpFixture();
        try {
            const modelsDir = path.join(dir, 'models', 'public');
            fs.mkdirSync(modelsDir, { recursive: true });
            fs.writeFileSync(path.join(modelsDir, '__proto__.json'),
                JSON.stringify({ identity: { MODEL: 'pwn' } }));
            const child = spawnSync(process.execPath, ['-e',
                'const { VantNode } = require(process.argv[1]);'
                + 'const brain = new VantNode({}).loadBrain();'
                + 'console.log(JSON.stringify({ keys: Object.keys(brain), identity: brain.identity || null }));',
                path.join(BIN_DIR, 'node.js')], {
                cwd: dir,
                env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: '', MODEL_PATH: modelsDir },
                encoding: 'utf8',
                timeout: 30000
            });
            assert.strictEqual(child.status, 0, 'child failed: ' + (child.stderr || '').slice(0, 240));
            const line = String(child.stdout || '').split('\n').reverse().find((l) => l.trim().startsWith('{'));
            assert.ok(line, 'no JSON line: ' + (child.stdout || '').slice(0, 240));
            const body = JSON.parse(line);
            assert.deepStrictEqual(body.keys, ['__proto__'], 'the file is not an own key');
            assert.strictEqual(body.identity, null, 'prototype inherited an identity');
        } finally { cleanup(dir); }
    });

    // ----------------------------------------------------------- tempo ---
    pin('A6 vant tempo end constructor reports an unknown budget, not a prototype member', () => {
        const dir = tmpFixture();
        try {
            const r = run('tempo.js', ['end', 'constructor'], { cwd: dir, env: { VANT_BRAIN: '' } });
            assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status + ': ' + r.out.slice(0, 200));
            assert.ok(r.out.includes('Unknown budget: constructor'), 'missing unknown-budget verdict: ' + r.out.slice(0, 200));
            assert.ok(!r.out.includes('Budget not active'), 'prototype member was called an inactive budget');
        } finally { cleanup(dir); }
    });

    pin('A6 control: vant tempo --help still exits 0', () => {
        const r = run('tempo.js', ['--help']);
        assert.strictEqual(r.status, 0);
        assert.ok(r.stdout.includes('Vant Tempo CLI'));
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${passed}`);
    console.log(`  Failed:  ${failed}`);
    console.log(`  Total:   ${passed + failed}\n`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
