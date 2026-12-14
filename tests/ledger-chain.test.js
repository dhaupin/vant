#!/usr/bin/env node
/**
 * The ledger's ROW CHAIN (#565)
 * =============================
 * Round 49 taught the ledger to tell a torn FILE from a fresh one. It could not
 * tell a torn SNAPSHOT from a complete one: rows were islands, so a peer sync
 * that lost a row in the middle read `state: loaded`, its refs were rebuilt
 * short, and nothing named the gap. Measured on the pre-fix tree: a planted
 * store holding seq 1 and seq 3 read `balance: 40, verdict: loaded` and
 * `ledger.verify` did not exist.
 *
 * The contract held here:
 *   C1  a peer snapshot that does not continue the local head is REFUSED as a
 *       whole - nothing adopted, nothing written, the break named (pin).
 *   C2  a row whose digest does not match its bytes is refused (pin).
 *   C3  a torn STORE hydrates as damaged: the contiguous prefix is readable,
 *       every row after the tear is refused, writes and the repair hatch are
 *       refused by name, and the bytes are kept as evidence (pin).
 *   C4  a healthy chain verifies and names its head (control).
 *   C5  rows written before the chain existed are still readable, and the next
 *       write chains them forward instead of leaving a gap (pin).
 *   C6  the chain survives a real process death (control).
 *   C7  two writers that both loaded the same head do not mint the same seq
 *       (pin: stamping happens inside the lock).
 *   C8  a snapshot applied twice credits once, and the same ref never becomes
 *       income twice (pin).
 *
 * Behavioural vs guard: measured by disabling only the chain check
 * (`_chainReason` answering null), C1, C2 and C3 flip and C4-C8 hold. The guards
 * each grade a different property: C4 and C6 that a healthy chain still works,
 * C5 that a pre-chain store is chained forward rather than stranded, C7 that the
 * seq is stamped inside the lock, C8 that the ref/id dedupe still holds.
 *
 * Two throwaway brains are the point: "peer sync" is a real file copy between
 * two installs, not a mocked merge.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const BRAIN_A = 'ledger-chain-a';
const BRAIN_B = 'ledger-chain-b';

const results = { passed: 0, failed: 0 };
const failures = [];

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push({ name, error: e.message });
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function stateDir(brain) {
    return path.join(ROOT, 'models', 'private', brain, 'state');
}

function stateFile(brain) {
    return path.join(stateDir(brain), 'ledger.json');
}

function evidence(brain, prefix) {
    try {
        return fs.readdirSync(stateDir(brain)).filter((f) => f.startsWith('ledger.json.' + prefix));
    } catch (e) {
        return [];
    }
}

function wipe(brain) {
    const dir = stateDir(brain);
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) { /* absent */ }
    fs.mkdirSync(dir, { recursive: true });
}

function readRows(brain) {
    const raw = fs.readFileSync(stateFile(brain), 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data.entries) ? data.entries : [];
}

function plant(brain, raw) {
    wipe(brain);
    fs.writeFileSync(stateFile(brain), raw, 'utf8');
}

function plantRows(brain, rows) {
    plant(brain, JSON.stringify({ entries: rows, kind: 'vant-protocol-state', module: 'ledger' }, null, 2));
}

/** Run a bounded child in one of the two scratch brains. */
function run(src, brain) {
    const r = spawnSync(process.execPath, ['-e', src], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000,
        env: { ...process.env, VANT_BRAIN: brain || BRAIN_A }
    });
    return { out: r.stdout || '', err: r.stderr || '', status: r.status };
}

function outJson(r) {
    const line = String(r.out).split('\n').reverse().find((l) => l.trim().startsWith('OUT '));
    if (!line) throw new Error('no OUT line; stdout=' + r.out.slice(0, 400) + ' stderr=' + r.err.slice(0, 400));
    return JSON.parse(line.slice(4));
}

function crash(r, what) {
    if (r.status !== 0) throw new Error(what + ' exited ' + r.status + ': ' + r.err.slice(0, 400));
    return outJson(r);
}

// ── fixtures ─────────────────────────────────────────────────────────────

// A one-row local install, and a peer install that synced that base and then
// credited twice: rows carry seq 2 and 3, chained onto row 1.
function seed() {
    wipe(BRAIN_A);
    wipe(BRAIN_B);
    const a = crash(run(`
const l = require('./lib/ledger');
const c = l.credit('ada', { amount: 10, ref: 'ref_seed' });
console.log('OUT ' + JSON.stringify({ c }));
`), 'seed-credit');
    assert(a.c.credited === true, 'seed credit failed: ' + JSON.stringify(a.c));
    fs.copyFileSync(stateFile(BRAIN_A), stateFile(BRAIN_B));
    const b = crash(run(`
const l = require('./lib/ledger');
const one = l.credit('ada', { amount: 20, ref: 'ref_peer_1' });
const two = l.credit('ada', { amount: 30, ref: 'ref_peer_2' });
console.log('OUT ' + JSON.stringify({ one, two }));
`, BRAIN_B), 'peer-credit');
    assert(b.one.credited === true && b.two.credited === true, 'peer credits failed: ' + JSON.stringify(b));
    return readRows(BRAIN_B);
}

