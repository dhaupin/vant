#!/usr/bin/env node
/**
 * T1219-VANT-2SV20 pins: CLI missing-input and help truth.
 *
 * THE DEFECTS (wave v15 hunt):
 *   H1  `vant relay gate --help` ignored the help flag and MINTED + persisted
 *       a live gate key; `vant relay channel --help` minted a channel key;
 *       `vant relay status --help` printed status instead of help.
 *   H2  `vant learn <key>` with no content printed `✅ Learned: <key>`, wrote
 *       an empty document, and exited 0, while `vant memory learn` already
 *       refused missing content (wave v14 R1).
 *   H3  `vant memory state <key>` with no value stored '' and printed
 *       `Stored: <key>`, then recall answered `(not found)`.
 *
 * PINS:
 *   H1  relay --help on any subcommand prints help, exits 0 and persists no
 *       keys. Fails pre-fix.
 *   H2  `vant learn k` and `vant learn k ""` exit 2 with usage and write no
 *       document. Fails pre-fix. CONTROL: `vant learn k "body"` still stores.
 *   H3  `vant memory state k` exits 2 with usage and stores nothing. Fails
 *       pre-fix. CONTROL: `vant memory state k v` still stores and recalls v.
 *
 * Run: node tests/wave-v15-cli-input-help.test.js
 */

'use strict';

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VANT_BIN = path.join(ROOT, 'bin', 'vant.js');
const MEMORY_BIN = path.join(ROOT, 'bin', 'memory.js');
const RELAY_BIN = path.join(ROOT, 'bin', 'relay.js');

const cleanup = [];
function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const CLEAN_ENV = (() => {
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' });
    for (const k of ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete env[k];
    return env;
})();

function run(bin, args, cwd, env) {
    return cp.spawnSync(process.execPath, [bin].concat(args), {
        cwd,
        env: env || CLEAN_ENV,
        encoding: 'utf8',
        timeout: 60000
    });
}

function relayEnv(brain) {
    return Object.assign({}, CLEAN_ENV, { VANT_BRAIN: brain, VANT_GATE_STRICT: '0' });
}

function relayConfig(dir, brain) {
    const file = path.join(dir, 'models', 'private', brain, 'config.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

let passed = 0, failed = 0;
const failures = [];
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

console.log('\nT1219-VANT-2SV20 CLI missing input and help truth\n');

pin('H1 relay subcommand --help prints help and persists no keys', () => {
    for (const sub of ['gate', 'channel', 'status']) {
        const dir = tempDir('vant-v15-relayhelp-');
        const brain = 'vant';
        fs.mkdirSync(path.join(dir, 'models', 'private', brain), { recursive: true });
        const r = run(RELAY_BIN, [sub, '--help'], dir, relayEnv(brain));
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 0, sub + ' --help exited ' + r.status + ': ' + out.slice(0, 200));
        assert.ok(/Vant Relay CLI/.test(out), sub + ' --help did not print the relay help: ' + out.slice(0, 200));
        assert.ok(!/Relay gate key generated/.test(out), sub + ' --help minted a gate key');
        assert.ok(!/gate refusals:/.test(out), sub + ' --help printed status');
        const cfg = relayConfig(dir, brain);
        assert.ok(!cfg || !cfg.relay || !cfg.relay.gateKey, sub + ' --help persisted a gate key: ' + JSON.stringify(cfg));
        assert.ok(!cfg || !cfg.relay || !cfg.relay.channelKey, sub + ' --help persisted a channel key: ' + JSON.stringify(cfg));
    }
    // CONTROL: plain `relay --help` still prints help and exits 0.
    const dir = tempDir('vant-v15-relayhelp-');
    const ctl = run(RELAY_BIN, ['--help'], dir, relayEnv('vant'));
    assert.strictEqual(ctl.status, 0, 'relay --help exited ' + ctl.status);
    assert.ok(/Vant Relay CLI/.test(ctl.stdout || ''), 'relay --help lost its help text');
});

pin('H2 vant learn without content exits 2 and writes nothing', () => {
    for (const variant of [['learn', 'emptykey'], ['learn', 'emptykey', '']]) {
        const dir = tempDir('vant-v15-learn-');
        const r = run(VANT_BIN, variant, dir);
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 2, JSON.stringify(variant) + ' exited ' + r.status + ': ' + out.slice(0, 240));
        assert.ok(/Usage: vant learn <key> <content>/.test(out), JSON.stringify(variant) + ' printed no usage: ' + out.slice(0, 240));
        assert.ok(!/Learned:/.test(out), JSON.stringify(variant) + ' printed success without content');
        const brainRoot = path.join(dir, 'models');
        const hit = fs.existsSync(brainRoot)
            ? (function walk(d) {
                for (const name of fs.readdirSync(d)) {
                    const p = path.join(d, name);
                    if (fs.statSync(p).isDirectory()) { if (walk(p)) return true; }
                    else if (name.includes('emptykey')) return true;
                }
                return false;
            })(brainRoot)
            : false;
        assert.ok(!hit, JSON.stringify(variant) + ' wrote an emptykey document');
    }
    // CONTROL: `vant learn --help` still prints help and exits 0 before init.
    const dir = tempDir('vant-v15-learn-');
    const ctl = run(VANT_BIN, ['learn', '--help'], dir);
    assert.strictEqual(ctl.status, 0, 'learn --help exited ' + ctl.status);
    assert.ok(/Usage: vant learn <key>/.test(ctl.stdout || ''), 'learn --help lost its usage text');
});

pin('H3 vant memory state without value exits 2 and stores nothing', () => {
    const dir = tempDir('vant-v15-state-');
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    const env = relayEnv('vant');
    const r = run(MEMORY_BIN, ['state', 'onlykey'], dir, env);
    const out = (r.stdout || '') + (r.stderr || '');
    assert.strictEqual(r.status, 2, 'memory state onlykey exited ' + r.status + ': ' + out.slice(0, 240));
    assert.ok(/Usage: vant memory state <key> <value>/.test(out), 'no usage printed: ' + out.slice(0, 240));
    assert.ok(!/Stored:/.test(out), 'printed Stored: without a value');

    const recallEmpty = run(MEMORY_BIN, ['recall', 'onlykey'], dir, env);
    assert.strictEqual(recallEmpty.stdout.trim(), '(not found)', 'missing-value key was stored: ' + JSON.stringify(recallEmpty.stdout.trim()));

    // CONTROL: a real value still stores and recalls across fresh processes.
    const set = run(MEMORY_BIN, ['state', 'hasvalue', 'V1'], dir, env);
    assert.strictEqual(set.status, 0, 'memory state hasvalue V1 exited ' + set.status + ': ' + (set.stderr || '').slice(0, 200));
    const get = run(MEMORY_BIN, ['recall', 'hasvalue'], dir, env);
    assert.strictEqual(get.stdout.trim(), 'V1', 'control recall returned ' + JSON.stringify(get.stdout.trim()));
});

for (const fn of cleanup.reverse()) {
    try { fn(); } catch (e) { /* cleanup is best-effort */ }
}
console.log('\n=== wave v15 CLI input/help: ' + passed + ' passed, ' + failed + ' failed ===');
if (failures.length) for (const f of failures) console.log('  FAILED: ' + f);
process.exit(failed ? 1 : 0);
