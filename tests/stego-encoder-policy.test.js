#!/usr/bin/env node
/**
 * Round 19 - the stego encoder and decoder disagreed about plaintext.
 *
 * `decodeSvg()` refuses a plaintext payload outright ("encrypted data
 * required"), but `encodeSvg()` / `encodeToBuffer()` still carried an
 * `if (password) encrypt else plaintext` branch. With no password - the shape
 * `canvas.embed(name, secret)` reaches - the encoder wrote the secret as
 * base64 into the carrier: readable by anyone, and unreadable by this module's
 * own decoder. Two smaller edges in the same lane:
 *   - a carrier with no `</svg>` close tag swallowed the payload silently (the
 *     call returned a document with no secret and no complaint);
 *   - a non-string document / message threw a raw TypeError out of a decoder
 *     that otherwise answers `null`.
 *
 * Run: node tests/stego-encoder-policy.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const stego = require(path.join(ROOT, 'lib', 'stego'));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
const throwsTyped = (fn) => {
    try { return { threw: false, value: fn() }; }
    catch (e) { return { threw: true, code: e.code, message: e.message }; }
};

console.log('\n🔏 THE ENCODER THAT WROTE PLAINTEXT\n');

test('encodeSvg refuses to write a secret with no password', () => {
    const r = throwsTyped(() => stego.encodeSvg('topsecret', SVG));
    if (!r.threw) {
        // The pre-fix shape: a document carrying base64 of the plaintext.
        const leak = Buffer.from('BRN:topsecret', 'utf8').toString('base64');
        return bad('returned a document instead of refusing' + (String(r.value).includes(leak) ? ' (it carries the PLAINTEXT secret)' : ''));
    }
    return r.code === 'VAF_REQUIRED_FIELD' ? ok() : bad('refusal was not typed: ' + r.code);
});

test('encodeSvg refuses an empty password', () => {
    const r = throwsTyped(() => stego.encodeSvg('topsecret', SVG, ''));
    return r.threw && r.code === 'VAF_REQUIRED_FIELD' ? ok() : bad(JSON.stringify(r).slice(0, 90));
});

test('encodeToBuffer refuses to write a secret with no password', () => {
    const r = throwsTyped(() => stego.encodeToBuffer('topsecret'));
    return r.threw && r.code === 'VAF_REQUIRED_FIELD' ? ok() : bad(JSON.stringify(r).slice(0, 90));
});

test('encodeSvg refuses a carrier that cannot hold the payload', () => {
    const r = throwsTyped(() => stego.encodeSvg('topsecret', '<svg/>', 'pw'));
    if (!r.threw) return bad('silently returned a carrier with no payload: ' + JSON.stringify(r.value));
    return r.code === 'VAF_INPUT_INVALID' ? ok() : bad('refusal was not typed: ' + r.code);
});

test('encodeSvg answers a typed refusal for a non-string carrier', () => {
    const r = throwsTyped(() => stego.encodeSvg('topsecret', {}, 'pw'));
    return r.threw && r.code === 'VAF_INPUT_INVALID' ? ok() : bad(JSON.stringify(r).slice(0, 90));
});

test('decodeSvg answers null for a non-string document instead of throwing', () => {
    for (const doc of [12345, null, undefined, {}, []]) {
        const r = throwsTyped(() => stego.decodeSvg(doc));
        if (r.threw) return bad('threw on ' + JSON.stringify(doc) + ': ' + r.message);
        if (r.value !== null) return bad('answered ' + JSON.stringify(r.value) + ' for ' + JSON.stringify(doc));
    }
    return ok();
});

test('decodeFromBuffer answers null for a non-buffer instead of throwing', () => {
    const r = throwsTyped(() => stego.decodeFromBuffer(5));
    return !r.threw && r.value === null ? ok() : bad(JSON.stringify(r).slice(0, 90));
});

test('control: a password round-trip still works on both surfaces', () => {
    const svg = stego.encodeSvg('svg-secret', SVG, 'pw');
    const back = stego.decodeSvg(svg, 'pw');
    if (!back || back.message !== 'svg-secret') return bad('svg round-trip: ' + JSON.stringify(back));
    const buf = stego.encodeToBuffer('buf-secret', 'pw');
    const bufBack = stego.decodeFromBuffer(buf, 'pw');
    if (!bufBack || bufBack.message !== 'buf-secret') return bad('buffer round-trip: ' + JSON.stringify(bufBack));
    return ok();
});

test('control: a carrier with no payload still answers null', () => {
    return stego.decodeSvg(SVG) === null ? ok() : bad('a payload-free carrier answered a value');
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
