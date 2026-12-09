#!/usr/bin/env node
/**
 * Round 66 - the guest response cap counted characters, not bytes.
 *
 * `lib/guests.js` `capResponse()` compared `JSON.stringify(value).length`
 * (UTF-16 code units) against `maxResponseBytes` (default 262144, the
 * `VANT_GUESTS_MAX_RESPONSE_BYTES` knob). A guest answer of 100k CJK
 * characters measured 100000 and left the door with 300008 UTF-8 bytes on the
 * wire; 70k emoji measured 140000 for 280008 bytes. The one exfiltration bound
 * the door has was therefore 3x-4x looser than its own configuration says, and
 * a non-Latin answer slipped under it entirely.
 *
 * Which pins are discriminating: T1 and T2 fail on the pre-fix tree (the cap
 * reported `truncated:false` for a body over the configured byte limit).
 * T3 and T4 are CONTROLS: an ASCII body under the cap and a body exactly at the
 * limit must keep passing in both trees.
 *
 * Run: node tests/audit-round66-guestbytes.test.js
 */

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

process.env.VANT_GATE_QUIET = '1';
const guests = require(path.join(ROOT, 'lib', 'guests'));

const GUEST = { isGuest: true, guest: { id: 'g-r66', role: 'human' }, caps: ['canRead'] };
const MAX = guests.policy(GUEST).maxResponseBytes;
const bytesOf = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try { fn(); results.passed++; console.log(`  \u2713 ${name}`); }
    catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

console.log('\n\ud83d\udce6 THE GUEST RESPONSE CAP MEASURES BYTES\n');
console.log(`  (configured cap: ${MAX} bytes)`);

test('R66-T1 a CJK answer over the byte cap is capped', () => {
    const value = { text: '\u6f22'.repeat(100000) };
    assert.ok(bytesOf(value) > MAX, 'setup: the fixture must exceed the cap in bytes');
    const capped = guests.capResponse(value, GUEST);
    assert.strictEqual(capped.truncated, true, 'a ' + bytesOf(value) + '-byte answer passed a ' + MAX + '-byte cap');
    assert.ok(capped.value.bytes >= bytesOf(value) - 8, 'the reported byte count was not the wire size: ' + capped.value.bytes);
});

test('R66-T2 an emoji answer over the byte cap is capped', () => {
    const value = { text: '\ud83d\ude00'.repeat(70000) };
    assert.ok(bytesOf(value) > MAX, 'setup: the fixture must exceed the cap in bytes');
    const capped = guests.capResponse(value, GUEST);
    assert.strictEqual(capped.truncated, true, 'a ' + bytesOf(value) + '-byte answer passed a ' + MAX + '-byte cap');
});

test('R66-T3 CONTROL: an ASCII answer under the cap still passes whole', () => {
    const value = { text: 'a'.repeat(100000) };
    assert.ok(bytesOf(value) < MAX, 'setup: the fixture must fit');
    const capped = guests.capResponse(value, GUEST);
    assert.strictEqual(capped.truncated, false);
    assert.strictEqual(capped.value, value, 'the value was copied or replaced');
});

test('R66-T4 CONTROL: the byte boundary itself is unchanged', () => {
    // JSON adds 9 bytes around the string ("{\"text\":\"...\"}"); size the
    // payload so the encoded answer lands exactly on the cap.
    const value = { text: 'a'.repeat(MAX - bytesOf({ text: '' })) };
    assert.strictEqual(bytesOf(value), MAX, 'setup: fixture must land exactly on the cap');
    assert.strictEqual(guests.capResponse(value, GUEST).truncated, false, 'a body exactly at the cap was refused');
    const over = { text: value.text + 'a' };
    assert.strictEqual(guests.capResponse(over, GUEST).truncated, true, 'a body one byte over the cap passed');
});

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
