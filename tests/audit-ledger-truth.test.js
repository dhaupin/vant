#!/usr/bin/env node
/**
 * Audit ledger TRUTH gates (lib/audit.js, 2026-12-04)
 *
 * The ledger is the trail every refusal in the product points at. Six ways it
 * answered something it had not measured:
 *
 *   - a ledger that would not PARSE was answered as an empty one, so the next
 *     log() saved a fresh file over it: measured, a 47-byte torn ledger became
 *     a 191-byte file holding only the new row, and the trail was gone with no
 *     error anywhere.
 *   - verify() returned { valid: true, entries: n } without looking at a single
 *     stored digest, so a row rewritten on disk (action AND data replaced)
 *     reported a verified, HEALTHY trail.
 *   - the ledger is a whole-file rewrite (read, push, write) with no lock: three
 *     child processes writing 40 rows each left 92 of 120 entries on disk,
 *     every one exiting 0.
 *   - log() accepted a non-string action. lib/memory.js passed the whole
 *     payload, so its rows hold an OBJECT as `action`: stringified into the
 *     file and unfindable by search({ action }) (measured 0 hits for a row that
 *     exists).
 *   - the 2x-cap archive was "best-effort; trim regardless": with
 *     models/audit-rotate unusable, 10,001 rows were deleted with no archive
 *     file and no error.
 *   - readArchive() skipped an unparseable archive in silence and returned a
 *     TOTAL that looked complete.
 *
 * Pins: one per finding (A1, B1, C1, D1/D2, E1, F1), each proved to FAIL on the
 * reverted lib/audit.js / lib/memory.js. A2 and D3 are controls that hold on
 * BOTH trees (a healthy ledger still appends, a string action is still found).
 * B2 and F2 are anti-over-tightening checks: they assert the NEW verdict shape
 * is reported for a clean ledger and a clean archive, so they fail pre-fix by
 * design and exist to stop the fix from turning a healthy trail into a failure.
 * Revert measurement: 2 passed / 9 failed (A1 threw nothing and rewrote the
 * file to 191 bytes, B1 valid:true, C1 94 of 120 entries, D1 an object action,
 * E1 trimmed to 10000, F1 no skipped list).
 * Every pin drives the real module against a real ledger file in its own scratch
 * brain; the concurrency pin uses real child processes.
 *
 * Run: node tests/audit-ledger-truth.test.js
 */

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('qc-audittruth-' + process.pid.toString(36));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const LEDGER = path.join(brain.getBrainPath(), '.audit.json');
const ROTATE = path.join(ROOT, 'models', 'audit-rotate');
const CAP = audit.LEDGER_MAX_ENTRIES;

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function reset() {
    try { fs.rmSync(LEDGER, { force: true }); } catch (e) { /* absent */ }
    try { fs.rmSync(ROTATE, { recursive: true, force: true }); } catch (e) { /* absent */ }
}
function readFile() {
    try { return fs.readFileSync(LEDGER, 'utf8'); } catch (e) { return null; }
}
function readLedger() {
    try { return JSON.parse(readFile()); } catch (e) { return null; }
}
function seed(rows) {
    fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
    fs.writeFileSync(LEDGER, JSON.stringify({ version: '1.0', entries: rows }, null, 2));
}