function mergeIn(src, snapshot) {
    return crash(run(`
const l = require('./lib/ledger');
const rows = ${JSON.stringify(snapshot)};
const before = l.balance('ada');
const merged = l.merge(rows, { source: 'peer' });
const after = l.balance('ada');
console.log('OUT ' + JSON.stringify({ merged, before, after, verify: l.verify(), verdict: l.ledgerVerdict() }));
`), src);
}

// ── pins ─────────────────────────────────────────────────────────────────

async function main() {
    console.log('\nledger chain (#565)\n');

    let peerRows = null;

    await test('C1 a peer snapshot with a missing row is refused as a whole', () => {
        peerRows = seed();
        assert(peerRows.length === 3, 'fixture: expected 3 rows, got ' + peerRows.length);
        // The snapshot lost the middle row: row 3 no longer continues row 1.
        const torn = [peerRows[0], peerRows[2]];
        const v = mergeIn(BRAIN_A, torn);
        assert(v.merged.merged === 0, 'a torn snapshot was adopted: ' + JSON.stringify(v.merged));
        assert(v.merged.code === 'E_LEDGER_CHAIN_TORN', 'the refusal did not name the chain: ' + JSON.stringify(v.merged));
        assert(v.merged.breaks && v.merged.breaks[0] && v.merged.breaks[0].id === peerRows[2].id,
            'the break did not name the refused row: ' + JSON.stringify(v.merged.breaks));
        assert(v.after.balance === v.before.balance, 'a refused snapshot still moved the balance');
        assert(v.verify.chained === 1, 'a refused row reached the live chain: ' + JSON.stringify(v.verify));
    });

    await test('C2 a row whose digest does not match its bytes is refused', () => {
        const tampered = peerRows.map((r) => ({ ...r }));
        tampered[2].amount = 999999;
        const v = mergeIn(BRAIN_A, tampered);
        assert(v.merged.merged === 0, 'a tampered row was adopted: ' + JSON.stringify(v.merged));
        assert(v.merged.breaks[0].reason === 'digest', 'the tamper was not named as a digest break: ' + JSON.stringify(v.merged.breaks));
        assert(v.verify.chained === 1, 'a refused row reached the live chain: ' + JSON.stringify(v.verify));
    });

    await test('C3 a torn STORE keeps the readable prefix and refuses the rest by name', () => {
        // Same row set, but now the tear arrives as the store itself.
        plantRows(BRAIN_A, [peerRows[0], peerRows[2]]);
        const v = crash(run(`
const l = require('./lib/ledger');
const verdict = l.ledgerVerdict();
const bal = l.balance('ada');
const credit = l.credit('ada', { amount: 1, ref: 'ref_late' });
const repair = l.resolveStore();
console.log('OUT ' + JSON.stringify({ verdict, bal, credit, repair, verify: l.verify() }));
`), 'torn-store');
        assert(v.verdict.state === 'corrupt' && v.verdict.damage.reason === 'torn',
            'a torn store did not hydrate as damaged: ' + JSON.stringify(v.verdict));
        assert(v.bal.balance === 10, 'the readable prefix was not kept: ' + JSON.stringify(v.bal));
        assert(v.credit.credited !== true && v.credit.code === 'E_LEDGER_STORE_CORRUPT',
            'a credit over a torn store was not refused: ' + JSON.stringify(v.credit));
        assert(v.repair.resolved === false && v.repair.reason === 'chain-torn',
            'the repair hatch would have dropped the missing rows: ' + JSON.stringify(v.repair));
        assert(evidence(BRAIN_A, 'torn-').length === 1, 'the torn bytes were not kept as evidence');
        assert(fs.readFileSync(stateFile(BRAIN_A), 'utf8').indexOf(peerRows[2].id) !== -1,
            'the refused rows were deleted from the store');
    });

    await test('C4 a healthy snapshot is adopted, and the chain verifies (control)', () => {
        peerRows = seed();
        const v = mergeIn(BRAIN_A, peerRows);
        assert(v.merged.merged === 2 && v.merged.persisted === true, 'a healthy snapshot was not adopted: ' + JSON.stringify(v.merged));
        assert(v.after.balance === 60, 'balance after merge was ' + JSON.stringify(v.after));
        assert(v.verify.valid === true && v.verify.chained === 3 && v.verify.legacy === 0,
            'the merged chain does not verify: ' + JSON.stringify(v.verify));
        assert(v.verify.head && v.verify.head.seq === 3, 'the head is ' + JSON.stringify(v.verify.head));
    });

    await test('C5 a pre-chain store is readable, and the next write chains it forward', () => {
        const legacy = [
            { id: 'credit_old1', kind: 'settlement', principal: 'eve', amount: 5, ref: 'old_1', note: null, refs: null, creditedAt: 1 },
            { id: 'credit_old2', kind: 'settlement', principal: 'eve', amount: 6, ref: 'old_2', note: null, refs: null, creditedAt: 2 }
        ];
        plantRows(BRAIN_B, legacy);
        const v = crash(run(`
const l = require('./lib/ledger');
const before = l.verify();
const credit = l.credit('eve', { amount: 7, ref: 'new_1' });
console.log('OUT ' + JSON.stringify({ before, credit, after: l.verify() }));
`, BRAIN_B), 'legacy-chain');
        assert(v.before.valid === true && v.before.legacy === 2 && v.before.chained === 0,
            'a legacy store stopped verifying: ' + JSON.stringify(v.before));
        assert(v.credit.credited === true, 'a legacy store refused a credit: ' + JSON.stringify(v.credit));
        assert(v.after.valid === true && v.after.chained === 3,
            'the write did not chain the legacy rows: ' + JSON.stringify(v.after));
        const rows = readRows(BRAIN_B);
        assert(rows.every((r) => Number.isFinite(r.seq) && typeof r.hash === 'string'), 'a row was left unsigned');
        assert(rows[2].ref === 'new_1' && rows[2].prevHash === rows[1].hash, 'the new row does not continue the head');
    });

    await test('C6 the chain survives a real process death (control)', () => {
        const v = crash(run(`
const l = require('./lib/ledger');
console.log('OUT ' + JSON.stringify({ verify: l.verify(), bal: l.balance('eve') }));
`, BRAIN_B), 'restart');
        assert(v.verify.valid === true && v.verify.chained === 3, 'the chain did not survive a restart: ' + JSON.stringify(v.verify));
        assert(v.bal.balance === 18, 'balance after restart was ' + JSON.stringify(v.bal));
    });

    await test('C7 two writers that loaded the same head do not mint the same seq', () => {
        wipe(BRAIN_A);
        const child = (ref) => `
const l = require('./lib/ledger');
l.balance('raf');            // hydrate BEFORE either side writes
setTimeout(() => {
    const c = l.credit('raf', { amount: 1, ref: '${ref}' });
    console.log('OUT ' + JSON.stringify({ c }));
}, 250);
setTimeout(() => process.exit(0), 1500);
`;
        const started = [child('race_a'), child('race_b')].map((src) => new Promise((resolve) => {
            const cp = require('child_process').spawn(process.execPath, ['-e', src], {
                cwd: ROOT, env: { ...process.env, VANT_BRAIN: BRAIN_A }, stdio: ['ignore', 'pipe', 'pipe']
            });
            let out = '';
            let err = '';
            cp.stdout.on('data', (d) => { out += d; });
            cp.stderr.on('data', (d) => { err += d; });
            const killer = setTimeout(() => { try { cp.kill('SIGKILL'); } catch (e) { /* gone */ } }, 60000);
            cp.on('exit', (status) => { clearTimeout(killer); resolve({ out, err, status }); });
        }));
        return Promise.all(started).then((runs) => {
            const cs = runs.map((r) => outJson({ out: r.out, err: r.err }).c);
            assert(cs.every((c) => c.credited === true), 'a concurrent credit was refused: ' + JSON.stringify(cs));
            const rows = readRows(BRAIN_A);
            const seqs = rows.map((r) => r.seq).sort((a, b) => a - b);
            assert(rows.length === 2 && seqs[0] === 1 && seqs[1] === 2, 'seqs after the race: ' + JSON.stringify(seqs));
            const v = crash(run(`
const l = require('./lib/ledger');
console.log('OUT ' + JSON.stringify({ verify: l.verify() }));
`), 'race-check');
            assert(v.verify.valid === true, 'the raced chain does not verify: ' + JSON.stringify(v.verify));
        });
    });

    await test('C8 the same snapshot credits once, and a ref becomes income once', () => {
        peerRows = seed();
        const first = mergeIn(BRAIN_A, peerRows);
        assert(first.merged.merged === 2, 'first merge: ' + JSON.stringify(first.merged));
        const second = mergeIn(BRAIN_A, peerRows);
        assert(second.merged.merged === 0 && second.merged.reason === 'nothing-new',
            'a replayed snapshot was adopted again: ' + JSON.stringify(second.merged));
        assert(second.after.balance === first.after.balance, 'a replayed snapshot moved the balance');
        const dup = crash(run(`
const l = require('./lib/ledger');
const c = l.credit('ada', { amount: 20, ref: 'ref_peer_1' });
console.log('OUT ' + JSON.stringify({ c, bal: l.balance('ada') }));
`), 'ref-dedupe');
        assert(dup.c.code === 'E_LEDGER_DUPLICATE', 'a synced ref was credited again: ' + JSON.stringify(dup.c));
        assert(dup.bal.balance === 60, 'balance after the replay was ' + JSON.stringify(dup.bal));
    });
}

main().then(() => {
    for (const b of [BRAIN_A, BRAIN_B]) {
        try { fs.rmSync(path.join(ROOT, 'models', 'private', b), { recursive: true, force: true }); } catch (e) { /* gone */ }
    }
    const detail = failures.length
        ? '\nfailures:\n' + failures.map((f) => '  - ' + f.name + ': ' + f.error).join('\n')
        : '';
    console.log(`\nledger chain: ${results.passed} passed, ${results.failed} failed${detail}`);
    process.exit(results.failed ? 1 : 0);
});
