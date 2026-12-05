#!/usr/bin/env node
/**
 * Audit round 39 pins - the connector-backed store's DELETE direction.
 *
 * A connector-backed VectorStorage is a REMOTE store: its answer is the answer,
 * in both directions. `delete()` used to fall through to the local map when the
 * connector had no `delete` (answering `false` for a row that may still exist
 * remotely), and returned a `{ error }` answer as though it were a result.
 *
 *   V1  a connector without `delete` refuses TYPED and nothing is touched
 *   V2  a connector WITH `delete` still deletes and answers success
 *   V3  a `{ error }` answer from a remote delete is named, not returned
 *   V4  an async delete through the SYNC surface still refuses (unchanged)
 *   V5  CONTROL: a local-only store's add/delete/delete-again contract
 *   V6  the module exposes no other bulk mutator that could hide the same gap
 */

'use strict';

const assert = require('assert');
const path = require('path');

require('./scratch-brain').scratchBrain('r39vec-' + Date.now().toString(36));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const { VectorStorage } = require(path.join(__dirname, '..', 'lib', 'storage', 'vector'));

function codeOf(fn) {
    try {
        const value = fn();
        return { threw: false, value };
    } catch (e) {
        return { threw: true, code: e && e.code, message: e && e.message };
    }
}

const seen = [];
const connectorWithoutDelete = {
    name: 'no-delete-lane',
    add: () => true,
    search: () => []
};

const connectorWithDelete = {
    name: 'can-delete-lane',
    add: () => true,
    search: () => [],
    delete: (id) => { seen.push(id); return true; }
};

check('V39-1 a connector without delete refuses typed, and the local map is untouched', () => {
    const store = new VectorStorage();
    store.connect(connectorWithoutDelete);
    const r = codeOf(() => store.delete('doc-1'));
    assert.strictEqual(r.threw, true,
        'delete answered ' + JSON.stringify(r.value) + ' instead of refusing');
    assert.strictEqual(r.code, 'E_VECTOR_DELETE_UNSUPPORTED',
        'refused with ' + r.code + ', expected E_VECTOR_DELETE_UNSUPPORTED');
    assert.strictEqual(store._data.size, 0,
        'the refused delete touched the local map');
});

check('V39-2 a connector WITH delete still deletes and answers success', () => {
    seen.length = 0;
    const store = new VectorStorage();
    store.connect(connectorWithDelete);
    const r = codeOf(() => store.delete('doc-2'));
    assert.strictEqual(r.threw, false, 'a supported delete refused: ' + r.message);
    assert.deepStrictEqual(seen, ['doc-2'], 'the connector was not asked to delete');
    assert.strictEqual(r.value, true, 'the delete answered ' + JSON.stringify(r.value));
});

check('V39-3 a { error } answer from a remote delete is named, not returned', () => {
    const store = new VectorStorage();
    store.connect({
        name: 'erroring-lane',
        add: () => true,
        search: () => [],
        delete: () => ({ error: 'remote refused the delete' })
    });
    const r = codeOf(() => store.delete('doc-3'));
    assert.strictEqual(r.threw, true,
        'a remote failure was returned as ' + JSON.stringify(r.value));
    assert.ok(/remote refused the delete/.test(String(r.message)),
        'the refusal does not name the remote error: ' + r.message);
    assert.strictEqual(r.code, 'STORAGE_ERROR',
        'refused with ' + r.code + ', expected STORAGE_ERROR');
});

check('V39-4 an async delete through the sync surface still refuses', () => {
    const store = new VectorStorage();
    store.connect({
        name: 'async-lane',
        add: () => true,
        search: () => [],
        delete: () => Promise.resolve(true)
    });
    const r = codeOf(() => store.delete('doc-4'));
    assert.strictEqual(r.threw, true, 'an async connector delete was accepted by the sync surface');
    assert.strictEqual(r.code, 'STORAGE_FORMAT_INVALID',
        'refused with ' + r.code + ', expected STORAGE_FORMAT_INVALID');
});

check('V39-5 CONTROL: a local-only store keeps its add/delete contract', () => {
    const store = new VectorStorage();
    assert.strictEqual(store.add('a', 'hello world'), true, 'local add failed');
    assert.strictEqual(store.delete('a'), true, 'local delete of a present row did not answer true');
    assert.strictEqual(store.delete('a'), false, 'local delete of a missing row did not answer false');
});

check('V39-6 no other bulk mutator can hide the same gap', () => {
    const names = Object.getOwnPropertyNames(VectorStorage.prototype);
    for (const risky of ['clear', 'clearAsync', 'deleteMany', 'removeAll']) {
        assert.ok(!names.includes(risky),
            'VectorStorage gained ' + risky + '() - it needs the same connector check as delete()');
    }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
