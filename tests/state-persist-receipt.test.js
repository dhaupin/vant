#!/usr/bin/env node
/**
 * Round 26 (the state write that left no receipt).
 *
 * `stateStore.persist()` / `persistMerged()` answered a boolean, and roughly
 * ten of their ~30 consumers ignore it (msg, forum, notices, trust, ledger,
 * governance, era, genesis, bus-durable, trace). On failure the module printed
 * one console.error - invisible to a remote observer (an MCP door, a peer
 * node) and absent from the audit ledger - so a lost protocol write looked
 * exactly like a landed one from every vantage point except a tty. `clear()`
 * was worse: its catch body was `return false;` with no log at all.
 *
 * The verdict stays (these functions never throw by contract); the failure now
 * also leaves a receipt: `state:persist:failed` / `state:clear:failed` on the
 * bus and a `state:persist_failed` / `state:clear_failed` audit row.
 *
 * The failure is REAL, not mocked: a plain file is planted where the state
 * DIRECTORY must be, so every write beneath it fails with ENOTDIR.
 *
 * Run: node tests/state-persist-receipt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('state-receipt-' + process.pid);

const brain = require(path.join(ROOT, 'lib', 'brain'));
const event = require(path.join(ROOT, 'lib', 'event'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

const results = { passed: 0, failed: 0 };
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const STATE_DIR = () => path.join(brain.getBrainPath(), 'state');
function blockState() {
    fs.mkdirSync(brain.getBrainPath(), { recursive: true });
    try { fs.rmSync(STATE_DIR(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    fs.writeFileSync(STATE_DIR(), 'not a directory');
}
function unblockState() {
    try { fs.rmSync(STATE_DIR(), { force: true }); } catch (e) { /* best effort */ }
}
function collect(name) {
    const seen = [];
    event.on(name, (payload) => seen.push(payload));
    return seen;
}

const FILE = 'state/receipt-probe.json';

// ------------------------------------------------------------- the controls
test('control: a healthy persist lands and reports true', async () => {
    const saved = collect('state:saved');
    const ok = stateStore.persist({ moduleName: 'receipt', stateFile: FILE, data: { a: 1 } });
    assert.strictEqual(ok, true, 'a healthy persist must report true');
    assert.ok(saved.length >= 1, 'a healthy persist emitted no state:saved');
    const raw = JSON.parse(fs.readFileSync(path.join(brain.getBrainPath(), FILE), 'utf8'));
    assert.strictEqual(raw.kind, 'vant-protocol-state');
});

// -------------------------------------------------------------- the findings
test('a refused persist still reports false AND emits a receipt', async () => {
    const failed = collect('state:persist:failed');
    blockState();
    try {
        const ok = stateStore.persist({ moduleName: 'receipt', stateFile: FILE, data: { a: 2 } });
        assert.strictEqual(ok, false, 'a refused persist claimed success');
        assert.ok(failed.length >= 1, 'a refused persist emitted no state:persist:failed');
        assert.ok(failed[0].code, 'the receipt carries no error code: ' + JSON.stringify(failed[0]));
        assert.strictEqual(failed[0].moduleName, 'receipt');
    } finally {
        unblockState();
    }
});

test('a refused persistMerged emits the same receipt', async () => {
    const failed = collect('state:persist:failed');
    blockState();
    try {
        const ok = await stateStore.persistMerged({
            moduleName: 'receipt',
            stateFile: FILE,
            merge: () => {},
            serialize: () => ({ a: 3 })
        });
        assert.strictEqual(ok, false, 'a refused persistMerged claimed success');
        assert.ok(failed.length >= 1, 'a refused persistMerged emitted no state:persist:failed');
    } finally {
        unblockState();
    }
});

test('a refused clear emits a receipt (it used to be fully silent)', async () => {
    const failed = collect('state:clear:failed');
    const ok = stateStore.clear('../../etc/passwd');
    assert.strictEqual(ok, false, 'a refused clear claimed success');
    assert.ok(failed.length >= 1, 'a refused clear emitted no state:clear:failed');
    assert.ok(failed[0].code, 'the clear receipt carries no code');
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
