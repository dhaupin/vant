#!/usr/bin/env node
'use strict';
/**
 * The traveler lane's counter floor comes from the PEER (vant#699 follow-up).
 *
 * THE GAP. `lib/nonce-ledger.js` already refuses when a caller passes a `floor`
 * above `issued`, but nothing on the traveler lane passed one. A brain restored
 * from an older backup (or cloned from a volume snapshot) therefore read its own
 * low `issued` and minted sequence numbers the peer had already opened. The peer
 * refused them, but only AFTER the sender shipped a doomed record - and the
 * sender never learned which numbers were already spent.
 *
 * THE FIX these pins grade:
 *   - the landing ACK names the lane mark: `lane: {keyId, opened}`, where
 *     `opened` is the highest sequence that peer has accepted. A success and a
 *     replay refusal both carry it (the refusal is exactly when the sender
 *     learns it is behind);
 *   - `sendTraveler` persists that mark as an OFFSITE high-water mark
 *     (`state/nonce-offsite.json`, its own file and its own lock);
 *   - `allocate()` reads the offsite mark for the keyId it is about to mint and
 *     refuses `ENCRYPT_NONCE_ROLLBACK` when the local ledger is below it, so
 *     the restored brain refuses LOCALLY and never puts a repeated number on
 *     the wire. The caller cannot forget the floor because it is not the
 *     caller's argument.
 *
 * Pin shape, stated honestly:
 *   O1 O2 O2b O3 O4 are BEHAVIOURAL - each fails when the offsite path is
 *   removed (O1/O2/O2b/O3 on an assertion, O4 because the second send is
 *   accepted). O5 is the control: with no mark, the lane still seals and lands.
 *   O6 (monotonic) and O7 (a corrupt offsite store refuses instead of reading
 *   as zero) have no pre-fix counterpart: they grade the new store's own law
 *   and are labelled durability guards, not discrimination.
 *
 * NOTE ON ONE PROCESS: this suite's fake bus runs both ends in one process, so
 * the sender and the receiver share one brain. That is enough to prove the
 * wiring (the ack carries the mark; the mark outlives `_reset()` of the ledger;
 * a restored ledger refuses). The two-process form is covered by
 * `tests/traveler-mesh.test.js` for the seal itself.
 *
 * Run: node tests/nonce-offsite-floor.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('nonce-offsite-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const hash = require(path.join(ROOT, 'lib', 'hash'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const ledger = require(path.join(ROOT, 'lib', 'nonce-ledger'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const T = require(path.join(ROOT, 'lib', 'traveler'));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + (detail ? ': ' + String(detail).slice(0, 300) : '')); }
}
function codeOf(e) {
    return e && (e.code || (e.details && e.details.code) || null);
}

const KEY = 'offsite-pin-key-0123456789abcdef';
const SALT = '00112233445566778899aabbccddeeff';
const KEY_ID = hash.sha256(KEY + '\u0000' + SALT).slice(0, 32);
const OFFsiteFile = 'nonce-offsite.json';

function resetLedger() {
    ledger._reset();
}

function clearOffsite() {
    // Written directly (not through the module seam) so the same reset runs on
    // a tree where `_resetOffsite` does not exist yet.
    const { store, file } = stateStore.getStore(OFFsiteFile);
    try {
        if (typeof store.remove === 'function') store.remove(file);
        else store.write(file, JSON.stringify({ marks: {} }));
    } catch (e) { /* nothing to clear */ }
}

