#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-restore-r51');

/**
 * Audit round 51 — "restore" that restored nothing (the restoreState family)
 *
 * Ten modules answered `{restored:true}` unconditionally: for `null`, for a
 * payload with no usable section, and for every row they silently dropped.
 * Three of them cleared their live maps BEFORE validating, so an unusable
 * stone emptied the node and reported a restore. `lib/transform.js` then pushed
 * a label for the mere PRESENCE of a section, which let a full restore report
 * `verdict:'complete'` after installing nothing.
 *
 * Pins (each fails against the pre-fix files):
 *   A1  null payload is not a restore (no_data, installed 0)
 *   A2  a payload with no usable section is refused (invalid, nothing mutated)
 *   A3  an unusable payload does not DESTROY live state (lineage/market/consensus)
 *   A4  an empty snapshot says so (empty_snapshot, cleared true, restored false)
 *   A5  a real payload reports the count it installed
 *   A6  prototype keys are refused, never installed (rules/habitat)
 *   A7  registry's verdict separates "installed" from "durable" and settles
 *   A8  transform labels only what landed; a present-but-unusable section is an
 *       error, an absent one is skipped (never a `complete` that restored none)
 *
 * Run: node tests/audit-round51-restore.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  \u2717 ${name}: ${e.message.split('\n')[0]}`);
        });
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

// (name, module, payload that has NO usable section for that module)
const FAMILY = [
    ['msg', 'msg', { nothing: true }],
    ['rules', 'rules', { nothing: true }],
    ['forum', 'forum', { nothing: true }],
    ['governance', 'governance', { nothing: true }],
    ['lineage', 'lineage', { nothing: true }],
    ['habitat', 'habitat', { nothing: true }],
    ['registry', 'registry', { nothing: true }],
    ['market', 'market', { nothing: true }],
    ['consensus', 'consensus', { nothing: true }],
];

async function main() {
    const mods = {};
    for (const [name, id] of FAMILY) mods[name] = require(path.join(ROOT, 'lib', id));

    // ---------- A1: null is not a restore ----------
    for (const [name] of FAMILY) {
        await test(`A1 ${name}: null answers restored:false / no_data`, async () => {
            const v = await mods[name].restoreState(null);
            assert(v && v.restored === false, `${name} called null a restore: ${JSON.stringify(v)}`);
            assert(v.reason === 'no_data', `${name} reason=${v.reason}`);
            assert(v.installed === 0, `${name} installed=${v.installed}`);
            assert(v.invalid === false, `${name} marked an absent payload invalid`);
        });
    }

    // ---------- A2: a payload with no usable section is refused ----------
    for (const [name, , payload] of FAMILY) {
        await test(`A2 ${name}: a payload with no usable section is refused`, async () => {
            const v = await mods[name].restoreState(payload);
            assert(v && v.restored === false, `${name} called an unusable payload a restore: ${JSON.stringify(v)}`);
            assert(v.reason === 'invalid_payload', `${name} reason=${v.reason}`);
            assert(v.invalid === true, `${name} did not mark the payload invalid`);
            assert(v.installed === 0, `${name} installed=${v.installed}`);
        });
    }

    // ---------- A3: an unusable payload must not destroy live state ----------
    await test('A3 lineage: an unusable payload keeps the live lineage', async () => {
        const seeded = await mods.lineage.restoreState({ lineage: [['root', { gen: 1 }]], traces: [] });
        assert(seeded.restored === true && seeded.installed === 1, 'seed failed: ' + JSON.stringify(seeded));
        const before = mods.lineage.gatherState().count;
        assert(before >= 1, 'seed did not land');
        const v = await mods.lineage.restoreState({ nothing: true });
        assert(v.restored === false && v.invalid === true, 'unusable payload not refused');
        const after = mods.lineage.gatherState().count;
        assert(after === before, `lineage was wiped by an unusable payload (${before} -> ${after})`);
    });

    await test('A3 market: an unusable payload keeps the live ledger', async () => {
        const seeded = await mods.market.restoreState({ listings: [['l1', { id: 'l1', price: 5 }]] });
        assert(seeded.restored === true && seeded.installed === 1, 'seed failed: ' + JSON.stringify(seeded));
        const before = mods.market.gatherState().count;
        const v = await mods.market.restoreState({ nothing: true });
        assert(v.restored === false && v.invalid === true, 'unusable payload not refused');
        assert(mods.market.gatherState().count === before,
            `market was wiped by an unusable payload (${before} -> ${mods.market.gatherState().count})`);
    });

    await test('A3 consensus: an unusable payload keeps the ledgers', async () => {
        const seeded = await mods.consensus.restoreState({ ledgers: [['topic-a', { votes: {} }]] });
        assert(seeded.restored === true && seeded.installed === 1, 'seed failed: ' + JSON.stringify(seeded));
        const before = mods.consensus.gatherState().ledgers.length;
        const v = await mods.consensus.restoreState({ nothing: true });
        assert(v.restored === false && v.invalid === true, 'unusable payload not refused');
        assert(mods.consensus.gatherState().ledgers.length === before,
            `consensus was wiped by an unusable payload (${before} -> ${mods.consensus.gatherState().ledgers.length})`);
    });

    // ---------- A4: an empty snapshot says so ----------
    await test('A4 msg: an empty snapshot is empty_snapshot, not a restore', async () => {
        const v = await mods.msg.restoreState({ conversations: [] });
        assert(v.restored === false, 'an empty snapshot was called a restore');
        assert(v.reason === 'empty_snapshot', 'reason=' + v.reason);
        assert(v.cleared === true, 'the clear was not reported');
        assert(v.installed === 0, 'installed=' + v.installed);
    });

    // ---------- A5: a real payload reports what it installed ----------
    await test('A5 msg: two conversations report installed:2', async () => {
        const v = await mods.msg.restoreState({ conversations: [['a', { id: 'a' }], ['b', { id: 'b' }]] });
        assert(v.restored === true, 'a real payload was refused: ' + JSON.stringify(v));
        assert(v.installed === 2 && v.conversations === 2, 'counts=' + JSON.stringify(v));
        assert(v.reason === undefined, 'a landed restore carried a reason: ' + v.reason);
    });

    // ---------- A6: prototype keys are refused, never installed ----------
    await test('A6 rules: a __proto__ config row is refused, the rest installs', async () => {
        const v = await mods.rules.restoreState({ configs: { ok: { level: 1 }, ['__proto__']: { polluted: true } } });
        assert(v.installed === 1, 'installed=' + v.installed);
        assert(v.refused && v.refused.indexOf('__proto__') !== -1, 'the refused key was not named: ' + JSON.stringify(v.refused));
        assert(({}).polluted === undefined, 'the payload polluted Object.prototype');
    });

    await test('A6 habitat: a __proto__ config row is refused, the rest installs', async () => {
        const v = await mods.habitat.restoreState({ configs: { ok: 1, ['__proto__']: { polluted: true } } });
        assert(v.installed === 1, 'installed=' + v.installed);
        assert(v.refused && v.refused.indexOf('__proto__') !== -1, 'the refused key was not named');
        assert(({}).polluted === undefined, 'the payload polluted Object.prototype');
    });

    // ---------- A7: registry separates installed from durable ----------
    await test('A7 registry: installed and durable are separate answers', async () => {
        const v = await mods.registry.restoreState({ agents: [{ name: 'round51-agent', status: 'active', type: 'Assistant' }] });
        assert(v.restored === true && v.installed === 1, 'a real row was not installed: ' + JSON.stringify(v));
        assert(v.persisted === 'queued', 'the durable half was not marked pending: ' + v.persisted);
        assert(v.settled && typeof v.settled.then === 'function', 'no settled promise for the durable half');
        const settled = await v.settled;
        assert(settled && typeof settled.persisted === 'boolean', 'settled did not answer persisted: ' + JSON.stringify(settled));
        assert(v.adopted === 1, 'the new row was not counted as adopted: ' + v.adopted);
        const again = await mods.registry.restoreState({ agents: [{ name: 'round51-agent', status: 'active', type: 'Assistant' }] });
        assert(again.restored === true && again.installed === 1 && again.adopted === 0,
            'reinstalling an identical row must be applied (installed 1) but not adopted: ' + JSON.stringify(again));
    });

    // ---------- A8: transform labels only what landed ----------
    await test('A8 transform: an unusable section is an error, an absent one is skipped', async () => {
        const transform = require(path.join(ROOT, 'lib', 'transform'));
        const gather = await transform.gather({});
        gather.msg = {}; // present, unusable
        const r = await transform.restore(gather);
        const labels = r.restored || [];
        assert(!labels.some((l) => l === 'msg' || String(l).startsWith('msg(')),
            'an unusable section was listed as restored: ' + JSON.stringify(labels));
        assert((r.errors || []).some((e) => e && e.msg === 'invalid_payload'),
            'the unusable section was not an error: ' + JSON.stringify(r.errors));
        // Which sections are absent depends on the gathered stone; what must
        // hold is that every unlabelled section is REPORTED, with a reason.
        assert(Array.isArray(r.skipped) && r.skipped.length > 0,
            'absent sections were not skipped: ' + JSON.stringify(r.skipped));
        assert(r.skipped.every((s) => s && typeof s === 'object'
            && Object.keys(s).length === 1 && typeof Object.values(s)[0] === 'string'),
            'a skipped row did not name a section and a reason: ' + JSON.stringify(r.skipped));
        assert(r.verdict !== 'complete' || (r.errors || []).length === 0,
            'a restore with errors reported complete');
    });

    await test('A8 transform: a real section is labelled with its count', async () => {
        const transform = require(path.join(ROOT, 'lib', 'transform'));
        const gather = await transform.gather({});
        gather.msg = { conversations: [['x', { id: 'x' }], ['y', { id: 'y' }]] };
        const r = await transform.restore(gather);
        assert((r.restored || []).indexOf('msg(2)') !== -1,
            'the landed section was not labelled with its count: ' + JSON.stringify(r.restored));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('fatal:', e && (e.stack || e.message));
    process.exit(1);
});
