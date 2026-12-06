#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-trust-r52');

/**
 * Audit round 52 — the reputation move rides back on the decision
 * (lib/security/gates.js, lib/trust.js)
 *
 * House class for this round: a write that never landed read as one that did,
 * one layer below the surface that answered the caller.
 *
 *   T1  _save() had no verdict at all: a saved DB and a refused write both
 *       returned undefined, so a decision could not report whether its own
 *       state landed.
 *   T2  a refused write was a log line only; decide() looked identical either
 *       way. Now `gatePersisted:false` + a `gate_persist_failed` factor.
 *   T3  _load() treated an unreadable DB as "no persisted state" and the next
 *       _save() overwrote whatever bytes were still there. Now the load names
 *       `corrupt`/`unreadable`, keeps a `.corrupt-*` copy as evidence, and
 *       _save() REFUSES while that verdict stands.
 *   T4  trust.record()'s `{persisted:false}` was discarded inside a catch, so a
 *       decision taken while reputation could not persist looked like one that
 *       landed. Now `trustPersisted:false` + a factor (allow/deny unchanged:
 *       trust is evidence, not the gate).
 *   T5  a throwing trust.record() was swallowed to nothing; it now answers
 *       `E_TRUST_THROW` on the decision.
 *   T6  lib/trust.js answered bare booleans, so `persisted:false` never said
 *       why. record/setRequired/reset/release/quarantine/verifyAgent/import all
 *       carry a code now; recordTrade names which half failed.
 *
 * Controls that must hold both pre- and post-fix: a landed trust write keeps
 * `trustPersisted:true` with no failure factor, and a landed gate save keeps
 * `gatePersisted:true`.
 *
 * Run: node tests/audit-round52-trust.test.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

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

const GATES_PATH = path.join(ROOT, 'lib', 'security', 'gates.js');
const TRUST = require(path.join(ROOT, 'lib', 'trust'));
const STATE_STORE = require(path.join(ROOT, 'lib', 'state-store'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r52-gates-'));
const ORIG_CWD = process.cwd();
const GATE_DIR = path.join(TMP, '.agent_tmp');
const GATE_DB = path.join(GATE_DIR, 'security-gates.json');

/** Run fn with cwd = TMP (GATE_DB is cwd-relative), then restore cwd. */
function inTmp(fn) {
    process.chdir(TMP);
    try { return fn(); } finally { process.chdir(ORIG_CWD); }
}

/** A fresh SecurityGates class body (so _trust resolution re-runs). */
function freshGates() {
    delete require.cache[GATES_PATH];
    return require(GATES_PATH).SecurityGates;
}

