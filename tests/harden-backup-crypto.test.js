#!/usr/bin/env node
/**
 * Backup/crypto hardening pins (T1095-VANT-HN3R9).
 *
 * Defects measured before these fixes:
 *   S1  decodeSvg() treated a string second argument as a FILENAME, so a real
 *       password like "p_secret" was misparsed as "secret" and a stone
 *       encrypted with "p_secret" could not be opened with it. The literal
 *       password is now tried first; the legacy "p_<pw>.svg" filename form is
 *       still accepted when the string looks like a filename.
 *   Z1  zip-store.read() enforced the name law only on write. A re-named
 *       archive with "../e.txt", "/abs.txt", a backslash or a NUL was accepted
 *       by readMap() despite the module header promising it refuses them.
 *   R1  restore-verify referenced CODES.CHUNK_MISSING, which did not exist, so
 *       a missing chunked-manifest entry produced a failure with no code and
 *       checked.manifest stayed true.
 *   E1  entropy-patch.decompress() wrote the restored bytes BEFORE checking the
 *       latent seed, so a tampered patch overwrote the output and then threw.
 *   E2  decompress(inFile) with no .vpatch extension chose the input path as
 *       the output path and overwrote the patch instead of creating a
 *       .decompressed file.
 *   C1  horcrux-census.censusShards(array) checked only the hash, never the
 *       shard shape, so an array shard with a recomputed hash was reported
 *       valid.
 *   D1  horcrux-drill compared only missing/changed files and ignored extra
 *       files, so a stone holding an extra record passed the "exactly" check.
 *   Q1  key-escrow.verify() counted a share from another split in valid/have
 *       even while naming it corrupt.
 *   T1  stone-secrets.scanPayload() crashed on a throwing getter despite its
 *       documented "never crashes" contract; it now skips and counts it as
 *       unreadable so the scan is reported incomplete.
 *
 * Run: node tests/harden-backup-crypto.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const stego = require(path.join(ROOT, 'lib', 'stego'));
const horcruxVerify = require(path.join(ROOT, 'lib', 'horcrux-verify'));
const zip = require(path.join(ROOT, 'lib', 'zip-store'));
const restoreVerify = require(path.join(ROOT, 'lib', 'restore-verify'));
const entropy = require(path.join(ROOT, 'lib', 'entropy-patch'));
const stoneSecrets = require(path.join(ROOT, 'lib', 'stone-secrets'));
const census = require(path.join(ROOT, 'lib', 'horcrux-census'));
const hash = require(path.join(ROOT, 'lib', 'hash'));
const drill = require(path.join(ROOT, 'lib', 'horcrux-drill'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const transform = require(path.join(ROOT, 'lib', 'transform'));
const keyEscrow = require(path.join(ROOT, 'lib', 'key-escrow'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-harden-backup-'));
const results = [];

function throwsCode(fn, code) {
    try {
        fn();
        return { ok: false, reason: 'did not throw' };
    } catch (e) {
        return { ok: e && e.code === code, code: e && e.code, message: e && e.message };
    }
}

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.push({ name, ok: false, error: e });
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

(async () => {
    console.log('\n\ud83d\udd10 BACKUP/CRYPTO HARDENING PINS (T1095-VANT-HN3R9)\n');

    try {
        const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';

        // ---------------------------------------------------------------- stego
        await test('S1 a password starting p_ round-trips decodeSvg literally', () => {
            const sealed = stego.encodeSvg('the p_ password message', SVG, 'p_secret');
            const opened = stego.decodeSvg(sealed, 'p_secret');
            assert.ok(opened && opened.message === 'the p_ password message',
                'a real password beginning p_ was misparsed as a filename: ' + JSON.stringify(opened));
        });

        await test('S2 the legacy p_<pw>.svg filename string still opens a stone', () => {
            const sealed = stego.encodeSvg('legacy filename path', SVG, 'legacy');
            const opened = stego.decodeSvg(sealed, 'p_legacy.svg');
            assert.ok(opened && opened.message === 'legacy filename path', JSON.stringify(opened));
        });

        await test('S3 a wrong p_-prefixed password is still refused', () => {
            const sealed = stego.encodeSvg('secret text', SVG, 'p_right');
            const opened = stego.decodeSvg(sealed, 'p_wrong');
            assert.ok(opened && opened.error, 'a wrong p_ password opened the stone: ' + JSON.stringify(opened));
        });

        await test('S4 horcrux-verify verifies a stone whose password starts p_', () => {
            const payload = {
                brainStorage: {
                    brains: {
                        vant: { type: 'public', files: [{ path: 'identity.md', content: 'hello stone', size: 11, type: 'md' }] }
                    }
                }
            };
            const wrapper = {
                timestamp: Date.now(),
                version: '0.8.6',
                type: 'vant-horcrux',
                contentDigest: horcruxVerify.contentDigest(payload),
                brainCount: horcruxVerify.brainCount(payload),
                payload
            };
            const doc = stego.encodeSvg(JSON.stringify(wrapper), SVG, 'p_stone-secret');
            const file = path.join(tmp, 'stone-p_secret.svg');
            fs.writeFileSync(file, doc);
            const verdict = horcruxVerify.verifyStone(file, { password: 'p_stone-secret' });
            assert.strictEqual(verdict.status, 'verified', JSON.stringify(verdict));
        });

        // ---------------------------------------------------------------- zip-store
        await test('Z1 zip read refuses traversal, absolute, backslash and NUL names', () => {
            const good = zip.write([{ name: 'safe.txt', data: 'payload' }]);
            assert.deepStrictEqual(zip.readMap(good).get('safe.txt').toString('utf8'), 'payload');
            const rename = (name) => Buffer.from(
                Buffer.from(good).toString('latin1').split('safe.txt').join(name), 'latin1');
            for (const badName of ['../e.txt', '/abs.txt', 'a\\bc.txt', 'a\0bc.txt']) {
                const r = throwsCode(() => zip.read(rename(badName)), 'E_ZIP_NAME');
                assert.ok(r.ok, 'zip read accepted ' + JSON.stringify(badName) + ': ' + JSON.stringify(r));
            }
        });

        // ---------------------------------------------------------------- restore-verify
        await test('R1 a manifest naming a missing chunked file carries MANIFEST and clears checked.manifest', async () => {
            const artifact = {
                type: 'vant-horcrux',
                timestamp: Date.now(),
                version: '0.8.6',
                backupType: 'json',
                payload: {
                    brainStorage: {
                        brains: {
                            vant: {
                                type: 'private',
                                path: 'models/private/vant',
                                files: [{ path: 'a.md', content: 'hi', size: 2, type: 'md' }],
                                count: 1
                            }
                        },
                        totalBrains: 1,
                        totalFiles: 1,
                        chunked: [{ brain: 'vant', path: 'missing.json' }]
                    }
                }
            };
            const file = path.join(tmp, 'chunk-manifest.json');
            fs.writeFileSync(file, JSON.stringify(artifact));
            const verdict = await restoreVerify.verifyArtifact(file, {});
            assert.strictEqual(verdict.ok, false);
            const failure = verdict.failures.find((f) => /vant\/missing\.json$/.test(String(f.where)));
            assert.ok(failure, 'missing chunk failure not reported: ' + JSON.stringify(verdict.failures));
            assert.strictEqual(failure.code, 'E_MANIFEST_DISAGREES', 'missing code: ' + JSON.stringify(failure));
            assert.strictEqual(verdict.checked.manifest, false, 'checked.manifest stayed true');
        });

        // ---------------------------------------------------------------- entropy-patch
        await test('E1 a tampered vpatch refuses before writing any output', () => {
            const original = Buffer.from('entropy tamper guard '.repeat(40));
            const made = entropy.compress(original, tmp, { outName: 'tamper' });
            const patch = JSON.parse(fs.readFileSync(made.path, 'utf8'));
            patch.segmentsData[0] = Buffer.from('MUTATED').toString('base64');
            fs.writeFileSync(made.path, JSON.stringify(patch));
            const output = path.join(tmp, 'tamper-output.md');
            fs.writeFileSync(output, 'SENTINEL');
            const r = throwsCode(() => entropy.decompress(made.path, output), 'ENTROPY_TAMPERED');
            assert.ok(r.ok, JSON.stringify(r));
            assert.strictEqual(fs.readFileSync(output, 'utf8'), 'SENTINEL', 'tampered bytes overwrote the output');
        });

        await test('E2 decompress on a non-.vpatch name never overwrites the patch itself', () => {
            const original = Buffer.from('entropy odd extension '.repeat(30));
            const made = entropy.compress(original, tmp, { outName: 'odd' });
            const odd = path.join(tmp, 'odd-patch.json');
            fs.copyFileSync(made.path, odd);
            const before = fs.readFileSync(odd);
            const back = entropy.decompress(odd);
            assert.ok(back.path.endsWith('.json.decompressed'), 'unexpected output path: ' + back.path);
            assert.ok(fs.readFileSync(odd).equals(before), 'the patch file was overwritten');
            assert.ok(fs.readFileSync(back.path).equals(original), 'restored bytes differ');
        });

        // ---------------------------------------------------------------- stone-secrets
        await test('T1 scanPayload skips throwing getters and marks the scan incomplete', () => {
            const payload = {};
            Object.defineProperty(payload, 'bad', { enumerable: true, get() { throw new Error('boom'); } });
            const list = [];
            Object.defineProperty(list, 0, { enumerable: true, get() { throw new Error('array boom'); } });
            list.length = 1;
            payload.list = list;
            const scan = stoneSecrets.scanPayload(payload);
            assert.strictEqual(scan.count, 0);
            assert.strictEqual(scan.truncated, true, 'incomplete scan was reported clean');
            assert.ok(scan.skippedUnreadable >= 2, 'unreadable getters were not counted: ' + JSON.stringify(scan));
            const r = throwsCode(() => transform._sealGuard(payload), 'HORCRUX_SCAN_INCOMPLETE');
            assert.ok(r.ok, 'the seal guard did not refuse an incomplete scan: ' + JSON.stringify(r));
        });

        // ---------------------------------------------------------------- horcrux-census
        await test('C1 array shards get the same shape validation as directory shards', () => {
            const valid = census.splitShards('shape-check payload', { total: 3, threshold: 2, setId: 'shape-set' });
            const bad = JSON.parse(JSON.stringify(valid[0]));
            bad.schema = 'evil';
            const core = {
                schema: bad.schema, setId: bad.setId, index: bad.index, total: bad.total,
                threshold: bad.threshold, payloadHash: bad.payloadHash, data: bad.data
            };
            bad.hash = hash.sha256(JSON.stringify(core));
            const report = census.censusShards([bad]);
            assert.strictEqual(report.valid, 0, 'shape-invalid array shard counted valid: ' + JSON.stringify(report));
            assert.strictEqual(report.corrupt.length, 1);
            assert.match(report.corrupt[0].reason, /incomplete or out of range/);
            const none = throwsCode(() => census.reconstructShards([bad]), 'E_HORCRUX_SHARD_NO_VALID');
            assert.ok(none.ok, JSON.stringify(none));
            assert.strictEqual(census.reconstructShards(valid).payload, 'shape-check payload');
        });

        // ---------------------------------------------------------------- horcrux-drill
        await test('D1 drill compare fails when the stone holds an extra record', async () => {
            const priv = path.join(tmp, 'models', 'private');
            const brainDir = path.join(priv, 'drill-extra');
            fs.mkdirSync(brainDir, { recursive: true });
            fs.writeFileSync(path.join(brainDir, 'identity.md'), 'hello');
            const origGetBrainPath = brain.getBrainPath;
            const origVerify = horcruxVerify.verifyStone;
            const origFrom = transform.fromHorcrux;
            try {
                brain.getBrainPath = () => path.join(priv, 'active');
                horcruxVerify.verifyStone = () => ({
                    status: 'verified', carrier: 'c'.repeat(64), digest: 'd'.repeat(64), brains: 2, files: 2
                });
                transform.fromHorcrux = async () => ({
                    brainStorage: {
                        brains: {
                            'drill-extra': { type: 'private', files: [{ path: 'identity.md', content: 'hello' }] },
                            other: { type: 'private', files: [{ path: 'extra.md', content: 'evil' }] }
                        }
                    }
                });
                const receipt = await drill.drill({
                    brain: 'drill-extra',
                    stone: path.join(tmp, 'not-a-stone.svg'),
                    password: 'pw',
                    keep: true
                });
                const compare = receipt.steps.find((s) => s.step === 'compare');
                assert.ok(compare && compare.ok === false,
                    'extra file passed compare: ' + JSON.stringify(receipt.steps));
                assert.ok(receipt.failures.some((f) => /extra 1/.test(f.message)),
                    'failure did not name the extra file: ' + JSON.stringify(receipt.failures));
            } finally {
                brain.getBrainPath = origGetBrainPath;
                horcruxVerify.verifyStone = origVerify;
                transform.fromHorcrux = origFrom;
            }
        });

        // ---------------------------------------------------------------- key-escrow
        await test('Q1 verify keeps a mismatched-set share out of valid/have', () => {
            const A = keyEscrow.split('0123456789abcdef0123456789abcdef', { shares: 5, threshold: 3 });
            const B = keyEscrow.split('fedcba9876543210fedcba9876543210', { shares: 5, threshold: 3 });
            const v = keyEscrow.verify([A.shares[0], A.shares[1], B.shares[2]]);
            assert.strictEqual(v.ok, false);
            assert.deepStrictEqual(v.valid, [1, 2], 'mismatched share counted valid: ' + JSON.stringify(v));
            assert.strictEqual(v.have, v.valid.length);
            assert.ok(v.corrupt.some((c) => c.index === 3));
        });
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* tmp */ }
    }

    const passed = results.filter((r) => r.ok).length;
    const failed = results.length - passed;
    console.log('\n=== harden-backup-crypto: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
})();
