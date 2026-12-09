#!/usr/bin/env node
/**
 * Round 70 - a dead/damaged answer read as a landed one (world lane + carriers).
 *
 * WORLD (lib/world.js). The session's documented loop is
 * "observe -> drain the ring -> act -> record", and run() must "stop honestly
 * on a dead door". Measured on HEAD:
 *   - a REFUSED ring read (`events()` answering {ok:false}) was dropped: the
 *     turn went on to act blind and recorded ok:true (W1);
 *   - a ring read that THREW escaped turn()/run() as a raw rejection (W2);
 *   - `act()` answering NOTHING was graded as a landed act, because
 *     `!(res && res.ok === false)` is true for undefined (W3);
 *   - an `act()` that threw escaped the run entirely (W4).
 *
 * CARRIERS (lib/carriers.js). Measured on HEAD:
 *   - the persisted plate store was parsed in `catch (e) { return []; }`, so a
 *     TORN store read as "no plates" (C1) and the next plateDefine() wrote one
 *     row over every plate it could not parse (C2);
 *   - a pointer's persisted packet body was parsed in one catch: a CORRUPT body
 *     answered `reason:'no-body'`, exactly like an absent one (C5).
 *
 * Which pins are discriminating (fail on the pre-fix tree): W1, W2, W3, W4,
 * C1, C2, C5. The controls - W5 (healthy turn), W6 (an explicit world refusal),
 * C3 (module hydration over a damaged store never throws or writes), C4 (an
 * absent store is an empty roster and a define persists), C6 (an absent body is
 * still 'no-body') - pass in BOTH trees by design. C3's `_hydratePlates()`
 * return count is an additive field and is tolerated as such.
 *
 * Run: node tests/audit-round70-worldcarrier.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Hermetic world: every brain/store path resolves under this temp root, and the
// carriers module's hydration runs against an absent store (ENOENT = empty).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-worldcarrier-'));
process.env.VANT_BRAIN = '';
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');
process.env.VANT_GATE_QUIET = '1';
process.chdir(TMP);

const world = require(path.join(ROOT, 'lib', 'world'));
const carriers = require(path.join(ROOT, 'lib', 'carriers'));
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r === false) throw new Error('assertion returned false');
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}
async function atest(name, fn) {
    try {
        const r = await fn();
        if (r === false) throw new Error('assertion returned false');
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

// The session shape turn()/run() consume (the adapter seam; see lib/world.js).
function mkSession(w) {
    return {
        world: w,
        door: 'http://127.0.0.1:1',
        principal: '',
        log: null,
        cursor: null,
        ready: null,
        waited: 0,
        turns: [],
        acts: 0,
        refusals: 0,
        connected: false,
        drops: 0,
        reconnects: 0,
        startedAt: new Date().toISOString(),
    };
}

function plateStorePath() {
    return path.join(brain.getBrainPath(), 'state', 'carrier-plates.json');
}

(async () => {
    console.log('\n\ud83d\udee0  ROUND 70: A DEAD ANSWER IS NOT A LANDED ACT\n');

    // ---------------- world ----------------

    await atest('W1 a REFUSED ring read spends no act (fails on HEAD: acted=1, ok=true)', async () => {
        let acted = 0;
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: false, reason: 'the door refused the ring read' }),
            act: async () => { acted += 1; return { ok: true, detail: 'moved' }; },
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(acted, 0, 'the act was spent while the ring read had refused');
        assert.strictEqual(rec.ok, false, 'the turn claimed success');
        assert.strictEqual(rec.kind, 'drain', 'the refusal was not recorded as a drain: ' + rec.kind);
        assert.match(String(rec.reason), /ring read was refused/i, 'reason: ' + rec.reason);
    });

    await atest('W2 a ring read that THROWS is recorded, not thrown out of the run (fails on HEAD: rejects)', async () => {
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => { throw new Error('socket hang up'); },
            act: async () => ({ ok: true }),
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(rec.ok, false);
        assert.strictEqual(rec.kind, 'drain');
        assert.strictEqual(rec.transport, true, 'a transport throw was not classified transport');
        const run = await world.run(sess, { steps: 1, reconnectTries: 0, move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(run.ok, false, 'the run claimed success');
        assert(run.turns.length >= 1, 'the run reported no turns');
    });

    await atest('W3 an act that answers NOTHING is not a landed act (fails on HEAD: ok=true)', async () => {
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: true, frame: 1, events: [] }),
            act: async () => undefined,
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(rec.ok, false, 'an answer with no verdict was graded ok');
        assert.match(String(rec.reason), /answered nothing|no verdict/i, 'reason: ' + rec.reason);
    });

    await atest('W4 an act that THROWS is recorded and never retried (fails on HEAD: run rejects)', async () => {
        let calls = 0;
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: true, frame: 1, events: [] }),
            act: async () => { calls += 1; throw new Error('socket hang up'); },
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(rec.ok, false);
        assert.notStrictEqual(rec.transport, true, 'a write is never retried; classifying it transport would');
        calls = 0;   // count only the run's attempts
        const run = await world.run(sess, { steps: 2, reconnectTries: 2, move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(run.ok, false);
        assert.strictEqual(calls, 1, 'the write was attempted ' + calls + ' times (a write is never repeated)');
    });

    await atest('W5 CONTROL: a healthy turn performs exactly one act and records ok', async () => {
        let acted = 0;
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: true, frame: 3, events: [{ frame: 2, type: 'moved' }] }),
            act: async () => { acted += 1; return { ok: true, detail: 'moved' }; },
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(acted, 1);
        assert.strictEqual(rec.ok, true);
        assert.strictEqual(sess.cursor, 3, 'the cursor did not follow the ring');
    });

    await atest('W6 CONTROL: an explicit world refusal is still recorded with its reason', async () => {
        const sess = mkSession({
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: true, frame: 1, events: [] }),
            act: async () => ({ ok: false, reason: 'the door refused the verb' }),
        });
        const rec = await world.turn(sess, { move: { handle: 'n1', verb: 'look' } });
        assert.strictEqual(rec.ok, false);
        assert.match(String(rec.reason), /refused the verb/);
    });

    // ---------------- carriers: the plate store ----------------

    const storePath = plateStorePath();

    test('C4 CONTROL: an absent plate store is an empty roster, and a define persists', () => {
        fs.rmSync(storePath, { force: true });
        assert.deepStrictEqual(carriers.plateList(), [], 'an absent store did not read as empty');
        const def = carriers.plateDefine({ id: 'r70-seed', carries: 'full-object', frame: { prefix: 'R70/' } });
        assert.strictEqual(def.id, 'r70-seed');
        const rows = carriers.plateList();
        assert(rows.some((p) => p.id === 'r70-seed'), 'the define did not persist');
    });

    test('C1 a TORN plate store refuses typed instead of reading as empty (fails on HEAD: [])', () => {
        const torn = '{"v":"cr/1","plates":[{"id":"r70-seed"';
        fs.writeFileSync(storePath, torn);
        let got = null;
        try { got = carriers.plateList(); }
        catch (e) { got = e; }
        assert(got instanceof Error, 'a torn store still read as ' + JSON.stringify(got));
        assert.strictEqual(got.code, 'E_CARRIER_PLATE_STORE', 'code was ' + got.code + ': ' + got.message);
        assert.match(String(got.message), /corrupt/i);
    });

    test('C3 CONTROL: module hydration over a damaged store never throws and never writes', () => {
        const before = fs.readFileSync(storePath, 'utf8');
        let count;
        try { count = carriers._hydratePlates(); }
        catch (e) { throw new Error('hydration threw over a damaged store: ' + e.code + ' ' + e.message); }
        // The count is an additive return value (HEAD returns undefined); the
        // behaviour this control grades is the no-throw + untouched-bytes pair.
        assert(count === 0 || count === undefined, 'hydration counted ' + count + ' plate(s) out of a damaged store');
        assert.strictEqual(fs.readFileSync(storePath, 'utf8'), before, 'hydration rewrote a damaged store');
    });

    test('C2 plateDefine over a TORN store refuses and leaves the bytes (fails on HEAD: overwrites)', () => {
        const before = fs.readFileSync(storePath, 'utf8');
        let err = null;
        try { carriers.plateDefine({ id: 'r70-next', carries: 'full-object', frame: { prefix: 'R70N/' } }); }
        catch (e) { err = e; }
        assert(err instanceof Error, 'the define wrote over a store it could not read');
        assert.strictEqual(err.code, 'E_CARRIER_PLATE_STORE', 'code was ' + err.code);
        assert.strictEqual(fs.readFileSync(storePath, 'utf8'), before, 'the damaged store was overwritten');
    });

    // ---------------- carriers: the pointer body ----------------

    const packet = traveler.mint({ from: 'station-a', slots: { title: 'round 70 pointer' }, now: 1700000000000 });
    const bodyDir = path.join(path.dirname(traveler._ledgerPath()), 'travelers');
    fs.mkdirSync(bodyDir, { recursive: true });
    const bodyFile = path.join(bodyDir, packet.id + '.json');
    const pointerArt = carriers.qr.encode(packet, { pointer: true });

    test('C6 CONTROL: an ABSENT pointer body is still the honest unresolved "no-body"', () => {
        fs.rmSync(bodyFile, { force: true });
        const out = carriers.qr.decode(pointerArt.png);
        assert.strictEqual(out.resolved, false);
        assert.strictEqual(out.reason, 'no-body');
    });

    test('C5 a CORRUPT pointer body refuses typed, not as "no-body" (fails on HEAD: no-body)', () => {
        fs.writeFileSync(bodyFile, '{"id":"' + packet.id.slice(0, 8) + '","steps":[');
        let err = null;
        let out = null;
        try { out = carriers.qr.decode(pointerArt.png); }
        catch (e) { err = e; }
        if (!err) assert.fail('a corrupt body answered ' + JSON.stringify(out));
        assert.strictEqual(err.code, 'E_CARRIER_BODY', 'code was ' + err.code + ': ' + err.message);
        assert.match(String(err.message), /corrupt/i);
    });

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.log('\nPROBE FAILURE: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
