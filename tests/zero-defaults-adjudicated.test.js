#!/usr/bin/env node
/**
 * (T1022) The deferred zero-defaults, adjudicated.
 *
 * `scripts/scan-zero-defaults.js` has carried a `deferred` table since round 74:
 * sites where `x || DEFAULT` swallows a caller's zero. Ten of them were not
 * ambiguous at all - zero is the STRICTEST setting a cap, a lifetime, a depth,
 * a session ttl or an id budget can have, so `||` flipped each one back to the
 * permissive default:
 *
 *   cache maxSize / defaultTTL / per-set ttl   "cache nothing" / "keep for 0ms"
 *   watch maxFailures / maxRetries             "tolerate no failure" / "no retry"
 *   tmp maxFiles                               "keep no files"
 *   recursion maxDepth (the refusal's `max`)   "block at depth 0"
 *   sandbox getBudgetStatus limit              "the escrow froze this agent"
 *   server SessionStore ttl                    "sessions expire at once"
 *   mcp traveler-ledger limit                  "give me the count, no ids"
 *
 * All ten are presence checks now (`??`) and their deferred rows are retired.
 * The deadline/threshold/ttl rows that stayed deferred after T1022 were also
 * converted to `??` in the known-gaps wave (T1129), so a caller's deliberate 0
 * is kept there too and the deferred list is empty.
 *
 * DISCRIMINATION (measured on the pre-fix modules: 7 of 10 fail there): Z1-Z6
 * each answer the default instead of the zero, and Z7 is a SHAPE guard (the
 * constructor field) that also fails pre-fix. Z2c/Z4c/Z6c are the controls
 * that prove the fix did not over-reach - they hold on both trees.
 *
 * Run: node tests/zero-defaults-adjudicated.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('rb-zero-defaults');

const { Cache } = require(path.join(ROOT, 'lib', 'cache.js'));
const { TmpSpace } = require(path.join(ROOT, 'lib', 'tmp.js'));
const { Sandbox } = require(path.join(ROOT, 'lib', 'sandbox.js'));
const { SessionStore } = require(path.join(ROOT, 'lib', 'server.js'));
const { Watch, Spring } = require(path.join(ROOT, 'lib', 'watch.js'));

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n0️⃣  ZERO DEFAULTS ADJUDICATED (T1022)\n');

pin('Z1 cache maxSize 0 caches nothing', () => {
    const c = new Cache({ maxSize: 0 });
    c.set('a', 1);
    assert.strictEqual(c.get('a'), undefined, 'a 0 entry ceiling stored a value');
    assert.strictEqual(c.size(), 0, 'size was ' + c.size());
});

pin('Z2 cache per-set ttl 0 does not keep the entry', () => {
    const c = new Cache({ maxSize: 10 });
    c.set('b', 1, { ttl: 0 });
    assert.strictEqual(c.get('b'), undefined, 'a 0 lifetime kept the entry');
});

pin('Z2c (control) a normal set still lands', () => {
    const c = new Cache({ maxSize: 10 });
    c.set('c', 42);
    assert.strictEqual(c.get('c'), 42, 'the default lifetime stopped working');
});

pin('Z3 cache defaultTTL 0 does not keep the entry', () => {
    const c = new Cache({ maxSize: 10, defaultTTL: 0 });
    c.set('d', 1);
    assert.strictEqual(c.get('d'), undefined, 'a 0 default lifetime kept the entry');
});

pin('Z4 tmp maxFiles 0 refuses on an empty space', () => {
    const space = new TmpSpace({ name: 'workspace', maxFiles: 0 });
    space._ensure();
    assert.throws(() => space._checkLimits(), /ELIMIT|max files/i, 'a 0 file cap admitted a write');
});

pin('Z4c (control) the default cap still admits', () => {
    const space = new TmpSpace({ name: 'workspace' });
    space._ensure();
    assert.strictEqual(space._checkLimits(), true, 'the default cap refused an empty space');
});

pin('Z5 sandbox reports an escrow limit of 0 as 0', () => {
    const sb = new Sandbox({ agentId: 'zero-agent' });
    sb._escrow = { getBudget: () => ({ limit: 0, spent: 0, available: 0 }), getStatus: () => null };
    const status = sb.getBudgetStatus();
    assert.strictEqual(status.limit, 0, 'a frozen budget was reported as ' + status.limit);
    assert.strictEqual(status.utilization, 0, 'utilization was ' + status.utilization);
});

pin('Z6 session ttl 0 expires on the next cleanup', () => {
    const store = new SessionStore({ ttl: 0 });
    const id = store.create({ who: 'zero' });
    store.cleanup();
    assert.strictEqual(store.get(id), undefined, 'a 0 ttl session survived cleanup');
});

pin('Z6c (control) the default ttl keeps a session', () => {
    const store = new SessionStore();
    const id = store.create({ who: 'keep' });
    store.cleanup();
    assert.ok(store.get(id), 'the default ttl expired a fresh session');
});

pin('Z7 (shape) the watch budgets keep a caller zero', () => {
    assert.strictEqual(new Watch({ maxFailures: 0 }).maxFailures, 0, 'maxFailures 0 became the default');
    assert.strictEqual(new Spring({ maxRetries: 0 }).maxRetries, 0, 'maxRetries 0 became the default');
});

console.log(`\n=== zero defaults adjudicated: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
