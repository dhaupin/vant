#!/usr/bin/env node
/**
 * Audit round 16 pins — sealed journals, journal races, honest verbs, ties.
 *
 * Every pin fails against the pre-fix tree. Run from the repo root with
 * VANT_BRAIN unset:  node tests/audit-round16.test.js
 *
 *   R16-1  an encrypted store journaled PLAINTEXT payloads inline
 *   R16-2  spilled WAL blobs were plaintext named by the plaintext's hash
 *   R16-3  a sealed intent still replays to the exact bytes
 *   R16-4  a log renamed under an appending writer lost the record
 *   R16-5  Wal.reset() deleted unaccounted intents without asking
 *   R16-6  a second SnapshottedLog reused another writer's seq numbers
 *   R16-7  same-createdAt snapshots listed in directory order
 *   R16-8  `vant repos --mount` was unreachable (usage, exit 2)
 *   R16-9  `vant repos --mount <unregistered>` printed a ✓ over null
 *   R16-10 re-mounting duplicated the mounted row
 *   R16-11 `vant hybrid-sync --public/--private` was unreachable
 *   R16-12 `--set` crashed on a function dropped from exports; the banner
 *          ignored the config it wrote
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round16');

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
function runBin(bin, args, cwd) {
    // (round 20) every child needs a deadline (tests/child-bounds.test.js): a
    // hung bin here used to be a 120s unnamed harness kill.
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
}
function walk(dir) {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(full));
        else if (ent.isFile()) out.push(full);
    }
    return out;
}
function journalBytes(base) {
    return walk(path.join(base, '.wal')).map(f => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } }).join('\n');
}

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 16 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const Storage = require('../lib/storage');
    const { Wal } = require('../lib/wal');
    const cpMod = require('../lib/state/checkpoint');
    const SnapshottedLog = cpMod.SnapshottedLog || cpMod;

    const SECRET = 'MAGIC-PLAINTEXT-7f3a9c-DO-NOT-STORE-IN-CLEAR';

    // ---------------------------------------------------------------- R16-1

    await check('R16-1: an encrypted store does not journal the plaintext inline', () => {
        const base = fresh('seal-inline');
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'k1', wal: true });
        store.write('a.txt', SECRET);
        const bytes = journalBytes(base);
        assert(bytes.length > 0, 'no journal was written at all');
        assert(!bytes.includes(SECRET), 'the journal contains the plaintext payload');
        // and the data itself is still encrypted at rest
        const raw = fs.readFileSync(path.join(base, 'a.txt'), 'utf8');
        assert(!raw.includes(SECRET), 'the store file itself is plaintext');
        assert(store.read('a.txt') === SECRET, 'the store no longer round-trips');
    });

    // ---------------------------------------------------------------- R16-2

    await check('R16-2: a spilled journal blob is sealed, not plaintext', () => {
        const base = fresh('seal-blob');
        const big = SECRET + 'x'.repeat(70 * 1024); // > MAX_INLINE (64 KB) → spill
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'k2', wal: true });
        // An unresolved intent (no DONE) is where the spill blob is still on
        // disk and still recoverable — the exact window a leaked plaintext
        // shadow lived in. A completed write unlinks it before we could look.
        const wal = new Wal(base, {
            enabled: true,
            seal: (s) => store._encodeOutbound(s),
            open: (s) => store._decodeInbound(s)
        });
        const seq = wal.intent('write', 'big.txt', big);
        assert(seq, 'the large intent was not journaled at all');
        const blobs = path.join(base, '.wal', 'blobs');
        const names = fs.existsSync(blobs) ? fs.readdirSync(blobs) : [];
        assert(names.length === 1, 'expected one spill blob, got ' + names.length);
        for (const n of names) {
            const b = fs.readFileSync(path.join(blobs, n), 'utf8');
            assert(!b.includes(SECRET), 'spill blob ' + n + ' is plaintext');
        }
        assert(!journalBytes(base).includes(SECRET), 'journal bytes expose the plaintext');
        assert(store._decodeInbound(fs.readFileSync(path.join(blobs, names[0]), 'utf8')) === big, 'the spill blob does not open back to the payload');
    });

    // ---------------------------------------------------------------- R16-3

    await check('R16-3 (CONTROL): a sealed intent replays to the exact bytes', () => {
        // CONTROL, not a defect: unsealed replay also restored the bytes. This
        // pin exists so a future codec change cannot break crash recovery
        // while R16-1/R16-2 stay green.
        const base = fresh('seal-replay');
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'k3', wal: true });
        // a crash leaves an intent with no DONE: journal one directly, then open
        const wal = new Wal(base, {
            enabled: true,
            seal: (s) => store._encodeOutbound(s),
            open: (s) => store._decodeInbound(s)
        });
        const seq = wal.intent('write', 'crashed.txt', SECRET);
        assert(seq, 'intent was not journaled');
        const reopened = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'k3', wal: true });
        assert(reopened.walReplay() && reopened.walReplay().replayed === 1, 'the sealed intent was not replayed');
        assert(reopened.read('crashed.txt') === SECRET, 'replay did not restore the exact plaintext');
    });

    // ---------------------------------------------------------------- R16-4

    await check('R16-4: a log renamed under an appending writer keeps the record', () => {
        const base = fresh('rename-race');
        const wal = new Wal(base, { enabled: true });
        const origWriteSync = fs.writeSync;
        const origWriteFileSync = fs.writeFileSync;
        let fired = false;
        // Simulate a peer compact(): replace wal.log with an empty file between
        // our openSync('a') and our writeSync — our fd now points at the
        // unlinked inode, and the record would vanish.
        fs.writeSync = function (fd, buf, ...rest) {
            if (!fired) {
                fired = true;
                origWriteFileSync.call(fs, wal.logPath, '');
            }
            return origWriteSync.call(fs, fd, buf, ...rest);
        };
        try {
            wal.intent('write', 'a.txt', 'x');
        } finally {
            fs.writeSync = origWriteSync;
        }
        assert(fired, 'the race was never simulated');
        assert(wal.pendingCount() === 1, 'the intent was lost when the log was renamed under the writer');
    });

    // ---------------------------------------------------------------- R16-5

    await check('R16-5: reset() refuses to drop unaccounted intents', () => {
        const base = fresh('reset-guard');
        const wal = new Wal(base, { enabled: true });
        wal.intent('write', 'p.txt', 'pending');
        assert(wal.pendingCount() === 1, 'precondition: one pending intent');
        assert(wal.reset() === false, 'reset() deleted a pending intent without force');
        assert(fs.existsSync(wal.logPath), 'the journal is gone despite the refusal');
        assert(wal.reset({ force: true }) === true, 'force:true did not drop the journal');
        assert(!fs.existsSync(wal.logPath), 'force:true left the journal behind');
    });

    // ---------------------------------------------------------------- R16-6

    await check('R16-6: a second log resumes past the seq it finds on disk', () => {
        const dir = fresh('cp-seq');
        const mk = () => new SnapshottedLog({
            dir, everyN: 1000, keepK: 3,
            applyRecord: () => {},
            serialize: () => '{}',
            restore: () => {}
        });
        const first = mk();
        const a = first.append({ n: 1 });
        const b = first.append({ n: 2 });
        assert(a.seq === 1 && b.seq === 2, 'precondition: seqs 1,2 (got ' + a.seq + ',' + b.seq + ')');
        const second = mk();
        const c = second.append({ n: 3 });
        assert(c.seq === 3, 'a second writer reused seq ' + c.seq + ' (expected 3)');
    });

    // ---------------------------------------------------------------- R16-7

    await check('R16-7: same-createdAt snapshots list in a stable order', () => {
        const base = fresh('snap-tie');
        const store = new Storage.FileStorage({ basePath: base });
        const stamp = '2026-01-01T00:00:00.000Z';
        for (const id of ['zzz', 'aaa']) {
            const dir = path.join(base, '.snapshots', id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id, label: id, createdAt: stamp, files: [] }));
        }
        // Directory order is not a fact: drive readdir explicitly so the tie is
        // observable on any filesystem (reverse-alphabetical here).
        const root = path.join(base, '.snapshots');
        const origReaddir = fs.readdirSync;
        fs.readdirSync = function (p, opts) {
            const out = origReaddir.call(fs, p, opts);
            if (path.resolve(String(p)) !== path.resolve(root) || !opts || !opts.withFileTypes) return out;
            return out.slice().reverse();
        };
        let ids;
        try { ids = store.listSnapshots().map(s => s.id); } finally { fs.readdirSync = origReaddir; }
        assert(ids.join(',') === 'aaa,zzz', 'tied snapshots listed as ' + ids.join(',') + ' (directory order decided)');
    });

    // ---------------------------------------------------------------- R16-8/9/10

    await check('R16-8: `vant repos --mount` is reachable', () => {
        const cwd = fresh('repos-verbs');
        const reg = runBin('repos.js', ['--register', 'demo', 'https://example.invalid/demo.git'], cwd);
        assert(reg.status === 0, 'register failed rc=' + reg.status + ': ' + String(reg.stderr).slice(-160));
        const mount = runBin('repos.js', ['--mount', 'demo'], cwd);
        assert(mount.status === 0, 'mount exited ' + mount.status + ': ' + String(mount.stdout).slice(-160));
        assert(/\u2713 Mounted: demo/.test(mount.stdout), 'no mount confirmation: ' + String(mount.stdout).slice(-160));
    });

    await check('R16-9: mounting an unregistered repo fails loudly', () => {
        const cwd = fresh('repos-unregistered');
        const r = runBin('repos.js', ['--mount', 'ghost'], cwd);
        assert(r.status === 1, 'exit was ' + r.status + ' (expected 1)');
        assert(/Not registered/.test(r.stderr), 'no refusal message: ' + String(r.stderr).slice(-160));
        assert(!/\u2713 Mounted/.test(r.stdout), 'printed a success for a refused mount');
    });

    await check('R16-10: mounting twice does not duplicate the row', () => {
        const cwd = fresh('repos-dedupe');
        runBin('repos.js', ['--register', 'demo', 'https://example.invalid/demo.git'], cwd);
        runBin('repos.js', ['--mount', 'demo'], cwd);
        runBin('repos.js', ['--mount', 'demo'], cwd);
        const cfgPath = walk(cwd).find(f => f.endsWith(path.join('repos', 'config.json')));
        assert(cfgPath, 'no repos config was written under the scratch cwd');
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert((cfg.mounted || []).filter(n => n === 'demo').length === 1, 'mounted has duplicates: ' + JSON.stringify(cfg.mounted));
    });

    // ---------------------------------------------------------------- R16-11/12

    await check('R16-11: `vant hybrid-sync --public` answers a verdict', () => {
        const cwd = fresh('hybrid-public');
        const r = runBin('hybrid-sync.js', ['--public'], cwd);
        assert(r.status === 1, 'exit was ' + r.status + ' (expected 1 — nothing public is configured)');
        assert(/no public repos configured/.test(r.stderr), 'no verdict on stderr: ' + String(r.stderr).slice(-200));
        assert(!/Usage: vant hybrid/.test(r.stdout), 'still printed usage instead of running the verb');
    });

    await check('R16-12: --set persists and the banner reads it back', () => {
        const cwd = fresh('hybrid-set');
        const set = runBin('hybrid-sync.js', ['--set', 'demo', 'public'], cwd);
        assert(set.status === 0, 'set exited ' + set.status + ': ' + String(set.stderr).slice(-200));
        const banner = runBin('hybrid-sync.js', [], cwd);
        assert(banner.status === 0, 'banner exited ' + banner.status);
        assert(/Public Repos: demo/.test(banner.stdout), 'banner ignored the stored classification: ' + String(banner.stdout).slice(-240));
        assert(/Default Privacy: private/.test(banner.stdout), 'banner still reports a default no config carries: ' + String(banner.stdout).slice(-240));
    });

    console.log('\n=== audit round 16: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit round 16 crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
