#!/usr/bin/env node
/**
 * ESCROW STORE-WIDE TEAR + RESTORE TRUTH (lib/escrow.js, round 51)
 *
 * E1  A tear was remembered PER INSTANCE. `_readEscrowResult()` answers per
 *     read, so a long-lived instance that hydrated BEFORE the tear kept serving
 *     its cached (or defaulted) rows while a fresh instance in the same process
 *     refused the same file. Measured: torn store -> fresh `B.getBudget('bob')`
 *     `{corrupt:true, code:'E_ESCROW_STORE_CORRUPT'}` but long-lived
 *     `A.getBudget('bob')` `{limit:1000, available:1000}` (the default limit) and
 *     `A.getBudget('alice')` the stale pre-tear row.
 * E2  That same instance answered `canSpend('bob', 5)` ALLOWED out of a store
 *     it could not read.
 * E3  A REPAIRED store must heal the instance, not freeze it and not let it seed
 *     defaults: the re-check rehydrates the row the file now holds.
 * E4  `restoreState(null)` answered `{restored:true, budgets:1}` having restored
 *     nothing.
 * E5  `restoreState({budgets:'zz'})` iterated a STRING with Object.entries,
 *     installed per-character "budgets" (`{'0':'z','1':'z'}`), answered success,
 *     and never wrote to disk.
 * E6  A payload with one invalid field installed the OTHER fields anyway - half
 *     a ledger, with a success verdict.
 * E7  A valid restore must PERSIST and say so.
 * E8  A restore the store refused (torn file) must roll back and answer
 *     `persisted:false` with the store's own code, not `restored:true`.
 *
 * E1..E8 fail on the reverted lib/escrow.js; T4 is a control that holds on both
 * trees (a clean sibling store is not frozen by another directory's tear).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const escrowMod = require(path.join(ROOT, 'lib', 'escrow.js'));
const { Escrow } = escrowMod;
const ORIG_CWD = process.cwd();
const ORIG_BRAIN = process.env.VANT_BRAIN;

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  \u2713 ' + name); }
    else { results.failed++; console.log('  \u2717 ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) return report(name, true);
        report(name, false, typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
        report(name, false, 'threw: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
}

const dirs = [];
let seq = 0;
function tree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r51esc-'));
    dirs.push(dir);
    return dir;
}
function brainName() { return 'r51esc-' + process.pid.toString(36) + '-' + (++seq); }
function storeDir(dir, brain) {
    return path.join(dir, 'models', 'private', brain, 'orgchart');
}
function storeFile(dir, brain) {
    return path.join(storeDir(dir, brain), 'escrow.json');
}
function enter(dir, brain) {
    fs.mkdirSync(storeDir(dir, brain), { recursive: true });
    process.chdir(dir);
    process.env.VANT_BRAIN = brain;
}
function escrowIn(dir, brain, opts) {
    enter(dir, brain);
    return new Escrow(Object.assign({ persistBudgets: true, defaultBudget: 1000 }, opts || {}));
}
function writeStore(dir, brain, text) {
    fs.mkdirSync(storeDir(dir, brain), { recursive: true });
    fs.writeFileSync(storeFile(dir, brain), text);
}
function cleanup() {
    try { process.chdir(ORIG_CWD); } catch (e) { /* nothing */ }
    if (ORIG_BRAIN === undefined) delete process.env.VANT_BRAIN;
    else process.env.VANT_BRAIN = ORIG_BRAIN;
    for (const d of dirs) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* nothing */ }
    }
}

const GOOD = JSON.stringify({
    budgets: { alice: { limit: 50, spent: 10, available: 40 } },
    holds: {}, approvals: {}, quotas: {}, saved: Date.now()
});
// Torn mid-object: the readable prefix still holds the real `alice` row.
const TORN = '{"budgets":{"alice":{"limit":50,"spent":10,"available":40}},"holds":{},"approvals":{},"quotas":{';

// ---------------------------------------------------------------- store tear

