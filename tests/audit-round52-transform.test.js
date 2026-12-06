#!/usr/bin/env node
/**
 * Audit round 52 - transform's restore verdicts (the sections round 51 missed).
 *
 * What was wrong at b3726886:
 *   P1  escrow was routed through the verdict consumer but its `persisted:false`
 *       / `memoryOnly` answer was dropped: a restore that the next hydrate
 *       undoes was listed as restored and the overall verdict said `complete`.
 *   P1b a payload whose rows the module REFUSED was equally silent.
 *   P2  `data.runtime.cron` was restored with `cron.add(job)` - add(spec, cmd)
 *       takes an interval string, so every call threw inside an empty catch and
 *       `runtime` was pushed as restored with zero jobs re-armed.
 *   P3  `data.teams2` called restoreState without awaiting or reading it, so an
 *       invalid payload threw out of restore() and the caller got NO verdict.
 *   P4  `data.trust2` ignored `{restored:true, persisted:false}`.
 *   P5  a stone whose gather omitted oversized files restored as `complete`
 *       with the omission invisible.
 *
 * Fakes are injected through the require cache so each pin grades transform's
 * consumer, not a module the round does not own.
 *
 * Run: node tests/audit-round52-transform.test.js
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

/** Swap a lib module's exports for the duration of fn (require-cache fakes).
 *  AWAITED: restore() reaches `require('./x')` after its own awaits, so a
 *  synchronous finally would put the real module back before it is read. */
async function withFakeModule(rel, fake, fn) {
    const target = _modPath(rel);
    const prior = require.cache[target];
    require.cache[target] = { id: target, filename: target, loaded: true, exports: fake };
    try { return await fn(); } finally {
        if (prior) require.cache[target] = prior;
        else delete require.cache[target];
    }
}

function payload(sections) {
    return { type: 'vant-horcrux', timestamp: Date.now(), version: '0.8.6', payload: {
        // Validation needs one content section; an empty brain list restores
        // nothing and keeps the pin off the filesystem.
        brainStorage: { brains: {}, complete: true },
        ...sections
    } };
}

function errorsFor(res, label) {
    return (res.errors || []).filter((e) => e && Object.prototype.hasOwnProperty.call(e, label));
}

