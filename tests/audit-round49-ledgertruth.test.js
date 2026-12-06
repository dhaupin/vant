#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('r49-ledger');
/**
 * The ledger's STORE VERDICT (round 49)
 * =====================================
 * `_hydrate()` dropped state-store's verdict inside `catch {}` and `_persist()`
 * dropped its boolean, so the credit side of the books could not tell a torn
 * ledger from a fresh one:
 *
 *   - a torn `state/ledger.json` read as `balance: 0`, its refs were rebuilt
 *     empty (the SAME ref was credited twice), and the next credit replaced the
 *     file - a 50-credit row gone with no `.corrupt-*` evidence anywhere;
 *   - a parseable but unmarked ledger was treated the same way (33 credits
 *     silently deleted);
 *   - two processes crediting at once lost one row (plain whole-map persist);
 *   - a refused write answered `credited: true` with a balance that existed only
 *     in that process.
 *
 * These pins hold the round-49 contract (trust's round-47 discipline):
 *   1. TORN IS NOT FRESH - the salvage keeps the credits that still parse, and a
 *      ref that existed in the torn payload is NEVER credited again.
 *   2. EVIDENCE FIRST - the exact bytes are copied to `<file>.corrupt-<ts>`
 *      before anything can replace them, and a credit does not replace them.
 *   3. UNMARKED IS NOT EMPTY - a foreign/legacy payload is read, not emptied.
 *   4. NO LOST CREDIT - two processes crediting at once both land (merged,
 *      locked write), verified from a fresh process.
 *   5. WRITE VERDICTS - a refused write answers `credited: false`,
 *      `persisted: false` with a code, and memory matches disk.
 *   6. CONTROLS - a healthy round-trip, the duplicate-ref refusal and every
 *      amount limit are unchanged.
 *
 * Every child is a real bounded process: hydration is a per-process decision,
 * and the concurrency pin needs two of them.
 */

const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = process.cwd();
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

/** Run a bounded child against THIS tree and this scratch brain. */
function run(src) {
    const r = spawnSync(process.execPath, ['-e', src], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env }
    });
    return { out: r.stdout || '', err: r.stderr || '', status: r.status };
}