test('T1 E1 a long-lived instance adopts a tear another instance saw (cached and absent rows)', () => {
    const dir = tree();
    const brain = brainName();
    writeStore(dir, brain, GOOD);
    const A = escrowIn(dir, brain);                       // hydrated before the tear
    const before = A.getBudget('alice');
    if (before.spent !== 10 || before.limit !== 50) return 'setup: A did not hydrate alice: ' + JSON.stringify(before);
    writeStore(dir, brain, TORN);                         // the file tears
    const B = escrowIn(dir, brain);                       // fresh instance notices it
    const freshSees = B.getBudget('bob');
    if (freshSees.corrupt !== true) return 'setup: the fresh instance did not see the tear: ' + JSON.stringify(freshSees);
    const absent = A.getBudget('bob');
    if (absent.corrupt !== true) return 'the long-lived instance seeded the DEFAULT limit for an absent row: ' + JSON.stringify(absent);
    if (absent.code !== 'E_ESCROW_STORE_CORRUPT') return 'no corrupt code: ' + JSON.stringify(absent);
    const cached = A.getBudget('alice');
    if (cached.corrupt !== true) return 'the long-lived instance served its stale cached row: ' + JSON.stringify(cached);
    return true;
});

test('T2 E2 canSpend from a long-lived instance refuses a torn store', () => {
    const dir = tree();
    const brain = brainName();
    writeStore(dir, brain, GOOD);
    const A = escrowIn(dir, brain);
    writeStore(dir, brain, TORN);
    const B = escrowIn(dir, brain);
    if (B.getBudget('bob').corrupt !== true) return 'setup: fresh instance did not see the tear';
    const verdict = A.canSpend('bob', 5);
    if (verdict.allowed !== false) return 'a spend was allowed out of a store we cannot read: ' + JSON.stringify(verdict);
    if (verdict.reason !== 'store_corrupt') return 'the refusal did not name the tear: ' + JSON.stringify(verdict);
    if (verdict.code !== 'E_ESCROW_STORE_CORRUPT') return 'wrong code: ' + JSON.stringify(verdict);
    return true;
});

test('T3 E2 a long-lived instance answers the frozen workspace row after another instance saw the tear', () => {
    const dir = tree();
    const brain = brainName();
    writeStore(dir, brain, GOOD);
    const A = escrowIn(dir, brain, { enforceWorkspaceRLS: false });
    writeStore(dir, brain, TORN);
    escrowIn(dir, brain, { enforceWorkspaceRLS: false });
    const row = A.getBudget('bob', { workspace: 'ws-tear' });
    if (row.corrupt !== true || row.limit !== 0) return 'workspace budget came from a torn store: ' + JSON.stringify(row);
    const verdict = A.canSpend('bob', 5, { workspace: 'ws-tear' });
    if (verdict.allowed !== false || verdict.code !== 'E_ESCROW_STORE_CORRUPT') return 'workspace spend was allowed: ' + JSON.stringify(verdict);
    return true;
});

test('T4 control: another directory\'s tear does not freeze this store', () => {
    const tornDir = tree();
    const tornBrain = brainName();
    writeStore(tornDir, tornBrain, TORN);
    escrowIn(tornDir, tornBrain);                          // registers the tear for ITS path
    const cleanDir = tree();
    const cleanBrain = brainName();
    writeStore(cleanDir, cleanBrain, GOOD);
    const C = escrowIn(cleanDir, cleanBrain);
    const row = C.getBudget('alice');
    if (row.corrupt) return 'a clean store inherited an unrelated tear: ' + JSON.stringify(row);
    if (row.limit !== 50 || row.spent !== 10) return 'clean row wrong: ' + JSON.stringify(row);
    return true;
});

test('T5 E3 a repaired store heals the instance to the file\'s rows', () => {
    const dir = tree();
    const brain = brainName();
    writeStore(dir, brain, GOOD);
    const A = escrowIn(dir, brain);
    writeStore(dir, brain, TORN);
    escrowIn(dir, brain);
    if (A.getBudget('alice').corrupt !== true) return 'setup: A did not adopt the tear';
    // The operator repairs the file with different numbers.
    writeStore(dir, brain, JSON.stringify({
        budgets: { alice: { limit: 50, spent: 11, available: 39 } },
        holds: {}, approvals: {}, quotas: {}, saved: Date.now()
    }));
    const healed = A.getBudget('alice');
    if (healed.corrupt) return 'a repaired store stayed frozen: ' + JSON.stringify(healed);
    if (healed.spent !== 11) return 'the instance did not rehydrate the repaired row (served ' + healed.spent + ')';
    const fresh = A.getBudget('bob');
    if (fresh.corrupt) return 'the healed instance still answers corruption for a newly asked row: ' + JSON.stringify(fresh);
    return true;
});

