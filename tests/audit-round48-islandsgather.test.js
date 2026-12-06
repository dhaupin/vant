#!/usr/bin/env node
/**
 * (round 48) One refusing island source must not take the gather down.
 *
 * Measured before the fix: round 47 made a corrupt market REFUSE its reads
 * (typed `E_MARKET_CORRUPT`), and `lib/islands.js` called `market.stats()`
 * (and `trust.export()`, and every store read) directly inside `load()`. So
 * `islands.load('market')` threw out of the island, and `autoHydrate()` — the
 * one place this module gathers several islands — had no try/catch at all:
 * one broken leg aborted every remaining island, including the ones that were
 * healthy.
 *
 * The fix: every source read goes through a `_probeRead` (the
 * `lib/mesh-status.js` `_probe` shape). A gather asks `{tolerate:true}` and
 * gets an `error` row naming the source and code; a DIRECT caller still gets
 * the original typed refusal (never a silent null, which would read as "this
 * island has no data"). `hydrate()` never records a refused island in the
 * manifest, and `autoHydrate()` keeps hydrating the rest, carrying
 * `.errors` / `.skipped` alongside the names it always returned.
 *
 * Run: node tests/audit-round48-islandsgather.test.js
 * (scratch brain, reaped on exit)
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require(path.join(__dirname, 'scratch-brain'))
    .scratchBrain('r48-isg-' + process.pid.toString(36));

const islands = require(path.join(ROOT, 'lib', 'islands'));
const market = require(path.join(ROOT, 'lib', 'market'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const { VantError } = require(path.join(ROOT, 'lib', 'error'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) {
        results.passed++;
        console.log(`  ✓ ${name}`);
    } else {
        results.failed++;
        console.log(`  ✗ ${name}${err ? ': ' + err : ''}`);
    }
}
function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then((ok) => report(name, ok === true || ok === undefined))
        .catch((e) => report(name, false, e && e.message));
}

function corruptError() {
    return new VantError(
        'market state is unreadable (corrupt): refusing to read from a market that could not be hydrated',
        { code: 'E_MARKET_CORRUPT', retryable: false }
    );
}

/** Make market.stats() refuse like a corrupt store, and return a restore fn. */
function breakMarket() {
    const original = market.stats;
    market.stats = () => { throw corruptError(); };
    return () => { market.stats = original; };
}

