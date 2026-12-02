#!/usr/bin/env node
/**
 * WAL crash-recovery tests (prd-storage — Slice C)
 *
 * lib/wal.js: per-store intent journal; replay on store open re-applies
 * intents whose target is missing/older (idempotent mtime rule); abort
 * tombstones skip; DONE acks resolve; large payloads spill to blobs.
 * Every journal failure is best-effort — never throws into caller paths.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Wal } = require('../lib/wal');
const mod = require('../lib/storage');
const { FileStorage } = mod;

const results = { passed: 0, failed: 0 };
const failures = [];

function test(name, fn) {
    try {
        const ok = fn();
        if (ok === true || (ok && ok.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            const msg = (ok && ok.error) || 'failed';
            failures.push(`${name}: ${msg}`);
            console.log(`  ✗ ${name}: ${msg}`);
        }
    } catch (e) {
        results.failed++;
        failures.push(`${name}: ${e.message}`);
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wal-test-'));
const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* best effort */ } };

console.log('\n📝 WAL CRASH-RECOVERY TESTS\n');

test('module exposes Wal + getWalStatus', () => {
    if (typeof Wal !== 'function') return { success: false, error: 'Wal class missing' };
    if (typeof mod.getWalStatus !== 'function') return { success: false, error: 'getWalStatus missing' };
    if (typeof mod.Wal !== 'function') return { success: false, error: 'Wal not re-exported from storage' };
    return true;
});

test('intent + done produce resolvable journal (0 pending)', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        const seq = w.intent('write', 'f.txt', 'data');
        if (!seq) return { success: false, error: 'no seq returned' };
        w.done(seq, 'f.txt');
        const st = mod.getWalStatus(base);
        if (!st.exists) return { success: false, error: 'journal missing' };
        if (st.pendingIntents !== 0) return { success: false, error: `pending ${st.pendingIntents}` };
        return true;
    } finally { rm(base); }
});

test('crash recovery: intent without DONE re-applies on reopen', () => {
    const base = mk();
    try {
        const s1 = new FileStorage({ basePath: base, wal: true });
        s1._wal.intent('write', 'lost.txt', 'recovered-content');
        const s2 = new FileStorage({ basePath: base, wal: true });
        return s2.read('lost.txt') === 'recovered-content' || { success: false, error: 'lost write not recovered' };
    } finally { rm(base); }
});

test('replay is idempotent: newer target is dropped, not clobbered', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        w.intent('write', 'f.txt', 'old');  // no done — looks pending
        fs.writeFileSync(path.join(base, 'f.txt'), 'new');
        // bump mtime safely into the future
        const then = Date.now() + 5000;
        fs.utimesSync(path.join(base, 'f.txt'), new Date(then), new Date(then));
        let applied = 0;
        w.replay(() => { applied++; fs.writeFileSync(path.join(base, 'f.txt'), 'old'); });
        if (applied !== 0) return { success: false, error: `applied ${applied} times on newer target` };
        if (fs.readFileSync(path.join(base, 'f.txt'), 'utf8') !== 'new') {
            return { success: false, error: 'newer target clobbered' };
        }
        return true;
    } finally { rm(base); }
});

test('abort tombstone skips replay of that intent', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        const seq = w.intent('write', 'aborted.txt', 'nope');
        w.abort(seq, 'aborted.txt');
        let applied = 0;
        w.replay(() => { applied++; });
        if (applied !== 0) return { success: false, error: `aborted intent applied ${applied} times` };
        return true;
    } finally { rm(base); }
});

test('delete intent re-deletes resurrected file on replay', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        fs.writeFileSync(path.join(base, 'doomed.txt'), 'x');
        w.intent('delete', 'doomed.txt'); // crash before unlink
        let deleted = false;
        w.replay((op, file) => {
            if (op === 'delete' && file === 'doomed.txt') {
                try { fs.unlinkSync(path.join(base, file)); deleted = true; } catch (e) { /* gone */ }
            }
        });
        return deleted && !fs.existsSync(path.join(base, 'doomed.txt'));
    } finally { rm(base); }
});