// ------------------------------------------------------------- restoreState

const restoreDir = tree();
const restoreBrain = brainName();

test('T6 E4 restoreState(null) restores nothing and says so', () => {
    enter(restoreDir, restoreBrain);
    const out = escrowMod.restoreState(null);
    if (out.restored !== false) return 'a null payload reported a restore: ' + JSON.stringify(out);
    if (out.reason !== 'no_data') return 'the refusal did not name the absence: ' + JSON.stringify(out);
    return true;
});

test('T7 E5 restoreState({budgets:"zz"}) refuses a string map instead of iterating it', () => {
    enter(restoreDir, restoreBrain);
    const out = escrowMod.restoreState({ budgets: 'zz' });
    if (out.restored !== false) return 'a string map reported a restore: ' + JSON.stringify(out);
    if (out.reason !== 'invalid_payload') return 'wrong reason: ' + JSON.stringify(out);
    if (!Array.isArray(out.refused) || out.refused[0].field !== 'budgets') return 'the refusal did not name the field: ' + JSON.stringify(out);
    const keys = Object.keys(escrowMod.gatherState().budgets);
    if (keys.includes('0') || keys.includes('1')) return 'per-character budgets were installed: ' + JSON.stringify(keys);
    return true;
});

test('T8 E6 a payload with one invalid field installs nothing at all', () => {
    enter(restoreDir, restoreBrain);
    const ok = escrowMod.restoreState({ budgets: { alice: { limit: 7, spent: 2 } } });
    if (ok.restored !== true) return 'setup: a valid restore failed: ' + JSON.stringify(ok);
    const before = escrowMod.gatherState().budgets;
    const out = escrowMod.restoreState({ budgets: { bob: { limit: 9, spent: 1 } }, holds: 'not-a-map' });
    if (out.restored !== false) return 'a half-valid payload reported a restore: ' + JSON.stringify(out);
    const after = escrowMod.gatherState().budgets;
    if (after.bob) return 'the valid half of a refused restore was installed: ' + JSON.stringify(Object.keys(after));
    if (JSON.stringify(after.alice) !== JSON.stringify(before.alice)) return 'the refused restore changed a prior row';
    return true;
});

test('T9 E7 a valid restore persists and reports it', () => {
    enter(restoreDir, restoreBrain);
    const out = escrowMod.restoreState({ budgets: { carol: { limit: 33, spent: 3 } } });
    if (out.restored !== true) return 'a valid restore failed: ' + JSON.stringify(out);
    if (out.persisted !== true) return 'the restore did not report persistence: ' + JSON.stringify(out);
    const disk = JSON.parse(fs.readFileSync(storeFile(restoreDir, restoreBrain), 'utf8'));
    if (!disk.budgets || !disk.budgets.carol) return 'the restore never reached disk: ' + JSON.stringify(disk.budgets);
    if (disk.budgets.carol.limit !== 33) return 'the persisted row is wrong: ' + JSON.stringify(disk.budgets.carol);
    return true;
});

test('T10 E8 a restore the store refuses rolls back and names the store code', () => {
    enter(restoreDir, restoreBrain);
    const before = escrowMod.gatherState().budgets;
    writeStore(restoreDir, restoreBrain, TORN);
    const out = escrowMod.restoreState({ budgets: { dave: { limit: 5, spent: 0 } } });
    if (out.restored !== false) return 'a restore the store refused reported success: ' + JSON.stringify(out);
    if (out.reason !== 'persist_failed') return 'wrong reason: ' + JSON.stringify(out);
    if (out.code !== 'E_ESCROW_STORE_CORRUPT') return 'the store refusal lost its code: ' + JSON.stringify(out);
    const after = escrowMod.gatherState().budgets;
    if (after.dave) return 'a rolled-back restore left its row installed: ' + JSON.stringify(Object.keys(after));
    if (JSON.stringify(after) !== JSON.stringify(before)) return 'the rollback did not restore the prior maps';
    return true;
});

cleanup();
console.log('\n=== round 51 escrow store truth: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed === 0 ? 0 : 1);
