#!/usr/bin/env node
/**
 * Round 9 — a prefix is not a boundary.
 *
 * Two validators compared strings where they meant "is this path inside that
 * directory". A `startsWith(root)` answers true for a SIBLING (`root-evil`) and
 * for a traversal that leaves through the root (`root/../../etc`).
 *
 * 1. `lib/geometry/index.js initStorage(basePath)` gated on
 *    `basePath.startsWith(brainPath)` and then handed the raw string to the
 *    store: `models/private/vant/../escape` created `models/private/escape`
 *    and `models/private/vant-evil` was accepted as "under the brain".
 * 2. `lib/backup.js _validateWatchdogDestination` listed sensitive prefixes
 *    WITH a trailing slash, so the directory itself passed: a watchdog
 *    destination of bare `/etc` (or `/root`, `/usr`, `/var`) was declared
 *    `{ ok: true }` by the function whose header says "failing closed".
 *
 * Run: node tests/prefix-boundary.test.js
 */

const fs = require('fs');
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
const bad = (msg) => ({ success: false, error: msg });

console.log('\n🚧 A PREFIX IS NOT A BOUNDARY\n');

const geometry = require(path.join(ROOT, 'lib/geometry'));
const brain = require(path.join(ROOT, 'lib/brain'));
const backup = require(path.join(ROOT, 'lib/backup'));

const brainPath = brain.getBrainPath();
const cleanup = [];
function refused(p) {
    try { geometry.initStorage(p); cleanup.push(p); return bad(`ALLOWED: ${p}`); }
    catch (e) { return e.code === require(path.join(ROOT, 'lib/error')).CODES.CAPABILITY_DENIED ? ok() : bad(`wrong error: ${e.message}`); }
}

test('initStorage refuses a traversal out of the brain root', () => refused(brainPath + '/../escape-pin'));
test('initStorage refuses a SIBLING that merely shares the prefix', () => refused(brainPath + '-evil-pin'));
test('initStorage refuses an absolute stranger', () => refused('/tmp/vant-prefix-pin'));
test('control: initStorage still allows the brain root itself', () => {
    const sub = path.join(brainPath, 'geometry-pin');
    cleanup.push(sub);
    try { geometry.initStorage(sub); return ok(); } catch (e) { return bad('brain subpath refused: ' + e.message); }
});
for (const p of cleanup) { try { fs.rmSync(path.join(ROOT, p), { recursive: true, force: true }); } catch (_e) { /* pin residue */ } }

const scheduler = backup.getInstance({});
const verdict = (d) => scheduler._validateWatchdogDestination(d);

test('a bare /etc destination is refused (the directory itself)', () => {
    const v = verdict('/etc');
    return v.ok ? bad('bare /etc accepted') : ok();
});
test('bare /root, /usr, /var are refused too', () => {
    const bads = ['/root', '/usr', '/var'].filter((d) => verdict(d).ok);
    return bads.length ? bad('accepted: ' + bads.join(',')) : ok();
});
test('control: /etc/passwd stays refused', () => verdict('/etc/passwd').ok ? bad('accepted') : ok());
test('control: the durable zones are still allowed', () => {
    const bads = ['/home/ok', '/tmp/x'].filter((d) => !verdict(d).ok);
    return bads.length ? bad('refused: ' + bads.join(',')) : ok();
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
