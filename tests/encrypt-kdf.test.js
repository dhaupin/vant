#!/usr/bin/env node
/**
 * The message-encryption KDF carries its own parameters (vant#598)
 *
 * THE MEASUREMENT, on the pre-fix tree (HEAD `273e1559`):
 *   - the derivation was `crypto.pbkdf2Sync(key, salt, 100000, 32, 'sha256')`
 *     written twice, inline (encrypt + decrypt), with no name and no floor;
 *   - the ciphertext was `salt:iv:authTag:encrypted` - four fields, field 0 a
 *     bare 32-char salt hex - so the record did NOT name its KDF or its cost;
 *   - 5-run mean on this runner class: PBKDF2-SHA256 100k = 14.7 ms. A GPU
 *     does that passphrase search millions of times a second: it is the
 *     "encrypted in name" case the issue names.
 *
 * THE FIX this suite grades:
 *   - the write KDF is scrypt (N=2^14, r=8, p=1) from `Encrypt.KDF`, a named
 *     constant rather than a literal in two call sites;
 *   - field 0 of every new record is `vant-kdf-v2$scrypt$N$r$p$<salthex>`, so
 *     a record names its KDF and cost and an old policy still opens after a
 *     change;
 *   - a pre-v2 record (bare salt hex, PBKDF2-SHA256 100,000) keeps its read
 *     path - no migration script, no operator action;
 *   - a written parameter set BELOW the floor is refused by `KDF_FLOOR`
 *     (hardcoded in D6/D7 below, never read from the module).
 *
 * DISCRIMINATION, stated honestly. D6/D7/D8 are the floor and the shape pins:
 * they fail against the pre-fix tree because the constants/functions do not
 * exist there (a shape guard, not a behaviour flip). The behavioural pins are
 * D3 (legacy read), D4 (recorded params honoured) and D5 (a malformed header
 * is a typed refusal) - proven by neutering `_deriveScrypt` to the legacy
 * PBKDF2 call, which flips D1/D2/D4 and leaves the controls green.
 *
 * D7 is a TIMING floor. It can only fail on a machine faster than the floor
 * assumes; load makes it pass, never fail. 20 ms is ~1.6x under the measured
 * 32-44 ms scrypt N=2^14 on this runner class, and well above the 14.7 ms the
 * old PBKDF2-100k takes - which is the point of the floor.
 *
 * Run: node tests/encrypt-kdf.test.js
 */

'use strict';

const crypto = require('crypto');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** A pre-v2 record, built the way the old code wrote it. */
function legacyRecord(msg, passphrase, ivLen) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(ivLen || 12);
    const key = crypto.pbkdf2Sync(passphrase, salt, 100000, 32, 'sha256');
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    let ct = c.update(msg, 'utf8', 'hex');
    ct += c.final('hex');
    return salt.toString('hex') + ':' + iv.toString('hex') + ':' + c.getAuthTag().toString('hex') + ':' + ct;
}

/** A v2 record written under an explicit (possibly older/weaker) policy. */
function recordWithParams(msg, passphrase, params) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(passphrase, salt, 32, {
        N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024
    });
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    let ct = c.update(msg, 'utf8', 'hex');
    ct += c.final('hex');
    const header = ['vant-kdf-v2', 'scrypt', params.N, params.r, params.p, salt.toString('hex')].join('$');
    return header + ':' + iv.toString('hex') + ':' + c.getAuthTag().toString('hex') + ':' + ct;
}

console.log('\n=== encrypt kdf (#598) ===\n');

pin('D1 control: a new record round-trips, and a wrong passphrase is refused', () => {
    const rec = Encrypt.encrypt('hello kdf', 'correct horse battery staple');
    assert.strictEqual(Encrypt.decrypt(rec, 'correct horse battery staple'), 'hello kdf');
    assert.throws(() => Encrypt.decrypt(rec, 'wrong passphrase'),
        (e) => e.code === 'E_DECRYPT_FAILED', 'a wrong key did not refuse');
});

pin('D2 the record still has four fields, and field 0 names the KDF and its cost', () => {
    const parts = Encrypt.encrypt('shape', 'pw').split(':');
    assert.strictEqual(parts.length, 4, 'the record is not four fields: ' + parts.length);
    const head = parts[0].split('$');
    assert.strictEqual(head[0], 'vant-kdf-v2', 'field 0 has no version marker: ' + parts[0].slice(0, 30));
    assert.strictEqual(head[1], 'scrypt', 'field 0 does not name the KDF: ' + head[1]);
    assert.deepStrictEqual(head.slice(2, 5).map(Number), [16384, 8, 1], 'the recorded cost is not the write policy');
    assert.strictEqual(head[5].length, 32, 'the salt is not 16 bytes of hex');
    assert.strictEqual(parts[1].length, 24, 'the IV is not the modern 12-byte width');
    assert.strictEqual(parts[2].length, 32, 'the auth tag is not 16 bytes');
});

pin('D3 a pre-v2 record decrypts (both IV widths), so no migration is needed', () => {
    assert.strictEqual(Encrypt.decrypt(legacyRecord('old modern', 'pw'), 'pw'), 'old modern');
    assert.strictEqual(Encrypt.decrypt(legacyRecord('old legacy', 'pw', 16), 'pw'), 'old legacy');
});

