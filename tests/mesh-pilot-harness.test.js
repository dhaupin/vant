#!/usr/bin/env node
/**
 * Shared pilot harness pins (scripts/pilot/pods.js).
 *
 * The harness is what makes a pilot a SCENARIO instead of another private copy
 * of the pod plumbing: one free-port seam, one run-scoped brain minter, one
 * JSON-line pod driver. These pins hold the three laws the pilots rely on:
 * a reserved port is actually free, brain names cannot collide across runs or
 * parallel pilots, and the reap leaves no residue.
 *
 * Run: node tests/mesh-pilot-harness.test.js
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const { reservePort, mintBrain, reapBrains } = require(path.join(ROOT, 'scripts', 'pilot', 'pods.js'));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

function tryBind(port) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
}

async function main() {
    console.log('\n\ud83d\udd78\ufe0f  PILOT HARNESS\n');

    await test('reservePort hands back a port that binds right now', async () => {
        const port = await reservePort();
        assert(Number.isInteger(port) && port > 0, 'no port: ' + port);
        assert.strictEqual(await tryBind(port), true, 'port ' + port + ' was not free');
    });

    await test('mintBrain mints run-scoped, unique, existing directories', async () => {
        const a = mintBrain('harness-pin');
        const b = mintBrain('harness-pin');
        assert.notStrictEqual(a, b, 'two mints collided');
        assert(/^harness-pin-[a-z0-9]+-[a-z0-9]+-\d+$/.test(a), 'unexpected name shape: ' + a);
        assert(fs.existsSync(path.join(ROOT, 'models', 'private', a)), 'brain dir missing: ' + a);
        assert(fs.existsSync(path.join(ROOT, 'models', 'private', b)), 'brain dir missing: ' + b);
    });

    await test('reapBrains removes every minted brain (no residue)', async () => {
        const name = mintBrain('harness-reap');
        const dir = path.join(ROOT, 'models', 'private', name);
        fs.writeFileSync(path.join(dir, 'state.json'), '{"probe":true}');
        reapBrains();
        assert.strictEqual(fs.existsSync(dir), false, 'brain survived the reap: ' + dir);
    });

    await test('reapBrains also reaps the PUBLIC counterpart a boot created', async () => {
        const name = mintBrain('harness-pub');
        const pub = path.join(ROOT, 'models', 'public', name, 'boot');
        fs.mkdirSync(pub, { recursive: true });
        fs.writeFileSync(path.join(pub, 'plate.svg'), '<svg/>');
        reapBrains();
        assert.strictEqual(fs.existsSync(path.join(ROOT, 'models', 'public', name)), false,
            'public residue survived the reap: models/public/' + name);
    });

    await test('reapBrains never deletes a public brain that existed before the mint', async () => {
        const name = 'harness-keep-' + Date.now().toString(36);
        const pub = path.join(ROOT, 'models', 'public', name);
        fs.mkdirSync(pub, { recursive: true });
        fs.writeFileSync(path.join(pub, 'identity.md'), 'pre-existing');
        mintBrain('harness-keep', { name });
        reapBrains();
        assert.strictEqual(fs.existsSync(path.join(pub, 'identity.md')), true,
            'reap deleted a pre-existing public brain: models/public/' + name);
        fs.rmSync(pub, { recursive: true, force: true });
    });

    console.log(`\n=== pilot harness: ${pass} passed, ${fail} failed ===\n`);
    process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
