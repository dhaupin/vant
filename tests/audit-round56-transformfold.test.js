#!/usr/bin/env node
/**
 * Audit round 56 - transform's remaining presence-only restore labels.
 *
 * What was wrong before this round (head a2d7fc7b):
 *   F1  `data.agents2` pushed `agents(<n>)` for n = 0: a zero-row restore was
 *       listed as a restore.
 *   F2  an invalid agents payload pushed `agents(0)` and reported no error.
 *   F4  an agents restore whose save was refused still read as landed.
 *   F5  `data.trust` pushed `trust` on the mere presence of the section;
 *       `trust.import()`'s `{imported, persisted, code}` answer was discarded.
 *   F7  a non-durable trust import was equally silent.
 *   F8  `data.boot` was labelled restored although there is nothing to restore.
 *   F9  `data.crewBus` pushed a topology NOTE into `restored` (nothing bound).
 *   F10 configStorage swallowed every per-key throw and labelled the section.
 *   F11 islands passed the whole manifest OBJECT as `updateTriggers`' name
 *       argument, so every call answered not-found and nothing was applied.
 *
 * Controls (F3, F6, F8b, F9b) hold both ways: a real payload still restores
 * with its historical label spelling.
 *
 * Fakes enter through the require cache. `agents`/`islands` are cached by
 * transform at first use, so one dispatching fake is installed for the whole
 * suite and picks its answer from the payload.
 *
 * Run: node tests/audit-round56-transformfold.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${String(e.message).split('\n')[0]}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const transform = require(path.join(ROOT, 'lib', 'transform'));

function _modPath(rel) { return require.resolve(path.join(ROOT, 'lib', rel)); }

/** Swap a lib module's exports for the duration of fn. AWAITED: restore()
 *  reaches `require('./x')` after its own awaits. */
async function withFakeModule(rel, fake, fn) {
    const target = _modPath(rel);
    const prior = require.cache[target];
    require.cache[target] = { id: target, filename: target, loaded: true, exports: fake };
    try { return await fn(); } finally {
        if (prior) require.cache[target] = prior;
        else delete require.cache[target];
    }
}

// agents is cached in transform after the first restore, so it dispatches on
// the payload's `pin` field instead of being swapped per test.
const agentsFake = {
    restoreState: async (payload) => {
        const pin = payload && payload.pin;
        if (pin === 'empty') return { restored: 0, installed: 0, reason: 'empty_snapshot' };
        if (pin === 'invalid') return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
        if (pin === 'refusedSave') return { restored: 1, persisted: false, code: 'E_SAVE_REFUSED' };
        return { restored: 2 };
    },
    flush: async () => true
};
require.cache[_modPath('agents')] = {
    id: _modPath('agents'), filename: _modPath('agents'), loaded: true, exports: agentsFake
};

const islandsFake = {
    updateTriggers: (name, triggers) => {
        if (name === 'bad') return { error: 'trigger refused' };
        return { updated: Array.isArray(triggers) ? triggers.length : 0 };
    }
};
require.cache[_modPath('islands')] = {
    id: _modPath('islands'), filename: _modPath('islands'), loaded: true, exports: islandsFake
};

function payload(sections) {
    return { type: 'vant-horcrux', timestamp: Date.now(), version: '0.8.6', payload: {
        // A loaded brainStorage with no brains is the "nothing to write, nothing
        // omitted" content section: it lands as `brainStorage` and keeps every
        // pin off the filesystem.
        brainStorage: { brains: {}, loaded: true, complete: true },
        ...sections
    } };
}

function errorsFor(res, label) {
    return (res.errors || []).filter((e) => e && Object.prototype.hasOwnProperty.call(e, label));
}
function skippedFor(res, label) {
    return (res.skipped || []).filter((e) => e && Object.prototype.hasOwnProperty.call(e, label));
}
function restoredHas(res, re) {
    return (res.restored || []).some((x) => re.test(String(x)));
}

