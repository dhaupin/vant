#!/usr/bin/env node
'use strict';

// A direct `node tests/audit-round12-memory.test.js` must behave like the sweep:
// the runner sets VANT_GATE_STRICT=0 for every child. This suite builds its own
// temp tree and deletes VANT_BRAIN on purpose (the fresh-install shape), so it
// takes the posture without the scratch-brain helper.
if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';
/**
 * Audit round 12 - the AUTONOMY CONTROL lived on the wrong side.
 *
 * `succession.trust.default` is not a cosmetic setting: lib/brain's private-read
 * seam enforces it on every private resolution, so it decides whether a
 * successor inherits the previous agent's state. It lived entirely on the
 * PUBLIC side - getConfig() read models/public/<brain>/_succession.json and
 * setTrustLevel() wrote it back - and models/public is the TRACKED OS template
 * that sync pulls into. One root, two defects:
 *
 *   R12-1..2  ESCALATION. A private _succession.json saying `none` was never
 *             read at all, so the public template's `high` won and
 *             privateReadVerdict('goals') answered ALLOWED - a low-trust
 *             successor resolving full private state, while the operator's own
 *             tightening sat in a file nothing consulted. (Probe-verified: the
 *             effective level came back 'high' with private 'none' on disk.)
 *
 *   R12-3     TEMPLATE WRITE. `vant succession trust <level>` wrote the tracked
 *             template (the class saveBrainConfig was fixed for in 19ead899,
 *             one file over): a dirty checkout, and one sync away from being
 *             overwritten or published.
 *
 * The fix makes the PRIVATE brain the authority (the dual-mode router law:
 * private overrides public), keeps the public template as a READ-ONLY legacy
 * fallback so every existing install still resolves its shipped config, and
 * routes every config/ledger write through the private dir.
 *
 * The tree under test is the dangerous posture on purpose: both halves exist
 * and no models/state.json does, so a write target derived from the active
 * brain path is not guaranteed to be the private dir.
 *
 * 6 of the 8 pins fail against the pre-fix lib; R12-3 is the read-side
 * fallback control and R12-5 is a write-target guard (both hold either way).
 *
 * Run: node tests/audit-round12-memory.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r12-'));
const PRIV = path.join(TMP, 'models', 'private', 'vant');
const PUB = path.join(TMP, 'models', 'public', 'vant');
fs.mkdirSync(PRIV, { recursive: true });
fs.mkdirSync(PUB, { recursive: true });
fs.writeFileSync(path.join(PRIV, 'identity.md'), 'PRIVATE IDENTITY');
fs.writeFileSync(path.join(PRIV, 'goals.md'), 'PRIVATE GOALS - the state a floor exists to protect');
// No models/state.json and no VANT_BRAIN: the fresh-install shape, where the
// router resolves the ACTIVE brain to the public template.
delete process.env.VANT_BRAIN;
delete process.env.VANT_PUBLIC_PIN;
process.chdir(TMP);

const LEVELS = { high: 'h', medium: 'm', low: 'l', none: 'n' };
function config(defaultLevel) {
    return { version: '0.8.6', succession: { trust: { default: defaultLevel, levels: { ...LEVELS } } } };
}
function writeBoth(publicLevel, privateLevel) {
    fs.writeFileSync(path.join(PUB, '_succession.json'), JSON.stringify(config(publicLevel), null, 2));
    if (privateLevel === null) {
        try { fs.unlinkSync(path.join(PRIV, '_succession.json')); } catch (e) { /* absent */ }
    } else {
        fs.writeFileSync(path.join(PRIV, '_succession.json'), JSON.stringify(config(privateLevel), null, 2));
    }
}

