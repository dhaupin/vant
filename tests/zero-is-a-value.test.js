#!/usr/bin/env node
/**
 * Round 8 — zero is a VALUE, not "unset" (the caps the `||` default loosened).
 *
 * `options.budget || 10000` answers 10000 for an explicit `budget: 0`. Every
 * knob here exists to TIGHTEN a posture, so `||` silently restores the
 * permissive default exactly when an operator asked for the strictest one:
 * a frozen sandbox ran with a 10 000 budget, a zero quota became 100 reads, a
 * zero failure threshold became 5, `maxAuthFailures: 0` locked nothing until
 * the fifth bad key. Round 394 fixed this shape for `escrow.defaultBudget`;
 * the rest of the family stayed.
 *
 * `lib/num.js numOr(value, dflt)` answers the default only for undefined /
 * null / '' / non-numeric — a declared 0 holds.
 *
 * The boolean twin: `options.logErrors || true` is ALWAYS true, so
 * `{ logErrors: false }` could never turn logging off.
 *
 * Run: node tests/zero-is-a-value.test.js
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

const eq = (actual, want, label) => JSON.stringify(actual) === JSON.stringify(want)
    ? { success: true }
    : { success: false, error: `${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}` };

console.log('\n0️⃣  ZERO IS A VALUE\n');

const { Sandbox } = require(path.join(ROOT, 'lib/sandbox'));
const { Escrow } = require(path.join(ROOT, 'lib/escrow'));
const { Throttler } = require(path.join(ROOT, 'lib/qos'));
const { Auth } = require(path.join(ROOT, 'lib/auth'));
const { API } = require(path.join(ROOT, 'lib/api'));
const { Server } = require(path.join(ROOT, 'lib/server'));
const { ErrorHandler } = require(path.join(ROOT, 'lib/error'));

test('a sandbox built with budget 0 is FROZEN (was 10000)', () => {
    const s = new Sandbox({ budget: 0 });
    return eq(s.budget, 0, 'budget');
});

test('a sandbox built with zero quotas / concurrency / thresholds keeps them', () => {
    const s = new Sandbox({ readQuota: 0, writeQuota: 0, maxConcurrent: 0, failureThreshold: 0, successThreshold: 0 });
    return eq([s._readQuota, s._writeQuota, s.maxConcurrent, s._failureThreshold, s._successThreshold], [0, 0, 0, 0, 0], 'zeros');
});

test('control: an unset sandbox keeps every default', () => {
    const s = new Sandbox({});
    return eq([s.budget, s._readQuota, s._writeQuota, s.maxConcurrent, s._failureThreshold, s._successThreshold],
        [10000, 100, 20, 3, 5, 3], 'defaults');
});

test('an island cap of 0 allows no islands (was 50)', () => {
    const sandbox = require(path.join(ROOT, 'lib/sandbox'));
    const instance = sandbox.defaultSandbox;
    const prev = instance.getCapabilities;
    instance.getCapabilities = () => ({ islands: 0 });
    try {
        return eq(sandbox.getIslandLimit(), 0, 'island cap');
    } finally { instance.getCapabilities = prev; }
});

test('an isolated sub-sandbox inherits a frozen budget of 0 (was 100)', () => {
    const parent = new Sandbox({});
    const child = parent.isolate({ budget: 0, readQuota: 0, writeQuota: 0, maxConcurrent: 0 });
    return eq([child.budget, child._readQuota, child._writeQuota, child.maxConcurrent], [0, 0, 0, 0], 'isolate zeros');
});

test('a throttle limit of 0 blocks the first call (was 10)', () => {
    const t = new Throttler({ limit: 0 });
    if (t.options.limit !== 0) return { success: false, error: 'limit: got ' + t.options.limit };
    let ran = 0;
    const fn = t.throttle(() => { ran++; });
    fn(); fn();
    return eq(ran, 0, 'calls admitted');
});

test('escrow defaultQuota / circuitThreshold of 0 hold', () => {
    const e = new Escrow({ defaultQuota: 0, circuitThreshold: 0 });
    return eq([e.options.defaultQuota, e.options.circuitThreshold], [0, 0], 'escrow zeros');
});

test('auth maxAttempts of 0 holds (lock on the first failure)', () => {
    const a = new Auth({ maxAttempts: 0 });
    return eq(a.options.maxAttempts, 0, 'maxAttempts');
});

test('api maxAuthFailures of 0 holds (locked before any attempt)', () => {
    const api = new API({ maxAuthFailures: 0 });
    return eq(api._maxAuthFailures, 0, 'maxAuthFailures');
});

test('server requestLimit of 0 holds (no body accepted)', () => {
    const s = new Server({ requestLimit: 0, maxRequestCost: 0 });
    return eq([s.options.requestLimit, s.options.maxRequestCost], [0, 0], 'server zeros');
});

test('control: non-numeric / empty values still fall back', () => {
    const s = new Sandbox({ budget: 'abc', readQuota: '' });
    return eq([s.budget, s._readQuota], [10000, 100], 'fallbacks');
});

test('ErrorHandler logErrors:false is honored (was always true)', () => {
    const off = new ErrorHandler({ logErrors: false });
    const on = new ErrorHandler();
    if (off.options.logErrors !== false) return { success: false, error: 'logErrors could not be disabled' };
    return eq(on.options.logErrors, true, 'default');
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