test('large payloads spill to blobs and recover', () => {
    const base = mk();
    try {
        const big = 'z'.repeat(200000);
        const s1 = new FileStorage({ basePath: base, wal: true });
        s1._wal.intent('write', 'big.txt', big); // > MAX_INLINE → blob spill
        const s2 = new FileStorage({ basePath: base, wal: true });
        return s2.read('big.txt') === big || { success: false, error: 'blob recovery failed' };
    } finally { rm(base); }
});

test('escaping paths are refused (traversal, absolute, escaping rel)', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        if (w.intent('write', '../escape.txt', 'x') !== null) return { success: false, error: 'relative traversal accepted' };
        if (w.intent('write', path.join(base, 'abs.txt'), 'x') !== null) return { success: false, error: 'absolute path accepted' };
        if (w.intent('write', 'sub/../../up.txt', 'x') !== null) return { success: false, error: 'dotdot-in-middle accepted' };
        return true;
    } finally { rm(base); }
});

test('WAL disabled → no journal, no replay', () => {
    const base = mk();
    try {
        const s = new FileStorage({ basePath: base });
        s.write('x.txt', 'y');
        const st = mod.getWalStatus(base);
        if (st.exists) return { success: false, error: 'journal created while disabled' };
        return true;
    } finally { rm(base); }
});

test('corrupt journal lines are skipped, valid ones still replay', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        w.intent('write', 'good.txt', 'fine');
        fs.appendFileSync(path.join(base, '.wal', 'wal.log'), '{corrupt json\n');
        const stats = w.replay((op, file, payload) => {
            fs.writeFileSync(path.join(base, file), payload || '');
        });
        if (stats.dropped < 1) return { success: false, error: 'corrupt line not counted as dropped' };
        if (stats.replayed !== 1) return { success: false, error: `valid intent lost (replayed ${stats.replayed})` };
        return true;
    } finally { rm(base); }
});

test('journal failure never throws into caller paths', () => {
    const base = mk();
    try {
        // Sabotage WITHOUT /proc or other exotic paths: a regular FILE sits
        // where the journal dir would be → mkdir/append fail fast (ENOTDIR)
        // on ordinary filesystems. (mkdir under /proc HANGS in some
        // containers — lesson recorded.)
        const blocker = path.join(base, '.wal');
        fs.writeFileSync(blocker, 'not a directory');
        const w = new Wal(base, { enabled: true });
        const seq = w.intent('write', 'f.txt', 'x');   // must return null, not throw or hang
        if (seq !== null) return { success: false, error: 'sabotaged journal returned seq' };
        return true;
    } catch (e) {
        return { success: false, error: `threw: ${e.message}` };
    } finally { rm(base); }
});

test('env opt-in (VANT_WAL=1) enables journal', () => {
    const base = mk();
    const prev = process.env.VANT_WAL;
    process.env.VANT_WAL = '1';
    try {
        const s = new FileStorage({ basePath: base });
        s.write('env.txt', 'v');
        const st = mod.getWalStatus(base);
        return st.exists === true || { success: false, error: 'env opt-in did not enable journal' };
    } finally {
        if (prev === undefined) delete process.env.VANT_WAL; else process.env.VANT_WAL = prev;
        rm(base);
    }
});

test('CLI: wal --status reports pending intents', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        w.intent('write', 'pending.txt', 'data'); // no done
        const st = mod.getWalStatus(base);
        if (st.pendingIntents !== 1) return { success: false, error: `pending ${st.pendingIntents}` };
        if (st.pending[0].file !== 'pending.txt') return { success: false, error: 'pending entry wrong' };
        return true;
    } finally { rm(base); }
});

test('compaction truncates fully-acked oversized journals', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        // ~5MB of acked records (2 × ~60B lines × 40000 ≈ 5.2MB > 4MB limit)
        w._ensureDirs?.();
        const lines = [];
        for (let i = 0; i < 40000; i++) {
            lines.push(JSON.stringify({ seq: i, op: 'write', file: `f${i}.txt`, ts: Date.now() }));
            lines.push(JSON.stringify({ seq: i, done: true, file: `f${i}.txt`, ts: Date.now() }));
        }
        fs.mkdirSync(path.join(base, '.wal'), { recursive: true });
        fs.writeFileSync(path.join(base, '.wal', 'wal.log'), lines.join('\n') + '\n');
        const r = w.compact();
        if (!r.compacted) return { success: false, error: `not compacted: ${JSON.stringify(r)}` };
        if (fs.statSync(path.join(base, '.wal', 'wal.log')).size !== 0) {
            return { success: false, error: 'log not truncated' };
        }
        return true;
    } finally { rm(base); }
});