function readOffsite() {
    const { store, file } = stateStore.getStore(OFFsiteFile);
    try {
        const raw = store.read(file);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (e) {
        return null;
    }
}

function writeOffsite(marks) {
    const { store, file } = stateStore.getStore(OFFsiteFile);
    store.write(file, JSON.stringify({
        marks, kind: 'vant-protocol-state', module: 'nonce-offsite', savedAt: Date.now()
    }));
}

/**
 * One bus with both ends in this process. `laneSeal`/`laneOpen` are the real
 * Encrypt calls with the same pinned key and salt, so the records and the
 * ledger rows are the ones the fix grades.
 */
function fakeBus() {
    const handlers = new Map();
    const sent = [];
    const bus = {
        onDispatch(type, fn) { handlers.set(type, fn); },
        send(node, type, payload) {
            sent.push({ node, type, payload });
            const h = handlers.get(type);
            if (h) Promise.resolve().then(() => h({ from: node, type, payload }));
            return Promise.resolve({ ok: true });
        },
        broadcast: async () => [],
        nodes: () => [{ name: 'peer-node' }],
        laneSeal: (lane, payload) => Encrypt.sealLane(lane, payload, KEY, { salt: SALT }),
        laneOpen: (lane, record) => Encrypt.openLane(lane, record, KEY)
    };
    return { bus, handlers, sent };
}

function packet(title) {
    return T.mint({ from: 'station-a', slots: { title } });
}

function seqOf(record) {
    const m = /(?:^|\$)nonce-ctr-(\d+)$/.exec(String(record).split(':')[0]);
    return m ? Number(m[1]) : 0;
}

async function main() {
    console.log('\n\u{1F510} TRAVELER LANE — OFFSITE NONCE FLOOR (vant#699 follow-up)\n');

    // ------------------------------------------------------------------ O1 ---
    {
        resetLedger();
        clearOffsite();
        // The peer already opened sequence 9. A brain restored from an older
        // ledger still says "nothing issued"; the mark lives in its own file.
        writeOffsite({ [KEY_ID]: { high: 9 } });
        let err = null;
        let record = null;
        try {
            record = await Encrypt.sealLane('traveler', 'restored-brain', KEY, { salt: SALT });
        } catch (e) {
            err = e;
        }
        ok('O1 a ledger restored below the peer mark refuses ENCRYPT_NONCE_ROLLBACK',
            !!err && codeOf(err) === 'ENCRYPT_NONCE_ROLLBACK',
            err ? codeOf(err) : 'minted seq ' + seqOf(record));
        ok('O1b the refusal names the peer mark it is behind',
            !!err && err.details && err.details.offsite === 9 && err.details.issued === 0,
            err && JSON.stringify(err.details));
    }

    // ------------------------------------------------------------------ O5 ---
    {
        resetLedger();
        clearOffsite();
        const record = await Encrypt.sealLane('traveler', 'no-mark', KEY, { salt: SALT });
        ok('O5 control: with no offsite mark the lane still seals from 1', seqOf(record) === 1, seqOf(record));
    }

    // -------------------------------------------------------------- O2/O3/O4 ---
    {
        resetLedger();
        clearOffsite();
        const { bus, handlers, sent } = fakeBus();
        T.install(bus);
        const first = await T.sendTraveler(bus, 'peer-node', packet('offsite-one'));
        ok('O2 the landing ack names the lane mark (keyId + opened)',
            first && first.landed === true && first.lane && first.lane.keyId === KEY_ID && first.lane.opened === 1,
            JSON.stringify(first && { landed: first.landed, lane: first.lane }));

        const stored = readOffsite();
        ok('O3 the sender persists the mark durably (own file, keyed by the lane keyId)',
            stored && stored.marks && stored.marks[KEY_ID] && stored.marks[KEY_ID].high === 1,
            JSON.stringify(stored && stored.marks && stored.marks[KEY_ID]));

        // The replay side of the ack: feed the same sealed record back in. The
        // peer refuses it, and the refusal must still say which number it holds.
        const wire = sent.find((s) => s.type === T.TRAVEL_LAND_EVENT);
        ok('O2b the sealed wire was captured for the replay case', !!(wire && wire.payload && wire.payload.sealed));
        if (wire && wire.payload && wire.payload.sealed) {
            const before = sent.length;
            handlers.get(T.TRAVEL_LAND_EVENT)({ from: 'peer-node', type: T.TRAVEL_LAND_EVENT, payload: wire.payload });
            await new Promise((r) => setTimeout(r, 60));
            const ackRow = sent.slice(before).find((s) => s.type === T.TRAVEL_LANDED_EVENT);
            const acked = ackRow && ackRow.payload;
            ok('O2c a replay refusal carries the mark too (code + lane.opened)',
                !!acked && acked.landed === false && acked.code === 'ENCRYPT_NONCE_REPLAY'
                    && acked.lane && acked.lane.opened === 1,
                JSON.stringify(acked && { landed: acked.landed, code: acked.code, lane: acked.lane }));
        }

        // THE RESTORE: the nonce ledger is gone, the offsite mark is not.
        resetLedger();
        let err = null;
        let verdict = null;
        try {
            verdict = await T.sendTraveler(bus, 'peer-node', packet('after-restore'));
        } catch (e) {
            err = e;
        }
        ok('O4 after a restore, sendTraveler refuses locally before the wire',
            !!err && codeOf(err) === 'ENCRYPT_NONCE_ROLLBACK',
            err ? codeOf(err) : 'sent anyway: ' + JSON.stringify(verdict));
    }

    // ------------------------------------------------------------------ O6 ---
    {
        resetLedger();
        clearOffsite();
        let err = null;
        try {
            await ledger.recordOffsite(KEY_ID, 5, { source: 'pin' });
            await ledger.recordOffsite(KEY_ID, 3, { source: 'lower' });
        } catch (e) {
            err = e;
        }
        ok('O6 durability guard: the offsite mark is monotonic (a lower report never lowers it)',
            !err && ledger.offsiteFloor(KEY_ID) === 5,
            err ? codeOf(err) : ledger.offsiteFloor(KEY_ID));
    }

    // ------------------------------------------------------------------ O7 ---
    {
        resetLedger();
        const { store, file } = stateStore.getStore(OFFsiteFile);
        store.write(file, 'this is not json');
        let err = null;
        let record = null;
        try {
            record = await Encrypt.sealLane('traveler', 'corrupt-mark', KEY, { salt: SALT });
        } catch (e) {
            err = e;
        }
        ok('O7 durability guard: a corrupt offsite store refuses, never reads as zero',
            !!err && codeOf(err) === 'ENCRYPT_NONCE_LEDGER_CORRUPT',
            err ? codeOf(err) : 'minted seq ' + seqOf(record));
        clearOffsite();
    }

    console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exit(1);
});
