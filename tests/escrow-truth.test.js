#!/usr/bin/env node
/**
 * Escrow hold truth gates (lib/escrow.js, 2026-12-04)
 *
 * A hold in this module is a RESERVATION: the market lane checks the budget,
 * holds, and only debits at settle, and its settle path now REFUSES when a hold
 * release fails - so this module's answers are load-bearing. Every surface here
 * used to answer about memory and leave the disk (or another owner) to disagree:
 *
 *   - release() deleted the hold from MEMORY and returned {released:true}
 *     without writing. The tombstone that makes a release durable only applies
 *     on some LATER save() in the same process, so any other process that saved
 *     first resurrected the released hold from disk (and every released market
 *     hold counted toward escrow.maxHolds).
 *   - hold() did not write either, so a reservation could be absent from disk
 *     while the process believed it held it - and a crashed process left no
 *     record at all.
 *   - release(holdId) ignored WHO held it: any agent could release any other
 *     agent's hold, and a second hold() on the same id silently overwrote the
 *     first owner's reservation.
 *   - hold(holdId, { amount: 'lots' | -5 | NaN }) was accepted as a reservation.
 *   - checkHold()'s expiry deleted from memory with no tombstone, so the next
 *     save re-wrote the expired row.
 *   - recordSpend()/refund() returned a clean success even when save() answered
 *     false, so a debit that never reached disk read as recorded.
 *
 * Pins: E1..E7, each proved to FAIL on the reverted lib/escrow.js, plus E8 as a
 * control that holds both ways. Every pin drives the real Escrow against real
 * files in a throwaway cwd (the store path is cwd-anchored:
 * models/private/<brain>/orgchart/escrow.json), and the cross-process pins use
 * real children with a deadline.
 *
 * Run: node tests/escrow-truth.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const Escrow = require(path.join(ROOT, 'lib', 'escrow.js')).Escrow;
const BRAIN = 'qc-escrow-' + process.pid.toString(36);

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

/** A throwaway cwd with the brain tree the store path needs. */
function tree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-escrow-'));
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN, 'orgchart'), { recursive: true });
    return dir;
}
function storeFile(dir) {
    return path.join(dir, 'models', 'private', BRAIN, 'orgchart', 'escrow.json');
}
function readStore(dir) {
    try { return JSON.parse(fs.readFileSync(storeFile(dir), 'utf8')); } catch (e) { return null; }
}
/** Construct an Escrow in `dir` and leave the process there (the store is cwd-anchored). */
function escrowIn(dir, opts = {}) {
    process.chdir(dir);
    process.env.VANT_BRAIN = BRAIN;
    return new Escrow({ persistBudgets: true, defaultBudget: 1000, ...opts });
}
/** A real child that loads the store the way a second process would. */
function childHolds(dir, holdId) {
    const script = `
        const Escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow.js'))}).Escrow;
        const e = new Escrow({ persistBudgets: true, defaultBudget: 1000 });
        console.log('@@' + JSON.stringify({ has: e._holds.has(${JSON.stringify(holdId)}), ids: [...e._holds.keys()] }));
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: BRAIN },
        // (child-bounds) a hung child must die with its name attached.
        timeout: 60000, killSignal: 'SIGKILL'
    });
    const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
    return line ? JSON.parse(line.slice(2)) : { has: null, error: String(r.stderr || '').slice(-120) };
}

console.log('\n💰 ESCROW HOLD TRUTH (lib/escrow.js)\n');

// ---------------------------------------------------------------- E1 ---
// A release must be DURABLE. Pre-fix: release() only deleted from memory, so a
// second process (or the next save from a peer) resurrected the hold.
{
    const dir = tree();
    const e = escrowIn(dir);
    e.recordSpend('buyer', 1); // a save that puts the store on disk
    e.hold('trade:1:buyer', { amount: 5, agent: 'buyer', type: 'market_trade' });
    e.recordSpend('buyer', 1); // persists the hold (the market flow's next debit)
    const heldOnDisk = readStore(dir) && readStore(dir).holds['trade:1:buyer'];
    const rel = e.release('trade:1:buyer');
    const second = childHolds(dir, 'trade:1:buyer');
    report('E1 a released hold stays released in a second process',
        !!heldOnDisk && rel && rel.released === true && second.has === false,
        'rel=' + JSON.stringify(rel) + ' second=' + JSON.stringify(second));
}

// ---------------------------------------------------------------- E2 ---
// A hold must be DURABLE too: the market checks the budget in one call and
// holds in another, and a reservation nothing recorded is not a reservation.
{
    const dir = tree();
    const e = escrowIn(dir);
    const h = e.hold('trade:2:buyer', { amount: 5, agent: 'buyer' });
    const second = childHolds(dir, 'trade:2:buyer');
    report('E2 a hold is visible to a second process',
        !!h && h.held === true && second.has === true,
        'hold=' + JSON.stringify(h) + ' second=' + JSON.stringify(second));
}

// ---------------------------------------------------------------- E3 ---
// A release that could not be written must NOT claim the hold is gone: the hold
// is still in the store, so the answer is a refusal and the hold stays held.
{
    const dir = tree();
    const e = escrowIn(dir);
    e.hold('h3', { amount: 5, agent: 'a' });
    // Make every write fail: the store file becomes a directory.
    fs.rmSync(storeFile(dir), { force: true });
    fs.mkdirSync(storeFile(dir));
    const rel = e.release('h3');
    const stillHeld = e._holds.has('h3');
    fs.rmSync(storeFile(dir), { recursive: true, force: true });
    report('E3 a release that could not persist refuses and keeps the hold',
        // (2026-12-05 store lock) the refusal can now name the READ failure that
        // comes first - `store-unreadable` when the store is not a file, or
        // `store-corrupt` when its bytes do not parse - because the mutation
        // reloads under the lock before writing. Both are the same refusal this
        // pin grades (nothing was released, the hold stays held); the lock's own
        // reasons are named too.
        !!rel && rel.released === false
            && /state_write_failed|persist|store-unreadable|store-corrupt|lock_held|unavailable/i.test(String(rel.reason || rel.error || ''))
            && stillHeld === true,
        'rel=' + JSON.stringify(rel) + ' stillHeld=' + stillHeld);
}

// ---------------------------------------------------------------- E4 ---
// Ownership: another agent cannot take or release a hold id that is not its own.
{
    const dir = tree();
    const e = escrowIn(dir);
    const first = e.hold('shared-hold', { amount: 5, agent: 'a' });
    const taken = e.hold('shared-hold', { amount: 5, agent: 'b' });
    const stolen = e.release('shared-hold', { agent: 'b' });
    const owner = e.release('shared-hold', { agent: 'a' });
    report('E4 another agent can neither overwrite nor release a hold',
        !!first && first.held === true
            && taken && taken.held === false && taken.reason === 'held_by_other_agent'
            && stolen && stolen.released === false && stolen.reason === 'held_by_other_agent'
            && owner && owner.released === true,
        'taken=' + JSON.stringify(taken) + ' stolen=' + JSON.stringify(stolen) + ' owner=' + JSON.stringify(owner));
}

// ---------------------------------------------------------------- E5 ---
// A CREDIT reservation is a finite nonnegative number or it is not a credit
// amount. A hold with NO amount stays legal (settlement's condition hold, mcp's
// work hold), and a STRING amount is the market's barter label - recorded, and
// labelled 'asset' so nothing downstream mistakes it for credit.
{
    const dir = tree();
    const e = escrowIn(dir);
    const out = {};
    for (const [label, amount] of [['negative', -5], ['nan', NaN], ['infinity', Infinity], ['empty-string', '   '], ['object', { amount: 1 }]]) {
        out[label] = e.hold('bad-' + label, { amount, agent: 'a' });
    }
    const noAmount = e.hold('condition-only', { task: 'work' });
    const zero = e.hold('zero', { amount: 0, agent: 'a' });
    const barter = e.hold('barter', { amount: 'favor:review', agent: 'a' });
    const refused = Object.values(out).every((r) => r && r.held === false && r.reason === 'invalid_amount');
    report('E5 a non-finite or negative credit hold is refused; no-amount, 0 and a barter label stay legal',
        refused && noAmount.held === true && noAmount.amountKind === 'none'
            && zero.held === true && zero.amountKind === 'credit'
            && barter.held === true && barter.amountKind === 'asset',
        JSON.stringify(out) + ' noAmount=' + JSON.stringify(noAmount) + ' zero=' + JSON.stringify(zero) + ' barter=' + JSON.stringify(barter));
}

// ---------------------------------------------------------------- E6 ---
// An expired hold is tombstoned: the next save must not re-write the dead row.
{
    const dir = tree();
    const e = escrowIn(dir, { holdTimeout: 40 });
    e.hold('exp-hold', { amount: 5, agent: 'a' });
    e.recordSpend('a', 1); // persists the hold
    const before = readStore(dir).holds['exp-hold'] !== undefined;
    const t0 = Date.now();
    while (Date.now() - t0 < 80) { /* wait out holdTimeout */ }
    const checked = e.checkHold('exp-hold');
    e.recordSpend('a', 1); // a later save
    const after = readStore(dir).holds['exp-hold'] !== undefined;
    report('E6 an expired hold is removed from the store by the next save',
        before === true && !!checked && checked.held === false && checked.reason === 'expired' && after === false,
        'before=' + before + ' checked=' + JSON.stringify(checked) + ' after=' + after);
}

// ---------------------------------------------------------------- E7 ---
// A debit that never reached disk must not read as a clean record.
{
    const dir = tree();
    const e = escrowIn(dir);
    fs.mkdirSync(storeFile(dir), { recursive: true }); // every write fails
    const spent = e.recordSpend('a', 5);
    const refunded = e.refund('a', 5);
    fs.rmSync(storeFile(dir), { recursive: true, force: true });
    report('E7 a spend/refund whose write failed names persisted:false',
        !!spent && spent.persisted === false && !!refunded && refunded.persisted === false,
        'spent=' + JSON.stringify(spent) + ' refunded=' + JSON.stringify(refunded));
}

// ---------------------------------------------------------------- E8 ---
// Control: the ordinary cycle still works on both trees.
{
    const dir = tree();
    const e = escrowIn(dir);
    const h = e.hold('cycle', { amount: 5, agent: 'a' });
    const r1 = e.release('cycle');
    const r2 = e.release('cycle');
    const again = e.hold('cycle', { amount: 5, agent: 'a' });
    report('E8 control: hold -> release -> re-hold works, unknown id answers released:false',
        h.held === true && r1.released === true && r2.released === false && again.held === true,
        JSON.stringify({ h, r1, r2, again }));
}

console.log(`\n=== escrow truth: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed ? 1 : 0);