// (pass 215) Blob GC pins: done'd spills vanish in-process; crash-pending
// survives until replay, then is reclaimed; compact() sweeps all-acked dirs.
test('pass 215: done() unlinks the spill blob (no debris after ack)', () => {
    const base = mk();
    try {
        const big = 'y'.repeat(200000); // > MAX_INLINE
        const w = new Wal(base, { enabled: true });
        const seq = w.intent('write', 'gc.txt', big);
        const blobPath = path.join(base, '.wal', 'blobs');
        if (fs.readdirSync(blobPath).length !== 1) return { success: false, error: 'no spill blob created' };
        w.done(seq, 'gc.txt');
        if (fs.readdirSync(blobPath).length !== 0) return { success: false, error: 'blob survived done()' };
        return true;
    } finally { rm(base); }
});

test('pass 215: crash-pending blob survives to replay, then is reclaimed', () => {
    const base = mk();
    try {
        const big = 'x'.repeat(200000);
        const w = new Wal(base, { enabled: true });
        w.intent('write', 'gc2.txt', big); // no done — crash point
        const blobPath = path.join(base, '.wal', 'blobs');
        if (fs.readdirSync(blobPath).length !== 1) return { success: false, error: 'pending blob missing pre-replay' };
        const w2 = new Wal(base, { enabled: true });
        let payload = null;
        w2.replay((op, file, p) => { payload = p; });
        if (payload !== big) return { success: false, error: 'pending blob not recovered' };
        if (fs.readdirSync(blobPath).length !== 0) return { success: false, error: 'blob survived successful replay' };
        return true;
    } finally { rm(base); }
});

test('pass 215: abort() unlinks the spill blob', () => {
    const base = mk();
    try {
        const big = 'w'.repeat(200000);
        const w = new Wal(base, { enabled: true });
        const seq = w.intent('write', 'gc3.txt', big);
        const blobPath = path.join(base, '.wal', 'blobs');
        if (fs.readdirSync(blobPath).length !== 1) return { success: false, error: 'no spill blob created' };
        w.abort(seq, 'gc3.txt');
        if (fs.readdirSync(blobPath).length !== 0) return { success: false, error: 'blob survived abort()' };
        return true;
    } finally { rm(base); }
});

test('pass 215: compact() all-acked truncate also sweeps blob dir', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        const blobPath = path.join(base, '.wal', 'blobs');
        fs.mkdirSync(blobPath, { recursive: true });
        fs.writeFileSync(path.join(blobPath, 'a'.repeat(64)), 'debris');
        fs.writeFileSync(path.join(blobPath, 'b'.repeat(64)), 'debris');
        fs.mkdirSync(path.join(base, '.wal'), { recursive: true });
        // Fully acked journal above the 4MB limit
        const lines = [];
        for (let i = 0; i < 40000; i++) {
            lines.push(JSON.stringify({ seq: i, op: 'write', file: `f${i}.txt`, ts: Date.now() }));
            lines.push(JSON.stringify({ seq: i, done: true, file: `f${i}.txt`, ts: Date.now() }));
        }
        fs.writeFileSync(path.join(base, '.wal', 'wal.log'), lines.join('\n') + '\n');
        const r = w.compact();
        if (!r.compacted) return { success: false, error: `not compacted: ${JSON.stringify(r)}` };
        if (fs.readdirSync(blobPath).length !== 0) return { success: false, error: 'compact left blobs' };
        return true;
    } finally { rm(base); }
});

