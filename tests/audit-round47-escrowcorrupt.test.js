#!/usr/bin/env node
/**
 * ESCROW CORRUPT-STORE truth gates (lib/escrow.js, round 47)
 *
 * `_saveEscrow`'s union used to catch a parse failure and "fall through to a
 * plain overwrite", and the LOAD path collapsed corrupt/unreadable into `null`
 * - exactly like a fresh install. Together that made a tear grant budget:
 *
 *   E1  A torn store holding `budgets.agent9 {limit:500, spent:100}` answered
 *       `getBudget('agent9')` = `{spent:0, limit:1000, available:1000}` (the
 *       DEFAULT limit, zero spend) and `canSpend('agent9', 450)` = allowed -
 *       corruption handed a spent agent its allowance back.
 *   E2  `save()` over that store replaced the bytes with the caller's defaulted
 *       snapshot, destroying the only copy of the real ledger.
 *   E3  No `.corrupt-*` evidence was kept, so the tear could not be inspected
 *       or salvaged afterwards.
 *
 * The store's own mutation path already refused a corrupt store (L4 in
 * escrow-save-lock-truth) because it reloads under the lock; these gates cover
 * the two paths that did not: the LOAD (budget answers) and the explicit
 * `save()` (reload:false, by design).
 *
 * E1..E3 fail on the reverted lib/escrow.js (pre-fix values quoted in the
 * failure messages); E4/E5 are controls that must hold on BOTH trees.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow.js'));
const BRAIN = 'r47-escrowcorrupt-' + process.pid.toString(36);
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r47esc-'));
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN, 'orgchart'), { recursive: true });
    return dir;
}
function storeDir(dir) {
    return path.join(dir, 'models', 'private', BRAIN, 'orgchart');
}
function storeFile(dir) {
    return path.join(storeDir(dir), 'escrow.json');
}
function escrowIn(dir) {
    process.chdir(dir);
    process.env.VANT_BRAIN = BRAIN;
    return new Escrow({ persistBudgets: true, defaultBudget: 1000 });
}
function evidenceFiles(dir) {
    return fs.readdirSync(storeDir(dir)).filter(f => f.startsWith('escrow.json.corrupt-'));
}
function cleanup(dir) {
    try { process.chdir(ORIG_CWD); } catch (e) { /* nothing */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* nothing */ }
}

// The tear keeps the real row in the readable prefix and breaks the tail, so a
// salvage-minded reader could still see `agent9` spent 100 / limit 500.
const TORN = '{"budgets":{"agent9":{"limit":500,"spent":100,"available":400}},"holds":{},"approvals":{},"quotas":{}';

console.log('\n🔒 ESCROW CORRUPT-STORE TRUTH (lib/escrow.js)\n');

