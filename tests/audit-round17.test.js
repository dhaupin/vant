#!/usr/bin/env node
/**
 * Audit round 17 pins — the codec, the permissions and the journal's exits.
 *
 * Every pin fails against the pre-fix tree. Run from the repo root with
 * VANT_BRAIN unset:  node tests/audit-round17.test.js
 *
 *   R17-1  an encrypted primary replicated PLAINTEXT into its mirrors
 *   R17-2  writeJson landed plaintext; readJson could not see write()'s output
 *   R17-3  rewriting a 0600 secret file without opts.mode made it 0644
 *   R17-4  a failed atomicWrite rename stranded a full payload copy
 *   R17-5  a failed delete() left an intent that could never resolve
 *   R17-6  an unappliable intent was retried on every open, forever
 *   R17-7  snapshots captured a NESTED .wal (root-only exclusion)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round17');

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
function mode(p) { return (fs.statSync(p).mode & 0o777).toString(8); }

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 17 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const Storage = require('../lib/storage');
    const shared = require('../lib/storage/shared');
    const { Wal } = require('../lib/wal');

    const SECRET = 'ROUND17-PLAINTEXT-0b7c1e-LEAK';

    // ---------------------------------------------------------------- R17-1

    await check('R17-1: an encrypted primary keeps its mirror encrypted too', () => {
        const base = fresh('mirror-codec-primary');
        const mirror = fresh('mirror-codec-target');
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'mk', mirror });
        store.write('m.txt', SECRET);
        const primaryRaw = fs.readFileSync(path.join(base, 'm.txt'), 'utf8');
        const mirrorRaw = fs.readFileSync(path.join(mirror, 'm.txt'), 'utf8');
        assert(!primaryRaw.includes(SECRET), 'the primary itself is plaintext');
        assert(!mirrorRaw.includes(SECRET), 'the MIRROR holds the plaintext payload');
        const status = store.getReplicationStatus();
        assert(status.stats.writes === 1 && status.stats.errors === 0, 'replication did not report the write: ' + JSON.stringify(status.stats));
        const verify = store.verifyMirror(mirror);
        assert(verify.missing.length === 0 && verify.differing.length === 0, 'verifyMirror disagrees with a correct mirror: ' + JSON.stringify(verify));
    });

    // ---------------------------------------------------------------- R17-2

    await check('R17-2: readJson/writeJson ride the store codec', () => {
        const base = fresh('json-codec');
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'jk' });
        store.write('a.json', JSON.stringify({ written: 'by-write' }));
        const viaReadJson = store.readJson('a.json');
        assert(viaReadJson && viaReadJson.written === 'by-write', 'readJson could not read what write() wrote: ' + JSON.stringify(viaReadJson));
        store.writeJson('b.json', { written: 'by-writeJson' });
        const raw = fs.readFileSync(path.join(base, 'b.json'), 'utf8');
        assert(!raw.includes('by-writeJson'), 'writeJson landed PLAINTEXT on an encrypted store');
        assert(store.readJson('b.json').written === 'by-writeJson', 'writeJson output does not read back');
        assert(store.read('b.json').includes('by-writeJson'), 'read() cannot see writeJson output');
    });

    // ---------------------------------------------------------------- R17-3

    await check('R17-3: an ordinary write keeps a 0600 file at 0600', () => {
        const base = fresh('mode-keep');
        const store = new Storage.FileStorage({ basePath: base });
        store.write('secret.json', '{"token":"t"}', { mode: 0o600 });
        assert(mode(path.join(base, 'secret.json')) === '600', 'precondition: the pinned write is not 0600');
        store.write('secret.json', '{"token":"t2"}');
        assert(mode(path.join(base, 'secret.json')) === '600', 'a plain rewrite downgraded the file to ' + mode(path.join(base, 'secret.json')));
    });

    // ---------------------------------------------------------------- R17-4

    await check('R17-4: a failed atomicWrite rename leaves no payload copy behind', () => {
        const base = fresh('rename-temp');
        const target = path.join(base, 'state.json');
        fs.mkdirSync(target, { recursive: true }); // a directory: rename must fail
        let threw = false;
        try { shared.atomicWrite(target, '{"secret":true}'); } catch (e) { threw = true; }
        assert(threw, 'atomicWrite claimed success over a directory target');
        const leftovers = fs.readdirSync(base).filter(n => n !== 'state.json' && /[0-9a-f]{8}-[0-9a-f]{4}/.test(n));
        assert(leftovers.length === 0, 'a full payload copy was stranded: ' + leftovers.join(', '));
        for (const n of leftovers) {
            const body = fs.readFileSync(path.join(base, n), 'utf8');
            assert(!body.includes('secret'), 'stranded temp #' + n + ' holds the payload');
        }
    });

    // ---------------------------------------------------------------- R17-5

    await check('R17-5: a failed delete() aborts its journal intent', () => {
        const base = fresh('delete-abort');
        const store = new Storage.FileStorage({ basePath: base, wal: true });
        const dir = path.join(base, 'dir');
        fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'inner', 'x.txt'), 'x');
        let threw = false;
        try { store.delete('dir'); } catch (e) { threw = true; }
        assert(threw, 'deleting a non-empty directory reported success');
        const status = Storage.getWalStatus(base);
        assert(status.exists, 'no journal was written at all');
        assert(status.pendingIntents === 0, 'the failed delete left ' + status.pendingIntents + ' unresolvable intent(s) pending');
    });

    // ---------------------------------------------------------------- R17-6

    await check('R17-6: an unappliable intent is resolved, not retried forever', () => {
        const base = fresh('replay-tombstone');
        const wal = new Wal(base, { enabled: true });
        const big = 'x'.repeat(70 * 1024); // spills to a blob
        const seq = wal.intent('write', 'gone.txt', big);
        assert(seq, 'the intent was not journaled');
        const blobs = path.join(base, '.wal', 'blobs');
        const names = fs.readdirSync(blobs);
        assert(names.length === 1, 'expected one spill blob, got ' + names.length);
        fs.unlinkSync(path.join(blobs, names[0])); // the payload is now unrecoverable
        const reopened = new Storage.FileStorage({ basePath: base, wal: true });
        const replay = reopened.walReplay();
        assert(replay && replay.dropped >= 1, 'replay did not record the drop: ' + JSON.stringify(replay));
        const status = Storage.getWalStatus(base);
        assert(status.pendingIntents === 0, 'the unappliable intent is still pending (' + status.pendingIntents + ') — every open will retry it and compaction stays blocked');
    });

    // ---------------------------------------------------------------- R17-7

    await check('R17-7: a snapshot excludes a nested .wal', () => {
        const base = fresh('nested-wal');
        const store = new Storage.FileStorage({ basePath: base });
        store.write('keep.txt', 'keep');
        fs.mkdirSync(path.join(base, 'x', '.wal'), { recursive: true });
        fs.writeFileSync(path.join(base, 'x', '.wal', 'wal.log'), '{"seq":1}\n');
        const snap = store.snapshot('nested');
        const manifest = JSON.parse(fs.readFileSync(path.join(base, '.snapshots', snap.id, 'manifest.json'), 'utf8'));
        const paths = manifest.files.map(f => f.path.replace(/\\/g, '/'));
        assert(paths.includes('keep.txt'), 'the payload file was not captured: ' + JSON.stringify(paths));
        assert(!paths.some(p => p.split('/').includes('.wal')), 'the snapshot captured a nested journal: ' + JSON.stringify(paths));
    });

    console.log('\n=== audit round 17: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit round 17 crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