// The `resolved` marker a replay appends closes the intent. Pre-fix, the
// NEXT reopen treated that marker (last record for the file) as a pending
// intent: applyFn(undefined, ...) ran, `replayed` counted a phantom replay,
// and another marker was appended on every open; compact() also counted it
// as pending, so an oversized journal could never be truncated.
test('resolved marker is not re-replayed on the next open', () => {
    const base = mk();
    try {
        new Wal(base, { enabled: true }).intent('write', 'r.txt', 'payload'); // crash point
        const ops = [];
        const apply = (op, file, p) => { ops.push(op); fs.writeFileSync(path.join(base, file), p); };
        const s1 = new Wal(base, { enabled: true }).replay(apply);
        if (s1.replayed !== 1) return { success: false, error: `first replay ${s1.replayed}` };
        const s2 = new Wal(base, { enabled: true }).replay(apply);
        if (s2.replayed !== 0) return { success: false, error: `phantom replay on reopen (${s2.replayed}, ops ${JSON.stringify(ops)})` };
        if (ops.length !== 1) return { success: false, error: `applyFn called ${ops.length}x` };
        return true;
    } finally { rm(base); }
});

test('compact() treats a resolved marker as acked', () => {
    const base = mk();
    try {
        const w = new Wal(base, { enabled: true });
        fs.mkdirSync(path.join(base, '.wal'), { recursive: true });
        const lines = [];
        for (let i = 0; i < 40000; i++) {
            lines.push(JSON.stringify({ seq: i, op: 'write', file: `f${i}.txt`, ts: Date.now() }));
            lines.push(JSON.stringify({ seq: i, done: true, file: `f${i}.txt`, ts: Date.now() }));
        }
        lines.push(JSON.stringify({ seq: 1, op: 'write', file: 'r.txt', ts: Date.now(), inline: 'x' }));
        lines.push(JSON.stringify({ seq: 1, file: 'r.txt', resolved: true, ts: Date.now() }));
        fs.writeFileSync(path.join(base, '.wal', 'wal.log'), lines.join('\n') + '\n');
        const r = w.compact();
        if (!r.compacted) return { success: false, error: `not compacted: ${JSON.stringify(r)}` };
        return true;
    } finally { rm(base); }
});

// A crash mid-append leaves a torn journal line with no newline. The next
// process's first intent was appended straight after it: glued onto the
// partial bytes, it was dropped by replay together with the torn line --
// so a SECOND crash before that write landed was unrecoverable.
test('crash recovery survives a torn journal tail from an earlier crash', () => {
    const base = mk();
    try {
        const s1 = new FileStorage({ basePath: base, wal: true });
        s1.write('a.txt', 'A');
        fs.appendFileSync(path.join(base, '.wal', 'wal.log'), '{"seq":3,"op":"write","file":"x.txt","ts":1,"inli');
        const s2 = new FileStorage({ basePath: base, wal: true });
        s2._wal.intent('write', 'b.txt', 'B-recovered'); // crash before the write lands
        const s3 = new FileStorage({ basePath: base, wal: true });
        const got = s3.read('b.txt');
        return got === 'B-recovered' || { success: false, error: 'intent after torn tail lost (b.txt=' + JSON.stringify(got) + ')' };
    } finally { rm(base); }
});

// lib/state/checkpoint.js SnapshottedLog (the snapshotted wal.log under
// MeshTree's persistent mode): recover() never resumed the append counter,
// so a restarted instance appended seq 1, 2, ... -- at or below the
// snapshot boundary -- and the NEXT recover() skipped those records as
// "covered by snapshot": every post-restart append was lost.
test('SnapshottedLog: appends after a recover() survive the next recover()', () => {
    const { SnapshottedLog } = require('../lib/state/checkpoint');
    const base = mk();
    try {
        const open = () => {
            const st = { items: [] };
            const log = new SnapshottedLog({
                dir: base, everyN: 3, keepK: 3,
                applyRecord: (r) => st.items.push(r.v),
                serialize: () => JSON.stringify(st.items),
                restore: (s) => { st.items = JSON.parse(s); }
            });
            log.recover();
            return { log, st };
        };
        const first = open();
        for (const v of ['r1', 'r2', 'r3', 'r4']) first.log.append({ v }); // snapshot at seq 3
        const second = open();
        if (second.st.items.join(',') !== 'r1,r2,r3,r4') return { success: false, error: 'first recover: ' + second.st.items };
        second.log.append({ v: 'r5' });
        const third = open();
        if (third.st.items.join(',') !== 'r1,r2,r3,r4,r5') return { success: false, error: 'post-restart append lost: ' + third.st.items };
        return true;
    } finally { rm(base); }
});