// ------------------------------------------------------------------ E1 ---
test('E1 a torn store grants no budget (frozen row, not the default limit)', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const b = e.getBudget('agent9');
        if (!b) return 'getBudget answered nothing';
        if (b.limit === 1000 && b.spent === 0) {
            return 'it answered the DEFAULT budget ' + JSON.stringify(b) + ' (pre-fix: {spent:0, limit:1000, available:1000} for a row that had spent 100)';
        }
        if (b.corrupt !== true || b.available !== 0) {
            return 'it did not answer a frozen/unknown row: ' + JSON.stringify(b);
        }
        if (String(b.code) !== 'E_ESCROW_STORE_CORRUPT') {
            return 'the row does not name the tear: ' + JSON.stringify(b);
        }
        const can = e.canSpend('agent9', 450);
        if (!can || can.allowed !== false) {
            return 'canSpend(450) allowed a draw on a torn store: ' + JSON.stringify(can) + ' (pre-fix: allowed, available 1000)';
        }
        if (String(can.reason) !== 'store_corrupt') {
            return 'the refusal does not name the tear: ' + JSON.stringify(can);
        }
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ E2 ---
test('E2 save() over a torn store refuses and never overwrites the bytes', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const r = e.save();
        const after = fs.readFileSync(storeFile(dir), 'utf8');
        if (after !== TORN) {
            return 'the torn bytes were replaced (' + after.slice(0, 70).replace(/\n/g, ' ') + '...) - pre-fix save() answered {saved:true} and wrote the defaulted snapshot';
        }
        if (!r || r.saved !== false) return 'it claimed a save: ' + JSON.stringify(r);
        if (String(r.reason) !== 'store-corrupt') return 'the refusal does not name the tear: ' + JSON.stringify(r);
        if (String(r.code) !== 'E_ESCROW_STORE_CORRUPT') return 'the refusal has no typed code: ' + JSON.stringify(r);
        // A delta mutation must still refuse too (round 45's L4 law).
        const spend = e.recordSpend('agent9', 1);
        if (!spend || spend.recorded !== false) return 'recordSpend proceeded on a torn store: ' + JSON.stringify(spend);
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ E3 ---
test('E3 the torn bytes are kept as .corrupt-* evidence', () => {
    const dir = tree();
    try {
        fs.writeFileSync(storeFile(dir), TORN);
        const e = escrowIn(dir);
        const r = e.save();
        const files = evidenceFiles(dir);
        if (files.length === 0) return 'no evidence file was written (pre-fix: none, and the store was overwritten)';
        const saved = fs.readFileSync(path.join(storeDir(dir), files[0]), 'utf8');
        if (saved !== TORN) return 'the evidence does not hold the torn bytes: ' + saved.slice(0, 60);
        if (!r || String(r.evidence || '') === '') return 'the refusal does not name the evidence path: ' + JSON.stringify(r);
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ E4 ---
test('E4 control: a healthy store\'s hold/spend/save/release round-trip is unchanged', () => {
    const dir = tree();
    try {
        const e = escrowIn(dir);
        const seeded = e.setBudget('alice', 500);
        if (!seeded) return 'setBudget answered nothing';
        const spend = e.recordSpend('alice', 20);
        if (!spend || spend.recorded !== true || spend.persisted !== true) return 'spend did not persist: ' + JSON.stringify(spend);
        const hold = e.hold('t:1', { amount: 50, agent: 'alice' });
        if (!hold || hold.held !== true) return 'hold refused: ' + JSON.stringify(hold);
        const saved = e.save();
        if (!saved || saved.saved !== true) return 'save refused on a healthy store: ' + JSON.stringify(saved);
        const disk = JSON.parse(fs.readFileSync(storeFile(dir), 'utf8'));
        if (!disk.budgets.alice || disk.budgets.alice.spent !== 20) return 'the spend is not on disk: ' + JSON.stringify(disk.budgets);
        if (!disk.holds['t:1']) return 'the hold is not on disk';
        const rel = e.release('t:1');
        if (!rel || rel.released !== true) return 'release refused: ' + JSON.stringify(rel);
        if (evidenceFiles(dir).length) return 'a healthy run wrote corruption evidence';
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ E5 ---
test('E5 control: an absent store still initialises with the configured default', () => {
    const dir = tree();
    try {
        const e = escrowIn(dir);
        const b = e.getBudget('fresh');
        if (!b || b.limit !== 1000 || b.spent !== 0) return 'default budget changed: ' + JSON.stringify(b);
        if (b.corrupt) return 'an absent store was reported torn: ' + JSON.stringify(b);
        const can = e.canSpend('fresh', 450);
        if (!can || can.allowed !== true) return 'an absent store cannot spend its default: ' + JSON.stringify(can);
        return true;
    } finally { cleanup(dir); }
});

// ------------------------------------------------------------------ E6 ---
test('E6 an UNREADABLE store is refused the same way as a torn one', () => {
    const dir = tree();
    try {
        // A directory where the store file should be: every read fails with EISDIR.
        fs.mkdirSync(storeFile(dir), { recursive: true });
        const e = escrowIn(dir);
        const b = e.getBudget('agent9');
        if (b && b.limit === 1000 && b.spent === 0 && !b.corrupt) {
            return 'an unreadable store answered the default budget: ' + JSON.stringify(b);
        }
        if (!b || b.corrupt !== true) return 'it did not answer a frozen row: ' + JSON.stringify(b);
        const r = e.save();
        if (!r || r.saved !== false) return 'save claimed success over an unreadable store: ' + JSON.stringify(r);
        if (String(r.reason) !== 'store-unreadable') return 'the refusal does not name unreadable: ' + JSON.stringify(r);
        if (!fs.statSync(storeFile(dir)).isDirectory()) return 'the unreadable store was replaced by a file';
        return true;
    } finally { cleanup(dir); }
});

console.log('\n' + (results.failed === 0 ? '✅' : '❌') + ' escrow corrupt-store pins: ' +
    results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed === 0 ? 0 : 1);
