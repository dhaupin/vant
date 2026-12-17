/**
 * Carrier payload/raster lanes (png, gdscript, binary) — discriminating pins.
 *
 * Each lane keeps the house law: shape + traveler.verify at BOTH ends, a
 * carrier wall (stone seal / stego PNG) and a packet wall, typed E_CARRIER_*
 * refusals, and no execution of carried payloads. Tests are hermetic: packets
 * are minted in memory, no brain writes.
 */

const assert = require('assert');
const crypto = require('crypto');
const hash = require('../lib/hash');
const travel = require('../lib/traveler');
const carriers = require('../lib/carriers');
const stego = require('../lib/stego');

let passed = 0;
let failed = 0;
const failedList = [];

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        failedList.push(name);
        console.log('  ✗ FAILED: ' + name + ' — ' + (e.message || e));
    }
}

function mint() {
    return travel.mint({ from: 'origin_vant', to: 'station_alpha', body: { kind: 'lot', qty: 2 } });
}

/** Craft a stone-framed payload with a VALID seal (tests inside-wall checks). */
function reframe(payloadObj) {
    const ctext = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
    const seal = hash.sha256('stone|' + ctext, 'utf8');
    return 'VSTN:1:' + seal + ':' + ctext;
}

function expectCode(fn, code, label) {
    assert.throws(fn, (e) => e && e.code === code, label + ' (expected ' + code + ')');
}