/** Start a child without waiting (the concurrency pin). */
function start(src) {
    return new Promise((resolve) => {
        const cp = spawn(process.execPath, ['-e', src], {
            cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '';
        let err = '';
        cp.stdout.on('data', (d) => { out += d; });
        cp.stderr.on('data', (d) => { err += d; });
        const timer = setTimeout(() => { try { cp.kill('SIGKILL'); } catch (e) { /* gone */ } }, 60000);
        cp.on('exit', (status) => { clearTimeout(timer); resolve({ out, err, status }); });
    });
}

function outJson(r) {
    const line = String(r.out).split('\n').reverse().find((l) => l.trim().startsWith('OUT '));
    if (!line) throw new Error('no OUT line; stdout=' + r.out.slice(0, 400) + ' stderr=' + r.err.slice(0, 400));
    return JSON.parse(line.slice(4));
}

function brainName() {
    const env = process.env.VANT_BRAIN;
    assert(env && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(env), 'scratch brain not pinned (VANT_BRAIN=' + env + ')');
    return env;
}

function stateDir() {
    return path.join(ROOT, 'models', 'private', brainName(), 'state');
}

function stateFile() {
    return path.join(stateDir(), 'ledger.json');
}

function evidenceFiles() {
    try {
        return fs.readdirSync(stateDir()).filter((f) => f.startsWith('ledger.json.corrupt-'));
    } catch (e) {
        return [];
    }
}

function wipe() {
    try { fs.rmSync(stateFile(), { force: true }); } catch (e) { /* absent */ }
    for (const f of evidenceFiles()) {
        try { fs.rmSync(path.join(stateDir(), f), { force: true }); } catch (e) { /* gone */ }
    }
    fs.mkdirSync(stateDir(), { recursive: true });
}

function plant(raw) {
    wipe();
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(stateFile(), raw);
}

const TORN = '{"entries":[{"id":"credit_dead","principal":"alice","amount":50,"ref":"trade_9",'
    + '"kind":"settlement","creditedAt":1}';
const UNMARKED = JSON.stringify({
    entries: [{
        id: 'credit_legacy', principal: 'bob', amount: 33, ref: 't1',
        kind: 'settlement', creditedAt: 2
    }]
}, null, 2);

// ── pins ─────────────────────────────────────────────────────────────────

async function main() {

await test('L1 a torn ledger keeps its credits and never re-credits an existing ref', () => {
    plant(TORN);
    const v = outJson(run(`
const l = require('./lib/ledger');
const verdict = l.ledgerVerdict();
const bal = l.balance('alice');
const dupe = l.credit('alice', { amount: 7, ref: 'trade_9' });
console.log('OUT ' + JSON.stringify({ verdict, bal, dupe, after: l.ledgerVerdict() }));
`));
    assert(v.verdict && v.verdict.state === 'corrupt', 'pre-fix shape: state was ' + JSON.stringify(v.verdict));
    assert(v.bal && v.bal.balance === 50, 'a torn ledger read as balance ' + (v.bal && v.bal.balance) + ' (the salvaged 50-credit row was lost)');
    assert(v.dupe && v.dupe.credited !== true, 'a ref from the torn payload was credited AGAIN: ' + JSON.stringify(v.dupe));
    assert(v.dupe.code === 'E_LEDGER_STORE_CORRUPT', 'the refusal did not name the damaged store: ' + JSON.stringify(v.dupe));
    assert(v.after && v.after.state === 'corrupt', 'a credit silently resolved the damaged-store verdict');
});

await test('L2 the torn bytes are kept as evidence and never replaced by a credit', () => {
    const ev = evidenceFiles();
    assert(ev.length > 0, 'no ledger.json.corrupt-* evidence file was written');
    const copy = fs.readFileSync(path.join(stateDir(), ev[0]), 'utf8');
    assert(copy === TORN, 'the evidence copy is not the exact torn bytes');
    assert(fs.readFileSync(stateFile(), 'utf8') === TORN, 'the torn ledger was overwritten by the refused credit');
});

await test('L3 an unmarked ledger is read, not silently emptied', () => {
    plant(UNMARKED);
    const v = outJson(run(`
const l = require('./lib/ledger');
const verdict = l.ledgerVerdict();
const bal = l.balance('bob');
const c = l.credit('bob', { amount: 1, ref: 't2' });
console.log('OUT ' + JSON.stringify({ verdict, bal, c }));
`));
    assert(v.verdict && v.verdict.state === 'unmarked', 'unmarked verdict was ' + JSON.stringify(v.verdict));
    assert(v.bal && v.bal.balance === 33, 'an unmarked ledger read as balance ' + (v.bal && v.bal.balance) + ' (33 credits were deleted)');
    assert(v.c && v.c.credited !== true && v.c.code === 'E_LEDGER_STORE_CORRUPT',
        'a credit over an unmarked store was not refused by name: ' + JSON.stringify(v.c));
    assert(fs.readFileSync(stateFile(), 'utf8') === UNMARKED, 'the unmarked ledger was rewritten by a credit');
    assert(evidenceFiles().length > 0, 'no evidence copy for the unmarked payload');
});

await test('L4 two processes crediting at once both land (merged write)', async () => {
    wipe();
    const child = (ref) => `
const l = require('./lib/ledger');
l.balance('dave');            // hydrate BEFORE either side writes
setTimeout(() => {
    const c = l.credit('dave', { amount: 1, ref: '${ref}' });
    console.log('OUT ' + JSON.stringify({ c }));
}, 250);
setTimeout(() => process.exit(0), 1200);
`;
    const [a, b] = await Promise.all([start(child('ref_A')), start(child('ref_B'))]);
    const ca = outJson({ out: a.out, err: a.err });
    const cb = outJson({ out: b.out, err: b.err });
    assert(ca.c.credited === true && cb.c.credited === true, 'a credit answered success over the failed rows: ' + JSON.stringify([ca.c, cb.c]));
    const disk = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const refs = (disk.entries || []).map((e) => e.ref).sort();
    assert(refs.length === 2 && refs[0] === 'ref_A' && refs[1] === 'ref_B',
        'a concurrent credit was lost: disk holds ' + JSON.stringify(refs));
    const fresh = outJson(run(`
const l = require('./lib/ledger');
console.log('OUT ' + JSON.stringify({ bal: l.balance('dave') }));
`));
    assert(fresh.bal.balance === 2, 'a fresh process read balance ' + fresh.bal.balance + ' after two credits');
});

await test('L5 a refused write answers credited:false, persisted:false with a code', () => {
    wipe();
    const r = run(`
const sandbox = require('./lib/sandbox');
sandbox.setScopes(['read']);
const l = require('./lib/ledger');
const c = l.credit('alice', { amount: 10, ref: 'trade_1' });
console.log('OUT ' + JSON.stringify({ c, bal: (() => { try { return l.balance('alice'); } catch (e) { return { threw: e.code }; } })() }));
`);
    const v = outJson(r);
    assert(v.c.credited === false, 'a refused write still answered credited:true: ' + JSON.stringify(v.c));
    assert(v.c.persisted === false && typeof v.c.code === 'string' && v.c.code,
        'the refusal carried no persisted/code: ' + JSON.stringify(v.c));
    assert(v.bal && v.bal.balance === 0, 'memory kept a credit the disk never received: ' + JSON.stringify(v.bal));
    assert(!fs.existsSync(stateFile()), 'a refused write created a ledger file');
});

await test('L6 CONTROL a healthy credit round-trips, and the duplicate-ref refusal holds', () => {
    wipe();
    const v = outJson(run(`
const l = require('./lib/ledger');
const first = l.credit('cara', { amount: 12.5, ref: 'settle_1' });
const dup = l.credit('cara', { amount: 1, ref: 'settle_1' });
const zero = l.credit('cara', { amount: 0, ref: 'settle_2' });
const huge = l.credit('cara', { amount: 99999999, ref: 'settle_3' });
const seam = l._persistNow();
console.log('OUT ' + JSON.stringify({ first, dup, zero, huge, seam, bal: l.balance('cara') }));
`));
    assert(v.first.credited === true && v.first.persisted === true, 'a healthy credit did not persist: ' + JSON.stringify(v.first));
    assert(v.dup.code === 'E_LEDGER_DUPLICATE', 'the duplicate-ref refusal changed: ' + JSON.stringify(v.dup));
    assert(v.zero.code === 'E_LEDGER_AMOUNT' && v.huge.code === 'E_LEDGER_AMOUNT', 'an amount limit changed: ' + JSON.stringify([v.zero, v.huge]));
    assert(v.seam && v.seam.ok === true && v.seam.persisted === true, '_persistNow() still hides its verdict: ' + JSON.stringify(v.seam));
    assert(v.bal.balance === 12.5 && v.bal.credits === 1, 'balance changed: ' + JSON.stringify(v.bal));
    const fresh = outJson(run(`
const l = require('./lib/ledger');
console.log('OUT ' + JSON.stringify({ bal: l.balance('cara'), v: l.ledgerVerdict() }));
`));
    assert(fresh.bal.balance === 12.5, 'the credit did not survive a restart: ' + JSON.stringify(fresh.bal));
    assert(fresh.v.state === 'loaded', 'a healthy store hydrated as ' + fresh.v.state);
});

await test('L7 the damaged store is resolved only explicitly, and only with evidence', () => {
    plant(TORN);
    const v = outJson(run(`
const l = require('./lib/ledger');
const before = l.ledgerVerdict();
const fixed = l.resolveStore();
const c = l.credit('alice', { amount: 1, ref: 'trade_10' });
console.log('OUT ' + JSON.stringify({ before, fixed, c, after: l.ledgerVerdict() }));
`));
    assert(v.before.state === 'corrupt', 'the planted tear was not detected: ' + JSON.stringify(v.before));
    assert(v.fixed.resolved === true, 'the explicit repair did not resolve the store: ' + JSON.stringify(v.fixed));
    assert(v.after.state === 'loaded', 'the store stayed damaged after a successful repair: ' + JSON.stringify(v.after));
    assert(v.c.credited === true && v.c.persisted === true, 'a credit after the repair was refused: ' + JSON.stringify(v.c));
    const disk = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    assert(disk.kind === 'vant-protocol-state', 'the repaired file carries no protocol marker');
    assert((disk.entries || []).some((e) => e.id === 'credit_dead'), 'the repair dropped the salvaged row');
});

}

// ── self-report ──────────────────────────────────────────────────────────
main().then(() => {
    const detail = failures.length
        ? '\nfailures:\n' + failures.map((f) => '  - ' + f.name + ': ' + f.error).join('\n')
        : '';
    console.log(`\nround-49 ledger: ${results.passed} passed, ${results.failed} failed${detail}`);
    process.exit(results.failed ? 1 : 0);
});
