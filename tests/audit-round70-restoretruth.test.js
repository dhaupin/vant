#!/usr/bin/env node
/**
 * Round 70 - a restore that landed the files but not the recorded brain.
 *
 * `lib/transform.js` restored `mode.currentBrain` inside a try whose catch only
 * `console.warn`'ed, and the `_setSkipSave(true)` it took was cleared on the
 * happy path only. Measured on HEAD with a `switchBrain` that throws:
 *
 *   verdict 'complete', errors [], and the last `_setSkipSave` call was `true`
 *   - a restore that never moved the install onto the recorded brain read as
 *   clean, and every LATER brain save in that process was silently skipped.
 *
 * Two sections also vanished without a word: a payload carrying `neurons` or
 * `config` on a brain export without the matching API was skipped and the
 * restore still answered 'complete'.
 *
 * Which pins are discriminating: R70-T1, R70-T2, R70-T4 and R70-T5 fail
 * against the HEAD file. R70-T3, R70-T6 and R70-T7 are controls (a working
 * switch still labels state/currentBrain, the brain file still lands, and a
 * payload without `currentBrain` still reports clean).
 *
 * Run: node tests/audit-round70-restoretruth.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-restore-'));
process.chdir(TMP);
process.env.VANT_BRAIN = '';
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');
process.env.VANT_GATE_QUIET = '1';

const brain = require(path.join(ROOT, 'lib/brain'));
const transform = require(path.join(ROOT, 'lib/transform'));

const results = { passed: 0, failed: 0 };
async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function payload({ currentBrain = 'probe-b', brains = true, neurons = false, config = false } = {}) {
    const mode = { loaded: true, mode: 'dual', stack: ['probe-b'], activeStack: ['probe-b'] };
    if (currentBrain) mode.currentBrain = currentBrain;
    const inner = { mode };
    if (neurons) inner.neurons = { loaded: true, state: { n: 1 } };
    if (config) inner.config = { k: 1 };
    if (brains) {
        inner.brainStorage = {
            loaded: true,
            brains: { 'probe-b': { type: 'private', files: [{ path: 'note.md', content: 'hello' }] } }
        };
    }
    return { type: 'vant-horcrux', timestamp: Date.now(), version: '0.8.6', payload: inner };
}

/** Patch brain methods for one restore, then put every original back. */
async function withBrain(patch, fn) {
    const originals = {};
    for (const key of Object.keys(patch)) {
        originals[key] = brain[key];
        brain[key] = patch[key];
    }
    try {
        return await fn();
    } finally {
        for (const key of Object.keys(originals)) brain[key] = originals[key];
    }
}

const errorKeys = (r) => (r.errors || []).map((e) => Object.keys(e)[0]);

