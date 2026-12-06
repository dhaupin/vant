#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-restore2-r54');

/**
 * Audit round 54 — the restore family's leftovers (lib/trust.js, lib/agents.js,
 * lib/market.js)
 *
 * Round 51 gave ten modules an honest `restoreState()` verdict; trust and the
 * market's cleared-flag were the leftovers, and agents still answered a bare
 * number for an unusable payload.
 *
 *   T1  trust.restoreState(null) CLEARED the ledger and answered
 *       `{restored:true}` — an absent snapshot read as a wipe-as-restore.
 *   T2  a present-but-unusable section was iterated/cleared anyway; it must
 *       mutate nothing and say `invalid_payload`.
 *   T3  a real payload installs, counts (`installed`) and reports `persisted`
 *       (control — the happy path must not regress).
 *   T4  a malformed ROW is named in `refused` while its valid siblings land.
 *   T5  agents.restoreState(null / {agents:'x'}) answered `{restored: 0}`, a
 *       number whose meaning a caller had to guess; it is `{restored:false,
 *       reason}` now (the valid path keeps its legacy numeric face).
 *   T6  market.restoreState reported `cleared:true` while the persist merge
 *       re-adopted the rows it had just cleared (`listings:2`). Every known
 *       id is tombstoned now, and `settled.cleared`/`adoptedFromDisk` say
 *       whether the replace actually stuck.
 *   T7  the market verdict had no `persisted` at all on its sync face; it says
 *       `queued` (the async write cannot be known yet) and `settled` carries
 *       the refusal when the write is refused.
 *
 * Run: node tests/audit-round54-restore2.test.js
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

const TRUST = require(path.join(ROOT, 'lib', 'trust'));
const AGENTS = require(path.join(ROOT, 'lib', 'agents'));
const MARKET = require(path.join(ROOT, 'lib', 'market'));
const STATE_STORE = require(path.join(ROOT, 'lib', 'state-store'));

const MARKET_STATE_FILE = 'state/market.json';

function diskMarket() {
    try {
        const { store, file } = STATE_STORE.getStore(MARKET_STATE_FILE);
        const raw = store.read(file);
        return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
}

(async () => {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 54 (RESTORE FAMILY LEFTOVERS) PINS\n');

    // ---------------------------------------------------------------- T1
    await test('T1 trust: an absent snapshot does not wipe the ledger', async () => {
        const seed = TRUST.restoreState({ trustScores: [['r54-agent', 42]] });
        assert(seed.restored === true && seed.installed === 1, 'seed failed: ' + JSON.stringify(seed));
        assert(TRUST.getScore('r54-agent') === 42, 'seed did not reach the ledger');
        const v = TRUST.restoreState(null);
        assert(v.restored === false, 'an absent snapshot claimed a restore: ' + JSON.stringify(v));
        assert(v.reason === 'no_data', 'absent snapshot reason was not no_data: ' + JSON.stringify(v));
        assert(TRUST.getScore('r54-agent') === 42,
            'an absent snapshot wiped the score (' + TRUST.getScore('r54-agent') + ')');
    });

    // ---------------------------------------------------------------- T2
    await test('T2 trust: an unusable section mutates nothing', async () => {
        const v = TRUST.restoreState({ trustScores: 'not-an-array' });
        assert(v.restored === false && v.invalid === true,
            'an unusable payload was not refused: ' + JSON.stringify(v));
        assert(v.reason === 'invalid_payload', 'refusal reason was not invalid_payload: ' + JSON.stringify(v));
        assert(TRUST.getScore('r54-agent') === 42,
            'an unusable payload wiped the score (' + TRUST.getScore('r54-agent') + ')');
    });

    // ---------------------------------------------------------------- T3
    await test('T3 trust: a real payload installs, counts and reports durability (control)', async () => {
        const v = TRUST.restoreState({ trustScores: [['r54-b', 7]], karma: [['r54-b', 3]] });
        assert(v.restored === true, 'a real restore did not land: ' + JSON.stringify(v));
        assert(v.installed === 2, 'installed did not count both rows: ' + JSON.stringify(v));
        assert(TRUST.getScore('r54-b') === 7, 'the restored score did not land');
        assert(typeof v.persisted === 'boolean', 'the verdict has no durable answer: ' + JSON.stringify(v));
    });

    // ---------------------------------------------------------------- T4
    await test('T4 trust: a malformed row is named, valid siblings land', async () => {
        const v = TRUST.restoreState({ trustScores: [['r54-c', 9], 'not-a-pair'] });
        assert(v.restored === true && v.installed === 1,
            'the valid row did not land: ' + JSON.stringify(v));
        assert(Array.isArray(v.refused) && v.refused.includes('trustScores'),
            'the malformed row was silently dropped: ' + JSON.stringify(v));
        assert(TRUST.getScore('r54-c') === 9, 'the valid row did not reach the ledger');
    });

    // ---------------------------------------------------------------- T5
    await test('T5 agents: an absent/unusable payload answers the family shape', async () => {
        const absent = await AGENTS.restoreState(null);
        assert(absent.restored === false && absent.reason === 'no_data',
            'absent payload shape was not {restored:false, reason:no_data}: ' + JSON.stringify(absent));
        assert(absent.installed === 0, 'absent payload reported installed rows: ' + JSON.stringify(absent));
        const bad = await AGENTS.restoreState({ agents: 'not-an-array' });
        assert(bad.restored === false && bad.reason === 'invalid_payload',
            'unusable payload was not invalid_payload: ' + JSON.stringify(bad));
    });

    // ---------------------------------------------------------------- T6
    await test('T6 market: the cleared claim tells the truth about the merge', async () => {
        const listing = (id, title) => ({ id, type: 'knowledge', title, seller: 'r54-seller', price: 1, supply: null });
        const seed = MARKET.restoreState({
            listings: [['lst_r54_a', listing('lst_r54_a', 'a')], ['lst_r54_b', listing('lst_r54_b', 'b')]],
            bids: [], trades: []
        });
        assert(seed.restored === true && seed.installed === 2, 'seed failed: ' + JSON.stringify(seed));
        if (seed.settled) await seed.settled;

        // A partial snapshot: the clear does NOT stick (the merge correctly
        // keeps the peer row), so the answer must not claim it did.
        const partial = MARKET.restoreState({
            listings: [['lst_r54_a', listing('lst_r54_a', 'a')]],
            bids: [], trades: []
        });
        assert(partial.restored === true && partial.installed === 1, 'the replace did not install: ' + JSON.stringify(partial));
        assert(partial.cleared === 'pending',
            'the sync face claimed a clear it cannot know: ' + JSON.stringify(partial.cleared));
        const partialSettled = partial.settled ? await partial.settled : null;
        assert(partialSettled, 'the restore has no settled promise');
        assert(partialSettled.cleared === false && partialSettled.adoptedFromDisk === 1,
            'the merge re-adopted a row without saying so: ' + JSON.stringify(partialSettled));
        const live = MARKET.gatherState().listings.map((pair) => pair[0]).sort();
        assert(live.length === 2, 'the merge lost the row it kept: ' + JSON.stringify(live));

        // A snapshot carrying everything known: nothing is adopted, the clear
        // stuck, and the answer says so.
        const whole = MARKET.restoreState({
            listings: [['lst_r54_a', listing('lst_r54_a', 'a')], ['lst_r54_b', listing('lst_r54_b', 'b')]],
            bids: [], trades: []
        });
        const wholeSettled = whole.settled ? await whole.settled : null;
        assert(wholeSettled && wholeSettled.cleared === true && wholeSettled.adoptedFromDisk === 0,
            'a complete replace did not claim its clear: ' + JSON.stringify(wholeSettled));
        const disk = diskMarket();
        const diskIds = ((disk && disk.listings) || []).map((l) => l && l.id).filter(Boolean).sort();
        assert(diskIds.length === 2, 'the ledger lost rows on a complete replace: ' + JSON.stringify(diskIds));
    });

    // ---------------------------------------------------------------- T7
    await test('T7 market: the sync verdict says queued, settled names a refusal', async () => {
        const orig = STATE_STORE.persistMergedResult;
        STATE_STORE.persistMergedResult = () => Promise.resolve({ ok: false, reason: 'write-failed', code: 'E_STATE_WRITE' });
        try {
            const v = MARKET.restoreState({
                listings: [['lst_r54_refused', { id: 'lst_r54_refused', type: 'knowledge', title: 'r', seller: 's', price: 1, supply: null }]],
                bids: [], trades: []
            });
            assert(v.persisted === 'queued',
                'the sync face claims a durability it cannot know: ' + JSON.stringify(v.persisted));
            const settled = v.settled ? await v.settled : null;
            assert(settled && settled.persisted === false,
                'a refused write read as landed: ' + JSON.stringify(settled));
            assert(settled.reason === 'write-failed',
                'the refusal did not name its reason: ' + JSON.stringify(settled));
        } finally {
            STATE_STORE.persistMergedResult = orig;
        }
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})();
