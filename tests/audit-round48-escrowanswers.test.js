#!/usr/bin/env node
/**
 * ESCROW BUDGET-MUTATION ANSWERS (lib/escrow.js, round 48)
 *
 * `setBudget()`/`setBudgetLimit()` ended with `return this`, so a REFUSED write
 * was indistinguishable from a durable one: the row was in memory, the disk had
 * nothing, and the caller read an instance. On a torn store that meant
 *
 *   e.setBudget('alice', 500)   ->  <Escrow>    (the row is in memory, not on disk)
 *   e.getBudget('alice').limit  ->  500         (a budget the ledger never granted)
 *   fs.readFileSync(store)      ->  the torn bytes, untouched
 *
 * and a healthy store gave the caller the same instance, so nobody could tell
 * the two apart. The setters now answer `{budget, persisted, reason, code}` and
 * put the in-memory row back when the write is refused.
 *
 * Discrimination, measured: with only the two setters reverted (same file,
 * round-47 corruption work kept) **A1/A2/A3 fail and 4 pass**; A1/A2 quote the
 * exact pre-fix answer (`setBudget answered the instance`), A3 the refused row
 * still being served from memory. A4/A5/A7 are CONTRACT pins rather than
 * controls — they assert the new `persisted`/`reason`/`memoryOnly` fields, so
 * they fail on any tree without this round's answer shape (A4's historical
 * half, "the row is on disk", holds both ways). A6 discriminates HEAD's
 * `E_ESCROW_LOCKED` mislabel: a corrupt store used to be reported as a lock.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow.js'));
const BRAIN = 'r48-escrowanswers-' + process.pid.toString(36);
const ORIG_CWD = process.cwd();

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) return report(name, true);
        report(name, false, typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
        report(name, false, 'threw: ' + (e && e.message));
    }
}

function tree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r48esc-'));
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN, 'orgchart'), { recursive: true });
    return dir;
}
function storeDir(dir) { return path.join(dir, 'models', 'private', BRAIN, 'orgchart'); }
function storeFile(dir) { return path.join(storeDir(dir), 'escrow.json'); }
function escrowIn(dir) {
    process.chdir(dir);
    process.env.VANT_BRAIN = BRAIN;
    return new Escrow({ persistBudgets: true, defaultBudget: 1000 });
}
function cleanup(dir) {
    try { process.chdir(ORIG_CWD); } catch (e) { /* nothing */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* nothing */ }
}

// Readable prefix, broken tail: a torn store that still holds a real row.
const TORN = '{"budgets":{"agent9":{"limit":500,"spent":100,"available":400}},"holds":{},"approvals":{},"quotas":{}';