// recover() tolerates a torn LAST line (crash mid-append) but left it in
// place: the next append glued its record onto the partial line, making it
// corruption MID-file, and every later recover() refused (E_LOG_DENIED).
test('SnapshottedLog: a torn tail does not brick the log after more appends', () => {
    const { SnapshottedLog } = require('../lib/state/checkpoint');
    const base = mk();
    try {
        const open = () => {
            const st = { items: [] };
            const log = new SnapshottedLog({
                dir: base, everyN: 100, keepK: 3,
                applyRecord: (r) => st.items.push(r.v),
                serialize: () => JSON.stringify(st.items),
                restore: (s) => { st.items = JSON.parse(s); }
            });
            log.recover();
            return { log, st };
        };
        open().log.append({ v: 'r1' });
        fs.appendFileSync(path.join(base, 'wal.log'), '{"seq":2,"v":"r2-tor'); // crash mid-append
        const second = open();
        second.log.append({ v: 'r3' });
        second.log.append({ v: 'r4' });
        const third = open();
        return third.st.items.join(',') === 'r1,r3,r4' || { success: false, error: 'recovered ' + third.st.items };
    } catch (e) {
        return { success: false, error: (e.code || '') + ' ' + e.message };
    } finally { rm(base); }
});

// lib/state/anchor.js (the state-store root-anchor ledger) is append-only
// JSONL too: an anchor appended after a torn line was glued onto it and
// skipped by the reader -- the newest anchor vanished.
test('StateAnchor: an anchor written after a torn line is not lost', () => {
    const { StateAnchor } = require('../lib/state/anchor');
    const base = mk();
    try {
        const ledger = path.join(base, '.state-anchor.jsonl');
        const a = new StateAnchor(ledger);
        a.anchor('a'.repeat(64), 'first');
        fs.appendFileSync(ledger, '{"root_hash":"bbbb'); // crash mid-append
        a.anchor('c'.repeat(64), 'after-crash');
        const last = a.last();
        if (last.state !== 'PRESENT' || last.entry.cause !== 'after-crash') {
            return { success: false, error: 'last anchor = ' + JSON.stringify(last.entry && last.entry.cause) };
        }
        return a.chain().length === 2 || { success: false, error: 'chain length ' + a.chain().length };
    } finally { rm(base); }
});

// lib/state/mesh.js: the SnapshottedLog snapshot carried only the tree, not
// the LWW authority table. After a restart that restored from a snapshot the
// mesh had forgotten every earlier winner, so an OLDER-epoch write (clock
// skew) was accepted over the newer one.
test('MeshTree: LWW authority survives a snapshot restore', () => {
    const { MeshTree } = require('../lib/state/mesh');
    const base = mk();
    try {
        let now = 1000;
        const m1 = new MeshTree({ dir: base, everyN: 1, silent: true, now: () => now });
        m1.write('r', 'a', '/mesh/r/doc', { v: 'winner' });
        now = 2000;
        m1.heartbeat('r', 'a'); // snapshot boundary is past the write
        now = 500;              // skewed peer clock
        const m2 = new MeshTree({ dir: base, everyN: 1, silent: true, now: () => now });
        if (!m2.persistenceInfo().recovery.fromSnapshot) return { success: false, error: 'no snapshot restore happened' };
        const w = m2.write('r', 'b', '/mesh/r/doc', { v: 'stale' });
        const got = m2.tree.get('/mesh/r/doc').value;
        return (w.accepted === false && got._writer === 'a') ||
            { success: false, error: 'stale write ' + JSON.stringify(w) + ' -> ' + JSON.stringify(got) };
    } finally { rm(base); }
});

// cleanup any registry series from these tests
try { require('../lib/metrics').reset(); } catch (e) { /* noop */ }

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
if (results.failed > 0) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
}
process.exit(0);
