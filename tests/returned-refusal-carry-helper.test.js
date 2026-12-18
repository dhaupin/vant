#!/usr/bin/env node
/**
 * (round 121) RETURNED REFUSALS KEEP THEIR CODE - the helper/module paths.
 *
 * Round 120 triaged the code-less `return { error: ... }` sites in lib/ and
 * fixed the high-value surfaces. This suite pins the remaining real refusals
 * listed as open in labs/returned-refusal-triage.md:
 *
 *   S1-S3  stego.validateManifest: invalid format -> FORMAT_INVALID (400),
 *          missing version / invalid type -> VALIDATION_FAILED (400), valid
 *          manifest -> { valid: true } with no code (CONTROL).
 *   S4     stego.decodeSvg encrypted payload with no password ->
 *          VAF_REQUIRED_FIELD (400).
 *   S5     stego.decodeSvg wrong password -> carries the decrypt code
 *          (E_DECRYPT_FAILED, table 500) and keeps the message.
 *   S6     stego.decodeSvg plaintext payload -> FORMAT_INVALID (400).
 *   S7     stego.decode PNG encrypted payload with no password ->
 *          VAF_REQUIRED_FIELD (400); password control decodes.
 *   D1     sudo.deleteTemplate unknown template -> NOT_FOUND (404);
 *          define + delete control -> { deleted: true }.
 *   D2     sudo.revoke unknown task -> NOT_FOUND (404); created task revoke
 *          succeeds (CONTROL).
 *   T1     TmpSpace.get missing file -> NOT_FOUND (404); put + get control.
 *   T2     Tmp.cacheGet missing key -> NOT_FOUND (404); set + get control.
 *   L1     legal.getLegalText missing LEGAL.md -> FILE_NOT_FOUND (404);
 *          present file control returns { data, full: true }.
 *   L2     legal.getLegalText unknown section -> NOT_FOUND (404).
 *   G1/G2  git-vector delete / deleteAsync unknown id -> NOT_FOUND (404);
 *          delete of a known id succeeds (CONTROL).
 *
 * Every error text and every existing field is unchanged; only `code` was
 * added.
 *
 * Run: node tests/returned-refusal-carry-helper.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r121-helper');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const ALLOW = { canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true };
sandbox.defaultSandbox.setCapabilities(ALLOW);

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r121-tmp-'));
process.env.VANT_TMP_ROOT = TMP_ROOT;

const stego = require(path.join(ROOT, 'lib', 'stego'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const Tmp = require(path.join(ROOT, 'lib', 'tmp'));
const legal = require(path.join(ROOT, 'lib', 'legal'));
const { MyceliumSnapshot } = require(path.join(ROOT, 'lib', 'vendor', 'mycelium', 'mycelium-snapshot'));
const { gitVector } = require(path.join(ROOT, 'lib', 'connectors', 'git-vector'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + ((e && e.message) || e));
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

function assertRefusal(result, code, status, textPart) {
    assert.ok(result && typeof result === 'object', 'expected a result object');
    assert.strictEqual(result.code, code, 'code: ' + result.code + ' (want ' + code + ')');
    assert.strictEqual(errors.httpStatusFor({ code: result.code }), status, 'table status for ' + code);
    assert.strictEqual(statusForResult(result).refusal, true, 'statusForResult refusal');
    assert.strictEqual(statusForResult(result).status, status, 'statusForResult status');
    assert.ok(typeof result.error === 'string' && result.error.includes(textPart),
        'error text changed: ' + JSON.stringify(result.error));
}

// Minimal 128x128 8-bit grayscale PNG for the LSB carrier.
function _chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
}
function minimalPng() {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(128, 0);
    ihdr.writeUInt32BE(128, 4);
    ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const raw = Buffer.alloc(128 * (1 + 128));
    const idat = zlib.deflateSync(raw);
    return Buffer.concat([sig, _chunk('IHDR', ihdr), _chunk('IDAT', idat), _chunk('IEND', Buffer.alloc(0))]);
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';

async function run() {
    console.log('\nRETURNED REFUSAL CARRY - HELPER MODULES\n');

    await test('S1 validateManifest invalid format -> FORMAT_INVALID (400); valid manifest control', async () => {
        assertRefusal(stego.validateManifest(null), 'FORMAT_INVALID', 400, 'Invalid manifest format');
        const ok = stego.validateManifest({ version: '1.0', type: 'bootstrap' });
        assert.deepStrictEqual(ok, { valid: true });
        assert.strictEqual(ok.code, undefined);
    });

    await test('S2 validateManifest missing version -> VALIDATION_FAILED (400)', async () => {
        assertRefusal(stego.validateManifest({ type: 'bootstrap' }), 'VALIDATION_FAILED', 400, 'Missing version');
    });

    await test('S3 validateManifest invalid type -> VALIDATION_FAILED (400)', async () => {
        assertRefusal(stego.validateManifest({ version: '1.0', type: 'other' }), 'VALIDATION_FAILED', 400, 'Invalid type');
    });

    await test('S4 decodeSvg encrypted payload with no password -> VAF_REQUIRED_FIELD (400)', async () => {
        const svg = stego.encodeSvg('svg-secret', SVG, 'pw');
        const back = stego.decodeSvg(svg, 'pw');
        assert.strictEqual(back.message, 'svg-secret');
        assertRefusal(stego.decodeSvg(svg), 'VAF_REQUIRED_FIELD', 400, 'Password required for encrypted data');
    });

    await test('S5 decodeSvg wrong password carries the decrypt code (table 500)', async () => {
        const svg = stego.encodeSvg('svg-secret', SVG, 'pw');
        const res = stego.decodeSvg(svg, 'wrong-password');
        assertRefusal(res, 'E_DECRYPT_FAILED', 500, 'Decryption failed:');
    });

    await test('S6 decodeSvg plaintext payload -> FORMAT_INVALID (400)', async () => {
        const plain = SVG.replace('<rect/>', '<brn:secret>' + Buffer.from('BRN:plain', 'utf8').toString('base64') + '</brn:secret>');
        assertRefusal(stego.decodeSvg(plain), 'FORMAT_INVALID', 400, 'Invalid format: encrypted data required');
    });

    await test('S7 decode PNG encrypted payload with no password -> VAF_REQUIRED_FIELD (400); password control decodes', async () => {
        const src = minimalPng();
        const scan = stego._pngScan(src);
        const packet = stego._lsbPacket('png-secret', 'pw');
        const round = stego._lsbRoundTrip(src, Buffer.from(packet, 'utf8'), true);
        const png = stego._assemblePng(src, scan, round.payload);
        // A relative filename, not an absolute cwd path: vaf.checkPathTraversal
        // blocks '/home/' and the CI runner's cwd lives under /home/runner.
        const probe = '.stego-r121-' + process.pid + '.png';
        const probePath = path.join(process.cwd(), probe);
        try {
            fs.writeFileSync(probePath, png);
            assertRefusal(stego.decode(probe), 'VAF_REQUIRED_FIELD', 400, 'Encrypted PNG payload requires a password');
            const opened = stego.decode(probe, { password: 'pw' });
            assert.strictEqual(opened, 'png-secret');
        } finally {
            try { fs.unlinkSync(probePath); } catch (_e) { /* best-effort cleanup */ }
        }
    });

    await test('D1 sudo.deleteTemplate unknown template -> NOT_FOUND (404); define + delete control', async () => {
        const name = 'r121-tpl-' + process.pid;
        assertRefusal(sudo.deleteTemplate(name), 'NOT_FOUND', 404, 'not found');
        sudo.defineTemplate(name, { service: 'network', scope: 'network' });
        const created = sudo.getTemplate(name);
        assert.ok(created, 'template was not defined');
        const del = sudo.deleteTemplate(name);
        assert.strictEqual(del.deleted, true);
        assert.strictEqual(del.code, undefined);
        assert.strictEqual(sudo.getTemplate(name), null);
    });

    await test('D2 sudo.revoke unknown task -> NOT_FOUND (404); created task control', async () => {
        const taskId = 'r121-sudo-' + process.pid;
        assertRefusal(sudo.revoke(taskId, 'write'), 'NOT_FOUND', 404, 'not found');
        sudo.createTask(taskId, ['read', 'write']);
        const out = sudo.revoke(taskId, 'write');
        assert.strictEqual(out.task, taskId);
        assert.strictEqual(out.revoked, 'write');
        assert.strictEqual(out.code, undefined);
    });

    await test('T1 TmpSpace.get missing file -> NOT_FOUND (404); put + get control', async () => {
        // The space set is closed (workspace|shared); an unknown name refuses
        // at the door, which is a different pin (tmp-safety-rules).
        const space = new Tmp.TmpSpace({ name: 'shared', secured: false });
        const missing = await space.get('no-such-file.txt');
        assertRefusal(missing, 'NOT_FOUND', 404, 'not found');
        assert.strictEqual(missing.space, 'shared');
        await space.put('hello.txt', 'hello world');
        const got = await space.get('hello.txt');
        assert.strictEqual(got.content, 'hello world');
        assert.strictEqual(got.code, undefined);
    });

    await test('T2 Tmp.cacheGet missing key -> NOT_FOUND (404); set + get control', async () => {
        const key = 'r121-cache-missing-' + process.pid;
        assertRefusal(Tmp.cacheGet(key), 'NOT_FOUND', 404, 'not found');
        await Tmp.cacheSet(key, { ok: true }, 1000);
        const hit = Tmp.cacheGet(key);
        assert.deepStrictEqual(hit.value, { ok: true });
        assert.strictEqual(hit.code, undefined);
    });

    await test('L1 legal.getLegalText missing LEGAL.md -> FILE_NOT_FOUND (404); present file control', async () => {
        const control = legal.getLegalText();
        assert.ok(typeof control.data === 'string' && control.full === true, 'LEGAL.md did not load');
        assert.strictEqual(control.code, undefined);
        const realExists = fs.existsSync;
        fs.existsSync = (p) => (typeof p === 'string' && p.endsWith('LEGAL.md')) ? false : realExists(p);
        try {
            assertRefusal(legal.getLegalText(), 'FILE_NOT_FOUND', 404, 'LEGAL.md not found');
        } finally {
            fs.existsSync = realExists;
        }
    });

    await test('L2 legal.getLegalText unknown section -> NOT_FOUND (404)', async () => {
        assertRefusal(legal.getLegalText('999'), 'NOT_FOUND', 404, 'Section not found');
    });

    await test('G1 git-vector delete unknown id -> NOT_FOUND (404); known id control', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r121-git-vector-'));
        try {
            const DIM = 8;
            const records = [0, 1].map((i) => ({
                key: 'doc-' + i,
                vector: Float32Array.from({ length: DIM }, (_, k) => Math.sin((i + 1) * 1.7 + k * 0.37)),
                payload: { text: 'doc ' + i }
            }));
            const file = path.join(dir, 'store.mycs3');
            MyceliumSnapshot.create(DIM, records).save(file);
            const embed = (text) => {
                const out = new Float32Array(DIM);
                const v = String(text).toLowerCase();
                for (let i = 0; i < v.length; i++) out[v.charCodeAt(i) % DIM] += 1;
                return out;
            };
            const connector = gitVector({ path: file, write: true, embed });
            await connector.connect();
            const known = connector.delete('doc-0');
            assert.strictEqual(known.ok, true);
            assert.strictEqual(known.code, undefined);
            const missing = connector.delete('no-such-id');
            assertRefusal(missing, 'NOT_FOUND', 404, 'not found');
            assert.strictEqual(missing.ok, false);
            assert.strictEqual(missing.success, false);
            assert.strictEqual(missing.id, 'no-such-id');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('G2 git-vector deleteAsync unknown id -> NOT_FOUND (404)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r121-git-vector-a-'));
        try {
            const DIM = 8;
            const records = [{
                key: 'doc-0',
                vector: Float32Array.from({ length: DIM }, (_, k) => Math.sin(1.7 + k * 0.37)),
                payload: { text: 'doc 0' }
            }];
            const file = path.join(dir, 'store.mycs3');
            MyceliumSnapshot.create(DIM, records).save(file);
            const connector = gitVector({ path: file, write: true, embed: () => new Float32Array(DIM) });
            await connector.connect();
            const missing = await connector.deleteAsync('no-such-id');
            assertRefusal(missing, 'NOT_FOUND', 404, 'not found');
            assert.strictEqual(missing.ok, false);
            assert.strictEqual(missing.success, false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_e) { /* best-effort cleanup */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) {
        console.log('FAILURES:\n  ' + failures.join('\n  '));
        process.exitCode = 1;
    }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