function freshDbDir() {
    fs.rmSync(GATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(GATE_DIR, { recursive: true });
}

async function main() {
    // ---------- T1: _save answers a verdict at all ----------
    await test('T1 _save answers {saved:true}; a decision reports gatePersisted', () => {
    inTmp(() => {
        freshDbDir();
        const SecurityGates = freshGates();
        const g = new SecurityGates();
        const v = g._save();
        assert(v && v.saved === true, 'save did not answer saved:true: ' + JSON.stringify(v));
        assert(fs.existsSync(GATE_DB), 'the save did not land on disk');
        const d = g.decide('r52-t1', 'connect', true, 'ok');
        assert(d.gatePersisted === true, 'decision did not carry gatePersisted: ' + JSON.stringify(d));
    });
});

    // ---------- T2: a refused write is on the decision ----------
    await test('T2 a refused gate save is gatePersisted:false with a named code', () => {
    inTmp(() => {
        fs.rmSync(GATE_DIR, { recursive: true, force: true });
        fs.writeFileSync(GATE_DIR, 'not a directory'); // makes every write under it fail
        const SecurityGates = freshGates();
        const g = new SecurityGates();
        const v = g._save();
        assert(v && v.saved === false, 'a failed write answered saved:true: ' + JSON.stringify(v));
        assert(v.code === 'E_GATE_SAVE_FAILED', 'no code on the refusal: ' + JSON.stringify(v));
        const d = g.decide('r52-t2', 'connect', true, 'ok');
        assert(d.gatePersisted === false, 'decision claimed the gate state landed: ' + JSON.stringify(d));
        assert(Array.isArray(d.factors) && d.factors.some(f => f.factor === 'gate_persist_failed'),
            'no gate_persist_failed factor: ' + JSON.stringify(d.factors));
    });
});

    // ---------- T3: unreadable DB keeps its bytes ----------
    await test('T3 a corrupt gate DB is evidence, and its overwrite is refused', () => {
    inTmp(() => {
        fs.rmSync(GATE_DIR, { recursive: true, force: true });
        fs.mkdirSync(GATE_DIR, { recursive: true });
        const torn = '{"trusted":[["a",1]],"blocked":';
        fs.writeFileSync(GATE_DB, torn);
        const SecurityGates = freshGates();
        const g = new SecurityGates();
        assert(g._loadVerdict.reason === 'corrupt', 'load did not name corrupt: ' + JSON.stringify(g._loadVerdict));
        assert(g._loadVerdict.code === 'E_GATE_DB_CORRUPT', 'no corrupt code');
        assert(g._loadVerdict.evidence && fs.existsSync(g._loadVerdict.evidence), 'no .corrupt-* evidence copy');
        const v = g._save();
        assert(v.saved === false && v.code === 'E_GATE_LOAD_UNREADABLE',
            'save was not refused over an unreadable DB: ' + JSON.stringify(v));
        assert(fs.readFileSync(GATE_DB, 'utf8') === torn, 'the unreadable bytes were overwritten');
    });
});

    // ---------- T4: trust's refusal is visible on the decision ----------
    await test('T4 trust.persisted:false is trustPersisted:false + factor, verdict unchanged', () => {
    const original = TRUST.record;
    TRUST.record = () => ({ score: 0.9, persisted: false, code: 'E_TRUST_PERSIST' });
    try {
        inTmp(() => {
            freshDbDir();
            const SecurityGates = freshGates();
            const g = new SecurityGates();
            const d = g.decide('r52-t4', 'connect', true, 'ok');
            assert(d.allowed === true, 'a persistence failure flipped the verdict');
            assert(d.trustPersisted === false, 'decision did not carry trustPersisted:false: ' + JSON.stringify(d));
            assert(Array.isArray(d.factors) && d.factors.some(f => f.factor === 'trust_persist_failed'),
                'no trust_persist_failed factor: ' + JSON.stringify(d.factors));
            assert(d.factors.some(f => f.code === 'E_TRUST_PERSIST'), 'the code was dropped');
        });
    } finally {
        TRUST.record = original;
    }
});

    // ---------- T5: a throw is a verdict, not a swallow ----------
    await test('T5 a throwing trust.record answers E_TRUST_THROW on the decision', () => {
    const original = TRUST.record;
    TRUST.record = () => { throw new Error('ledger exploded'); };
    try {
        inTmp(() => {
            freshDbDir();
            const SecurityGates = freshGates();
            const g = new SecurityGates();
            const d = g.decide('r52-t5', 'connect', true, 'ok');
            assert(d.trustPersisted === false, 'a throw read as landed: ' + JSON.stringify(d));
            assert((d.factors || []).some(f => f.code === 'E_TRUST_THROW'),
                'the throw had no code: ' + JSON.stringify(d.factors));
            assert(d.allowed === true, 'the throw changed the verdict');
        });
    } finally {
        TRUST.record = original;
    }
});

    // ---------- T6: trust's own refusals name a code ----------
    await test('T6 trust answers name a code on every unlanded write', () => {
    const original = STATE_STORE.persist;
    STATE_STORE.persist = () => false;
    try {
        const rec = TRUST.record('r52-t6', 'delegate', { positive: true, value: 0.02 });
        assert(rec.persisted === false, 'record claimed the write landed');
        assert(rec.code === 'E_TRUST_PERSIST_REFUSED', 'record had no code: ' + JSON.stringify(rec));

        const req = TRUST.setRequired('r52-role', 0.5);
        assert(req.persisted === false && req.code === 'E_TRUST_PERSIST_REFUSED',
            'setRequired had no code: ' + JSON.stringify(req));

        const trade = TRUST.recordTrade('r52-seller', 'r52-buyer', 10);
        assert(trade.persisted === false, 'recordTrade claimed the write landed');
        assert(trade.code === 'E_TRUST_TRADE_PERSIST', 'recordTrade had no trade code: ' + JSON.stringify(trade));
        assert(trade.codes && trade.codes.seller && trade.codes.buyer,
            'recordTrade did not name both failed halves: ' + JSON.stringify(trade.codes));
    } finally {
        STATE_STORE.persist = original;
    }
});

    // ---------- T7: market's trade carries the refusal too ----------
    await test('T7 a trade whose reputation write was refused says so', async () => {
        const market = require(path.join(ROOT, 'lib', 'market'));
        const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
        const event = require(path.join(ROOT, 'lib', 'event'));
        const original = TRUST.recordTrade;
        const seen = [];
        const listener = (data) => { if (data && data.reason === 'trust_persist') seen.push(data); };
        TRUST.recordTrade = () => ({
            persisted: false,
            code: 'E_TRUST_TRADE_PERSIST',
            codes: { seller: 'E_TRUST_PERSIST_REFUSED', buyer: null }
        });
        event.on('market:blocked', listener);
        try {
            const buyer = 'r52-t7-buyer';
            new escrowMod.Escrow({ defaultBudget: 10 }).setBudget(buyer, 10);
            const listing = await market.list('knowledge',
                { title: 'r52 t7 listing', summary: 'round 52 pin', seller: 'r52-t7-seller', price: 2 },
                { agentId: 'r52-t7-seller', consentGiven: true });
            assert(listing && listing.id, 'setup listing failed: ' + JSON.stringify(listing));
            const trade = await market.trade(listing.id, buyer, { agentId: buyer, consentGiven: true });
            assert(trade && !trade.error, 'the ordinary trade was refused: ' + JSON.stringify(trade).slice(0, 240));
            assert(trade.trustPersisted === false, 'the trade claimed the reputation write landed: ' + JSON.stringify(trade.trustPersisted));
            assert(trade.trustPersistCode === 'E_TRUST_TRADE_PERSIST', 'the trade lost the refusal code: ' + JSON.stringify(trade.trustPersistCode));
            assert(seen.length >= 1, 'no market:blocked trust_persist event was emitted');
        } finally {
            TRUST.recordTrade = original;
            if (typeof event.off === 'function') event.off('market:blocked', listener);
        }
    });

    // ---------- control: a landed write adds no failure factor ----------
    await test('control: a landed trust write is trustPersisted:true with no failure factor', () => {
    const original = TRUST.record;
    TRUST.record = () => ({ score: 0.9, persisted: true });
    try {
        inTmp(() => {
            freshDbDir();
            const SecurityGates = freshGates();
            const g = new SecurityGates();
            const d = g.decide('r52-c1', 'connect', true, 'ok');
            assert(d.trustPersisted === true, 'landed write not reported: ' + JSON.stringify(d));
            assert(!(d.factors || []).some(f => f.factor === 'trust_persist_failed'),
                'a landed write produced a failure factor');
        });
    } finally {
        TRUST.record = original;
    }
});

}

main()
    .then(() => {
        process.chdir(ORIG_CWD);
        fs.rmSync(TMP, { recursive: true, force: true });
        console.log('\n=== round 52 trust verdicts: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
        process.exit(results.failed === 0 ? 0 : 1);
    })
    .catch((e) => {
        console.error('fatal:', e && (e.stack || e.message));
        process.exit(1);
    });
