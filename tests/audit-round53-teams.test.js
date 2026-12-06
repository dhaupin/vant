/**
 * Audit round 53 — the restore that wiped the org, and the registration that
 * hid a lost trust fact.
 *
 *   T1  teams.restoreState(null) is `no_data` and touches nothing (it used to
 *       clear every map, persist the wipe, and answer `restored:true`)
 *   T2  a payload with no teams section is `invalid_payload` and keeps the org
 *   T3  a real snapshot reports the rows that landed
 *   T4  an empty snapshot is `empty_snapshot`, not a restore (control)
 *   T5  transform's teams2 consumer labels only a landed restore, and names an
 *       unusable section as an error instead of a skip-by-presence
 *   T6  registry.register answers the trust verdict it used to discard
 *   T7  a landed trust write is `trustPersisted:true` with no failure event
 *       (control)
 *
 * Run: node tests/audit-round53-teams.test.js
 */

'use strict';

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

async function main() {
    const teams = require(path.join(ROOT, 'lib', 'teams'));
    const registry = require(path.join(ROOT, 'lib', 'registry'));
    const event = require(path.join(ROOT, 'lib', 'event'));
    const trust = require(path.join(ROOT, 'lib', 'trust'));

    // ---------- T1: an absent payload is not a wipe ----------
    await test('T1 teams: null is no_data and touches nothing', async () => {
        const seeded = teams.restoreState({
            orgs: [], depts: [], roles: [], assignments: [],
            teams: [['t53', { id: 't53', name: 'Round53' }]]
        });
        assert(seeded.restored === true, 'seed failed: ' + JSON.stringify(seeded));
        const v = teams.restoreState(null);
        assert(v && v.restored === false, 'null was called a restore: ' + JSON.stringify(v));
        assert(v.reason === 'no_data', 'reason=' + v.reason);
        assert(v.invalid === false, 'an absent payload was marked invalid');
        assert(v.installed === 0, 'installed=' + v.installed);
        assert(teams.gatherState().teams.length === 1,
            'an absent payload wiped the live org: ' + teams.gatherState().teams.length);
    });

    // ---------- T2: a payload with no teams section keeps the org ----------
    await test('T2 teams: an unusable payload is invalid and keeps the live org', async () => {
        const before = teams.gatherState().teams.length;
        const v = teams.restoreState({ nothing: true });
        assert(v && v.restored === false, 'an unusable payload was called a restore: ' + JSON.stringify(v));
        assert(v.reason === 'invalid_payload', 'reason=' + v.reason);
        assert(v.invalid === true, 'the payload was not marked invalid');
        assert(teams.gatherState().teams.length === before,
            'an unusable payload wiped the live org (' + before + ' -> ' + teams.gatherState().teams.length + ')');
    });

    // ---------- T3: a real snapshot counts what landed ----------
    await test('T3 teams: a real snapshot installs and counts its rows', async () => {
        const v = teams.restoreState({
            orgs: [['o1', { id: 'o1', name: 'Org' }]],
            teams: [['t1', { id: 't1', name: 'One' }], ['t2', { id: 't2', name: 'Two' }]]
        });
        assert(v.restored === true, 'a real snapshot was refused: ' + JSON.stringify(v));
        assert(v.installed === 3, 'installed=' + v.installed);
        assert(v.reason === undefined, 'a landed restore carried a reason: ' + v.reason);
        assert(typeof v.persisted === 'boolean', 'no durable answer: ' + JSON.stringify(v));
    });

    // ---------- T4: an empty snapshot is honest (control) ----------
    await test('T4 teams: an empty snapshot is named, and no wipe is faked', async () => {
        const before = teams.gatherState().teams.length;
        const v = teams.restoreState({ teams: [] });
        assert(v.restored === false, 'an empty snapshot was called a restore: ' + JSON.stringify(v));
        assert(v.reason === 'empty_snapshot', 'reason=' + v.reason);
        assert(v.installed === 0, 'installed=' + v.installed);
        assert(v.invalid === false, 'an empty snapshot is not invalid');
        // The merged store only adopts rows, so a memory clear would resurrect
        // on the next hydrate. The verdict says nothing was cleared, and the
        // live org is left alone instead of pretending.
        assert(v.cleared === false, 'an empty snapshot claimed a clear: ' + JSON.stringify(v));
        assert(teams.gatherState().teams.length === before,
            'an empty snapshot silently changed the live org (' + before + ' -> ' + teams.gatherState().teams.length + ')');
    });

    // ---------- T5: transform consumes the verdict ----------
    await test('T5 transform: teams2 is labelled only when rows landed', async () => {
        const transform = require(path.join(ROOT, 'lib', 'transform'));
        // A full stone (restore validates its shape); only teams2 is replaced.
        const stone = await transform.gather({});
        stone.teams2 = { teams: [['t53a', { id: 't53a', name: 'Landed' }]] };
        const landed = await transform.restore(stone);
        assert(Array.isArray(landed.restored) && landed.restored.some((x) => /^teams2\(1\)/.test(x)),
            'teams2 was not labelled with its count: ' + JSON.stringify(landed.restored));
        const stone2 = await transform.gather({});
        stone2.teams2 = { nothing: true };
        const empty = await transform.restore(stone2);
        assert(!(empty.restored || []).some((x) => /^teams2/.test(x)),
            'an unusable teams2 section was listed as restored: ' + JSON.stringify(empty.restored));
        assert((empty.errors || []).some((e) => e && e.teams2),
            'an unusable teams2 section was not an error: ' + JSON.stringify(empty.errors));
    });

    // ---------- T6/T7: registration states the trust half ----------
    const origRecord = trust.record;
    const origEmit = event.emit;
    try {
        let emitted = [];
        event.emit = (type, data) => { emitted.push({ type, data }); };

        await test('T6 registry: a refused trust write is stated, not discarded', async () => {
            trust.record = () => ({ score: 0.4, persisted: false, reason: 'write-refused', code: 'E_TRUST_PERSIST_REFUSED' });
            emitted = [];
            const r = await registry.register({ name: 'round53-trust-refused', type: 'Tester' });
            assert(r && r.registered === true, 'registration failed: ' + JSON.stringify(r));
            assert(r.trustPersisted === false, 'the refused trust write was not stated: ' + JSON.stringify(r));
            assert(r.trustPersistCode === 'E_TRUST_PERSIST_REFUSED', 'code=' + r.trustPersistCode);
            assert(emitted.some((e) => e.type === 'registry:trust_persist_failed' &&
                e.data && e.data.code === 'E_TRUST_PERSIST_REFUSED'),
                'no registry:trust_persist_failed event: ' + JSON.stringify(emitted.map((e) => e.type)));
        });

        await test('T7 registry: a landed trust write is trustPersisted:true (control)', async () => {
            trust.record = () => ({ score: 0.6, persisted: true, reason: null, code: null });
            emitted = [];
            const r = await registry.register({ name: 'round53-trust-landed', type: 'Tester' });
            assert(r && r.registered === true, 'registration failed: ' + JSON.stringify(r));
            assert(r.trustPersisted === true, 'a landed write was not stated: ' + JSON.stringify(r));
            assert(!emitted.some((e) => e.type === 'registry:trust_persist_failed'),
                'a landed write emitted a failure event');
        });
    } finally {
        trust.record = origRecord;
        event.emit = origEmit;
    }

    console.log(`\n=== round 53 teams/registry: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('suite crashed:', e && e.stack ? e.stack : e);
    process.exit(1);
});