(async () => {
    console.log('\n=== audit round 52: transform verdicts ===\n');

    // ---------- P1: a restore that did not reach disk is not a restore ----------
    await test('P1 escrow: restored-but-memory-only is an error, not a clean restore', async () => {
        const escrow = { restoreState: () => ({ restored: true, persisted: false, memoryOnly: true, budgets: 2, reason: 'persist_failed' }) };
        const res = await withFakeModule('escrow', escrow, () => transform.restore(payload({ escrow: { budgets: { a: { spent: 1, limit: 5 } } } })));
        const errs = errorsFor(res, 'escrow');
        assert(errs.length === 1, 'escrow persistence was not reported: ' + JSON.stringify(res.errors));
        assert(/persist:/.test(JSON.stringify(errs[0])), 'the escrow error did not name the persist refusal: ' + JSON.stringify(errs[0]));
        assert(/memory only/.test(JSON.stringify(errs[0])), 'the memory-only half was not named: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a memory-only restore answered complete: ' + res.verdict);
    });

    await test('P1b escrow: refused rows are named, not folded into a clean restore', async () => {
        const escrow = { restoreState: () => ({ restored: true, persisted: true, budgets: 1, refused: [{ field: 'budgets', key: 'a', reason: 'not_an_object' }] }) };
        const res = await withFakeModule('escrow', escrow, () => transform.restore(payload({ escrow: { budgets: { a: 1 } } })));
        const errs = errorsFor(res, 'escrow');
        assert(errs.length === 1, 'refused rows were not reported: ' + JSON.stringify(res.errors));
        assert(/refused 1 row/.test(JSON.stringify(errs[0])), 'the refused count was not named: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a partially refused restore answered complete: ' + res.verdict);
    });

    // ---------- P2: runtime cron records go through the roster restore ----------
    const cronCalls = [];
    const fakeCron = {
        restoreState: (p) => {
            cronCalls.push(p);
            return { restored: true, jobs: (p && p.jobs ? p.jobs.length : 0), dormant: (p && p.jobs ? p.jobs.length : 0) };
        },
        list: () => []
    };
    await withFakeModule('cron', fakeCron, async () => {
        await test('P2 runtime: gathered job records reach restoreState as jobs, and dormancy is named', async () => {
            cronCalls.length = 0;
            const res = await transform.restore(payload({ runtime: { cron: [{ id: 'r52-job', interval: 60000 }] } }));
            assert(cronCalls.length === 1, 'runtime cron did not go through restoreState: ' + cronCalls.length + ' call(s)');
            assert(Array.isArray(cronCalls[0].jobs) && cronCalls[0].jobs.length === 1,
                'the gathered record was not handed over as a job: ' + JSON.stringify(cronCalls[0]));
            const labels = res.restored.join(' ');
            assert(/runtime/.test(labels), 'runtime was not listed at all: ' + labels);
            assert(/dormant\(1/.test(labels), 'a job that cannot fire was not named dormant: ' + labels);
            assert(res.verdict === 'complete', 'a clean runtime restore was not complete: ' + res.verdict + ' ' + JSON.stringify(res.errors));
        });

        await test('P2b runtime: an empty runtime section is skipped, not restored', async () => {
            cronCalls.length = 0;
            const res = await transform.restore(payload({ runtime: { cron: [] } }));
            assert(cronCalls.length === 0, 'an empty runtime still called restoreState');
            assert(!res.restored.some((l) => /^runtime$/.test(l)), 'an empty runtime was labelled restored: ' + res.restored.join(' '));
            assert((res.skipped || []).some((s) => s && s.runtime === 'no_jobs'), 'the empty runtime was not named in skipped');
        });
    });

    // ---------- P3: an invalid teams2 payload yields a verdict, not a throw ----------
    await test('P3 teams2: an invalid payload is an error row, not an exception out of restore', async () => {
        let res;
        try {
            res = await transform.restore(payload({ teams2: { orgs: 'not-an-array' } }));
        } catch (e) {
            throw new Error('restore threw instead of answering a verdict: ' + e.message);
        }
        const errs = errorsFor(res, 'teams2');
        assert(errs.length === 1, 'the invalid teams2 payload was not recorded: ' + JSON.stringify(res.errors));
        assert(/legacy|invalid|array/i.test(JSON.stringify(errs[0])), 'the teams2 error did not name the refusal: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'an invalid teams2 section answered complete: ' + res.verdict);
    });

    // ---------- P4: trust2 durability is read ----------
    await test('P4 trust2: a persisted:false trust restore is an error', async () => {
        const trust = { restoreState: () => ({ restored: true, trustScores: 2, persisted: false }) };
        const res = await withFakeModule('trust', trust, () => transform.restore(payload({ trust2: { trustScores: [['a', 1]] } })));
        const errs = errorsFor(res, 'trust2');
        assert(errs.length === 1, 'trust2 durability was not reported: ' + JSON.stringify(res.errors));
        assert(/persist/.test(JSON.stringify(errs[0])), 'the trust2 error did not name the persist refusal: ' + JSON.stringify(errs[0]));
        assert(res.verdict !== 'complete', 'a non-durable trust restore answered complete: ' + res.verdict);
    });

    // ---------- P5: an incomplete stone is not a complete restore ----------
    await test('P5 stone: omitted files are named and the verdict is not complete', async () => {
        const data = payload({ boot: {} });
        data.payload.brainStorage = {
            brains: {}, complete: false, omittedBytes: 553086,
            omitted: [{ brain: 'vant', path: '.audit.json', size: 553086, reason: 'oversized' }]
        };
        const res = await transform.restore(data);
        const errs = errorsFor(res, 'brainStorage');
        assert(errs.length === 1, 'the incomplete stone was not reported: ' + JSON.stringify(res.errors));
        assert(/stone incomplete: 1 file/.test(JSON.stringify(errs[0])), 'the omission count was not named: ' + JSON.stringify(errs[0]));
        assert(/553086 bytes/.test(JSON.stringify(errs[0])), 'the omitted bytes were not named: ' + JSON.stringify(errs[0]));
        assert(Array.isArray(res.omitted) && res.omitted.length === 1 && res.omitted[0].path === '.audit.json',
            'the omitted list did not ride on the result: ' + JSON.stringify(res.omitted));
        assert(res.verdict !== 'complete', 'an incomplete stone answered complete: ' + res.verdict);
    });

    await test('P5b control: a complete stone still restores clean', async () => {
        // (round 56) This fixture used to restore NOTHING except `boot`, and
        // passed only because `boot` was labelled as restored. boot is
        // informational now, so the control needs a section that actually
        // applies: a loaded brainStorage with no files is the pin's own subject
        // (nothing omitted), and it lands as `brainStorage`.
        const data = payload({ boot: {} });
        data.payload.brainStorage = { brains: {}, loaded: true, complete: true };
        const res = await transform.restore(data);
        assert(errorsFor(res, 'brainStorage').length === 0, 'a complete stone reported an omission');
        assert(res.verdict === 'complete', 'a complete stone was not complete: ' + res.verdict + ' ' + JSON.stringify(res.errors));
        assert(!res.omitted, 'a complete stone carried an omitted list');
    });

    console.log(`\n=== round 52 transform: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('suite crashed:', e && e.stack || e);
    process.exit(1);
});