// ------------------------------------------------------------------ A1 ---
test('A1 setBudget on a torn store answers persisted:false with a code, not the instance', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const r = e.setBudget('alice', 500);
        if (r === e) return 'setBudget answered the instance (pre-fix: `return this` — no verdict at all)';
        if (!r || typeof r !== 'object') return 'setBudget answered ' + JSON.stringify(r);
        if (r.persisted !== false) return 'a refused write claimed persisted:' + JSON.stringify(r.persisted);
        if (r.code !== 'E_ESCROW_STORE_CORRUPT') return 'the refusal does not name the store code: ' + JSON.stringify(r);
        if (String(r.reason || '') !== 'store-corrupt') return 'the refusal does not name the reason: ' + JSON.stringify(r);
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ A2 ---
test('A2 setBudgetLimit on a torn store answers persisted:false and keeps the pre-write row', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const r = e.setBudgetLimit('alice', 900);
        if (r === e) return 'setBudgetLimit answered the instance (pre-fix: `return this`)';
        if (!r || r.persisted !== false) return 'the refusal did not report persisted:false: ' + JSON.stringify(r);
        if (r.code !== 'E_ESCROW_STORE_CORRUPT') return 'the refusal does not name the store code: ' + JSON.stringify(r);
        // The row the caller reads next must not carry the refused 900.
        const row = e.getBudget('alice');
        if (row && row.limit === 900) return 'the refused limit survived in memory (memory disagrees with disk)';
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ A3 ---
test('A3 a refused setBudget leaves nothing behind that the disk does not have', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        e.setBudget('ghost', 750);
        const before = fs.readFileSync(storeFile(dir), 'utf8');
        if (before !== TORN) return 'the refused write changed the store bytes';
        const row = e.getBudget('ghost');
        if (row && row.limit === 750) return 'the refused row is still served from memory (limit 750)';
        if (row && row.corrupt === true) return true;   // the torn row is the honest answer
        return true;                                     // or no row at all, also honest
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ A4 ---
test('A4 control: a healthy setBudget persists and answers the budget', () => {
    const dir = tree();
    try {
        const e = escrowIn(dir);
        const r = e.setBudget('alice', 500);
        if (!r || r.persisted !== true) return 'a healthy write did not report persisted:true: ' + JSON.stringify(r);
        if (!r.budget || r.budget.limit !== 500) return 'the answer does not carry the row: ' + JSON.stringify(r.budget);
        const disk = JSON.parse(fs.readFileSync(storeFile(dir), 'utf8'));
        if (!disk.budgets.alice || disk.budgets.alice.limit !== 500) return 'the row is not on disk: ' + JSON.stringify(disk.budgets);
        const spend = e.recordSpend('alice', 20);
        if (!spend || spend.recorded !== true || spend.persisted !== true) return 'spend did not persist: ' + JSON.stringify(spend);
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ A5 ---
test('A5 a spend that could not be written says WHY (not just persisted:false)', () => {
    const dir = tree();
    let storeDirPath = null;
    try {
        const e = escrowIn(dir);
        if (!e.setBudget('alice', 500).persisted) return 'seed did not persist';
        // A readable store whose write fails: the ledger records the debit in
        // memory (round-20 contract) but must name why the disk did not take it.
        storeDirPath = storeDir(dir);
        fs.chmodSync(storeDirPath, 0o555);
        const spend = e.recordSpend('alice', 10);
        if (!spend || spend.recorded !== true) return 'the debit was not recorded: ' + JSON.stringify(spend);
        if (spend.persisted !== false) return 'a refused write claimed durability: ' + JSON.stringify(spend);
        if (!spend.reason || !spend.code) return 'the unpersisted spend names no reason/code (pre-fix: only persisted:false): ' + JSON.stringify(spend);
        const refund = e.refund('alice', 5);
        if (refund && refund.persisted === false && (!refund.reason || !refund.code)) return 'the unpersisted refund names no reason/code: ' + JSON.stringify(refund);
        return true;
    } finally {
        if (storeDirPath) { try { fs.chmodSync(storeDirPath, 0o755); } catch (e) { /* nothing */ } }
        cleanup(dir);
    }
});

// ------------------------------------------------------------------ A6 ---
test('A6 hold/release on a torn store name the store, not a lock', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const held = e.hold('t:1', { amount: 5, agent: 'alice' });
        if (!held || held.held !== false) return 'a reserve against a torn store reported held:true: ' + JSON.stringify(held);
        if (held.code !== 'E_ESCROW_STORE_CORRUPT') return 'a corrupt store was reported as ' + JSON.stringify(held.code) + ' (pre-fix: E_ESCROW_LOCKED for every refusal)';
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ A7 ---
test('A7 control: a memory-only seed answers memoryOnly, not a refusal', () => {
    const dir = tree();
    try {
        const e = escrowIn(dir);
        const r = e.setBudget('seed-agent', 100, { persist: false });
        if (!r || r.persisted !== false || r.memoryOnly !== true) return 'a deliberate memory-only seed did not say so: ' + JSON.stringify(r);
        if (r.code) return 'a deliberate memory-only seed was reported as a failure: ' + JSON.stringify(r);
        if (fs.existsSync(storeFile(dir))) return 'the memory-only seed wrote the store';
        return true;
    } finally { cleanup(dir); }
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed === 0 ? 0 : 1);