(async () => {
    console.log('\n=== audit round 56: transform verdict consumers ===\n');

    // ---------- F1: a zero-row agents restore is not a restore ----------
    await test('F1 agents2: zero rows are skipped, never labelled', async () => {
        const res = await transform.restore(payload({ agents2: { pin: 'empty', agents: [{ name: 'a' }] } }));
        assert(!restoredHas(res, /^agents\(/), 'a zero-row agents restore was labelled: ' + JSON.stringify(res.restored));
        assert(skippedFor(res, 'agents').length === 1,
            'the zero-row agents section was not reported as skipped: ' + JSON.stringify(res.skipped));
        // A benign skip is not a failure (the family contract: skipped means
        // "nothing to install", errors mean "could not install"), so it must not
        // dirty the verdict - but it must never be counted as restored either.
        assert(res.verdict === 'complete', 'a benign skip dirtied the verdict: ' + res.verdict);
    });

    // ---------- F2: an invalid agents payload is an ERROR, not a label ----------
    await test('F2 agents2: an invalid payload is a named error', async () => {
        const res = await transform.restore(payload({ agents2: { pin: 'invalid', agents: [{ name: 'a' }] } }));
        assert(errorsFor(res, 'agents').length === 1,
            'the invalid agents payload was not recorded: ' + JSON.stringify(res.errors));
        assert(/invalid/i.test(JSON.stringify(errorsFor(res, 'agents')[0])),
            'the agents error did not name the refusal: ' + JSON.stringify(errorsFor(res, 'agents')));
        assert(!restoredHas(res, /^agents\(/), 'an invalid agents payload was labelled restored');
        assert(res.verdict !== 'complete', 'an invalid agents section answered complete');
    });

    // ---------- F3: a real payload keeps its historical label (control) ----------
    await test('F3 control: a landed agents restore keeps agents(2)', async () => {
        const res = await transform.restore(payload({ agents2: { pin: 'valid', agents: [{ name: 'a' }] } }));
        assert(restoredHas(res, /^agents\(2\)$/),
            'the historical agents(<count>) label changed: ' + JSON.stringify(res.restored));
        assert(errorsFor(res, 'agents').length === 0, 'a landed agents restore reported an error');
        assert(res.verdict === 'complete', 'a landed agents restore was not complete: ' + res.verdict);
    });

    // ---------- F4: a refused save is not a landed restore ----------
    await test('F4 agents2: a refused save is named, not counted as landed', async () => {
        const res = await transform.restore(payload({ agents2: { pin: 'refusedSave', agents: [{ name: 'a' }] } }));
        assert(restoredHas(res, /^agents\(1\)$/), 'the applied row was not counted: ' + JSON.stringify(res.restored));
        const errs = errorsFor(res, 'agents');
        assert(errs.length === 1, 'the refused save was not reported: ' + JSON.stringify(res.errors));
        assert(/E_SAVE_REFUSED|persist/.test(JSON.stringify(errs[0])),
            'the refused save did not name its code: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a refused agents save answered complete');
    });

    // ---------- F5: an empty trust section is skipped ----------
    await test('F5 trust: an import that installed nothing is skipped', async () => {
        const trust = { import: () => ({ imported: 0, persisted: true }) };
        const res = await withFakeModule('trust', trust,
            () => transform.restore(payload({ trust: { scores: {} } })));
        assert(!restoredHas(res, /^trust$/), 'an empty trust section was labelled restored');
        assert(skippedFor(res, 'trust').length === 1,
            'the empty trust section was not skipped: ' + JSON.stringify(res.skipped));
        assert(res.verdict === 'complete', 'a benign skip dirtied the verdict: ' + res.verdict);
    });

    // ---------- F6: a real trust import keeps its label (control) ----------
    await test('F6 control: a landed trust import keeps the trust label', async () => {
        const trust = { import: () => ({ imported: 2, persisted: true }) };
        const res = await withFakeModule('trust', trust,
            () => transform.restore(payload({ trust: { scores: { a: 1, b: 2 } } })));
        assert(restoredHas(res, /^trust$/), 'the historical trust label changed: ' + JSON.stringify(res.restored));
        assert(errorsFor(res, 'trust').length === 0, 'a landed trust import reported an error');
        assert(res.verdict === 'complete', 'a landed trust import was not complete: ' + res.verdict);
    });

    // ---------- F7: a non-durable trust import is an error ----------
    await test('F7 trust: a persisted:false import is named', async () => {
        const trust = { import: () => ({ imported: 1, persisted: false, code: 'E_TRUST_PERSIST' }) };
        const res = await withFakeModule('trust', trust,
            () => transform.restore(payload({ trust: { scores: { a: 1 } } })));
        const errs = errorsFor(res, 'trust');
        assert(errs.length === 1, 'the non-durable import was not reported: ' + JSON.stringify(res.errors));
        assert(/E_TRUST_PERSIST|persist/.test(JSON.stringify(errs[0])),
            'the trust error did not name the refusal: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a non-durable trust import answered complete');
    });

    // ---------- F8: boot is informational, not a restore ----------
    await test('F8 boot: informational only, and it does not block a clean verdict', async () => {
        const res = await transform.restore(payload({ boot: { loaded: true } }));
        assert(!restoredHas(res, /^boot$/), 'boot was labelled as restored');
        assert(skippedFor(res, 'boot').length === 1, 'boot was not reported as informational: ' + JSON.stringify(res.skipped));
        // F8b control: an informational section does not make a real restore dirty.
        assert(res.verdict === 'complete', 'an informational section blocked a clean verdict: ' + res.verdict);
    });

    // ---------- F9: a topology note is not a restore ----------
    await test('F9 crewBus: a topology note is skipped, not restored', async () => {
        const res = await transform.restore(payload({
            crewBus: { configured: true, peers: [{ node: 'alpha' }] }
        }));
        assert(!restoredHas(res, /crewBus/), 'a topology note was labelled as a restore: ' + JSON.stringify(res.restored));
        assert(skippedFor(res, 'crewBus').length === 1,
            'the topology note was not surfaced: ' + JSON.stringify(res.skipped));
        // F9b control: the note alone does not dirty the verdict.
        assert(res.verdict === 'complete', 'a topology note blocked a clean verdict: ' + res.verdict);
    });

    // ---------- F10: configStorage counts what landed and names refusals ----------
    await test('F10 configStorage: refused keys are named, applied keys counted', async () => {
        const storage = {
            ConfigStorage: class {
                set(key, _value) {
                    if (key === 'bad') throw new Error('key refused');
                    this.applied = (this.applied || 0) + 1;
                    return true;
                }
            }
        };
        const res = await withFakeModule('storage', storage,
            () => transform.restore(payload({ configStorage: { loaded: true, config: { ok: 1, bad: 2 } } })));
        assert(restoredHas(res, /^configStorage\(1\)$/),
            'configStorage did not count the key that landed: ' + JSON.stringify(res.restored));
        const errs = errorsFor(res, 'configStorage');
        assert(errs.length === 1, 'the refused key was not named: ' + JSON.stringify(res.errors));
        assert(/refused 1 key/.test(JSON.stringify(errs[0])), 'the refusal count was not named: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a partial configStorage restore answered complete');
    });

    // ---------- F11: islands apply each manifest by NAME ----------
    await test('F11 islands: each manifest is applied by name, refusals named', async () => {
        const res = await transform.restore(payload({
            islands: { manifests: { islands: { good: { triggers: ['a'] }, bad: { triggers: ['b'] } } } }
        }));
        assert(restoredHas(res, /^islands\(1\)$/),
            'islands did not count the manifest it applied: ' + JSON.stringify(res.restored));
        const errs = errorsFor(res, 'islands');
        assert(errs.length === 1, 'the refused manifest was not named: ' + JSON.stringify(res.errors));
        assert(/refused 1 manifest/.test(JSON.stringify(errs[0])),
            'the manifest refusal was not named: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a partially refused islands restore answered complete');
    });

    console.log(`\n=== round 56 transform fold: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('suite crashed:', e && e.stack || e);
    process.exit(1);
});
