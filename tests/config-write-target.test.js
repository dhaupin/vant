#!/usr/bin/env node
/**
 * config-write-target pins — a config WRITE lands in the private brain, never
 * in the shipped template.
 *
 * `resolveBrainPath` checks `models/private/<brain>` first and falls back to
 * `models/public/<brain>`; on a fresh clone only the template exists, so
 * `vant config set` resolved the PUBLIC root and persisted the operator's
 * value into a TRACKED file (`models/public/vant/config.json`). That dirties
 * every fresh checkout (the qc lane's symptom) and puts the value one
 * install/update away from being overwritten.
 *
 * A write is a runtime write: the private brain is the write target, and the
 * public template is read-only for config. A public resolution therefore
 * bootstraps the private brain exactly like the pre-existing "brain dir does
 * not exist yet" case. Reads keep their public fallback (loadBrainConfig and
 * brain.read are untouched).
 *
 * Run: node tests/config-write-target.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'config.js');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

// A fresh clone has none of the ambient brain pins; strip them so the child
// resolves the default brain from its own cwd (the throwaway tree).
const CHILD_ENV = (() => {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' };
    for (const k of ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete env[k];
    return env;
})();

function mkdtemp() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-config-target-'));
}
function rm(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
}
function runCli(args, cwd) {
    return execFileSync(process.execPath, [BIN, ...args], {
        cwd, env: CHILD_ENV, encoding: 'utf8', timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe']
    });
}
function runNode(code, cwd) {
    return execFileSync(process.execPath, ['-e', code], {
        cwd, env: CHILD_ENV, encoding: 'utf8', timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe']
    }).trim().split('\n').pop();
}
function readJson(p) {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
}

console.log('\n⚙️  CONFIG WRITE-TARGET PINS\n');

// ---------------------------------------------------------------------------
// 1. Fresh clone: only the public template exists.
// ---------------------------------------------------------------------------
test('fresh clone: the write lands in models/private, the template is untouched', () => {
    const cwd = mkdtemp();
    try {
        const publicDir = path.join(cwd, 'models', 'public', 'vant');
        fs.mkdirSync(publicDir, { recursive: true });
        const publicCfg = path.join(publicDir, 'config.json');
        fs.writeFileSync(publicCfg, JSON.stringify({ seed: true }, null, 2));
        const before = fs.readFileSync(publicCfg, 'utf8');

        runCli(['set', 'probeTarget', '7'], cwd);

        const privateCfg = path.join(cwd, 'models', 'private', 'vant', 'config.json');
        if (!fs.existsSync(privateCfg)) {
            const leaked = fs.readFileSync(publicCfg, 'utf8').includes('probeTarget');
            throw new Error(leaked
                ? 'the value went into models/public/vant/config.json (the tracked template)'
                : 'no config written anywhere');
        }
        const cfg = readJson(privateCfg);
        if (String(cfg.probeTarget) !== '7') {
            throw new Error('private config missing the written key: ' + JSON.stringify(cfg));
        }
        if (fs.readFileSync(publicCfg, 'utf8') !== before) {
            throw new Error('models/public/vant/config.json was mutated by a runtime write');
        }
        // The value must be readable by the runtime: a fresh process (same
        // resolver order) reads the private brain this write created.
        const out = runCli(['get', 'probeTarget'], cwd);
        if (!/=7/.test(out)) throw new Error('fresh process cannot read the value back: ' + out.trim());
    } finally {
        rm(cwd);
    }
});

// ---------------------------------------------------------------------------
// 2. CONTROL: an existing private brain keeps the write (no regression).
// ---------------------------------------------------------------------------
test('existing private brain: the write stays there and skips the template', () => {
    const cwd = mkdtemp();
    try {
        const publicDir = path.join(cwd, 'models', 'public', 'vant');
        const privateDir = path.join(cwd, 'models', 'private', 'vant');
        fs.mkdirSync(publicDir, { recursive: true });
        fs.mkdirSync(privateDir, { recursive: true });
        const publicCfg = path.join(publicDir, 'config.json');
        fs.writeFileSync(publicCfg, JSON.stringify({ seed: true }, null, 2));
        fs.writeFileSync(path.join(privateDir, 'config.json'), JSON.stringify({ kept: true }, null, 2));
        const before = fs.readFileSync(publicCfg, 'utf8');

        runCli(['set', 'probeExisting', 'on'], cwd);

        const cfg = readJson(path.join(privateDir, 'config.json'));
        if (!cfg.probeExisting) throw new Error('private brain did not receive the write: ' + JSON.stringify(cfg));
        if (!cfg.kept) throw new Error('private merge dropped an existing key: ' + JSON.stringify(cfg));
        if (fs.readFileSync(publicCfg, 'utf8') !== before) {
            throw new Error('models/public/vant/config.json was mutated');
        }
    } finally {
        rm(cwd);
    }
});

// ---------------------------------------------------------------------------
// 3. CONTROL: no brain dir at all still bootstraps the private brain
//    (the pre-existing "first set" behaviour must survive).
// ---------------------------------------------------------------------------
test('no brain dir at all: the write bootstraps models/private/<brain>', () => {
    const cwd = mkdtemp();
    try {
        const code = 'const c=require(' + JSON.stringify(path.join(ROOT, 'lib', 'config'))
            + ');console.log(c.saveBrainConfig("cfg-target-fresh", { a: 1 }));';
        const out = runNode(code, cwd);
        if (out !== 'true') throw new Error('saveBrainConfig refused a fresh install: ' + out);
        const cfg = readJson(path.join(cwd, 'models', 'private', 'cfg-target-fresh', 'config.json'));
        if (cfg.a !== 1) throw new Error('bootstrapped file does not hold the value: ' + JSON.stringify(cfg));
    } finally {
        rm(cwd);
    }
});

// ---------------------------------------------------------------------------
// 4. CONTROL: a hostile brain name still fails closed (no path escape).
// ---------------------------------------------------------------------------
test('hostile brain name still refuses and writes nothing', () => {
    const cwd = mkdtemp();
    try {
        const code = 'const c=require(' + JSON.stringify(path.join(ROOT, 'lib', 'config'))
            + ');console.log(c.saveBrainConfig("../escaped", { a: 1 }));';
        const out = runNode(code, cwd);
        if (out !== 'false') throw new Error('hostile name was not refused: ' + out);
        if (fs.existsSync(path.join(cwd, 'models', 'escaped'))) {
            throw new Error('hostile name escaped models/private');
        }
    } finally {
        rm(cwd);
    }
});

console.log(`\n=== config-write-target: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed === 0 ? 0 : 1);