const succession = require(path.join(ROOT, 'lib', 'succession'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

function main() {
    console.log('=== audit-round12-memory: the autonomy control');

    // R12-1: the private level is the authority.
    pin('R12-1a private `none` beats the template\'s `high`', () => {
        writeBoth('high', 'none');
        assert.strictEqual(succession.getTrustLevel(), 'none',
            'the effective level is the PUBLIC template\'s (a synced repo can raise it)');
    });
    pin('R12-1b the floor refuses private state at the private level', () => {
        writeBoth('high', 'none');
        const verdict = succession.privateReadVerdict('goals');
        assert.strictEqual(verdict.allowed, false,
            'privateReadVerdict allowed a private read while the private config said none');
        assert.strictEqual(verdict.level, 'none');
    });

    // R12-2: the write lands on the private brain, never the template.
    pin('R12-2a setTrustLevel leaves the tracked template byte-identical', () => {
        writeBoth('high', 'none');
        const before = fs.readFileSync(path.join(PUB, '_succession.json'), 'utf8');
        succession.setTrustLevel('low');
        const after = fs.readFileSync(path.join(PUB, '_succession.json'), 'utf8');
        assert.strictEqual(after, before, 'the public template was rewritten by a runtime trust change');
    });
    pin('R12-2b setTrustLevel writes the private config', () => {
        writeBoth('high', 'none');
        succession.setTrustLevel('low');
        const priv = JSON.parse(fs.readFileSync(path.join(PRIV, '_succession.json'), 'utf8'));
        assert.strictEqual(priv.succession.trust.default, 'low');
        assert.strictEqual(succession.getTrustLevel(), 'low');
    });

    // R12-3: the legacy fallback still answers for a tree with no private config.
    pin('R12-3 (control) a public-only install still resolves its shipped level', () => {
        writeBoth('high', null);
        assert.strictEqual(succession.getTrustLevel(), 'high',
            'the read-side fallback was removed - every install without a private config would default to medium');
    });

    // R12-4: a first `trust` write on a config-less tree bootstraps instead of throwing.
    pin('R12-4 setTrustLevel bootstraps a private config when none exists', () => {
        writeBoth('high', null);
        try { fs.unlinkSync(path.join(PUB, '_succession.json')); } catch (e) { /* absent */ }
        const res = succession.setTrustLevel('medium');
        assert.strictEqual(res.level, 'medium');
        const priv = JSON.parse(fs.readFileSync(path.join(PRIV, '_succession.json'), 'utf8'));
        assert.strictEqual(priv.succession.trust.default, 'medium');
        assert.ok(priv.succession.trust.levels && priv.succession.trust.levels.high,
            'the bootstrapped config lost the level descriptions');
    });

    // R12-5: the ledger is a runtime write too. This one holds both ways in
    // THIS posture (the router happened to resolve a private brain path here),
    // so it is a guard rather than a discriminator: it pins the write TARGET,
    // so a future router change cannot quietly move the ledger onto the
    // template.
    pin('R12-5 (guard) logSuccession writes the ledger to the private brain', () => {
        writeBoth('medium', 'medium');
        try { fs.unlinkSync(path.join(PUB, '.ledger.json')); } catch (e) { /* absent */ }
        try { fs.unlinkSync(path.join(PRIV, '.ledger.json')); } catch (e) { /* absent */ }
        succession.logSuccession('9.9.9', 'round 12');
        assert.ok(fs.existsSync(path.join(PRIV, '.ledger.json')), 'the private ledger was not written');
        assert.ok(!fs.existsSync(path.join(PUB, '.ledger.json')),
            'the succession ledger was written into the tracked public template');
    });

    // R12-6: a legacy public ledger is still readable. Not a both-ways control
    // - the old code resolved the ledger straight off the ACTIVE brain path and
    // never looked at the public half, so this read path is new. It exists so
    // the private-first rule does not orphan a ledger a 0.8.x install already
    // has (the same fallback the config keeps).
    pin('R12-6 (fallback) a legacy public ledger still reads', () => {
        writeBoth('medium', 'medium');
        try { fs.unlinkSync(path.join(PRIV, '.ledger.json')); } catch (e) { /* absent */ }
        fs.writeFileSync(path.join(PUB, '.ledger.json'), JSON.stringify({ entries: [], successions: [{ from: '0.8.2', to: '0.8.6' }] }, null, 2));
        const ledger = succession.getLedger();
        assert.ok(ledger && Array.isArray(ledger.successions) && ledger.successions.length === 1,
            'the legacy public ledger stopped resolving');
    });

    // R12-7/R12-8: the two leftovers this round found but could not own — both
    // the same two classes again, one entry point over.
    //   R12-7  bin/succession.js `log` still wrote the tracked template with raw
    //          fs.writeFileSync, so the fix held in the lib and leaked in the CLI.
    //   R12-8  brain.listBrains() answered ["vant","vant"] because the default
    //          brain lives on both sides; brain_list rendered the roster twice.
    //          (Found by the doors walk beside this round, pinned here because
    //          it is the same roster the trust level is read from.)
    pin('R12-7 `succession log` never rewrites the tracked template', () => {
        writeBoth('medium', 'medium');
        const before = fs.readFileSync(path.join(PUB, '_succession.json'), 'utf8');
        const { execFileSync } = require('child_process');
        const env = { ...process.env, VANT_GATE_QUIET: '1' };
        delete env.VANT_BRAIN;
        execFileSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'succession', 'log', 'from-the-pin', 'r12 pin'], {
            cwd: TMP, env, stdio: 'pipe', timeout: 30000,
        });
        assert.strictEqual(fs.readFileSync(path.join(PUB, '_succession.json'), 'utf8'), before,
            'the CLI rewrote the tracked public template');
        const priv = JSON.parse(fs.readFileSync(path.join(PRIV, '_succession.json'), 'utf8'));
        assert.strictEqual(priv.version, 'from-the-pin', 'the private config did not record the succession');
    });
    pin('R12-8 the brain roster names each brain once', () => {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        const names = brain.listBrains();
        assert.strictEqual(new Set(names).size, names.length,
            'listBrains answered a brain twice: ' + JSON.stringify(names));
        assert.ok(names.includes('vant'), 'the default brain vanished from the roster');
    });

    console.log(`\n=== audit-round12-memory: ${passed} passed, ${failed} failed ===`);
    process.exit(failed === 0 ? 0 : 1);
}

main();