async function main() {
    console.log('\n📜 AUDIT LEDGER TRUTH (lib/audit.js)\n');

    // ------------------------------------------------------------------ A1 ---
    // A torn ledger on disk: the next append must REFUSE and leave the bytes
    // alone. Pre-fix: no throw, the file became a fresh ledger with one row.
    reset();
    fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
    const torn = '{"version":"1.0","entries":[{"action":"keep.me","data":{}}';
    fs.writeFileSync(LEDGER, torn);
    let a1Threw = null;
    try { audit.log('probe.after-corrupt'); } catch (e) { a1Threw = e.code || e.message; }
    const a1Bytes = readFile();
    report('A1 a torn ledger is refused, not overwritten (the trail survives)',
        a1Threw === 'E_AUDIT_LEDGER_CORRUPT' && a1Bytes === torn,
        'threw=' + a1Threw + ' bytesAfter=' + (a1Bytes === null ? 'gone' : a1Bytes.length));

    // A2 control: a healthy ledger still appends and verifies.
    reset();
    const a2 = audit.log('probe.healthy', { n: 1 });
    const a2v = audit.verify();
    report('A2 a healthy ledger appends and verifies (control)',
        !!a2 && a2.action === 'probe.healthy' && a2v.valid === true && a2v.entries === 1,
        JSON.stringify(a2v));

    // ------------------------------------------------------------------ B1 ---
    // A row rewritten on disk must not read as verified. Pre-fix: valid true.
    reset();
    audit.log('probe.a', { n: 1 });
    audit.log('probe.b', { n: 2 });
    const tampered = readLedger();
    tampered.entries[0].data = { n: 999 };
    tampered.entries[0].action = 'probe.rewritten';
    seed(tampered.entries);
    const b1 = audit.verify();
    const b1Health = audit.healthCheck();
    report('B1 a rewritten row fails verification (and health)',
        b1.valid === false && b1.brokenTotal === 1 && b1.broken[0].action === 'probe.rewritten'
            && b1Health.healthy === false,
        JSON.stringify({ verify: b1, health: b1Health }));

    // B2 control: an untouched ledger verifies, and its rows count as hashed.
    reset();
    audit.log('probe.c', { n: 3 });
    audit.log('probe.d', { n: 4 });
    const b2 = audit.verify();
    report('B2 an untouched ledger verifies with every row hashed (control)',
        b2.valid === true && b2.hashed === 2 && b2.unverified === 0,
        JSON.stringify(b2));

    // ------------------------------------------------------------------ C1 ---
    // Three processes appending at once. Pre-fix (measured): 92 of 120 rows.
    reset();
    const childFile = path.join(ROOT, 'audit-truth-child.js');
    fs.writeFileSync(childFile, [
        'process.chdir(' + JSON.stringify(ROOT) + ');',
        'const audit = require(' + JSON.stringify(path.join(ROOT, 'lib', 'audit')) + ');',
        'for (let i = 0; i < 40; i++) { try { audit.log("probe.child." + process.pid, { i }); } catch (e) { console.error("ERR " + e.message); } }'
    ].join('\n'));
    const runChild = () => new Promise((resolve) => {
        const p = spawn(process.execPath, [childFile], {
            stdio: ['ignore', 'pipe', 'pipe'],
            // (child-bounds) a hung child must die with its name attached.
            timeout: 60000, killSignal: 'SIGKILL'
        });
        let err = '';
        p.stderr.on('data', (d) => { err += d; });
        p.on('close', (code) => resolve({ code, err }));
    });
    const kids = await Promise.all([runChild(), runChild(), runChild()]);
    try { fs.unlinkSync(childFile); } catch (e) { /* already gone */ }
    const c1Ledger = readLedger();
    const c1Count = c1Ledger && c1Ledger.entries ? c1Ledger.entries.length : null;
    report('C1 three concurrent appenders lose no rows (120/120)',
        kids.every((k) => k.code === 0) && c1Count === 120,
        'codes=' + JSON.stringify(kids.map((k) => k.code)) + ' entries=' + c1Count +
        (kids[0].err ? ' err=' + kids[0].err.replace(/\n/g, ' ').slice(-80) : ''));

    // ------------------------------------------------------------------ D1 ---
    // A non-string action is a call-site bug, not a row. Pre-fix: an object
    // landed in `action` and search({ action }) could never find it.
    reset();
    let d1Threw = null;
    try { audit.log({ type: 'memory.write', n: 1 }); } catch (e) { d1Threw = e.code || e.message; }
    const d1 = readLedger();
    report('D1 a non-string action is refused (no unfindable row is filed)',
        d1Threw === 'E_AUDIT_ACTION_INVALID' && (!d1 || !d1.entries || d1.entries.length === 0),
        'threw=' + d1Threw + ' entries=' + JSON.stringify(d1 && d1.entries && d1.entries.map((e) => e.action)));

    // D2: the call site that produced them. Source pin, because the memory
    // helper is internal: the wrong shape is `audit.log({ type: ... })`.
    // Read the CODE only: the comment above the call quotes the old shape.
    const memoryLines = fs.readFileSync(path.join(ROOT, 'lib', 'memory.js'), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    const d2Wrong = memoryLines.some((l) => /audit\.log\(\{\s*type:/.test(l));
    const d2Right = memoryLines.some((l) => /audit\.log\(action, data \|\| \{\}\)/.test(l));
    report('D2 lib/memory.js calls audit.log(action, data), not log({ type, ...data })',
        d2Right && !d2Wrong, 'memory.js does not use the (action, data) contract (wrong=' + d2Wrong + ')');

    // D2b: the fatal handler filed the same wrong shape, which is why the
    // EPIPE storm wrote ZERO rows once log() started refusing objects
    // (measured: 498 fatals, 237913 re-entries, 0 rows before the fix).
    const vantLines = fs.readFileSync(path.join(ROOT, 'lib', 'vant.js'), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    report('D2b lib/vant.js fatal handler files a named action, not the payload',
        vantLines.some((l) => /audit\?\.log\?\.\('fatal:'/.test(l))
            && !vantLines.some((l) => /audit\?\.log\?\.\(\{/.test(l)),
        'vant.js still passes the payload as the action');

    // D3 control: a string action still files, and search finds it.
    reset();
    audit.log('memory.write', { n: 2 });
    const d3 = audit.search({ action: 'memory.write' });
    report('D3 a string action is still filed and searchable (control)', d3.length === 1,
        'hits=' + d3.length);

    // ------------------------------------------------------------------ E1 ---
    // 2x cap with an unusable archive directory: rows must not be deleted.
    // Pre-fix (measured): trimmed to the cap, 10,001 rows gone, no error.
    reset();
    const rows = [];
    for (let i = 0; i < CAP * 2; i++) rows.push({ timestamp: 't', action: 'probe.bulk', data: { i }, hash: 'x' });
    seed(rows);
    fs.mkdirSync(path.dirname(ROTATE), { recursive: true });
    fs.writeFileSync(ROTATE, 'not a directory');   // the archive write MUST fail
    let e1Threw = null;
    try { audit.log('probe.after-cap', { tag: 1 }); } catch (e) { e1Threw = e.code || e.message; }
    const e1 = readLedger();
    const e1And = audit.getLedger();
    report('E1 a trim that cannot archive keeps its rows (nothing dropped silently)',
        e1Threw === null && !!e1And && e1And.entries.length === CAP * 2 + 1,
        'threw=' + e1Threw + ' entries=' + (e1 && e1.entries ? e1.entries.length : null));

    // ------------------------------------------------------------------ F1 ---
    // A torn archive must be named, not skipped. Pre-fix: total 1, nothing said.
    reset();
    fs.mkdirSync(ROTATE, { recursive: true });
    fs.writeFileSync(path.join(ROTATE, 'audit-1000.json'), JSON.stringify([{ timestamp: 'now', action: 'probe.old', data: {}, hash: 'x' }]));
    fs.writeFileSync(path.join(ROTATE, 'audit-2000.json'), '[{"timestamp":"now","action":"probe.torn"');
    const f1 = audit.readArchive();
    report('F1 a torn archive is reported instead of silently skipped',
        f1.total === 1 && Array.isArray(f1.skipped) && f1.skipped.length === 1
            && /audit-2000\.json/.test(f1.skipped[0].file) && f1.complete === false,
        JSON.stringify({ total: f1.total, skipped: f1.skipped, complete: f1.complete }));

    // F2 control: with every archive readable, nothing is reported skipped.
    reset();
    fs.mkdirSync(ROTATE, { recursive: true });
    fs.writeFileSync(path.join(ROTATE, 'audit-3000.json'), JSON.stringify([{ timestamp: 'now', action: 'probe.ok', data: {}, hash: 'x' }]));
    const f2 = audit.readArchive();
    report('F2 readable archives report a complete read (control)',
        f2.total === 1 && Array.isArray(f2.skipped) && f2.skipped.length === 0 && f2.complete === true,
        JSON.stringify({ total: f2.total, skipped: f2.skipped, complete: f2.complete }));

    reset();
    console.log(`\n=== audit ledger truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error('suite crashed: ' + (e && e.stack || e));
    process.exit(1);
});