pin('D4 a record under an OLDER parameter set decrypts (its own params are honoured)', () => {
    assert.strictEqual(Encrypt.decrypt(recordWithParams('n=8192', 'pw', { N: 8192, r: 8, p: 1 }), 'pw'), 'n=8192');
    assert.strictEqual(Encrypt.decrypt(recordWithParams('n=32768', 'pw', { N: 32768, r: 8, p: 1 }), 'pw'), 'n=32768');
});

pin('D5 a malformed header is a typed format refusal, never a raw crash', () => {
    const base = recordWithParams('bad', 'pw', { N: 16384, r: 8, p: 1 }).split(':');
    const cases = {
        'unknown kdf': ['vant-kdf-v2', 'bcrypt', 16384, 8, 1, 'aa'.repeat(16)].join('$'),
        'N not a power of two': ['vant-kdf-v2', 'scrypt', 10000, 8, 1, 'aa'.repeat(16)].join('$'),
        'missing fields': ['vant-kdf-v2', 'scrypt', 16384, 8].join('$'),
        'unbounded memory': ['vant-kdf-v2', 'scrypt', 1048576, 32, 1, 'aa'.repeat(16)].join('$'),
        'non-hex salt': ['vant-kdf-v2', 'scrypt', 16384, 8, 1, 'zz'.repeat(16)].join('$')
    };
    for (const [label, header] of Object.entries(cases)) {
        const broken = [header, base[1], base[2], base[3]].join(':');
        assert.throws(() => Encrypt.decrypt(broken, 'pw'),
            (e) => e.code === 'E_DECRYPT_FORMAT', label + ' was not a typed format refusal');
    }
});

pin('D6 the write KDF meets the floor, and the floor is a hardcoded number (not the module\u2019s)', () => {
    // Hardcoded on purpose: lowering Encrypt.KDF's constants must fail HERE.
    const FLOOR = { N: 16384, r: 8, p: 1 };
    assert.strictEqual(Encrypt.KDF.name, 'scrypt', 'the write KDF changed name: ' + Encrypt.KDF.name);
    assert.ok(Encrypt.KDF.N >= FLOOR.N, 'scrypt N lowered below ' + FLOOR.N + ': ' + Encrypt.KDF.N);
    assert.ok(Encrypt.KDF.r >= FLOOR.r, 'scrypt r lowered below ' + FLOOR.r + ': ' + Encrypt.KDF.r);
    assert.ok(Encrypt.KDF.p >= FLOOR.p, 'scrypt p lowered below ' + FLOOR.p + ': ' + Encrypt.KDF.p);
    assert.ok(Encrypt.KDF_FLOOR.N >= FLOOR.N && Encrypt.KDF_FLOOR.r >= FLOOR.r && Encrypt.KDF_FLOOR.p >= FLOOR.p,
        'the exported floor is below the hardcoded floor');
});

pin('D7 the derivation costs at least 20 ms (a floor a fast KDF cannot meet)', () => {
    const salt = crypto.randomBytes(16);
    const times = [];
    for (let i = 0; i < 3; i++) {
        const start = process.hrtime.bigint();
        crypto.scryptSync('benchmark passphrase', salt, 32, {
            N: Encrypt.KDF.N, r: Encrypt.KDF.r, p: Encrypt.KDF.p, maxmem: Encrypt.KDF.maxmem
        });
        times.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    const median = times.sort((a, b) => a - b)[1];
    assert.ok(median >= 20, 'the KDF took ' + median.toFixed(1) + ' ms (median of 3) - below the 20 ms floor');
});

pin('D8 the WRITE path uses the KDF header, not a bare salt (one named wire exception)', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'encrypt.js'), 'utf8');
    assert.ok(/let derivedKey = _deriveScrypt\(key, salt, KDF\);/.test(src),
        'encrypt() does not derive with the named policy');
    // (vant#699) field 0 may carry the optional trailing `nonce-ctr-<n>`; what
    // this pin still holds is the branch: the frozen relay wire gets the bare
    // salt, every at-rest record gets the named KDF header.
    assert.ok(/const field0 = wireEnvelope/.test(src) && /_kdfHeader\(salt\)/.test(src),
        'encrypt() does not write the v2 header (or the named wire exception)');
    assert.ok(/const result = field0 \+ ':' \+ iv/.test(src),
        'the record assembly changed shape');
    assert.ok(/return crypto\.pbkdf2Sync\(key, salt, 100000, KEY_LEN, 'sha256'\);/.test(src),
        'the legacy read path is gone (old records would stop opening)');
});

pin('D9 the relay wire keeps the frozen salt-first shape, and still decrypts', () => {
    const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
    const key = 'wire-pin-' + Date.now();
    const wire = Encrypt.encrypt('hop-body', key, { envelope: 'legacy' });
    // The frozen r/2 shape (`web/kit/contracts/relay-contract.js`, and
    // `tests/relay-parity.test.js` keeps the face and the kit identical).
    const re = new RegExp('^[0-9a-f]{32}:[0-9a-f]{24,32}:[0-9a-f]{32}:[0-9a-f]{2,}$');
    assert.ok(re.test(wire), 'the wire record left the frozen r/2 shape: ' + wire.slice(0, 60));
    assert.strictEqual(Encrypt.decrypt(wire, key), 'hop-body', 'the wire record does not open');
    const atRest = Encrypt.encrypt('store-body', key);
    assert.ok(atRest.startsWith('vant-kdf-v2$'), 'the default record stopped naming its KDF');
    assert.ok(!re.test(atRest), 'the at-rest record now claims the wire shape');
    assert.strictEqual(Encrypt.decrypt(atRest, key), 'store-body');
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
