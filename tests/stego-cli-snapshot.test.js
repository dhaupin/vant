#!/usr/bin/env node
/**
 * Pins for bin/stego.js snapshot, recover, and capacity.
 *
 * The CLI passed mismatched arguments to lib/stego encode/decode, read a
 * missing brain.compress() method, and double-encoded recovered JSON. Each
 * pin runs the real CLI in a throwaway working tree with a small generated
 * carrier image.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const STEGO = path.join(ROOT, 'bin', 'stego.js');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { passed++; console.log('  \u2713 ' + name); })
        .catch((e) => { failed++; console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e)); });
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

function makePng(width, height) {
    const row = Buffer.alloc(1 + width * 3, 0x90);
    row[0] = 0;
    const raw = Buffer.concat(Array.from({ length: height }, () => row));
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

function envFor() {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;
    delete env.VANT_REPO_ROOT;
    return env;
}

async function runCli(args, cwd) {
    return spawnCollect(process.execPath, [STEGO, ...args], {
        cwd,
        env: envFor(),
        timeoutMs: 60000,
        label: 'bin/stego.js',
    });
}

async function main() {
    console.log('\nSTEGO CLI PINS\n');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stego-cli-'));
    try {
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'models', 'public', 'vant'), { recursive: true });
        const carrier = path.join(dir, 'carrier.png');
        fs.writeFileSync(carrier, makePng(400, 400));

        await pin('S1 snapshot and recover round-trip a brain payload', async () => {
            const out = path.join(dir, 'brain.png');
            const rec = path.join(dir, 'brain.json');
            const snap = await runCli(['snapshot', '--input=carrier.png', '--output=brain.png'], dir);
            assert.ok(/Snapshot saved/.test(snap.stdout), 'snapshot output: ' + snap.stdout.slice(-200));
            assert.ok(fs.existsSync(out), 'snapshot image missing');
            const back = await runCli(['recover', '--input=brain.png', '--output=brain.json'], dir);
            assert.ok(/Recovered brain/.test(back.stdout), 'recover output: ' + back.stdout.slice(-200));
            const parsed = JSON.parse(fs.readFileSync(rec, 'utf8'));
            assert.ok(parsed && typeof parsed === 'object', 'recovered JSON is not an object');
            assert.ok(Object.keys(parsed).length > 0, 'recovered JSON is empty');
        });

        await pin('S2 encrypted snapshot and recover work with a password', async () => {
            const snap = await runCli(['snapshot', '-i', 'carrier.png', '-o', 'enc.png', '-e', 's3cret'], dir);
            assert.ok(/Snapshot saved/.test(snap.stdout), 'snapshot output: ' + snap.stdout.slice(-200));
            const back = await runCli(['recover', '-i', 'enc.png', '-d', 's3cret', '-o', 'enc.json'], dir);
            assert.ok(/Recovered brain/.test(back.stdout), 'recover output: ' + back.stdout.slice(-200));
            const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'enc.json'), 'utf8'));
            assert.ok(parsed && typeof parsed === 'object', 'recovered JSON is not an object');
            let failedWrong = false;
            try {
                await runCli(['recover', '--input=enc.png', '--output=wrong.json'], dir);
            } catch (e) {
                failedWrong = e.code === 1;
            }
            assert.ok(failedWrong, 'encrypted recover without the password did not refuse');
        });

        await pin('S3 capacity reports the image capacity', async () => {
            const cap = await runCli(['capacity', '--image=carrier.png'], dir);
            assert.ok(/Capacity: 20000 bytes/.test(cap.stdout), 'capacity output: ' + cap.stdout.slice(-200));
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
    if (failed) process.exitCode = 1;
}

main().catch((e) => {
    console.error('harness error: ' + (e && e.stack || e));
    process.exitCode = 1;
});