(async () => {
    console.log('\n🏝️  ROUND 48 — ISLAND GATHER VERDICTS\n');
    console.log(`   scratch brain: ${SCRATCH_BRAIN}\n`);

    await test('R48-1 CONTROL: a healthy runtime island still loads with its module', async () => {
        const loaded = await islands.load('market');
        if (!loaded) throw new Error('healthy load returned null');
        if (loaded.type !== 'runtime') throw new Error('type ' + loaded.type);
        if (loaded.module !== market) throw new Error('module is not the market module');
        if (!loaded.data || typeof loaded.data !== 'object') throw new Error('no data payload');
        if (loaded.refused) throw new Error('healthy island marked refused');
        return true;
    });

    await test('R48-2 DISCRIMINATING: a refusing source yields an error row, not a throw', async () => {
        const restore = breakMarket();
        try {
            let row;
            try {
                row = await islands.load('market', { tolerate: true });
            } catch (e) {
                throw new Error('tolerant load still threw: ' + e.message);
            }
            if (!row) throw new Error('tolerant load returned null');
            if (row.refused !== true) throw new Error('row not marked refused');
            if (row.code !== 'E_MARKET_CORRUPT') throw new Error('code ' + row.code);
            if (row.source !== 'runtime') throw new Error('source ' + row.source);
            if (!row.error || !/corrupt/i.test(row.error)) throw new Error('no reason: ' + row.error);
            if (row.data !== null) throw new Error('refused row carries data');
        } finally {
            restore();
        }
        return true;
    });

    await test('R48-3 CONTROL: a DIRECT load still refuses by code (no silent null)', async () => {
        const restore = breakMarket();
        try {
            let error = null;
            try {
                await islands.load('market');
            } catch (e) {
                error = e;
            }
            if (!error) throw new Error('direct load did not refuse');
            if (error.code !== 'E_MARKET_CORRUPT') throw new Error('code ' + error.code);
        } finally {
            restore();
        }
        return true;
    });

    await test('R48-4 DISCRIMINATING: hydrate() reports the refusal and never records the island as hydrated', async () => {
        const restore = breakMarket();
        try {
            const errors = [];
            const data = await islands.hydrate('market', { tolerate: true, errors });
            if (data !== null) throw new Error('refused island hydrated');
            if (errors.length !== 1) throw new Error('sink got ' + errors.length + ' error(s)');
            if (errors[0].name !== 'market' || errors[0].code !== 'E_MARKET_CORRUPT') {
                throw new Error('sink row ' + JSON.stringify(errors[0]));
            }
            if (islands.getHydrated().includes('market')) {
                throw new Error('refused island recorded in the manifest as hydrated');
            }
        } finally {
            restore();
        }
        return true;
    });

    await test('R48-5 DISCRIMINATING: autoHydrate() survives a refusing trigger and names it', async () => {
        const restore = breakMarket();
        try {
            let hydrated;
            try {
                hydrated = await islands.autoHydrate('market trade');
            } catch (e) {
                throw new Error('gather threw: ' + e.message);
            }
            if (!Array.isArray(hydrated)) throw new Error('autoHydrate no longer returns a names array');
            if (hydrated.includes('market')) throw new Error('refusing island counted as hydrated');
            const row = (hydrated.errors || []).find((e) => e.name === 'market');
            if (!row) throw new Error('errors did not name market: ' + JSON.stringify(hydrated.errors));
            if (row.code !== 'E_MARKET_CORRUPT') throw new Error('code ' + row.code);
        } finally {
            restore();
        }
        return true;
    });

    await test('R48-6 DISCRIMINATING: one broken island does not stop a healthy one', async () => {
        const restore = breakMarket();
        try {
            const hydrated = await islands.autoHydrate('trust market');
            if (!hydrated.includes('trust')) {
                throw new Error('healthy island was not hydrated: ' + JSON.stringify(hydrated));
            }
            const row = (hydrated.errors || []).find((e) => e.name === 'market');
            if (!row) throw new Error('broken island not reported');
            if (hydrated.includes('market')) throw new Error('broken island counted as hydrated');
        } finally {
            restore();
        }
        return true;
    });

    await test('R48-7 CONTROL: status()/load() of an unknown island are unchanged', async () => {
        const st = await islands.status('no-such-island-r48');
        if (st.exists !== false) throw new Error('unknown island reported as existing');
        if ((await islands.load('no-such-island-r48')) !== null) throw new Error('unknown island loaded');
        const healthy = await islands.status('market');
        if (healthy.populated !== true) throw new Error('healthy runtime island not populated');
        if (healthy.refused) throw new Error('healthy island reported refused');
        return true;
    });

    await test('R48-8 DISCRIMINATING: a refusing TRUST source is the same row shape', async () => {
        const originalExport = trust.export;
        trust.export = () => { throw new VantError('trust ledger is corrupt', { code: 'E_TRUST_CORRUPT' }); };
        try {
            const row = await islands.load('trust', { tolerate: true });
            if (!row || row.refused !== true) throw new Error('no refused row');
            if (row.code !== 'E_TRUST_CORRUPT') throw new Error('code ' + row.code);
            if (row.source !== 'runtime') throw new Error('source ' + row.source);
        } finally {
            trust.export = originalExport;
        }
        return true;
    });

    console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
    if (results.failed > 0) process.exit(1);
    console.log('All round-48 island-gather pins passed.\n');
})().catch((e) => {
    console.error('suite crashed:', e && e.stack ? e.stack : e);
    process.exit(1);
});
