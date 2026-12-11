#!/usr/bin/env node
/**
 * Round 71 - plate store: a landed row read as nothing, a dead read read as an
 * empty board, and a skipped row nobody named.
 *
 * CARRIERS (lib/carriers.js). The round-70 work made a TORN store refuse and a
 * define read before it writes. Two shapes were still dishonest. Measured on
 * HEAD:
 *   - the store save is TWO writes (rows, then the `.sha256` pin). A failing
 *     PIN threw the filesystem's own error (`EISDIR`) - an alien code on a
 *     store surface - and left the row ON the disk while this process did not
 *     register the plate (S1). The caller read "refused" for a row that landed.
 *   - a persisted row `_hydratePlates()` cannot read was skipped in silence:
 *     the roster answered "built-in only" while the store held a plate (S2).
 *
 * PLATES (lib/plates.js). `renderPlate()` swallowed a provider throw
 * (`provided = null`) and a gate throw (`canSee = false`), so:
 *   - a channel whose store was damaged rendered as a channel with no rows
 *     (`count: 0`, nothing named) (S3);
 *   - a gate that DIED was counted as a viewer who was withheld, one number
 *     for two different facts (S4).
 *
 * Which pins are discriminating (fail on the pre-fix tree): S1, S3, S4a, S2.
 * The controls - S1b (the refusal does not un-land the row), S5 (a healthy
 * define writes rows AND pin), S6 (a torn store still refuses typed), S7 (a
 * healthy hydrate names nothing) - pass in BOTH trees by design. S3b and S4b
 * are NEW-FIELD GUARDS, not pure controls: they assert `degraded`/
 * `gateFailed`, which do not exist pre-fix, so they read red there by field
 * absence. Their control value is the first assertion (`count`/`withheld`),
 * which holds in both trees.
 *
 * Run: node tests/audit-round71-platestore.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Hermetic brain: every store path resolves under this temp root, so the
// worktree's models/ tree is never written or corrupted.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r71-platestore-'));
process.env.VANT_BRAIN = '';
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');
process.env.VANT_GATE_QUIET = '1';
process.chdir(TMP);

const carriers = require(path.join(ROOT, 'lib', 'carriers'));
const plates = require(path.join(ROOT, 'lib', 'plates'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const event = require(path.join(ROOT, 'lib', 'event'));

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

const stateDir = path.join(brain.getBrainPath(), 'state');
const storePath = path.join(stateDir, 'carrier-plates.json');
const pinPath = storePath + '.sha256';
fs.mkdirSync(stateDir, { recursive: true });

function writeStore(rows) {
    fs.rmSync(pinPath, { recursive: true, force: true });
    fs.rmSync(storePath, { recursive: true, force: true });
    fs.writeFileSync(storePath, JSON.stringify({ v: carriers.CARRIER_VERSION, plates: rows }, null, 2));
}

console.log('\n\uD83D\uDEE0  ROUND 71: A LANDED PLATE IS NOT A REFUSED ONE\n');

// ---------------- carriers: the store save's two halves ----------------

test('S1 a .sha256 pin that cannot write is a TYPED refusal that says the row landed (fails on HEAD: raw EISDIR, row not live)', () => {
    writeStore([]);
    fs.mkdirSync(pinPath, { recursive: true });   // a directory where the pin must go
    let err = null;
    try { carriers.plateDefine({ id: 'r71-pin', carries: 'full-object', frame: { prefix: 'R71P/' } }); }
    catch (e) { err = e; }
    assert(err instanceof Error, 'the define reported success while its pin never wrote');
    assert.strictEqual(err.code, 'E_CARRIER_PLATE_STORE', 'code was ' + err.code + ': ' + err.message);
    assert.match(String(err.message), /LANDED/, 'the refusal did not say the row landed: ' + err.message);
    assert.match(String(err.message), /pin/i, 'the refusal did not name the pin: ' + err.message);
    assert(!!carriers._registry['r71-pin'], 'the landed row is not live in this process (store and process disagree)');
});

test('S1b CONTROL: the refusal does not un-land the row (the store keeps it)', () => {
    const rows = carriers.plateList();
    assert(rows.some((p) => p.id === 'r71-pin'), 'the store lost a row it had already written');
});

test('S5 CONTROL: a healthy define writes the rows AND the pin', () => {
    fs.rmSync(pinPath, { recursive: true, force: true });
    const def = carriers.plateDefine({ id: 'r71-healthy', carries: 'full-object', frame: { prefix: 'R71H/' } });
    assert.strictEqual(def.id, 'r71-healthy');
    assert(!!carriers._registry['r71-healthy'], 'a clean define is not live');
    assert(fs.existsSync(pinPath), 'a clean define wrote no .sha256 pin');
    assert(carriers.plateList().some((p) => p.id === 'r71-healthy'), 'a clean define did not persist');
});

test('S6 CONTROL: a TORN store still refuses typed (round 70 behaviour intact)', () => {
    fs.rmSync(pinPath, { recursive: true, force: true });
    fs.writeFileSync(storePath, '{"v":"cr/1","plates":[{"id":"r71-pin"');
    let err = null;
    try { carriers.plateList(); } catch (e) { err = e; }
    assert(err instanceof Error, 'a torn store read as an empty roster');
    assert.strictEqual(err.code, 'E_CARRIER_PLATE_STORE', 'code was ' + err.code);
});

// ---------------- carriers: the hydrate skip is named ----------------

test('S2 a persisted row this lib cannot read is NAMED at hydrate (fails on HEAD: silent skip)', () => {
    writeStore([
        { id: 'r71-hgood', carries: 'full-object', frame: { prefix: 'R71G/' }, v: carriers.CARRIER_VERSION },
        { id: 'r71-hbroken' }                       // no carries, no frame: unreadable
    ]);
    const before = fs.readFileSync(storePath, 'utf8');
    const seen = [];
    const tap = (d) => seen.push(d);
    event.on('carrier:plate_hydrate_skipped', tap);
    delete carriers._registry['r71-hgood'];
    delete carriers._registry['r71-hbroken'];
    try {
        carriers._hydratePlates();
    } finally {
        event.off('carrier:plate_hydrate_skipped', tap);
    }
    assert(!!carriers._registry['r71-hgood'], 'a readable row was not hydrated');
    assert(!carriers._registry['r71-hbroken'], 'an unreadable row was registered');
    assert.strictEqual(seen.length, 1, 'the skip was not announced (' + seen.length + ' event(s))');
    assert.strictEqual(seen[0].id, 'r71-hbroken', 'the skip named ' + JSON.stringify(seen[0]));
    assert(seen[0].code, 'the skip carried no code');
    assert.strictEqual(fs.readFileSync(storePath, 'utf8'), before, 'hydration rewrote the store');
});

test('S7 CONTROL: a healthy hydrate names nothing', () => {
    writeStore([{ id: 'r71-hhealth', carries: 'full-object', frame: { prefix: 'R71X/' }, v: carriers.CARRIER_VERSION }]);
    const seen = [];
    const tap = (d) => seen.push(d);
    event.on('carrier:plate_hydrate_skipped', tap);
    delete carriers._registry['r71-hhealth'];
    try {
        carriers._hydratePlates();
    } finally {
        event.off('carrier:plate_hydrate_skipped', tap);
    }
    assert(!!carriers._registry['r71-hhealth'], 'a healthy row was not hydrated');
    assert.strictEqual(seen.length, 0, 'a healthy store announced a skip: ' + JSON.stringify(seen));
});

// ---------------- plates: a dead read is not an empty board ----------------

test('S3 a rows() provider that THROWS is named, never read as an empty channel (fails on HEAD: count 1, nothing named)', () => {
    plates.clearState();
    plates.registerChannel({ name: 'r71-ok', module: 'probe', visibility: 'public', rows: () => [{ id: 'ok-1', title: 'one' }] });
    plates.registerChannel({ name: 'r71-dead', module: 'probe', visibility: 'public', rows: () => { throw new Error('the store is damaged'); } });
    plates.createPlate({ name: 'r71-mixed', channels: ['r71-ok', 'r71-dead'], template: { t: 'title' } });
    const out = plates.renderPlate('r71-mixed', {});
    assert.strictEqual(out.count, 1, 'the healthy channel did not render');
    assert.strictEqual(out.degraded, true, 'a dead read was not marked degraded');
    assert.strictEqual(out.failed.length, 1, 'the dead channel was not named: ' + JSON.stringify(out.failed));
    assert.strictEqual(out.failed[0].channel, 'r71-dead');
    assert.strictEqual(out.failed[0].code, 'E_PLATE_ROWS');
});

test('S3b NEW-FIELD GUARD: a plate whose channels are all healthy is NOT degraded', () => {
    plates.clearState();
    plates.registerChannel({ name: 'r71-clean', module: 'probe', visibility: 'public', rows: () => [{ id: 'c-1', title: 'one' }] });
    plates.createPlate({ name: 'r71-cleanplate', channels: ['r71-clean'], template: { t: 'title' } });
    const out = plates.renderPlate('r71-cleanplate', {});
    assert.strictEqual(out.count, 1);
    assert.strictEqual(out.degraded, false);
    assert.deepStrictEqual(out.failed, []);
    assert.strictEqual(out.gateFailed, 0);
});

test('S4a a visibility gate that THROWS is counted apart from a decided denial (fails on HEAD: no gateFailed)', () => {
    plates.clearState();
    plates.registerChannel({ name: 'r71-gate', module: 'probe', visibility: () => { throw new Error('registry unreadable'); }, rows: () => [{ id: 'g-1', title: 'one' }] });
    plates.createPlate({ name: 'r71-gated', channels: ['r71-gate'], template: { t: 'title' } });
    const out = plates.renderPlate('r71-gated', { viewer: 'anon' });
    assert.strictEqual(out.count, 0, 'a row escaped a gate that could not decide');
    assert.strictEqual(out.withheld, 1, 'the row was not withheld (fail-closed)');
    assert.strictEqual(out.gateFailed, 1, 'the dead gate was not counted apart');
    assert.strictEqual(out.degraded, true, 'a dead gate did not mark the render degraded');
});

test('S4b NEW-FIELD GUARD: a gate that ANSWERS false is a plain withheld, not a failure', () => {
    plates.clearState();
    plates.registerChannel({ name: 'r71-deny', module: 'probe', visibility: () => false, rows: () => [{ id: 'd-1', title: 'one' }] });
    plates.createPlate({ name: 'r71-denied', channels: ['r71-deny'], template: { t: 'title' } });
    const out = plates.renderPlate('r71-denied', { viewer: 'anon' });
    assert.strictEqual(out.withheld, 1);
    assert.strictEqual(out.gateFailed, 0, 'a decided denial was counted as a failure');
    assert.strictEqual(out.degraded, false);
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
