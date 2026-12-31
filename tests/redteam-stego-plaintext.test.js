#!/usr/bin/env node
/**
 * Round 421 pin: a stego snapshot on an at-rest encrypted install must not
 * carry the brain in clear.
 *
 * Proved on axolotl fed91b7f: `vant stego snapshot` without --encrypt wrote
 * the whole gathered brain (msg, teams, ...) as plaintext LSB bits into the
 * image, and `vant stego recover` read the markers back with no password.
 *
 * Run: node tests/redteam-stego-plaintext.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');

let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function run(cwd, args, env) {
    const r = spawnSync(process.execPath, [VANT, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', ...(env || {}) }
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}
function makePng(file, w, h) {
    const row = Buffer.alloc(1 + w * 3, 0x80);
    row[0] = 0;
    const raw = Buffer.concat(Array.from({ length: h }, () => row));
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0))
    ]);
    fs.writeFileSync(file, png);
}

const MSG = 'RT421_STEGO_MSG_5K9';
const encrypted = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-rt421-enc-'));
const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-rt421-plain-'));

console.log('\n\ud83d\uddc2\ufe0f  STEGO SNAPSHOT PLAINTEXT (round 421)\n');

check('S0: fresh encrypted install accepts the writes', () => {
    const init = run(encrypted, ['init', '--yes']);
    assert(init.code === 0, 'init failed: ' + init.out.slice(-300));
    assert(fs.readFileSync(path.join(encrypted, '.env'), 'utf8').includes('VANT_STORAGE_KEY'),
        'init did not mint a storage key');
    const m = run(encrypted, ['msg', 'send', 'bob', MSG]);
    assert(m.code === 0, 'msg send failed: ' + m.out.slice(-200));
    makePng(path.join(encrypted, 'carrier.png'), 1200, 1200);
});

check('S1: plaintext snapshot is refused on an encrypted install', () => {
    const s = run(encrypted, ['stego', 'snapshot', '--input=carrier.png', '--output=out.png']);
    assert(s.code !== 0, 'snapshot without --encrypt exited 0: ' + s.out.slice(-200));
    assert(/--encrypt/.test(s.out), 'refusal does not name --encrypt: ' + s.out.slice(-200));
    assert(!fs.existsSync(path.join(encrypted, 'out.png')), 'a refused snapshot still wrote the image');
});

check('S2: --encrypt still seals the image', () => {
    const s = run(encrypted, ['stego', 'snapshot', '--input=carrier.png', '--output=out.png', '--encrypt=rt421pass']);
    assert(s.code === 0, 'encrypted snapshot failed: ' + s.out.slice(-300));
    assert(fs.existsSync(path.join(encrypted, 'out.png')), 'encrypted snapshot wrote no image');
    const open = run(encrypted, ['stego', 'recover', '--input=out.png', '--output=leak.json']);
    const leaked = fs.existsSync(path.join(encrypted, 'leak.json')) &&
        fs.readFileSync(path.join(encrypted, 'leak.json'), 'utf8').includes(MSG);
    assert(!leaked, 'encrypted image gave the marker without the password');
    const good = run(encrypted, ['stego', 'recover', '--input=out.png', '--output=good.json', '--decrypt=rt421pass']);
    assert(good.code === 0, 'recover with the password failed: ' + good.out.slice(-300));
    assert(fs.readFileSync(path.join(encrypted, 'good.json'), 'utf8').includes(MSG),
        'recover with the password lost the marker');
    fs.rmSync(path.join(encrypted, 'leak.json'), { force: true });
});

check('S3: a stock plain install keeps the plain snapshot', () => {
    makePng(path.join(plain, 'carrier.png'), 1200, 1200);
    const s = run(plain, ['stego', 'snapshot', '--input=carrier.png', '--output=out.png']);
    assert(s.code === 0, 'plain install snapshot failed: ' + s.out.slice(-300));
    assert(fs.existsSync(path.join(plain, 'out.png')), 'plain snapshot wrote no image');
});

try { fs.rmSync(encrypted, { recursive: true, force: true }); } catch (e) { /* best effort */ }
try { fs.rmSync(plain, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
