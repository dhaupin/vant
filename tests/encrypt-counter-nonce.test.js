#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-699-counter-nonce');

/**
 * A deterministic GCM counter nonce needs a durable, single-writer sequence
 * first (vant#699).
 *
 * #596 shipped the nonce BUDGET: a pinned-salt key counts its messages in a Map
 * and refuses at 2^20. That Map dies with the process, so a counter nonce built
 * on it would restart at zero on every boot - the collision the counter exists
 * to prevent, made deterministic. This suite pins the four acceptance boxes of
 * #699 plus the two refusals that make them honest:
 *
 *   A. a durable sequence survives a process restart and never re-issues a
 *      number for the same keyId;
 *   B. a restored/cloned brain with a lower counter REFUSES (no replay);
 *   C. v1 (random-nonce) ciphertexts still decrypt, and carry no sequence;
 *   D. two concurrent writers cannot mint the same nonce;
 *   E. a counter nonce is allowed only on the two ordered lanes (traveler,
 *      audit) and only with a pinned salt;
 *   F. a sequence already opened is a replay and refuses;
 *   G. a record with no order is refused, and a forged ciphertext never moves
 *      the high-water mark;
 *   H. a rewritten sequence text refuses (digits only, safe integer) and leaves
 *      the mark alone;
 *   I. a present but corrupt ledger refuses while a missing one is fresh;
 *   J. the ledger refuses at the safe-integer ceiling instead of minting an
 *      imprecise number.
 *
 * Self-reporting suite: exit 1 on fail.
 */

const { spawnSync, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const ledger = require(path.join(ROOT, 'lib', 'nonce-ledger'));

const results = { passed: 0, failed: 0 };
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name);
        console.log('  ✗ ' + name + ': ' + (e && e.message));
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

function codeOf(e) {
    return e && (e.code || (e.details && e.details.code));
}

const KEY = 'a'.repeat(64);
const SALT = '00112233445566778899aabbccddeeff'; // 16 bytes, pinned
const SALT_B = 'ffeeddccbbaa99887766554433221100';
const SALT_BUF = Buffer.from(SALT, 'hex');

function recordSeq(record) {
    const field0 = String(record.split(':')[0]);
    const m = /(?:^|\$)nonce-ctr-(\d+)$/.exec(field0);
    return m ? Number(m[1]) : 0;
}

/** Allocate `n` sequences in a CHILD process (a real second writer). */
function childAllocate(n, saltHex) {
    const src = `
        const E = require('./lib/encrypt');
        (async () => {
            const out = [];
            for (let i = 0; i < ${n}; i++) {
                const rec = await E.sealLane('audit', 'row-' + i,
                    ${JSON.stringify(KEY)}, { salt: ${JSON.stringify(saltHex)} });
                out.push(Number(/(?:^|\\$)nonce-ctr-(\\d+)$/.exec(rec.split(':')[0])[1]));
            }
            process.stdout.write(JSON.stringify(out));
        })().catch((e) => { process.stderr.write('CHILD: ' + e.message); process.exit(3); });
    `;
    const r = spawnSync(process.execPath, ['-e', src], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) throw new Error('child failed: ' + (r.stderr || r.stdout || r.status));
    return JSON.parse(r.stdout.trim());
}

/** Same, but async so several children run at once. */
function childAllocateAsync(n, saltHex) {
    const src = `
        const E = require('./lib/encrypt');
        (async () => {
            const out = [];
            for (let i = 0; i < ${n}; i++) {
                const rec = await E.sealLane('audit', 'row-' + i,
                    ${JSON.stringify(KEY)}, { salt: ${JSON.stringify(saltHex)} });
                out.push(Number(/(?:^|\\$)nonce-ctr-(\\d+)$/.exec(rec.split(':')[0])[1]));
            }
            process.stdout.write(JSON.stringify(out));
        })().catch((e) => { process.stderr.write('CHILD: ' + e.message); process.exit(3); });
    `;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', src], { cwd: ROOT });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => {
            if (code !== 0) return reject(new Error('child failed: ' + (err || out)));
            try { resolve(JSON.parse(out.trim())); } catch (e) { reject(e); }
        });
    });
}