(async () => {
    console.log('\n\ud83e\uddf1 A RESTORE REPORTS WHAT IT ACTUALLY APPLIED\n');

    await test('R70-T1 a refused switchBrain is NAMED and the verdict is partial', async () => {
        const r = await withBrain({
            switchBrain: () => { throw new Error('switch refused (pin)'); },
            saveNeuronState: async () => { throw new Error('must not save a half-set stack'); }
        }, () => transform.restore(payload()));
        assert.deepStrictEqual(errorKeys(r).filter((k) => k === 'currentBrain'), ['currentBrain'],
            'errors must name currentBrain: ' + JSON.stringify(r.errors));
        assert.strictEqual(r.complete, false, 'a restore that did not set the recorded brain is not complete');
        assert.strictEqual(r.verdict, 'partial', 'brain files landed, so the verdict is partial: ' + r.verdict);
        assert.ok(!(r.restored || []).includes('currentBrain'), 'must not claim currentBrain');
        assert.ok(!(r.restored || []).includes('state'), 'must not claim a persisted state');
    });

    await test('R70-T2 skip-save is cleared after a refused switch', async () => {
        const calls = [];
        const realSkip = brain._setSkipSave;
        const spy = (v) => { calls.push(v); return realSkip.call(brain, v); };
        const r = await withBrain({
            _setSkipSave: spy,
            switchBrain: () => { throw new Error('switch refused (pin)'); },
            saveNeuronState: async () => {}
        }, () => transform.restore(payload()));
        assert.ok(calls.length > 0, 'skip-save was never set');
        assert.strictEqual(calls[calls.length - 1], false,
            'the last skip-save call must clear the flag, got ' + JSON.stringify(calls));
        assert.strictEqual(typeof r, 'object', 'restore must answer a verdict');
    });

    await test('R70-T3 CONTROL: a working switch labels state and currentBrain once', async () => {
        let saves = 0;
        const r = await withBrain({
            switchBrain: () => true,
            loadStack: () => true,
            _setSkipSave: () => {},
            saveNeuronState: async () => { saves++; }
        }, () => transform.restore(payload({ neurons: true })));
        assert.strictEqual(saves, 1, 'the final save runs exactly once, got ' + saves);
        assert.ok((r.restored || []).includes('currentBrain'), 'currentBrain must be labelled');
        assert.ok((r.restored || []).includes('state'), 'state must be labelled');
        assert.strictEqual(r.complete, true, 'a clean restore stays complete: ' + JSON.stringify(r.errors));
    });

    await test('R70-T4 a missing restoreNeuronState is NAMED, not skipped', async () => {
        const r = await withBrain({
            restoreNeuronState: undefined,
            switchBrain: () => true,
            loadStack: () => true,
            _setSkipSave: () => {},
            saveNeuronState: async () => {}
        }, () => transform.restore(payload({ neurons: true })));
        assert.ok(errorKeys(r).includes('neurons'),
            'errors must name the neurons section: ' + JSON.stringify(r.errors));
        assert.ok(!(r.restored || []).includes('neurons'), 'must not claim neurons');
    });

    await test('R70-T5 a config section the brain cannot apply is NAMED as skipped', async () => {
        const r = await withBrain({
            setConfig: undefined,
            switchBrain: () => true,
            loadStack: () => true,
            _setSkipSave: () => {},
            saveNeuronState: async () => {}
        }, () => transform.restore(payload({ config: true })));
        // Not an error: this build's brain exports no setConfig, so a stock
        // backup's `config` section is never applicable. It must still be
        // NAMED - HEAD dropped it without any record at all.
        assert.ok((r.skipped || []).some((s) => s && Object.prototype.hasOwnProperty.call(s, 'config')),
            'skipped must name the config section: ' + JSON.stringify(r.skipped));
        assert.ok(!errorKeys(r).includes('config'), 'an inapplicable section is not a restore failure');
        assert.ok(!(r.restored || []).includes('config'), 'must not claim config');
        assert.strictEqual(r.complete, true, 'a stock restore stays complete: ' + JSON.stringify(r.errors));
    });

    await test('R70-T6 CONTROL: the brain file still lands', async () => {
        const r = await withBrain({
            switchBrain: () => { throw new Error('switch refused (pin)'); },
            saveNeuronState: async () => {}
        }, () => transform.restore(payload()));
        assert.strictEqual(r.brainFiles.landed, 1, 'one file must land: ' + JSON.stringify(r.brainFiles));
        const landed = path.join(TMP, 'models', 'private', 'probe-b', 'note.md');
        assert.strictEqual(fs.readFileSync(landed, 'utf8'), 'hello', 'the file body must match');
    });

    await test('R70-T7 CONTROL: a payload without currentBrain stays clean', async () => {
        const r = await withBrain({
            switchBrain: () => { throw new Error('must not be called without currentBrain'); }
        }, () => transform.restore(payload({ currentBrain: null })));
        assert.ok(!errorKeys(r).includes('currentBrain'), 'no currentBrain error is expected: ' + JSON.stringify(r.errors));
        assert.strictEqual(r.complete, true, 'nothing failed, so the restore is complete');
    });

    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE FAILURE', e);
    process.exit(1);
});
