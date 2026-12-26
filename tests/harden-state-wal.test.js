#!/usr/bin/env node
/**
 * Hardening pins for the state/WAL/audit domain (T1089-VANT-ZS21S).
 *
 * Every pin below was measured against the pre-fix tree and fails there:
 *
 *   H1  WAL: a torn tail left by a crashed peer AFTER this instance has
 *       already appended must still be closed off, or the next intent is
 *       glued onto the partial bytes and replay drops both.
 *   H2  WAL: DONE/ABORT normalize the file key the same way intent() does.
 *       FileStorage accepts 'a//b.txt'; storing the raw spelling in DONE
 *       gave it a different key than the intent, so a completed write kept
 *       reporting a pending intent.
 *   H3  WAL: replay() canonicalizes journal keys, so a non-canonical intent
 *       spelling ('dir/../x.txt') and its resolved marker resolve to one
 *       latest state instead of leaving the intent pending forever.
 *   H4  Audit batch(): rows are chained (seq/prev) like log() rows and keep
 *       the head anchor's seq; the old unsequenced rows lowered the anchor
 *       to seq 0 so a trailing cut of the chained prefix went unseen.
 *   H5  Audit batch(): like log(), an append after a cut records the cut in
 *       the tamper journal before rewriting the anchor.
 *   H6  Audit log(): a head anchor whose signature check failed is recorded
 *       as tamper before the append overwrites (heals) it.
 *   H7  state-store anchorStateRoot(): dedupe uses the anchor LEDGER, not an
 *       in-process cache, so returning to root A after a peer anchored B
 *       re-anchors A and verifyStateRoot() stays ok.
 *   H8  single-flight claim(): two takers cannot both take over one expired
 *       claim. The pre-fix rename-then-read-back let both return ok under a
 *       widened window; mutations are now serialized under a short lock.
 *   H9  install-lock acquire(): a torn zero-byte lock reclaimed by the mutex
 *       (res.takeover === 'stale-empty') is recorded as reclaimed + audited,
 *       not only age-stale regular locks.
 *
 * Run from the repo root: node tests/harden-state-wal.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-harden-statewal-'));
const ORIGINAL_CWD = process.cwd();
const ORIGINAL_BRAIN = process.env.VANT_BRAIN;
const ORIGINAL_SECRET = process.env.VANT_TOKEN_SECRET;

// Load all modules AFTER chdir so their cwd-anchored roots (audit models root,
// brain paths, state-store anchor) resolve inside the throwaway tree.
process.chdir(TMP);
delete process.env.VANT_BRAIN;

const { FileStorage } = require(path.join(ROOT, 'lib/storage'));
const audit = require(path.join(ROOT, 'lib/audit'));
const stateStore = require(path.join(ROOT, 'lib/state-store'));
const { StateAnchor } = require(path.join(ROOT, 'lib/state/anchor'));
const flight = require(path.join(ROOT, 'lib/single-flight'));
const installLock = require(path.join(ROOT, 'lib/install-lock'));

const BRAIN_DIR = path.join(TMP, 'models', 'private', 'vant');
const LEDGER_FILE = path.join(BRAIN_DIR, '.audit.json');
const HEAD_FILE = path.join(BRAIN_DIR, '.audit-head.json');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        const r = fn();
        if (r !== true) throw new Error(typeof r === 'string' ? r : JSON.stringify(r));
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function mk(name) { return fs.mkdtempSync(path.join(TMP, name + '-')); }
function resetBrain() {
    fs.rmSync(BRAIN_DIR, { recursive: true, force: true });
    fs.mkdirSync(BRAIN_DIR, { recursive: true });
}
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

console.log('\nharden-state-wal pins (T1089-VANT-ZS21S)\n');

// --------------------------------------------------------------------- H1 ---
check('H1 WAL closes a peer crash torn tail even after this instance appended', () => {
    const base = mk('wal-h1');
    try {
        const s1 = new FileStorage({ basePath: base, wal: true });
        s1.write('a.txt', 'A'); // first append happens here; _tailChecked would be spent
        fs.appendFileSync(path.join(base, '.wal', 'wal.log'),
            '{"seq":99,"op":"write","file":"x.txt","ts":1,"inli');
        s1._wal.intent('write', 'b.txt', 'B-recovered'); // crash before the write lands
        const s2 = new FileStorage({ basePath: base, wal: true });
        const got = s2.read('b.txt');
        return got === 'B-recovered' || 'intent after peer torn tail was lost: b.txt=' + JSON.stringify(got);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// --------------------------------------------------------------------- H2 ---
check('H2 WAL DONE normalizes a non-canonical path so the intent is acknowledged', () => {
    const base = mk('wal-h2');
    try {
        const s = new FileStorage({ basePath: base, wal: true });
        s.write('a//b.txt', 'X');
        assert(s.read('a//b.txt') === 'X', 'the write did not land');
        const pending = s._wal.pendingCount();
        assert(pending === 0, 'completed write left ' + pending + ' pending intent(s)');
        const lines = fs.readFileSync(path.join(base, '.wal', 'wal.log'), 'utf8')
            .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
        const intent = lines.find((r) => r.op === 'write');
        const done = lines.find((r) => r.done === true);
        assert(intent && done && intent.file === done.file,
            'intent/done keys differ: ' + (intent && intent.file) + ' vs ' + (done && done.file));
        return true;
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// --------------------------------------------------------------------- H3 ---
check('H3 WAL replay canonicalizes non-canonical journal keys against the resolved marker', () => {
    const base = mk('wal-h3');
    try {
        fs.mkdirSync(path.join(base, '.wal', 'blobs'), { recursive: true });
        const ts = Date.now();
        fs.writeFileSync(path.join(base, '.wal', 'wal.log'),
            JSON.stringify({ seq: 1, op: 'write', file: 'dir/../x.txt', ts, inline: 'Y' }) + '\n');
        const s = new FileStorage({ basePath: base, wal: true });
        assert(s.read('x.txt') === 'Y', 'replay did not apply the resolved target: ' + JSON.stringify(s.read('x.txt')));
        const pending = s._wal.pendingCount();
        assert(pending === 0, 'resolved marker left the non-canonical intent pending (' + pending + ')');
        return true;
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// --------------------------------------------------------------------- H4 ---
check('H4 audit.batch() chains rows and keeps the head anchor seq (trailing cut is seen)', () => {
    resetBrain();
    audit.log('h4.seed', { i: 0 });
    audit.log('h4.seed', { i: 1 });
    audit.log('h4.seed', { i: 2 });
    audit.batch([{ action: 'h4.batch', data: { i: 0 } }, { action: 'h4.batch', data: { i: 1 } }]);
    const rows = audit.getLedger().entries;
    assert(rows.length === 5, 'expected 5 rows, got ' + rows.length);
    const seqs = rows.map((r) => r.seq);
    assert(JSON.stringify(seqs) === JSON.stringify([1, 2, 3, 4, 5]), 'batch rows are not chained in sequence: ' + JSON.stringify(seqs));
    for (let i = 1; i < rows.length; i++) {
        assert(rows[i].prev === rows[i - 1].hash, 'row ' + i + ' does not link to its predecessor');
    }
    const headBefore = audit.readHead();
    assert(headBefore && headBefore.seq === 5, 'head anchor seq is ' + (headBefore && headBefore.seq) + ', expected 5');
    const disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    disk.entries.pop(); // cut the last batch row
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk, null, 2));
    const v = audit.verify();
    assert(v.truncated === true && v.missing === 1,
        'a trailing cut after batch() was not measured: truncated=' + v.truncated + ' missing=' + v.missing);
    assert(v.valid === false, 'the cut verified valid');
    return true;
});

// --------------------------------------------------------------------- H5 ---
check('H5 audit.batch() records a pre-existing cut before it rewrites the anchor', () => {
    resetBrain();
    for (let i = 0; i < 4; i++) audit.log('h5.seed', { i });
    const disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    disk.entries.pop();
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk, null, 2));
    audit.batch([{ action: 'h5.after-cut', data: {} }]);
    const st = audit.tamperStatus();
    assert(st.tampered === true, 'batch() laundered the cut: tamperStatus=' + JSON.stringify(st));
    assert(/truncation/.test(String(st.reason)), 'tamper row does not name the cut: ' + st.reason);
    assert(audit.healthCheck().status !== 'ok', 'health stayed ok after the unacknowledged cut');
    return true;
});

// --------------------------------------------------------------------- H6 ---
check('H6 audit.log() records a failed anchor signature before it overwrites the anchor', () => {
    resetBrain();
    process.env.VANT_TOKEN_SECRET = 'harden-state-wal-secret-0123456789';
    try {
        for (let i = 0; i < 3; i++) audit.log('h6.seed', { i });
        const rec = JSON.parse(fs.readFileSync(HEAD_FILE, 'utf8'));
        rec.count = 999; // changes the signed payload, keeps seq so the cut check does not fire
        fs.writeFileSync(HEAD_FILE, JSON.stringify(rec, null, 2));
        assert(audit.readHead().verified === false, 'precondition: the edited anchor did not fail its MAC');
        audit.log('h6.after-forge', {});
        const st = audit.tamperStatus();
        assert(st.tampered === true, 'log() healed the forged anchor without a tamper row: ' + JSON.stringify(st));
        assert(/signature/.test(String(st.reason)), 'tamper row does not name the signature failure: ' + st.reason);
        assert(audit.healthCheck().status !== 'ok', 'health stayed ok after the unacknowledged anchor forgery');
        return true;
    } finally {
        if (ORIGINAL_SECRET === undefined) delete process.env.VANT_TOKEN_SECRET;
        else process.env.VANT_TOKEN_SECRET = ORIGINAL_SECRET;
    }
});

// --------------------------------------------------------------------- H7 ---
check('H7 state-store re-anchors root A after a peer anchored root B (ledger dedupe, not cache)', () => {
    resetBrain();
    const file = 'state/h7.json';
    const dataA = { rows: ['A'] };
    const tree1 = new stateStore.StateTree();
    stateStore.persist({ moduleName: 'h7', stateFile: file, data: dataA, tree: tree1 });
    const initial = stateStore.verifyStateRoot(file);
    assert(initial.ok === true, 'precondition: root A did not verify: ' + JSON.stringify(initial));
    const rootB = stateStore.toTree('h7', { rows: ['B'] }).rootHash();
    const anchorLedger = path.join(BRAIN_DIR, '.state-anchor.jsonl');
    new StateAnchor(anchorLedger).anchor(rootB, 'peer', file);
    const tree2 = new stateStore.StateTree();
    stateStore.persist({ moduleName: 'h7', stateFile: file, data: dataA, tree: tree2 });
    const afterReturn = stateStore.verifyStateRoot(file);
    assert(afterReturn.ok === true,
        'returning to root A after a peer anchor B left the state diverged: ' + JSON.stringify(afterReturn));
    const linesBefore = fs.readFileSync(anchorLedger, 'utf8').trim().split('\n').filter(Boolean).length;
    stateStore.persist({ moduleName: 'h7', stateFile: file, data: dataA, tree: new stateStore.StateTree() });
    const linesAfter = fs.readFileSync(anchorLedger, 'utf8').trim().split('\n').filter(Boolean).length;
    assert(linesAfter === linesBefore, 'dedupe control: an unchanged root added another anchor (' + linesBefore + ' -> ' + linesAfter + ')');
    return true;
});

// --------------------------------------------------------------------- H8 ---
check('H8 single-flight takeover race lets only one taker win', () => {
    resetBrain();
    const realRename = fs.renameSync;
    let hooked = false;
    let aRes = null;
    let deferred = null;
    const first = flight.claim('h8-job', { ttlMs: 40 });
    assert(first.ok === true, 'initial claim failed: ' + JSON.stringify(first));
    sleepSync(90); // expire the first claim
    fs.renameSync = function (src, dst) {
        const isClaimDest = String(dst).endsWith('.json') && String(src).includes('.take-');
        if (isClaimDest && !hooked) {
            hooked = true;
            deferred = [src, dst];
            // Taker A runs while B is paused just before its rename.
            aRes = flight.claim('h8-job', { ttlMs: 10000 });
            const r = realRename.apply(fs, deferred);
            deferred = null;
            return r;
        }
        return realRename.apply(fs, arguments);
    };
    let bRes;
    try {
        bRes = flight.claim('h8-job', { ttlMs: 10000 });
    } finally {
        fs.renameSync = realRename;
    }
    assert(bRes && bRes.ok === true, 'taker B did not win: ' + JSON.stringify(bRes));
    assert(aRes && aRes.ok === false, 'both takers won the expired claim: A=' + JSON.stringify(aRes) + ' B=' + JSON.stringify(bRes));
    assert(flight.release(bRes) === true, 'winner could not release its claim');
    const gone = flight.inspect('h8-job');
    assert(gone.held === false, 'claim file survived release: ' + JSON.stringify(gone));
    return true;
});

// --------------------------------------------------------------------- H9 ---
check('H9 install-lock records and audits a torn zero-byte lock takeover', () => {
    resetBrain();
    const modelRoot = path.join(TMP, 'h9-models');
    const lockDir = path.join(modelRoot, '.locks-global');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'install-root.lock');
    fs.writeFileSync(lockFile, '');
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(lockFile, old, old);
    installLock._resetHeld();
    let res;
    try {
        // staleMs stays at the default (5m) so the torn-empty threshold (1s),
        // not the age-stale branch, is what reclaims the zero-byte file.
        res = installLock.acquire({ modelRoot, waitMs: 0 });
        assert(res.ok === true, 'acquire failed: ' + JSON.stringify(res));
        assert(res.takeover === 'stale-empty', 'expected a stale-empty takeover, got ' + JSON.stringify(res.takeover));
        assert(res.reclaimed && res.reclaimed.shape === 'stale-empty',
            'torn lock takeover was not reported as reclaimed: ' + JSON.stringify(res.reclaimed));
        const raw = fs.existsSync(LEDGER_FILE) ? JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')) : { entries: [] };
        const rows = (raw.entries || []).filter((e) => e && e.action === 'install-lock:stale-reclaimed'
            && e.data && e.data.path === lockFile);
        assert(rows.length === 1, 'expected one stale-reclaimed audit row, got ' + rows.length);
        return true;
    } finally {
        installLock._resetHeld();
        try { installLock.release({ modelRoot }); } catch (e) { /* best effort */ }
        fs.rmSync(modelRoot, { recursive: true, force: true });
    }
});

// Cleanup and report.
process.chdir(ORIGINAL_CWD);
if (ORIGINAL_BRAIN === undefined) delete process.env.VANT_BRAIN;
else process.env.VANT_BRAIN = ORIGINAL_BRAIN;
if (ORIGINAL_SECRET === undefined) delete process.env.VANT_TOKEN_SECRET;
else process.env.VANT_TOKEN_SECRET = ORIGINAL_SECRET;
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
