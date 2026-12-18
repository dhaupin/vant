#!/usr/bin/env node
/**
 * Audit round 14 pins — the nine-item backlog from round 13.
 *
 * Every pin here failed against the pre-fix tree EXCEPT the one marked
 * CONTROL (a behaviour that was already correct and must stay correct).
 * Run from the repo root with VANT_BRAIN unset:  node tests/audit-round14.test.js
 *
 *   R14-1  `vant backup create` with no outputPath  (module threw: "outputPath is required")
 *   R14-2  backup dir double-anchored               (models/models/backup)
 *   R14-3  backup list reads DISK, not a process map
 *   R14-4  exportBundle out containment             ('../escape' wrote outside the tree)
 *   R14-5  exportBundle refuses a foreign directory (silently clobbered manifest.json)
 *   R14-6  state-store.clear under a held lock      (deleted unlocked, ignored the verdict)
 *   R14-7  lock.acquire lstat spin                  (non-ENOENT lstat looped forever)
 *   R14-8  tmp.isOperationAllowed unknown word      (always allowed)
 *   R14-9  snapshot captures .wal/wal.log           (journal inside the snapshot)
 *   R14-10 restoreSnapshot replays .wal from a hand-edited manifest
 *   R14-11 brain name canon                         (four validators, one name)
 *   R14-12 vant_brain_backup wrote nothing          (stego.encodeBrain arity)
 *   R14-13 `vant backup create` without a password  (defaulted to horcrux → refusal)
 *   R14-14 list() double-counts / keeps phantoms     (relative vs absolute path keys)
 *   R14-15 state store took a 70-char brain name     (no length bound in the resolver)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round14');
const BACKUP_DIR = path.join(ROOT, 'models', 'backup');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        const out = fn();
        if (out && typeof out.then === 'function') throw new Error('check() cannot take an async fn');
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

async function checkAsync(name, fn) {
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

async function main() {
    console.log('\n\ud83d\udd12 AUDIT ROUND 14 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const backup = require('../lib/backup');
    const eb = require('../lib/export-bundle');
    const stateStore = require('../lib/state-store');
    const lock = require('../lib/lock');
    const tmp = require('../lib/tmp');
    const Storage = require('../lib/storage');

    // ---------------------------------------------------------------- R14-1
    await checkAsync('R14-1: backup.create() with no outputPath lands a real artifact', async () => {
        let r;
        try {
            r = await backup.create({ type: 'json', quiet: true });
        } catch (e) {
            throw new Error('create() refused the documented no-arg form: ' + e.message);
        }
        const abs = path.join(ROOT, r.path);
        try {
            assert(r && r.path, 'no path in result: ' + JSON.stringify(r));
            assert(fs.existsSync(abs), 'artifact not on disk: ' + r.path);
            assert(fs.statSync(abs).size > 10, 'artifact is empty');
        } finally {
            rmrf(abs); // never strand a 1 MB artefact if an assert above fails
        }
    });

    // ---------------------------------------------------------------- R14-2
    check('R14-2: the scheduler backup dir is models/backup, not models/models/backup', () => {
        const dir = backup.getInstance()._ensureBackupDir();
        assert(!dir.includes('/models/models/'), 'double-anchored dir: ' + dir);
        assert(path.basename(dir) === 'backup', 'unexpected dir: ' + dir);
    });

    // ---------------------------------------------------------------- R14-3
    check('R14-3: list() enumerates DISK (a fresh process sees prior artifacts)', () => {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const planted = path.join(BACKUP_DIR, 'backup-r14pin-1700000000000.svg');
        fs.writeFileSync(planted, 'not-a-real-svg-but-an-artifact');
        try {
            const rows = backup.list();
            const row = rows.find(r => r.id === 'r14pin');
            assert(row, 'disk artifact invisible to list(): ' + JSON.stringify(rows.map(r => r.id)));
            assert(row.type === 'horcrux', 'svg must read as horcrux, got ' + row.type);
            assert(row.size === fs.statSync(planted).size, 'size not stat-ed');
        } finally {
            rmrf(planted);
        }
    });

    // ---------------------------------------------------------------- R14-4
    await checkAsync('R14-4: exportBundle refuses an out that resolves outside the tree', async () => {
        const escape = path.join(ROOT, '..', 'r14-escape-bundle');
        rmrf(escape);
        const r = await eb.exportBundle({ out: '../r14-escape-bundle', includeHorcrux: false });
        try {
            assert(r.ok === false, 'export escaped the working tree: ' + JSON.stringify(r).slice(0, 120));
            assert(r.code === 'E_BUNDLE_OUT', 'wrong code: ' + r.code);
        } finally {
            rmrf(escape);
        }
    });

    // ---------------------------------------------------------------- R14-5
    await checkAsync('R14-5: exportBundle refuses a directory it does not own', async () => {
        const foreign = path.join(SCRATCH, 'foreign-dir');
        rmrf(foreign);
        fs.mkdirSync(foreign, { recursive: true });
        fs.writeFileSync(path.join(foreign, 'keep.txt'), 'operator data');
        const rel = path.relative(ROOT, foreign);
        const r = await eb.exportBundle({ out: rel, includeHorcrux: false });
        try {
            assert(r.ok === false, 'exported over a foreign dir: ' + JSON.stringify(r).slice(0, 120));
            assert(r.code === 'E_BUNDLE_OUT', 'wrong code: ' + r.code);
            assert(fs.readFileSync(path.join(foreign, 'keep.txt'), 'utf8') === 'operator data', 'foreign file touched');
            assert(!fs.existsSync(path.join(foreign, 'manifest.json')), 'wrote manifest.json into a foreign dir');
        } finally {
            rmrf(foreign);
        }
    });

    // ---------------------------------------------------------------- R14-6
    check('R14-6: clear() refuses while the state lock is held, and keeps the file', () => {
        const brain = stateStore.currentBrain();
        const dir = path.join(ROOT, 'models', 'private', brain);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'r14-lock-probe.json');
        fs.writeFileSync(file, JSON.stringify({ kind: 'vant-protocol-state', module: 'r14', v: 1 }));
        const lockPath = stateStore.lockPathFor('r14-lock-probe.json');
        const held = lock.acquire(lockPath, { waitMs: 0 });
        assert(held.ok, 'could not plant the lock');
        let verdict = null;
        let kept = false;
        try {
            verdict = stateStore.clear('r14-lock-probe.json');
            kept = fs.existsSync(file);
        } finally {
            lock.release(lockPath);
        }
        // Assertions AFTER the lock is released so the cleanup cannot mask the
        // real pre-fix failure (a finally-assert replaced the message once).
        let after = null;
        try {
            assert(verdict === false, 'clear() reported success while another writer held the lock');
            assert(kept, 'clear() deleted the file it never had the lock for');
            after = stateStore.clear('r14-lock-probe.json');
            assert(after === true, 'clear() cannot clear once the lock is free');
            assert(!fs.existsSync(file), 'unlocked clear left the file');
        } finally {
            rmrf(file);
        }
    });

    // ---------------------------------------------------------------- R14-7
    check('R14-7: acquire() honours its wait budget when lstat keeps failing', () => {
        // Child process because the pre-fix shape HANGS (the pin must time out,
        // not wedge this suite). A held lock + a non-ENOENT lstat error is the
        // exact combination that used to skip both the deadline and the sleep.
        const script = `
            const fs = require('fs');
            const path = require('path');
            const lock = require(${JSON.stringify(path.join(ROOT, 'lib', 'lock'))});
            const p = path.join(${JSON.stringify(SCRATCH)}, 'spin.lock');
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, JSON.stringify({ pid: 999999, at: Date.now() }));
            const real = fs.lstatSync;
            fs.lstatSync = () => { const e = new Error('EACCES: denied'); e.code = 'EACCES'; throw e; };
            const t0 = Date.now();
            const r = lock.acquire(p, { waitMs: 60 });
            fs.lstatSync = real;
            console.log(JSON.stringify({ ok: r.ok, reason: r.reason, ms: Date.now() - t0 }));
        `;
        const res = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, timeout: 4000, encoding: 'utf8' });
        try {
            assert(res.error === undefined || res.error.code !== 'ETIMEDOUT',
                'acquire() still spins (child killed at the 4s bound) — pre-fix shape');
            if (res.signal) throw new Error('child killed by ' + res.signal + ' — acquire() did not return');
            assert(res.status === 0, 'child failed: ' + (res.stderr || '').slice(0, 200));
            const out = JSON.parse(String(res.stdout).trim().split('\n').pop());
            assert(out.ok === false, 'acquire() claimed the lock while lstat was unreadable');
            assert(out.reason === 'unavailable', 'expected unavailable, got ' + out.reason);
            assert(out.ms < 2000, 'returned only after ' + out.ms + 'ms (budget was 60ms)');
        } finally {
            rmrf(path.join(SCRATCH, 'spin.lock'));
        }
    });

    // ---------------------------------------------------------------- R14-8
    check('R14-8: tmp.isOperationAllowed refuses an unknown word (unknown = write)', () => {
        const bogus = tmp.isOperationAllowed('totally-bogus-op');
        assert(bogus.allowed === false, 'unknown op allowed: ' + JSON.stringify(bogus));
        const put = tmp.isOperationAllowed('put');
        assert(put.allowed === true && put.mode === 'write', 'put must be a known write: ' + JSON.stringify(put));
        const get = tmp.isOperationAllowed('get');
        assert(get.allowed === true && get.mode === 'read', 'get must be a known read: ' + JSON.stringify(get));
        const empty = tmp.isOperationAllowed('');
        assert(empty.allowed === false, 'empty op allowed');
    });

    // ---------------------------------------------------------------- R14-9
    check('R14-9: a snapshot does not capture the WAL journal', () => {
        const base = path.join(SCRATCH, 'snap-store');
        rmrf(base);
        const store = new Storage.FileStorage({ basePath: base, wal: true });
        store.write('note.txt', 'hello');
        assert(fs.existsSync(path.join(base, '.wal', 'wal.log')), 'no WAL was written by the probe');
        const snap = store.snapshot('r14');
        const manifest = store._readSnapshotManifest(snap.id);
        const journals = manifest.files.filter(f => String(f.path).replace(/\\/g, '/').startsWith('.wal'));
        assert(journals.length === 0, 'snapshot captured the journal: ' + JSON.stringify(journals.map(f => f.path)));
        assert(!fs.existsSync(path.join(base, '.snapshots', snap.id, 'data', '.wal')), 'journal bytes copied into the snapshot');
        rmrf(base);
    });

    // ---------------------------------------------------------------- R14-10
    check('R14-10: restoreSnapshot refuses a manifest naming internal paths', () => {
        const base = path.join(SCRATCH, 'snap-hand');
        rmrf(base);
        const store = new Storage.FileStorage({ basePath: base, wal: false });
        store.write('a.txt', 'a');
        const id = 'hand1';
        const dir = path.join(base, '.snapshots', id);
        fs.mkdirSync(path.join(dir, 'data', '.wal'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'data', '.wal', 'wal.log'), '{"seq":1}\n');
        fs.writeFileSync(path.join(dir, 'data', 'a.txt'), 'a');
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
            id, label: 'hand', createdAt: new Date().toISOString(),
            files: [{ path: 'a.txt', size: 1 }, { path: '.wal/wal.log', size: 9 }]
        }));
        let threw = null;
        try { store.restoreSnapshot(id); } catch (e) { threw = e; }
        try {
            assert(threw, 'restoreSnapshot replayed .wal from a hand-edited manifest');
            assert(threw.code === 'STORAGE_SNAPSHOT_CORRUPT', 'wrong code: ' + threw.code);
        } finally {
            rmrf(base);
        }
    });

    // ---------------------------------------------------------------- R14-11
    check('R14-11: one brain-name canon (space rejected everywhere, dots allowed)', () => {
        const brain = require('../lib/brain');
        assert(brain.isValidBrainName('vant') === true, 'plain name refused');
        assert(brain.isValidBrainName('team.v2') === true, 'dotted name refused (context used to reject these)');
        assert(brain.isValidBrainName('my brain') === false, 'SPACE accepted (brain.js used to, transform never did)');
        assert(brain.isValidBrainName('.hidden') === false, 'leading dot accepted (census used to)');
        assert(brain.isValidBrainName('-dash') === false, 'leading dash accepted (census used to)');
        assert(brain.isValidBrainName('x'.repeat(65)) === false, '65-char name accepted (bound was 100 here, 64 elsewhere)');
        assert(brain.isValidBrainName('a..b') === false, 'traversal-ish name accepted');
    });

    // ---------------------------------------------------------------- R14-12
    await checkAsync('R14-12: vant_brain_backup writes a real horcrux (arity + receipt)', async () => {
        const mcp = require('../lib/mcp');
        const rel = path.join('models', 'backup', 'r14-brain.svg');
        const abs = path.join(ROOT, rel);
        rmrf(abs);
        const out = await mcp.call('vant_brain_backup', { path: rel, password: 'r14-pin-pass' });
        try {
            assert(out && out.status === 'backed_up', 'bad receipt: ' + JSON.stringify(out).slice(0, 160));
            assert(fs.existsSync(abs), 'door reported backed_up but wrote nothing');
            assert(fs.statSync(abs).size > 1000, 'artifact is not a real embed: ' + fs.statSync(abs).size + ' bytes');
            assert(out.size === fs.statSync(abs).size, 'receipt size disagrees with disk');
        } finally {
            rmrf(abs);
        }
    });

    // --------------------------------------------------------------- R14-13
    check('R14-13: `vant backup create` works with no password argument (json fallback)', () => {
        const env = { ...process.env };
        delete env.VANT_BRAIN_PASSWORD;
        delete env.VANT_BRAIN;
        const res = spawnSync(process.execPath, ['bin/backup.js', 'create'], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 120000
        });
        const m = /Backup created: (\S+)/.exec(String(res.stdout || ''));
        const abs = m ? path.join(ROOT, m[1]) : null;
        try {
            assert(res.status === 0, 'operator door failed rc=' + res.status + ': ' +
                String(res.stderr || res.stdout || '').trim().split('\n').slice(-2).join(' | '));
            assert(m, 'no created path in output: ' + String(res.stdout || '').slice(-200));
            assert(abs.endsWith('.json'), 'without a password the default must be json, got ' + m[1]);
            assert(fs.existsSync(abs), 'door reported a path that does not exist: ' + m[1]);
        } finally {
            if (abs) rmrf(abs);
        }
    });

    // --------------------------------------------------------------- R14-14
    await checkAsync('R14-14: list() reports one row per artifact, and no phantoms', async () => {
        // An EXPLICIT outputPath on purpose: that lane worked pre-fix, so this
        // pin fails on its own axis (duplicate/phantom rows) rather than on
        // the missing default sink R14-1 already covers.
        const rel = path.join('models', 'backup', 'r14-dedupe.json');
        const r = await backup.create({ type: 'json', outputPath: rel, quiet: true });
        const abs = path.resolve(ROOT, r.path);
        const base = path.basename(abs);
        try {
            const rows = backup.list().filter(x => path.basename(String(x.filepath || x.path)) === base);
            assert(rows.length === 1, 'the same artifact is listed ' + rows.length + ' times');
        } finally {
            rmrf(abs);
        }
        const ghosts = backup.list().filter(x => path.basename(String(x.filepath || x.path)) === base);
        assert(ghosts.length === 0, 'a deleted artifact is still listed: ' + JSON.stringify(ghosts).slice(0, 160));
    });

    // --------------------------------------------------------------- R14-15
    check('R14-15: the state store ignores an over-long brain name (canon bound)', () => {
        const prev = process.env.VANT_BRAIN;
        // The fallback is the active brain in models/state.json, not always
        // 'vant' (a sweep may run against a stacked scratch brain). Ask the
        // resolver with no pin so the expected fallback matches the tree.
        delete process.env.VANT_BRAIN;
        const fallback = stateStore.currentBrain();
        process.env.VANT_BRAIN = 'x'.repeat(70);
        try {
            const who = stateStore.currentBrain();
            assert(who !== 'x'.repeat(70), 'unbounded name pinned the state store (' + who.length + ' chars)');
            assert(who === fallback, 'expected fallback to ' + fallback + ', got ' + String(who).slice(0, 12));
        } finally {
            if (prev === undefined) delete process.env.VANT_BRAIN;
            else process.env.VANT_BRAIN = prev;
        }
    });

    // --------------------------------------------------------------- R14-16
    check('R14-16: a state seam answers FALSE when the clear is refused (and true when absent)', () => {
        // The nine seams (registry/forum/msg/trust/market/ledger/settlement/
        // node-registry/consensus) used to reset memory and return true even
        // when clear() refused — a wipe the next hydrate resurrects. msg is the
        // cheapest seam to drive; the class is pinned here once.
        const msg = require('../lib/msg');
        const lockPath = stateStore.lockPathFor(msg._stateFile);
        const held = lock.acquire(lockPath, { waitMs: 0 });
        assert(held.ok, 'could not plant the state lock');
        let refused = null;
        try {
            refused = msg.clearState();
        } finally {
            lock.release(lockPath);
        }
        assert(refused === false, 'clearState() claimed a wipe while the lock was held by a peer');
        // No file on disk → memory already agrees with disk → honest true.
        const absent = msg.clearState();
        assert(absent === true, 'clearState() must succeed when there is nothing to clear, got ' + absent);
        // And the refusal is a real verdict, not a boolean the seam cannot read.
        const v = stateStore.clearVerdict('r14-never-written.json');
        assert(v && v.ok === true && v.reason === 'absent', 'clearVerdict absent shape: ' + JSON.stringify(v));
    });

    // -------------------------------------------------------------- CONTROL
    await checkAsync('CONTROL: restore() on a non-horcrux file fails closed (was already true)', async () => {
        // Behaves identically before and after this round. Kept so the suite
        // states the decode gate it depends on, and labelled so nobody counts
        // it as a discriminating pin.
        const bogus = path.join(SCRATCH, 'not-a-horcrux.svg');
        fs.writeFileSync(bogus, '<svg></svg>');
        let threw = false;
        try { await backup.restore(bogus, { password: 'x' }); } catch (e) { threw = true; }
        assert(threw, 'restore() accepted a file that is not a horcrux');
    });


    rmrf(SCRATCH);
    console.log('\n=== audit round 14: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) { for (const f of failures) console.log('  FAILED ' + f); }
    process.exit(failed > 0 ? 1 : 0);
}

main().then(null, (e) => { console.error('suite crashed:', e && e.stack || e); process.exit(1); });