async function main() {
    await pin('roster: png, gdscript, binary are available lanes with no blockers', () => {
        const lanes = carriers.list();
        for (const id of ['png', 'gdscript', 'binary']) {
            const lane = lanes.find((l) => l.id === id);
            assert.ok(lane, id + ' is on the roster');
            assert.strictEqual(lane.available, true, id + ' is available');
            assert.ok(!lane.blocker, id + ' carries no blocker');
        }
        const gd = lanes.find((l) => l.id === 'gdscript');
        const bin = lanes.find((l) => l.id === 'binary');
        const png = lanes.find((l) => l.id === 'png');
        assert.strictEqual(gd.family, 'payload');
        assert.strictEqual(gd.carries, 'code-gdscript');
        assert.strictEqual(bin.family, 'payload');
        assert.strictEqual(bin.carries, 'payload-binary');
        assert.strictEqual(png.family, 'visual');
        assert.strictEqual(png.carries, 'full-object');
    });

    // ---------------- png ----------------

    await pin('png round-trips a real encrypted PNG raster with an explicit password', () => {
        const t = mint();
        const art = carriers.encode(t, 'png', { password: 'pair-pass-1' });
        assert.strictEqual(art.carrier, 'png');
        assert.strictEqual(art.kind, 'visual');
        assert.strictEqual(art.encrypted, true);
        assert.ok(Buffer.isBuffer(art.png), 'png artifact is a Buffer');
        assert.strictEqual(art.png.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'real PNG signature');
        assert.strictEqual(art.stonePassword, undefined, 'caller password is not echoed');
        const back = carriers.decode('png', art, 'pair-pass-1');
        assert.strictEqual(back.carrier, 'png');
        assert.strictEqual(back.traveler.id, t.id);
        assert.strictEqual(travel.verify(back.traveler).ok, true);
    });

    await pin('png mints a pair password once when none is given and decodes with it', () => {
        const t = mint();
        const art = carriers.encode(t, 'png');
        assert.ok(typeof art.stonePassword === 'string' && art.stonePassword.length >= 16, 'minted password returned once');
        // wrapper decode supplies the minted password as extra
        const back = carriers.decode('png', art);
        assert.strictEqual(back.traveler.id, t.id);
        assert.strictEqual(back.carrier, 'png');
    });

    await pin('png refusals: wrong password, non-PNG, damaged raster, and missing payload are typed', () => {
        const t = mint();
        const art = carriers.encode(t, 'png', { password: 'right-pass' });
        expectCode(() => carriers.decode('png', art, 'wrong-pass'), 'E_CARRIER_TAMPER', 'wrong password');
        expectCode(() => carriers.decode('png', Buffer.from('not a png at all')), 'E_CARRIER_SHAPE', 'non-PNG');
        expectCode(() => carriers.decode('png', 'a string is not a raster'), 'E_CARRIER_SHAPE', 'non-buffer');
        // A valid PNG with no stone hidden in it.
        const clean = cleanPng(16, 16);
        assert.ok(Buffer.isBuffer(clean));
        expectCode(() => carriers.decode('png', clean), 'E_CARRIER_TAMPER', 'valid PNG without payload');
        // damaged raster: truncate the PNG body (signature stays)
        expectCode(() => carriers.decode('png', art.png.slice(0, 100), 'right-pass'), 'E_CARRIER_TAMPER', 'truncated raster');
    });

    await pin('png refuses a tampered packet inside a valid raster with the packet wall', () => {
        const t = mint();
        // Craft a raster whose stone seal is valid but whose packet was rewritten:
        // the carrier opens (stego + stone seal), then stone.decode's packet wall refuses.
        const sealed = carriers.stone.encode(t).envelope;
        const parts = sealed.split(':');
        const inner = JSON.parse(Buffer.from(parts[3], 'base64').toString('utf8'));
        inner.slots.note = 'tampered';
        const ctext = Buffer.from(JSON.stringify(inner), 'utf8').toString('base64');
        const badSealed = 'VSTN:1:' + hash.sha256('stone|' + ctext, 'utf8') + ':' + ctext;
        const packetBytes = Buffer.from(stego._lsbPacket(badSealed, 'pw', true), 'utf8');
        const side = Math.max(16, Math.ceil(Math.sqrt((packetBytes.length + 4) * 8)) + 1);
        const cover = cleanPng(side, side);
        const r = stego._lsbRoundTrip(cover, packetBytes, true);
        const badRaster = stego._assemblePng(cover, r.scan, r.payload);
        expectCode(() => carriers.decode('png', badRaster, 'pw'), 'E_CARRIER_TAMPER', 'packet rewrite inside valid raster');
    });

    // ---------------- gdscript ----------------

    await pin('gdscript round-trips the source and packet, never executing the code', () => {
        const t = mint();
        const code = 'extends Node\nfunc _ready():\n\tprint("hello")\n';
        const art = carriers.encode(t, 'gdscript', { code });
        assert.strictEqual(art.carrier, 'gdscript');
        assert.strictEqual(art.kind, 'code');
        assert.ok(art.envelope.startsWith('VSTN:1:'));
        assert.strictEqual(art.frame, art.envelope);
        assert.strictEqual(art.codeLength, code.length);
        const back = carriers.decode('gdscript', art);
        assert.strictEqual(back.carrier, 'gdscript');
        assert.strictEqual(back.code, code);
        assert.strictEqual(back.traveler.id, t.id);
        assert.strictEqual(back.id, t.id);
        assert.strictEqual(travel.verify(back.traveler).ok, true);
        // raw envelope string decodes too
        assert.strictEqual(carriers.decode('gdscript', art.envelope).code, code);
    });

    await pin('gdscript reads the source from slots.code when opts is empty', () => {
        const t = travel.mint({ from: 'origin_vant', slots: { code: 'extends RefCounted\n' } });
        const art = carriers.encode(t, 'gdscript');
        assert.strictEqual(carriers.decode('gdscript', art).code, 'extends RefCounted\n');
    });

    await pin('gdscript refusals: missing source and control bytes refuse typed E_CARRIER_SHAPE', () => {
        const t = mint();
        expectCode(() => carriers.encode(t, 'gdscript'), 'E_CARRIER_SHAPE', 'missing source');
        expectCode(() => carriers.encode(t, 'gdscript', { code: '' }), 'E_CARRIER_SHAPE', 'empty source');
        expectCode(() => carriers.encode(t, 'gdscript', { code: 'extends Node\x00' }), 'E_CARRIER_SHAPE', 'NUL in source');
        expectCode(() => carriers.encode(t, 'gdscript', { code: 'extends Node\x1b[31m' }), 'E_CARRIER_SHAPE', 'escape in source');
    });

    await pin('gdscript carrier wall refuses seal tamper typed and never repairs', () => {
        const t = mint();
        const art = carriers.encode(t, 'gdscript', { code: 'extends Node\n' });
        const parts = art.envelope.split(':');
        const flipped = parts[3].slice(0, 4) + (parts[3][4] === 'A' ? 'B' : 'A') + parts[3].slice(5);
        expectCode(() => carriers.decode('gdscript', 'VSTN:1:' + parts[2] + ':' + flipped), 'E_CARRIER_TAMPER', 'seal tamper');
        expectCode(() => carriers.decode('gdscript', 'not-a-frame'), 'E_CARRIER_SHAPE', 'bad grammar');
    });

    await pin('gdscript packet wall refuses a sealed envelope whose packet fails traveler.verify', () => {
        const t = mint();
        const art = carriers.encode(t, 'gdscript', { code: 'extends Node\n' });
        const parts = art.envelope.split(':');
        const payload = JSON.parse(Buffer.from(parts[3], 'base64').toString('utf8'));
        payload.packet.slots.title = 'rewritten';
        const bad = reframe(payload);
        expectCode(() => carriers.decode('gdscript', bad), 'E_CARRIER_TAMPER', 'packet rewrite inside valid seal');
    });

    // ---------------- binary ----------------

    await pin('binary round-trips bytes and base64, keeping length and sha256', () => {
        const t = mint();
        const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x10, 0x20, 0x41, 0x42]);
        const art = carriers.encode(t, 'binary', { bytes });
        assert.strictEqual(art.carrier, 'binary');
        assert.strictEqual(art.kind, 'payload');
        assert.strictEqual(art.byteLength, bytes.length);
        assert.strictEqual(art.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
        assert.ok(art.envelope.startsWith('VSTN:1:'));
        const back = carriers.decode('binary', art);
        assert.strictEqual(back.carrier, 'binary');
        assert.strictEqual(back.base64, bytes.toString('base64'));
        assert.strictEqual(back.byteLength, bytes.length);
        assert.strictEqual(back.sha256, art.sha256);
        assert.strictEqual(back.traveler.id, t.id);
        assert.strictEqual(travel.verify(back.traveler).ok, true);
        assert.strictEqual(Buffer.isBuffer(back.bytes), false, 'JSON-safe result carries base64, not a raw Buffer');

        const fromB64 = carriers.encode(t, 'binary', { base64: bytes.toString('base64') });
        const back2 = carriers.decode('binary', fromB64.envelope);
        assert.strictEqual(back2.base64, bytes.toString('base64'));
    });

    await pin('binary reads slots.payloadBase64 when no opts are passed', () => {
        const bytes = Buffer.from('payload-bytes');
        const t = travel.mint({ from: 'origin_vant', slots: { payloadBase64: bytes.toString('base64') } });
        const art = carriers.encode(t, 'binary');
        assert.strictEqual(carriers.decode('binary', art).base64, bytes.toString('base64'));
    });

    await pin('binary refusals: missing payload and invalid base64 refuse typed E_CARRIER_SHAPE', () => {
        const t = mint();
        expectCode(() => carriers.encode(t, 'binary'), 'E_CARRIER_SHAPE', 'missing payload');
        expectCode(() => carriers.encode(t, 'binary', { base64: '!!!notbase64!!!' }), 'E_CARRIER_SHAPE', 'invalid base64');
        expectCode(() => carriers.encode(t, 'binary', { base64: 'abc' }), 'E_CARRIER_SHAPE', 'bad padding');
        expectCode(() => carriers.encode(t, 'binary', { bytes: Buffer.alloc(0) }), 'E_CARRIER_SHAPE', 'empty bytes');
    });

    await pin('binary refuses a payload larger than the stone frame typed E_CARRIER_SHAPE', () => {
        const t = mint();
        const tooBig = Buffer.alloc(Math.ceil(carriers.STONE_MAX_CTEXT * 0.76) + 128, 0x41);
        expectCode(() => carriers.encode(t, 'binary', { bytes: tooBig }), 'E_CARRIER_SHAPE', 'over capacity');
    });

    await pin('binary integrity wall refuses mismatched length or sha256 typed E_CARRIER_TAMPER', () => {
        const t = mint();
        const bytes = Buffer.from('payload-bytes');
        const art = carriers.encode(t, 'binary', { bytes });
        const parts = art.envelope.split(':');
        const payload = JSON.parse(Buffer.from(parts[3], 'base64').toString('utf8'));
        const wrongSha = Object.assign({}, payload, { sha256: '0'.repeat(64) });
        expectCode(() => carriers.decode('binary', reframe(wrongSha)), 'E_CARRIER_TAMPER', 'wrong sha');
        const wrongLen = Object.assign({}, payload, { bytes: payload.bytes + 1 });
        expectCode(() => carriers.decode('binary', reframe(wrongLen)), 'E_CARRIER_TAMPER', 'wrong length');
        // Seal tamper
        const flipped = parts[3].slice(0, 4) + (parts[3][4] === 'A' ? 'B' : 'A') + parts[3].slice(5);
        expectCode(() => carriers.decode('binary', 'VSTN:1:' + parts[2] + ':' + flipped), 'E_CARRIER_TAMPER', 'seal tamper');
    });

    await pin('binary packet wall refuses a sealed envelope whose packet fails traveler.verify', () => {
        const t = mint();
        const art = carriers.encode(t, 'binary', { bytes: Buffer.from('abc') });
        const parts = art.envelope.split(':');
        const payload = JSON.parse(Buffer.from(parts[3], 'base64').toString('utf8'));
        payload.packet.slots.note = 'rewritten';
        expectCode(() => carriers.decode('binary', reframe(payload)), 'E_CARRIER_TAMPER', 'packet rewrite inside valid seal');
    });

    console.log('\nPassed:  ' + passed + '\nFailed:  ' + failed);
    if (failed) {
        console.log('Failures: ' + failedList.join(', '));
        process.exit(1);
    }
}

/** Minimal valid 8-bit grayscale PNG with no hidden payload. */
function cleanPng(width, height) {
    const zlib = require('zlib');
    const crcTable = new Int32Array(256);
    for (let k = 0; k < 256; k++) {
        let c = k;
        for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[k] = c;
    }
    const crc32 = (buf) => {
        let crc = -1;
        for (const b of buf) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 0xFF];
        return (crc ^ -1) >>> 0;
    };
    const chunk = (type, data) => {
        const t = Buffer.from(type, 'ascii');
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
        return Buffer.concat([len, t, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 0;
    const raw = Buffer.alloc(height * (width + 1), 0xC8);
    for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

main().catch((e) => {
    console.error('suite crashed:', e);
    process.exit(1);
});
