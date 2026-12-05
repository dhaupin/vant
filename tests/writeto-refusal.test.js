#!/usr/bin/env node
/**
 * Round 26 (the refusal answered as a value) - brain.writeTo.
 *
 * `writeTo({ name }, key, data)` joined the brain NAME and the KEY straight
 * into a path under models/. The storage layer refused a traversal, but
 * `format.saveFile` answers `{ error: <message> }` instead of throwing (it is
 * also a CLI/format helper), and writeTo handed that value back unchanged - so
 * `await brain.writeTo(...)` RESOLVED on a refused write, and the code was
 * flattened to a message string. Every sibling entry point (brain.write,
 * storage.write) throws; this one silently returned.
 *
 * Fix: the name and every key segment are validated as brain path segments
 * (typed VAF_PATH_BLOCKED), and a saveFile error is re-raised as a typed
 * VantError carrying the original code.
 *
 * Run: node tests/writeto-refusal.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('writeto-' + process.pid);

const brain = require(path.join(ROOT, 'lib', 'brain'));

const results = { passed: 0, failed: 0 };
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// brain.currentBrain() is the module-load pointer and ignores VANT_BRAIN
// (lib/mcp.js's own header says so); the env-aware name is the path basename.
const ME = () => ({ name: path.basename(brain.getBrainPath()), type: 'private' });

// ------------------------------------------------------------- the controls
test('control: a plain write still lands and returns success', async () => {
    const key = 'writeto-ok-' + process.pid;
    const r = await brain.writeTo(ME(), key, 'hello ' + key);
    assert.strictEqual(r.success, true, 'healthy write did not report success: ' + JSON.stringify(r));
    // read the FILE: read() resolves the stack, and a scratch brain is not in it
    const onDisk = path.join(brain.getBrainPath(), key + '.md');
    assert.ok(fs.existsSync(onDisk), 'healthy write did not land at ' + onDisk);
    assert.strictEqual(fs.readFileSync(onDisk, 'utf8'), 'hello ' + key);
});

test('control: a nested key path still lands (no over-reach)', async () => {
    const key = 'nested/dir/probe-' + process.pid;
    const r = await brain.writeTo(ME(), key, { nested: true });
    assert.strictEqual(r.success, true, 'a legitimate nested key was refused: ' + JSON.stringify(r));
});

// -------------------------------------------------------------- the findings
test('a traversal brain NAME refuses typed (it used to resolve { error })', async () => {
    let threw = null;
    try {
        await brain.writeTo({ name: '../../../../tmp/writeto-escape', type: 'private' }, 'pwn', 'x');
    } catch (e) { threw = e; }
    assert.ok(threw, 'a traversal brain name resolved instead of throwing');
    assert.strictEqual(threw.code, 'VAF_PATH_BLOCKED', 'wrong code: ' + threw.code);
});

test('a traversal KEY refuses typed (it used to resolve { error })', async () => {
    let threw = null;
    try {
        await brain.writeTo(ME(), '../../../../tmp/writeto-escape2', 'x');
    } catch (e) { threw = e; }
    assert.ok(threw, 'a traversal key resolved instead of throwing');
    assert.strictEqual(threw.code, 'VAF_PATH_BLOCKED', 'wrong code: ' + threw.code);
    assert.ok(!fs.existsSync('/tmp/writeto-escape2.md') && !fs.existsSync('/tmp/writeto-escape2'),
        'the traversal wrote outside models/');
});

test('an absolute key refuses typed', async () => {
    let threw = null;
    try { await brain.writeTo(ME(), '/etc/writeto-abs', 'x'); } catch (e) { threw = e; }
    assert.ok(threw && threw.code === 'VAF_PATH_BLOCKED', 'absolute key not refused: ' + (threw && threw.code));
});

// last: it leaves the sandbox locked for this process
test('a locked sandbox still refuses through the chain', async () => {
    const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
    if (sandbox.setCapabilities) sandbox.setCapabilities({ canWrite: false });
    const ds = sandbox.getDefaultSandbox && sandbox.getDefaultSandbox();
    if (ds && ds.setCapabilities) {
        ds.setCapabilities({ canWrite: false });
        ds._explicitlyConfigured = true;
    }
    let threw = null;
    try { await brain.writeTo(ME(), 'locked-' + process.pid, 'x'); } catch (e) { threw = e; }
    assert.ok(threw && threw.code, 'a locked sandbox allowed writeTo');
});

(async () => {
    for (const t of tests) {
        try {
            await t.fn();
            results.passed++;
            console.log(`  ✓ ${t.name}`);
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${t.name}: ${e.message.split('\n')[0]}`);
        }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
