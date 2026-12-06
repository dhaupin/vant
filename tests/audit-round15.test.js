#!/usr/bin/env node
/**
 * Audit round 15 pins — durability, recovery and CLI-truth.
 *
 * Every pin fails against the pre-fix tree. Run from the repo root with
 * VANT_BRAIN unset:  node tests/audit-round15.test.js
 *
 *   R15-1  atomicWrite never fsynced                (write+rename is not durable)
 *   R15-2  same-seq snapshots recovered the older   (rank on seq alone)
 *   R15-3  identical garbage mid-log = 'torn tail'  (a dropped record, no denial)
 *   R15-4  snapshot() rewrote the corruption        (no scrub path, ever)
 *   R15-5  a DENIED journal was invisible to health (denied never surfaced)
 *   R15-6  an incomplete snapshot restored partially and said OK
 *   R15-7  maxSnapshots:0 deleted the snapshot it returned
 *   R15-8  deleteSnapshot() answered a tautology    (removed >= 0)
 *   R15-9  `vant tmp create` failed and exited 0
 *   R15-10 `vant tmp clean` never reported a count (or a refusal)
 *   R15-11 span-ledger clear swallowed the durable verdict
 *   R15-12 WAL replay never replicated to mirrors
 *   R15-13 `vant wal --drill` reported success while recovery failed
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round15');
// The tmp spaces are models-rooted and therefore SHARED by every process in
// this tree, so a pin that makes a space unusable raced every other suite
// using it (R15-9/R15-10 went red only under the parallel runner). Pin the
// root at this suite's own scratch dir: the in-process call and the child
// both resolve the same hermetic space.
process.env.VANT_TMP_ROOT = path.join(SCRATCH, 'tmp-root');

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function fresh(name) { const d = path.join(SCRATCH, name); rmrf(d); fs.mkdirSync(d, { recursive: true }); return d; }

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 15 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const Storage = require('../lib/storage');
    const stateStore = require('../lib/state-store');
    const lock = require('../lib/lock');
    const cpMod = require('../lib/state/checkpoint');
    const SnapshottedLog = cpMod.SnapshottedLog || cpMod;
    const { Wal } = require('../lib/wal');

    // ---------------------------------------------------------------- R15-1
    await check('R15-1: every FileStorage.write() fsyncs before the rename', async () => {
        const base = fresh('fsync');
        const realFsync = fs.fsyncSync;
        let fsyncs = 0;
        fs.fsyncSync = function patched(fd) { fsyncs++; return realFsync.call(fs, fd); };
        try {
            const store = new Storage.FileStorage({ basePath: base, wal: false });
            store.write('a.txt', 'durable?');
        } finally {
            fs.fsyncSync = realFsync;
        }
        try {
            assert(fsyncs >= 1, 'atomicWrite renamed without a single fsync (a crash can leave a 0-byte file)');
            assert(fs.readFileSync(path.join(base, 'a.txt'), 'utf8') === 'durable?', 'content wrong');
        } finally { rmrf(base); }
    });

    // ---------------------------------------------------------------- R15-2
    await check('R15-2: two snapshots at the same seq → recovery picks the newer ts', async () => {
        const dir = fresh('cp-tie');
        const snapDir = path.join(dir, 'snapshots');
        fs.mkdirSync(snapDir, { recursive: true });
        // (round-24) ids must be the REAL content ids: recover() now verifies
        // cp.id === checkpointId(cp.state), so a snapshot whose id is a
        // placeholder is (correctly) refused as torn/tampered. This pin is
        // about ts tie-breaking, so give the fixture honest ids; the
        // assertion below is untouched.
        const stateNewer = JSON.stringify({ v: 2 });
        const stateOlder = JSON.stringify({ v: 1 });
        const newer = cpMod.checkpointId(stateNewer), older = cpMod.checkpointId(stateOlder);
        // The NEWER snapshot is written FIRST, so a reader that trusts
        // directory order (or a stable sort on a tied seq) finds the older one
        // last and restores it.
        fs.writeFileSync(path.join(snapDir, '1-' + newer + '.snap'), JSON.stringify({
            id: newer, seq: 1, cause: 'newer', ts: 2000, state: stateNewer
        }));
        fs.writeFileSync(path.join(snapDir, '1-' + older + '.snap'), JSON.stringify({
            id: older, seq: 1, cause: 'older', ts: 1000, state: stateOlder
        }));
        fs.writeFileSync(path.join(dir, 'wal.log'), '');
        let state = null;
        const log = new SnapshottedLog({
            dir,
            applyRecord(rec) { state = { ...(state || {}), ...rec }; },
            serialize: () => JSON.stringify(state),
            restore: (s) => { state = JSON.parse(s); }
        });
        try {
            log.recover();
            assert(state && state.v === 2, 'recovery restored the OLDER same-seq snapshot (v=' + (state && state.v) + ')');
        } finally { rmrf(dir); }
    });

    // ---------------------------------------------------------------- R15-3
    await check('R15-3: identical garbage mid-log is corruption, not a torn tail', async () => {
        const dir = fresh('cp-garbage');
        fs.writeFileSync(path.join(dir, 'wal.log'),
            JSON.stringify({ seq: 1, v: 1 }) + '\n' + 'GARBAGE\n' + 'GARBAGE\n');
        let state = null;
        const log = new SnapshottedLog({
            dir,
            applyRecord(rec) { state = { ...(state || {}), ...rec }; },
            serialize: () => JSON.stringify(state),
            restore: (s) => { state = JSON.parse(s); }
        });
        let threw = null;
        try { log.recover(); } catch (e) { threw = e; }
        try {
            assert(threw, 'mid-log corruption was accepted as a torn tail and a record was dropped');
            assert(threw.code === 'E_LOG_DENIED', 'wrong code: ' + threw.code);
        } finally { rmrf(dir); }
    });

    // ---------------------------------------------------------------- R15-4
    await check('R15-4: snapshot() refuses to rewrite a corrupt log', async () => {
        const dir = fresh('cp-scrub');
        fs.writeFileSync(path.join(dir, 'wal.log'),
            JSON.stringify({ seq: 1, v: 1 }) + '\n' + 'GARBAGE\n' + 'GARBAGE\n');
        let state = { v: 1 };
        const log = new SnapshottedLog({
            dir,
            applyRecord(rec) { state = { ...(state || {}), ...rec }; },
            serialize: () => JSON.stringify(state),
            restore: (s) => { state = JSON.parse(s); }
        });
        let threw = null;
        try { log.snapshot('scrub'); } catch (e) { threw = e; }
        try {
            assert(threw, 'snapshot() rewrote the corruption into the truncated log (no scrub path)');
            assert(threw.code === 'E_LOG_DENIED', 'wrong code: ' + threw.code);
        } finally { rmrf(dir); }
    });

    // ---------------------------------------------------------------- R15-5
    await check('R15-5: a DENIED journal is visible on the store', async () => {
        const base = fresh('wal-denied');
        const s1 = new Storage.FileStorage({ basePath: base, wal: true });
        s1.write('a.txt', 'x');
        const logPath = path.join(base, '.wal', 'wal.log');
        rmrf(logPath);
        fs.mkdirSync(logPath, { recursive: true });   // read() now fails EISDIR
        const s2 = new Storage.FileStorage({ basePath: base, wal: true });
        try {
            const replay = s2.walReplay();
            assert(replay, 'store.walReplay() is absent — a denial cannot be read by health');
            assert(replay.denied > 0, 'denied journal reported as clean: ' + JSON.stringify(replay));
        } finally { rmrf(base); }
    });

    // ---------------------------------------------------------------- R15-6
    await check('R15-6: restoring a snapshot whose data copy is gone throws', async () => {
        const base = fresh('snap-gap');
        const store = new Storage.FileStorage({ basePath: base, wal: false });
        store.write('a.txt', 'a');
        store.write('b.txt', 'b');
        const snap = store.snapshot('gap');
        fs.rmSync(path.join(base, '.snapshots', snap.id, 'data', 'b.txt'));
        let threw = null;
        try { store.restoreSnapshot(snap.id); } catch (e) { threw = e; }
        try {
            assert(threw, 'a PARTIAL restore reported success (b.txt silently left post-snapshot)');
            assert(threw.code === 'STORAGE_SNAPSHOT_CORRUPT', 'wrong code: ' + threw.code);
        } finally { rmrf(base); }
    });

    // ---------------------------------------------------------------- R15-7
    await check('R15-7: maxSnapshots:0 does not delete the snapshot it just returned', async () => {
        const base = fresh('snap-zero');
        const store = new Storage.FileStorage({ basePath: base, wal: false, maxSnapshots: 0 });
        store.write('a.txt', 'a');
        const snap = store.snapshot('zero');
        try {
            const r = store.restoreSnapshot(snap.id);
            assert(r && r.restored === 1, 'restore of the just-taken snapshot failed: ' + JSON.stringify(r));
        } finally { rmrf(base); }
    });

    // ---------------------------------------------------------------- R15-8
    await check('R15-8: deleteSnapshot() answers a verdict, not a tautology', async () => {
        const base = fresh('snap-del');
        const store = new Storage.FileStorage({ basePath: base, wal: false });
        store.write('a.txt', 'a');
        const snap = store.snapshot('del');
        const v = store.deleteSnapshot(snap.id);
        try {
            assert(v && typeof v === 'object', 'deleteSnapshot() still answers a bare truthy: ' + JSON.stringify(v));
            assert(v.ok === true, 'ok must be true on a complete delete: ' + JSON.stringify(v));
            assert(v.removed === v.total, 'removed/total disagree: ' + JSON.stringify(v));
        } finally { rmrf(base); }
    });

    // ---------------------------------------------------------------- R15-9
    await check('R15-9: `vant tmp create` exits non-zero when the space is unusable', async () => {
        const Tmp = require('../lib/tmp');
        const dir = Tmp._getSpace('workspace')._getPath();
        rmrf(dir);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.writeFileSync(dir, 'not a directory');   // readdir/mkdir now fails
        const res = spawnSync(process.execPath, ['bin/tmp.js', 'create', 'hello'], {
            cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, VANT_BRAIN: '' }
        });
        rmrf(dir);
        assert(res.status !== 0, 'a failed tmp write exited ' + res.status + ' (stdout: ' + String(res.stdout).trim().slice(-120) + ')');
    });

    // --------------------------------------------------------------- R15-10
    await check('R15-10: `vant tmp clean` reports what it removed', async () => {
        const env = { ...process.env };
        delete env.VANT_BRAIN;
        const mk = spawnSync(process.execPath, ['bin/tmp.js', 'create', 'pin'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env });
        assert(mk.status === 0, 'tmp create failed: ' + String(mk.stderr).slice(0, 160));
        const res = spawnSync(process.execPath, ['bin/tmp.js', 'clean'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env });
        const out = String(res.stdout || '');
        assert(/\(\d+ removed\)/.test(out), 'clean printed no removal count: ' + out.trim().slice(-120));
        assert(/\(1 removed\)/.test(out), 'clean did not count the file it removed: ' + out.trim().slice(-120));
    });

    // --------------------------------------------------------------- R15-11
    await check('R15-11: span-ledger clear answers false when the store refuses', async () => {
        const trace = require('../lib/trace');
        const lockPath = stateStore.lockPathFor('state/trace-spans.json');
        const held = lock.acquire(lockPath, { waitMs: 0 });
        assert(held.ok, 'could not plant the state lock');
        let verdict = null;
        try { verdict = trace.clear(); } finally { lock.release(lockPath); }
        assert(verdict === false, 'trace.clear() claimed a drop while the lock was held (got ' + verdict + ')');
    });

    // --------------------------------------------------------------- R15-12
    await check('R15-12: a replayed WAL intent reaches the mirror', async () => {
        const base = fresh('wal-mirror');
        const mirror = fresh('wal-mirror-m');
        const wal = new Wal(base, { enabled: true });
        wal.intent('write', 'b.txt', 'replayed-bytes');   // pending: simulates a crash mid-write
        const store = new Storage.FileStorage({ basePath: base, wal: true, mirror });
        try {
            assert(store.walReplay() && store.walReplay().replayed > 0, 'the store did not replay the intent');
            assert(fs.existsSync(path.join(base, 'b.txt')), 'replay did not restore the primary');
            assert(fs.existsSync(path.join(mirror, 'b.txt')), 'replay never reached the mirror (mirrors diverge after every crash)');
        } finally { rmrf(base); rmrf(mirror); }
    });

    // --------------------------------------------------------------- R15-13
    await check('R15-13: `vant wal --drill` exits non-zero when recovery failed', async () => {
        const base = fresh('wal-drill');
        const wal = new Wal(base, { enabled: true });
        wal.intent('write', 'big.txt', 'x'.repeat(100 * 1024));   // spills to a blob
        rmrf(path.join(base, '.wal', 'blobs'));
        const res = spawnSync(process.execPath, ['bin/wal.js', '--drill', base], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
        try {
            assert(res.status === 1, 'a drill that replayed nothing exited ' + res.status + ' (' + String(res.stdout).trim().split('\n').slice(-1)[0] + ')');
        } finally { rmrf(base); }
    });

    rmrf(SCRATCH);
    console.log('\n=== audit round 15: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) for (const f of failures) console.log('  FAILED ' + f);
    process.exit(failed > 0 ? 1 : 0);
}

main().then(null, (e) => { console.error('suite crashed:', e && e.stack || e); process.exit(1); });
