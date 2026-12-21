#!/usr/bin/env node
'use strict';

/**
 * A stone that cannot be parsed must REFUSE, never crash (round 299).
 *
 * `stego.decodeSvg` answers `null` for an SVG it cannot parse: a flipped
 * character, a stripped secret tag, a file that is an SVG but not a stone.
 * `transform.fromHorcrux` and `inspectHorcrux` both read `.message` off that
 * answer, so a tampered stone threw a raw `TypeError: Cannot read properties
 * of null` instead of the documented `CONFIG_INVALID` refusal. The crashtest
 * `vant-stones` tamper probe measured it as a non-refusal, which is how a
 * crash reads to a caller that only grades "did it throw something typed".
 *
 * The verifier is the security-critical half of the ceremony: it has to be
 * total. Every hostile input answers a verdict.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');

const BRAIN = scratch.scratchBrain('rb-decode-refusal');
// Stones live under the scratch brain: a stone written into the OS temp dir is
// refused by the path guard (sensitive system path), and the guard is right.
const sandbox = path.join(ROOT, 'models', 'private', BRAIN, 'decode-refusal');
fs.mkdirSync(sandbox, { recursive: true });

const transform = require(path.join(ROOT, 'lib', 'transform.js'));
const stego = require(path.join(ROOT, 'lib', 'stego.js'));

const results = [];
async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, error: e && e.message });
    }
}

const PASSWORD = 'decode-refusal-pw-71';
const stonePath = path.join(sandbox, 'stone.svg');

const HOSTILE = [
    { id: 'not-a-stone-svg', body: '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>' },
    { id: 'empty-svg', body: '<svg></svg>' },
    { id: 'truncated-tag', body: '<svg xmlns="http://www.w3.org/2000/svg"><brn:secret>' },
    { id: 'plain-text', body: 'this is not a stone at all' },
    { id: 'binary-ish', body: '<svg>\u0000\u0001\u0002</svg>' }
];

(async () => {
    await test('D1 decodeSvg answers null (not a throw) for an unparseable SVG', () => {
        for (const h of HOSTILE) {
            assert.strictEqual(stego.decodeSvg(h.body, PASSWORD), null, h.id);
        }
    });

    await test('D2 fromHorcrux refuses every hostile SVG with a typed CONFIG_INVALID', async () => {
        for (const h of HOSTILE) {
            fs.writeFileSync(stonePath, h.body);
            let threw = null;
            try {
                await transform.fromHorcrux(stonePath, { password: PASSWORD });
            } catch (e) {
                threw = e;
            }
            assert.ok(threw, 'must refuse: ' + h.id);
            assert.strictEqual(threw.code, 'CONFIG_INVALID', h.id + ' code: ' + threw.code + ' (' + threw.message + ')');
            assert.ok(!/Cannot read properties of null/.test(String(threw.message)), h.id + ' crashed instead of refusing: ' + threw.message);
        }
    });

    await test('D3 inspectHorcrux answers a verdict for every hostile SVG', async () => {
        for (const h of HOSTILE) {
            fs.writeFileSync(stonePath, h.body);
            const v = await transform.inspectHorcrux(stonePath, { password: PASSWORD });
            assert.ok(v && typeof v === 'object', h.id + ' must answer an object');
            assert.strictEqual(v.valid, false, h.id + ' must be invalid: ' + JSON.stringify(v));
            assert.ok(v.error, h.id + ' must name the reason');
        }
    });

    await test('D4 a tampered real stone still refuses (the round trip is intact)', async () => {
        const real = path.join(sandbox, 'real.svg');
        // Scoped to the scratch brain: a full capture would sweep every brain
        // in the tree, and one of them may legitimately hold agent keys (which
        // the seal scan refuses, correctly).
        const made = await transform.toHorcrux(real, { password: PASSWORD, brains: [BRAIN] });
        assert.ok(made, 'mint must answer');
        const original = fs.readFileSync(real, 'utf8');
        const mid = Math.floor(original.length * 0.75);
        fs.writeFileSync(real, original.slice(0, mid) + (original[mid] === 'A' ? 'B' : 'A') + original.slice(mid + 1));
        let threw = null;
        try { await transform.fromHorcrux(real, { password: PASSWORD }); } catch (e) { threw = e; }
        assert.ok(threw, 'a tampered stone must refuse');
        assert.ok(threw.code === 'CONFIG_INVALID' || /corrupt|password/i.test(threw.message), 'typed refusal: ' + threw.code + ' ' + threw.message);
    });

    await test('D5 damage and a wrong password are DIFFERENT verdicts', async () => {
        // lib/backup's classifier reads the message text, so a damaged file that
        // answers the password message is filed as a password problem. The two
        // refusals have to name their own cause.
        const real = path.join(sandbox, 'split.svg');
        await transform.toHorcrux(real, { password: PASSWORD, brains: [BRAIN] });
        const whole = fs.readFileSync(real, 'utf8');
        let wrong = null;
        try { await transform.fromHorcrux(real, { password: 'not-the-password' }); } catch (e) { wrong = e; }
        assert.ok(wrong, 'a wrong password must refuse');
        fs.writeFileSync(real, whole.slice(0, Math.floor(whole.length / 3)));
        let broken = null;
        try { await transform.fromHorcrux(real, { password: PASSWORD }); } catch (e) { broken = e; }
        assert.ok(broken, 'a damaged stone must refuse');
        const passwordShaped = /password|decrypt|gcm|auth|tag|uncipher/i;
        assert.ok(passwordShaped.test(wrong.message), 'the wrong-password refusal must say so: ' + wrong.message);
        assert.ok(!passwordShaped.test(broken.message), 'the damage refusal must not read as a password problem: ' + broken.message);
    });

    const failed = results.filter((r) => !r.ok);
    for (const r of results) console.log((r.ok ? '  \u2713 ' : '  \u2717 ') + r.name + (r.ok ? '' : ' \u2014 ' + r.error));
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    console.log('\n=== horcrux decode refusal pins: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed ===');
    process.exit(failed.length ? 1 : 0);
})();