(async () => {
    console.log('\n=== durable counter nonce (vant#699) ===');

    await test('A1 a sealed record names its sequence and still decrypts (4 fields)', async () => {
        const rec = await Encrypt.sealLane('audit', 'row-1', KEY, { salt: SALT });
        assert(rec.split(':').length === 4, 'record shape stays salt:iv:tag:ct');
        const seq = recordSeq(rec);
        assert(seq > 0, 'record carries no nonce-ctr sequence: ' + rec.split(':')[0].slice(0, 80));
        assert(Encrypt.decrypt(rec, KEY) === 'row-1', 'the record does not decrypt');
        return true;
    });

    await test('A2 the sequence survives a process restart and never repeats', async () => {
        const before = ledger.peek(require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT).slice(0, 32));
        const child = childAllocate(3, SALT);
        assert(child.length === 3, 'child minted ' + child.length + ' sequences');
        const after = ledger.peek(require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT).slice(0, 32));
        assert(after.issued === before.issued + 3, 'durable issued went ' + before.issued + ' -> ' + after.issued + ', expected +3');
        const parent = recordSeq(await Encrypt.sealLane('audit', 'row-parent', KEY, { salt: SALT }));
        const all = child.concat([parent]);
        assert(new Set(all).size === all.length, 'a number was re-issued after restart: ' + all.join(','));
        assert(parent > Math.max(...child), 'the parent resumed behind the child: ' + parent + ' vs ' + child.join(','));
        return true;
    });

    await test('B a restored or cloned ledger REFUSES instead of replaying', async () => {
        const keyId = require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT).slice(0, 32);
        let refused = null;
        try {
            await ledger.allocate(keyId, { floor: 100000 });
        } catch (e) {
            refused = e;
        }
        assert(refused, 'a floor above the ledger high-water did not refuse');
        assert(codeOf(refused) === 'ENCRYPT_NONCE_ROLLBACK', 'wrong code: ' + codeOf(refused) + ' (' + refused.message + ')');
        return true;
    });

    await test('B2 the SEAL path refuses on the same floor (the rollback reaches the caller whole)', async () => {
        let refused = null;
        try {
            await Encrypt.sealLane('traveler', 'packet', KEY, { salt: SALT, floor: 100000 });
        } catch (e) {
            refused = e;
        }
        assert(refused, 'sealLane did not refuse a rolled-back ledger');
        assert(codeOf(refused) === 'ENCRYPT_NONCE_ROLLBACK', 'wrong code: ' + codeOf(refused));
        return true;
    });

    await test('C v1 (random nonce) records still decrypt and carry no sequence', async () => {
        const v1 = Encrypt.encrypt('legacy payload', KEY);
        assert(recordSeq(v1) === 0, 'a random-nonce record named a sequence');
        assert(Encrypt.decrypt(v1, KEY) === 'legacy payload', 'a v1 record no longer decrypts');
        // A pinned-salt but unpinned-sequence record is still a v1 record.
        const pinned = Encrypt.encrypt('pinned salt, random nonce', KEY, { salt: SALT_BUF });
        assert(recordSeq(pinned) === 0, 'the plain encrypt path named a sequence');
        assert(Encrypt.decrypt(pinned, KEY) === 'pinned salt, random nonce', 'a pinned-salt v1 record no longer decrypts');
        return true;
    });

    await test('D two concurrent writers cannot mint the same nonce', async () => {
        const [a, b] = await Promise.all([childAllocateAsync(8, SALT_B), childAllocateAsync(8, SALT_B)]);
        const all = a.concat(b);
        assert(all.length === 16, 'two writers minted ' + all.length + ' sequences');
        assert(new Set(all).size === 16, 'collision between two writers: ' + all.sort((x, y) => x - y).join(','));
        return true;
    });

    await test('E a counter nonce is refused on every lane with no order', async () => {
        let refused = null;
        try { await Encrypt.sealLane('msg', 'hello', KEY, { salt: SALT }); } catch (e) { refused = e; }
        assert(refused && codeOf(refused) === 'ENCRYPT_NONCE_LANE', 'the msg lane was allowed a counter nonce');
        refused = null;
        try { await Encrypt.sealLane('audit', 'hello', KEY, {}); } catch (e) { refused = e; }
        assert(refused && codeOf(refused) === 'ENCRYPT_NONCE_LANE', 'an unpinned salt was allowed a counter nonce');
        assert(Encrypt.orderedLanes().join(',') === 'traveler,audit', 'the ordered lane list moved: ' + Encrypt.orderedLanes());
        const rec = await Encrypt.sealLane('traveler', 'packet', KEY, { salt: SALT });
        assert(recordSeq(rec) > 0, 'the traveler lane did not get a sequence');
        return true;
    });

    await test('F a sequence already opened is a replay and refuses', async () => {
        const rec = await Encrypt.sealLane('audit', 'once', KEY, { salt: SALT });
        const first = await Encrypt.openLane('audit', rec, KEY);
        assert(first.plaintext === 'once', 'the first open did not return the plaintext');
        let refused = null;
        try { await Encrypt.openLane('audit', rec, KEY); } catch (e) { refused = e; }
        assert(refused && codeOf(refused) === 'ENCRYPT_NONCE_REPLAY', 'a replayed record was accepted (' + codeOf(refused) + ')');
        return true;
    });

    await test('G openLane refuses a record with no order, and a forged one never moves the high-water', async () => {
        const v1 = Encrypt.encrypt('no order', KEY);
        let refused = null;
        try { await Encrypt.openLane('audit', v1, KEY); } catch (e) { refused = e; }
        assert(refused && codeOf(refused) === 'ENCRYPT_NONCE_LANE', 'openLane accepted a record with no sequence');
        assert(Encrypt.decrypt(v1, KEY) === 'no order', 'the v1 record stopped decrypting');

        // A tampered record: flip the ciphertext, keep the sequence. The AEAD
        // tag must fail BEFORE the ledger is touched, so the high-water stays.
        const good = await Encrypt.sealLane('audit', 'genuine', KEY, { salt: SALT });
        const parts = good.split(':');
        parts[3] = parts[3].replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
        const keyId = require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT).slice(0, 32);
        const before = ledger.peek(keyId).opened;
        let tampered = null;
        try { await Encrypt.openLane('audit', parts.join(':'), KEY); } catch (e) { tampered = e; }
        assert(tampered, 'a tampered record was accepted');
        assert(ledger.peek(keyId).opened === before,
            'a forged record moved the high-water (' + before + ' -> ' + ledger.peek(keyId).opened + ')');
        return true;
    });

    // (vant#699 hardening) The sequence text is not covered by the AEAD tag, so
    // a rewritten header must at least be a number this build could have
    // written: digits only, safe integer. A 20-digit value used to parse, move
    // `observe()` to 1e21, and make the writer unable to mint above its own
    // high-water (Math.max loses precision). Refuse it, and leave the mark.
    await test('H a rewritten sequence refuses and never moves the high-water', async () => {
        const keyId = require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT_B).slice(0, 32);
        const good = await Encrypt.sealLane('audit', 'header-tamper', KEY, { salt: SALT_B });
        const parts = good.split(':');
        assert(/nonce-ctr-\d+$/.test(parts[0]), 'the record has no sequence to rewrite: ' + parts[0].slice(0, 80));
        const before = ledger.peek(keyId).opened;
        const huge = parts[0].replace(/nonce-ctr-\d+$/, 'nonce-ctr-99999999999999999999') + ':' + parts.slice(1).join(':');
        let refused = null;
        try { await Encrypt.openLane('audit', huge, KEY); } catch (e) { refused = e; }
        assert(refused, 'a rewritten 20-digit sequence was accepted');
        assert(['ENCRYPT_NONCE_LANE', 'E_DECRYPT_FORMAT'].includes(codeOf(refused)), 'unexpected code: ' + codeOf(refused));
        assert(ledger.peek(keyId).opened === before, 'a refused rewrite moved the high-water');
        // decrypt() alone refuses the same header typed, never a raw crash.
        let dec = null;
        try { Encrypt.decrypt(huge, KEY); } catch (e) { dec = e; }
        assert(dec && codeOf(dec) === 'E_DECRYPT_FORMAT', 'decrypt did not refuse the rewritten header typed: ' + codeOf(dec));
        // Control: a genuine record on the same key still opens.
        const good2 = await Encrypt.sealLane('audit', 'still-open', KEY, { salt: SALT_B });
        const opened = await Encrypt.openLane('audit', good2, KEY);
        assert(opened.plaintext === 'still-open', 'the lane stopped opening after a refused rewrite');
        return true;
    });

    // (vant#699 hardening) A missing ledger is fresh; a present but damaged one
    // is NOT empty. Returning a fresh record for it silently dropped every
    // high-water mark and restarted the counter at 1.
    await test('I a present but corrupt ledger REFUSES; a missing one is fresh', async () => {
        const keyId = require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT).slice(0, 32);
        ledger._reset();
        assert(ledger.peek(keyId).issued === 0, 'a missing ledger is not fresh');
        const { store, file } = require(path.join(ROOT, 'lib', 'state-store')).getStore(ledger.STATE_FILE);
        store.write(file, '{"schema":1,"keys":');
        let refused = null;
        try { ledger.peek(keyId); } catch (e) { refused = e; }
        assert(refused, 'a corrupt ledger was read as empty');
        assert(codeOf(refused) === 'ENCRYPT_NONCE_LEDGER_CORRUPT', 'wrong code: ' + codeOf(refused));
        assert(String(refused.message).includes(String(file)), 'the refusal does not name the ledger file: ' + refused.message);
        // allocate must refuse too: never mint over a ledger it cannot read.
        let alloc = null;
        try { await ledger.allocate(keyId); } catch (e) { alloc = e; }
        assert(alloc && codeOf(alloc) === 'ENCRYPT_NONCE_LEDGER_CORRUPT', 'allocate minted over a corrupt ledger (' + codeOf(alloc) + ')');
        ledger._reset();
        assert(ledger.peek(keyId).issued === 0, 'the reset did not restore a fresh ledger');
        return true;
    });

    // (vant#699 hardening) At the safe-integer ceiling `+1` stops being exact:
    // two allocations would return one number, and the writer could never mint
    // above its own mark. Refuse instead of returning an imprecise sequence.
    await test('J the ledger refuses at the safe-integer ceiling instead of returning an imprecise number', async () => {
        const keyId = require(path.join(ROOT, 'lib', 'hash')).sha256(KEY + '\u0000' + SALT_B).slice(0, 32);
        ledger._reset();
        const { store, file } = require(path.join(ROOT, 'lib', 'state-store')).getStore(ledger.STATE_FILE);
        store.write(file, JSON.stringify({
            schema: 1,
            keys: { [keyId]: { issued: Number.MAX_SAFE_INTEGER, opened: 0, at: new Date().toISOString() } }
        }));
        let refused = null;
        try { await ledger.allocate(keyId); } catch (e) { refused = e; }
        assert(refused && codeOf(refused) === 'ENCRYPT_NONCE_EXHAUSTED', 'the ceiling did not refuse: ' + codeOf(refused));
        assert(ledger.peek(keyId).issued === Number.MAX_SAFE_INTEGER, 'the refused allocation moved the row');
        ledger._reset();
        return true;
    });

    console.log('\n=== durable counter nonce: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
    process.exit(results.failed ? 1 : 0);
})();
