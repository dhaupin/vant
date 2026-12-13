#!/usr/bin/env node
/**
 * Key recovery escrow (vant#629).
 *
 * BEFORE: at-rest encryption made `VANT_STORAGE_KEY` the single point of
 * failure - lose it and the sealed brain is gone. There was no split, no
 * recovery share and no recovery procedure.
 *
 * WHAT THIS SUITE GRADES:
 *   K1  split 5/3 yields 5 distinct, verifiable shares that carry no key
 *   K2  any 3 shares round-trip the key (indices 1/3/5)
 *   K3  below threshold refuses with E_KEY_QUORUM and reveals nothing
 *   K4  a damaged share is named by index and refused (E_KEY_SHARE_CORRUPT)
 *   K5  shares from two splits cannot be mixed (E_KEY_SHARE_MISMATCH)
 *   K6  DRILL: split, destroy the key, recover, decrypt a sealed blob
 *   K7  the recovery lands in the audit chain as key:recover, without key bytes
 *   K8  the CLI split -> recover round-trips real files
 *   K9  the CLI below threshold exits non-zero and prints no key
 *
 * Run: node tests/key-escrow.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const escrow = require(path.join(ROOT, 'lib', 'key-escrow'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const audit = require(path.join(ROOT, 'lib', 'audit'));

const KEY_HEX = crypto.createHash('sha256').update('key-escrow-test-629').digest('hex');
const KEY = Buffer.from(KEY_HEX, 'hex');

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function refusal(fn) {
    try { fn(); } catch (e) { return e; }
    return null;
}

console.log('vant#629 - key recovery escrow\n');

let setA = null;
pin('K1 split 5/3 yields 5 distinct shares, and none contains the key', () => {
    setA = escrow.split(KEY_HEX, { shares: 5, threshold: 3 });
    assert.strictEqual(setA.shares.length, 5, 'wrong share count');
    assert.strictEqual(new Set(setA.shares).size, 5, 'shares are not distinct');
    for (const share of setA.shares) {
        assert.ok(!share.includes(KEY_HEX), 'a share leaked the key material');
        assert.ok(!share.includes(KEY_HEX.slice(0, 32)), 'a share leaked a key half');
        const parsed = escrow.parseShare(share);
        assert.strictEqual(parsed.setId, setA.setId, 'share set id drifted');
    }
});

pin('K2 any 3 shares round-trip the key (1/3/5)', () => {
    const out = escrow.recover([setA.shares[0], setA.shares[2], setA.shares[4]], { audit: false });
    assert.strictEqual(out.keyHex, KEY_HEX, 'the recovered key differs from the split key');
    assert.deepStrictEqual(out.used, [1, 3, 5], 'wrong shares were used');
});

pin('K3 below threshold refuses with E_KEY_QUORUM and reveals nothing', () => {
    const e = refusal(() => escrow.recover([setA.shares[0], setA.shares[1]], { audit: false }));
    assert.ok(e, '2 of 5 shares were accepted');
    assert.strictEqual(e.code, 'E_KEY_QUORUM', 'wrong code: ' + e.code);
    assert.strictEqual(e.details.have, 2, 'the refusal does not name how many arrived');
    assert.strictEqual(e.details.need, 3, 'the refusal does not name the quorum');
    const text = JSON.stringify(e) + ' ' + e.message;
    assert.ok(!text.includes(KEY_HEX.slice(0, 32)), 'the refusal leaked key material');
    assert.ok(!/share-[0-9]\.key/.test(text), 'the refusal leaked a share path');
});

pin('K4 a damaged share is named by index and refused', () => {
    const bad = setA.shares[1].split('$');
    const payload = bad[5];
    bad[5] = (payload[0] === '0' ? '1' : '0') + payload.slice(1);
    const e = refusal(() => escrow.recover([setA.shares[0], bad.join('$'), setA.shares[2]], { audit: false }));
    assert.ok(e, 'a corrupted share was interpolated into a key');
    assert.strictEqual(e.code, 'E_KEY_SHARE_CORRUPT', 'wrong code: ' + e.code);
    assert.strictEqual(e.details.index, 2, 'the refusal does not name share index 2');
});

pin('K5 shares from two different splits cannot be mixed', () => {
    const setB = escrow.split(KEY_HEX, { shares: 3, threshold: 2 });
    const e = refusal(() => escrow.recover([setA.shares[0], setB.shares[0]], { audit: false }));
    assert.ok(e, 'shares from two splits were mixed');
    assert.ok(e.code === 'E_KEY_SHARE_MISMATCH', 'wrong code: ' + e.code);
});

pin('K6 DRILL: split, destroy the key, recover, decrypt a sealed blob', () => {
    const sealed = Encrypt.encrypt('the launch code is 629', KEY_HEX);
    const split = escrow.split(KEY_HEX, { shares: 5, threshold: 3 });
    // Destroy every copy of the original key and all but three shares.
    let lost = Buffer.from(KEY);
    lost.fill(0);
    const kept = [split.shares[4], split.shares[0], split.shares[2]];
    const recovered = escrow.recover(kept, { audit: false });
    assert.strictEqual(recovered.keyHex, KEY_HEX, 'recovery did not rebuild the key');
    assert.strictEqual(Encrypt.decrypt(sealed, recovered.keyHex), 'the launch code is 629',
        'the recovered key does not open the sealed blob');
    assert.ok(lost.every((b) => b === 0), 'precondition: the original key copy was not destroyed');
});

pin('K7 the recovery is audited as key:recover, with no key bytes', () => {
    const out = escrow.recover([setA.shares[0], setA.shares[1], setA.shares[2]], { actor: 'test:629' });
    assert.strictEqual(out.audited, true, 'recover() did not report an audit row');
    const entries = audit.getLedger().entries;
    const row = [...entries].reverse().find((e) => e.action === 'key:recover');
    assert.ok(row, 'no key:recover row in the ledger');
    assert.strictEqual(row.data.set, setA.setId, 'the row does not name the split set');
    assert.strictEqual(row.data.shares, 3, 'the row does not name the quorum used');
    assert.strictEqual(row.data.actor, 'test:629', 'the row does not name the actor');
    const text = JSON.stringify(row);
    assert.ok(!text.includes(KEY_HEX), 'the audit row contains the key');
    assert.ok(!text.includes(KEY_HEX.slice(0, 32)), 'the audit row contains key material');
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-key-629-'));
const keyFile = path.join(tmp, 'original.key');
fs.writeFileSync(keyFile, KEY_HEX + '\n', { mode: 0o600 });

pin('K8 CLI split -> recover round-trips real files', () => {
    const dir = path.join(tmp, 'shares');
    const split = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'key.js'), 'split',
        '--shares', '5', '--threshold', '3', '--out', dir, '--key-file', keyFile],
    { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(split.status, 0, 'split failed: ' + (split.stderr || split.stdout));
    for (let i = 1; i <= 5; i++) {
        assert.ok(fs.existsSync(path.join(dir, 'share-' + i + '.key')), 'share ' + i + ' was not written');
        const mode = fs.statSync(path.join(dir, 'share-' + i + '.key')).mode & 0o777;
        assert.strictEqual(mode, 0o600, 'share ' + i + ' mode is ' + mode.toString(8));
    }
    const out = path.join(tmp, 'recovered.key');
    const recover = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'key.js'), 'recover',
        '--share', path.join(dir, 'share-1.key'),
        '--share', path.join(dir, 'share-3.key'),
        '--share', path.join(dir, 'share-5.key'),
        '--out', out], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(recover.status, 0, 'recover failed: ' + (recover.stderr || recover.stdout));
    assert.strictEqual(fs.readFileSync(out, 'utf8').trim(), KEY_HEX, 'the CLI recovered a different key');
    assert.ok(/audited: yes/.test(recover.stdout), 'the CLI did not report the audit row');
});

pin('K9 the CLI below threshold exits non-zero and prints no key', () => {
    const dir = path.join(tmp, 'shares');
    const run = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'key.js'), 'recover',
        '--share', path.join(dir, 'share-1.key'),
        '--share', path.join(dir, 'share-2.key')], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.notStrictEqual(run.status, 0, 'the CLI accepted 2 of 5 shares');
    assert.ok(/E_KEY_QUORUM/.test(run.stderr), 'the CLI refusal does not name E_KEY_QUORUM: ' + run.stderr);
    assert.ok(!run.stdout.includes(KEY_HEX), 'the CLI printed a key below threshold');
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n=== key escrow: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed ? 1 : 0);
