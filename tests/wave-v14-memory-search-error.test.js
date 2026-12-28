#!/usr/bin/env node
/**
 * Wave v14 CLI bug receipts (T1211-VANT-5ES2S).
 *
 * R1  `vant memory learn k` with no content is a usage error and writes nothing
 * R2  `vant search` with no query is a usage error, while --help stays 0
 * R3  `vant vaf unblock --help` prints usage and never unblocks "--help"
 * R4  `vant error explain` resolves known codes by value and name, with descriptions
 * R5  `vant error explain` refuses an unknown code-shaped token (nonzero)
 * R6  `vant onboard read nope.md` names the next step (`vant onboard files`)
 *
 * Run: node tests/wave-v14-memory-search-error.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const roots = [];
let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function includes(haystack, needle, msg) {
    if (!String(haystack).includes(needle)) throw new Error((msg || 'missing text') + ': ' + needle);
}

function makeWorld() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wave14-g3-'));
    roots.push(root);
    const brain = path.join(root, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    fs.writeFileSync(path.join(brain, 'identity.md'), '# Identity\n\nWave v14 scratch brain.\n');
    return root;
}

function envFor(extra) {
    const env = Object.assign({}, process.env, { VANT_BRAIN: 'vant', VANT_GATE_QUIET: '1' }, extra || {});
    for (const key of ['VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET', 'VANT_GATE_STRICT']) delete env[key];
    return env;
}

function run(args, cwd, extraEnv) {
    return cp.spawnSync(process.execPath, [VANT].concat(args), {
        cwd: cwd || ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: envFor(extraEnv)
    });
}

function runBin(name, args, cwd) {
    return cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', name)].concat(args), {
        cwd: cwd || ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: envFor()
    });
}

try {
    // R1: missing content is refused before any write.
    {
        const cwd = makeWorld();
        const r = run(['memory', 'learn', 'k'], cwd);
        check('R1 `vant memory learn k` without content exits 2 with usage', () => {
            assert(r.status === 2, 'status=' + r.status + ' stdout=' + r.stdout.slice(0, 160) + ' stderr=' + r.stderr.slice(-200));
            includes(r.stderr, 'Usage: vant memory learn <key> <content>');
            assert(!/Learned:\s*k/.test(r.stdout), 'printed success without content');
        });
    }

    // R2: no query is a usage error; --help still exits 0.
    {
        const bare = runBin('search.js', ['--help']);
        const noQuery = runBin('search.js', []);
        check('R2 `vant search` without a query exits 2 with usage', () => {
            assert(noQuery.status === 2, 'status=' + noQuery.status + ' stdout=' + noQuery.stdout.slice(0, 160));
            includes(noQuery.stderr, 'needs a query');
            assert(!/Vant Search CLI/.test(noQuery.stdout), 'printed help instead of usage error');
        });
        check('R2 control: `vant search --help` still exits 0', () => {
            assert(bare.status === 0, 'status=' + bare.status);
            includes(bare.stdout, 'Usage:');
        });
    }

    // R3: unblock --help must not treat the flag as an address.
    {
        const help = runBin('vaf.js', ['unblock', '--help']);
        const short = runBin('vaf.js', ['unblock', '-h']);
        check('R3 `vant vaf unblock --help` prints usage and does not unblock "--help"', () => {
            assert(help.status === 0, 'status=' + help.status);
            includes(help.stdout, 'Usage: vant vaf unblock <ip>');
            assert(!/Unblocked\s+--help/.test(help.stdout), 'unblocked literal --help');
            assert(short.status === 0, 'short help status=' + short.status);
            includes(short.stdout, 'Usage: vant vaf unblock <ip>');
            assert(!/Unblocked\s+-h/.test(short.stdout), 'unblocked literal -h');
        });
    }

    // R4/R5: explain known codes by key or value; refuse unknown code-shaped names.
    {
        const mem = run(['error', 'explain', 'E_MEMORY_CONFLICT']);
        const brain = run(['error', 'explain', 'BRAIN_NOT_FOUND']);
        const gh = run(['error', 'explain', 'GITHUB_AUTH']);
        const unknown = run(['error', 'explain', 'E_NOT_A_REAL_CODE']);
        const proto = run(['error', 'explain', 'constructor']);
        check('R4 `vant error explain E_MEMORY_CONFLICT` prints code and description', () => {
            assert(mem.status === 0, 'status=' + mem.status + ' stderr=' + mem.stderr.slice(-160));
            includes(mem.stdout, 'Error E_MEMORY_CONFLICT: E_MEMORY_CONFLICT - ');
            includes(mem.stdout, 'memory row changed');
            assert(!/Unknown|No description available/.test(mem.stdout), 'still unknown: ' + mem.stdout.slice(0, 200));
        });
        check('R4 `vant error explain BRAIN_NOT_FOUND` prints code and description', () => {
            assert(brain.status === 0, 'status=' + brain.status);
            includes(brain.stdout, 'Error BRAIN_NOT_FOUND: BRAIN_NOT_FOUND - ');
            includes(brain.stdout, 'brain directory');
            assert(!/No description available/.test(brain.stdout), 'still no description: ' + brain.stdout.slice(0, 200));
        });
        check('R4 control: known door code GITHUB_AUTH still has a description', () => {
            assert(gh.status === 0, 'status=' + gh.status);
            includes(gh.stdout, 'GITHUB_AUTH');
            assert(!/Unknown|No description available/.test(gh.stdout), 'GITHUB_AUTH regressed: ' + gh.stdout.slice(0, 200));
        });
        check('R5 unknown code-shaped token exits 2 with a clear message', () => {
            assert(unknown.status === 2, 'status=' + unknown.status + ' stdout=' + unknown.stdout.slice(0, 160));
            includes(unknown.stderr, 'Unknown error code: E_NOT_A_REAL_CODE');
            includes(unknown.stderr, 'vant error list');
        });
        check('R5 control: prototype key answer stays harmless exit 0', () => {
            assert(proto.status === 0, 'status=' + proto.status);
            includes(proto.stdout, 'Error constructor: Unknown - No description available');
            assert(!/\[native code\]/.test(proto.stdout), 'leaked native code');
        });
    }

    // R6: missing onboard file names the next step.
    {
        const cwd = makeWorld();
        const missing = run(['onboard', 'read', 'nope.md'], cwd);
        const valid = run(['onboard', 'read', 'identity.md'], cwd);
        check('R6 `vant onboard read nope.md` exits 1 and suggests `vant onboard files`', () => {
            assert(missing.status === 1, 'status=' + missing.status);
            includes(missing.stderr, 'File not found: nope.md');
            includes(missing.stderr, 'vant onboard files');
        });
        check('R6 control: a real brain file still reads', () => {
            assert(valid.status === 0, 'status=' + valid.status + ' stderr=' + valid.stderr.slice(-200));
            includes(valid.stdout, 'Wave v14 scratch brain.');
        });
    }
} finally {
    for (const r of roots) {
        try { fs.rmSync(r, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
