#!/usr/bin/env node
/**
 * Round 25 (sixth finding) - the save that did not land, reported as a success.
 *
 * `Memory._save()` carried a bare empty catch ("fail silently"): a write the
 * brain refused (a locked brain, a read-only habitat, a filesystem refusal)
 * was swallowed, so `remember()` answered `{remembered:true}` and `clear()`
 * answered `{cleared:true}` while the on-disk list was untouched. The row
 * looked durable and the wipe looked done - and the next cold instance then
 * loaded the OLD list and wrote it back over whatever the caller believed.
 *
 * Fix: `_save()` returns a verdict `{persisted, error?}` and emits
 * `memory:persist:failed`; `remember()` reports `persisted` (+`persistError`)
 * and `clear()`/`clearType()` report `persisted`. Nothing throws - a failed
 * persist is a verdict, not a crash.
 *
 * The failure is REAL, not a mock: a plain file is created where the memory
 * DIRECTORY must be, so every write beneath it fails with ENOTDIR.
 *
 * Run: node tests/memory-persist-verdict.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('persist-verdict-' + process.pid);

const brain = require(path.join(ROOT, 'lib', 'brain'));
const event = require(path.join(ROOT, 'lib', 'event'));
const { Memory } = require(path.join(ROOT, 'lib', 'memory'));

const results = { passed: 0, failed: 0 };
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const BLOCKER = () => path.join(brain.getBrainPath(), 'memory');
function blockWrites() {
    fs.mkdirSync(brain.getBrainPath(), { recursive: true });
    // a previous healthy save may have created the real directory
    try { fs.rmSync(BLOCKER(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    fs.writeFileSync(BLOCKER(), 'not a directory');
}
function unblockWrites() {
    try { fs.rmSync(BLOCKER(), { force: true }); } catch (e) { /* best effort */ }
}

// ------------------------------------------------------------- the controls
test('control: a healthy remember reports persisted:true', async () => {
    const m = new Memory();
    const r = await m.remember('healthy-' + process.pid, { n: 1 });
    assert.strictEqual(r.remembered, true);
    assert.strictEqual(r.persisted, true, 'a landed write must say so');
    assert.ok(!('persistError' in r), 'a landed write carries no persistError');
});

test('control: a healthy clear reports persisted:true', async () => {
    const m = new Memory();
    const r = await m.clear();
    assert.strictEqual(r.cleared, true);
    assert.strictEqual(r.persisted, true);
});

// -------------------------------------------------------------- the findings
test('a refused write answers persisted:false and names the error', async () => {
    blockWrites();
    try {
        const m = new Memory();
        const r = await m.remember('blocked-' + process.pid, { n: 1 });
        assert.strictEqual(r.remembered, true, 'the in-memory row is still real');
        assert.strictEqual(r.persisted, false,
            'the refused write was reported as durable (the old silent swallow)');
        assert.ok(r.persistError, 'no persistError on a refused write: ' + JSON.stringify(r));
    } finally {
        unblockWrites();
    }
});

test('a refused remember does not throw (a verdict, not a crash)', async () => {
    blockWrites();
    try {
        const m = new Memory();
        await m.remember('blocked2-' + process.pid, { n: 1 });
    } finally {
        unblockWrites();
    }
});

test('a refused clear answers persisted:false (the wipe that never landed)', async () => {
    blockWrites();
    try {
        const m = new Memory();
        const r = await m.clear();
        assert.strictEqual(r.cleared, true);
        assert.strictEqual(r.persisted, false,
            'clear() claimed a wipe the filesystem refused');
    } finally {
        unblockWrites();
    }
});

test('the refusal reaches the event bus', async () => {
    const seen = [];
    const handler = (payload) => seen.push(payload);
    event.on('memory:persist:failed', handler);
    blockWrites();
    try {
        const m = new Memory();
        await m.remember('blocked3-' + process.pid, { n: 1 });
    } finally {
        unblockWrites();
    }
    assert.ok(seen.length >= 1, 'no memory:persist:failed event was emitted');
    assert.ok(seen[0].code, 'the event carries no error code: ' + JSON.stringify(seen[0]));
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
