#!/usr/bin/env node
/**
 * Audit round 19 pins — cleaning what round 16 could only stop adding.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round19.test.js
 *
 *   R19-1  a pre-seal PLAINTEXT intent stayed plaintext in wal.log after the
 *          encrypted store opened (sealing only covered new writes)
 *   R19-2  a surviving pre-seal spill BLOB stayed plaintext
 *   R19-3  an already-sealed journal is left exactly as it was (CONTROL)
 *   R19-4  FileStorage.list() had no way to ask for store-relative keys,
 *          the shape RemoteStorage.list() answers
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round19');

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
function walBytes(base) {
    return walk(path.join(base, '.wal')).map(f => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } }).join('\n');
}

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 19 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const Storage = require('../lib/storage');
    const { Wal } = require('../lib/wal');
    const hash = require('../lib/hash');

    const SECRET = 'ROUND19-LEGACY-PLAINTEXT-51adc3';

    // ---------------------------------------------------------------- R19-1

    await check('R19-1: opening an encrypted store scrubs a legacy plaintext intent', () => {
        const base = fresh('scrub-inline');
        // A PRE-ROUND-16 journal: the store had no seal hook, so intent()
        // wrote the payload in the clear.
        const legacy = new Wal(base, { enabled: true });
        legacy.intent('write', 'legacy.txt', SECRET);
        assert(fs.readFileSync(legacy.logPath, 'utf8').includes(SECRET), 'precondition: the legacy journal is not plaintext');
        // Opening the encrypted store replays (recovering the write) and then
        // scrubs the journal it just read.
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'r19', wal: true });
        const bytes = walBytes(base);
        assert(!bytes.includes(SECRET), 'the legacy plaintext survived the open: .wal still holds the payload');
        assert(store.read('legacy.txt') === SECRET, 'the scrub lost the intent it was supposed to preserve');
    });

    // ---------------------------------------------------------------- R19-2

    await check('R19-2: a surviving pre-seal spill blob is sealed, not left in the clear', () => {
        const base = fresh('scrub-blob');
        const walDir = path.join(base, '.wal');
        const blobDir = path.join(walDir, 'blobs');
        fs.mkdirSync(blobDir, { recursive: true });
        const plain = SECRET + 'y'.repeat(70 * 1024); // > MAX_INLINE: spilled
        const digest = hash.sha256(plain);
        fs.writeFileSync(path.join(blobDir, digest), plain);
        // An ACKED record whose blob outlived its ack (a crash between the DONE
        // append and the unlink). Replay must not resurrect the file, and the
        // blob must not stay readable as plaintext.
        fs.writeFileSync(path.join(walDir, 'wal.log'),
            JSON.stringify({ seq: 1, op: 'write', file: 'big.txt', ts: Date.now(), blob: digest, done: true }) + '\n');
        const store = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'r19' });
        const bytes = walBytes(base);
        assert(!bytes.includes(SECRET), 'the pre-seal spill blob is still plaintext in .wal/blobs');
        assert(store.read('big.txt') === null, 'replay resurrected a file the DONE record had already acked');
    });

    // ---------------------------------------------------------------- R19-3

    await check('R19-3 (CONTROL): an already-sealed journal is left untouched', () => {
        const base = fresh('scrub-noop');
        const first = new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'r19', wal: true });
        first.write('a.txt', SECRET);
        const before = fs.readFileSync(first._wal.logPath, 'utf8');
        assert(before.includes('"sealed":true'), 'precondition: round 16 did not seal the intent');
        // eslint-disable-next-line no-new
        new Storage.FileStorage({ basePath: base, encrypt: true, encryptKey: 'r19', wal: true });
        const after = fs.readFileSync(first._wal.logPath, 'utf8');
        assert(after === before, 'the scrub rewrote a journal that was already sealed');
    });

    // ---------------------------------------------------------------- R19-4

    await check('R19-4: FileStorage.list can answer store-relative keys', () => {
        const base = fresh('list-shape');
        const store = new Storage.FileStorage({ basePath: base });
        store.write(path.join('sub', 'a.txt'), 'x');
        const abs = store.list(path.join('sub', '*'));
        assert(abs.length === 1 && path.isAbsolute(abs[0]), 'default shape changed (not absolute): ' + JSON.stringify(abs));
        const rel = store.list(path.join('sub', '*'), { absolute: false });
        assert(rel.length === 1 && rel[0] === 'sub/a.txt', 'relative shape is ' + JSON.stringify(rel) + ' (expected ["sub/a.txt"])');
    });

    console.log('\n=== audit round 19: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit round 19 crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
