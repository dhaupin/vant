#!/usr/bin/env node
'use strict';
/**
 * Storage/cache hardening pins (T1085-style repair round).
 *
 * Gaps pinned here:
 *   S1 BrainStorage followed symlinked categories/files from get/write/list/
 *      query, escaping the brain root.
 *   S2 BrainStorage.has() skipped the read capability gate, agent isolation,
 *      and symlink/containment checks (existence oracle).
 *   S3 Cache maxPools was not enforced at zero or after configure() lowered it.
 *   S4 Cache.set() threw a raw TypeError for values with no JSON form.
 *   S5 A malformed snapshot manifest row (`files: [{}]`) reached path helpers
 *      and threw a raw TypeError instead of STORAGE_SNAPSHOT_CORRUPT, and a
 *      traversal path could steer deleteSnapshot/restoreSnapshot at files
 *      outside the snapshot data dir.
 *   S6 A symlink inside snapshot data cannot overwrite or delete a live file.
 *   S7 Snapshot manifest id/label/createdAt and duplicate file paths are
 *      validated typed; a forged id never enters listSnapshots().
 *   S8 A hostile manifest directory is skipped by listing/pruning and does
 *      not block later snapshots.
 *
 * Run: node tests/storage-cache-hardening.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { BrainStorage, FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
const errors = require(path.join(ROOT, 'lib', 'error'));

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}
function tmp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code ? e.code : String(e); }
}
function refCleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
}

console.log('\nSTORAGE / CACHE HARDENING\n');

check('S1 BrainStorage refuses symlinked category and note file for get/list/query/write', () => {
    const base = tmp('vant-brain-s1-');
    const outside = tmp('vant-brain-s1-out-');
    try {
        fs.mkdirSync(path.join(base, 'notes'), { recursive: true });
        fs.writeFileSync(path.join(base, 'notes', 'good.md'), 'INSIDE-SECRET');
        fs.writeFileSync(path.join(outside, 'secret.md'), 'OUTSIDE-SECRET');
        fs.writeFileSync(path.join(outside, 'pwn.md'), 'preexisting');
        fs.symlinkSync(outside, path.join(base, 'linkdir'));
        fs.symlinkSync(path.join(outside, 'secret.md'), path.join(base, 'notes', 'escape.md'));
        const b = new BrainStorage({ basePath: base });

        const refusedGet = (fn, label) => {
            const code = codeOf(fn);
            assert.ok(code === 'SECURITY_SYMLINK_ATTACK' || code === 'SECURITY_PATH_ESCAPE',
                label + ' (code=' + code + ')');
        };
        refusedGet(() => b.get('linkdir', 'secret.md'), 'get followed a symlinked category');
        refusedGet(() => b.get('notes', 'escape.md'), 'get followed a symlinked note file');
        assert.deepStrictEqual(b.list('linkdir'), [], 'list enumerated a symlinked category');
        assert.ok(!b.list('notes').includes('escape.md'), 'list exposed a symlinked note file');
        assert.strictEqual(b.query('OUTSIDE-SECRET').length, 0, 'query read an outside file through a symlink');
        assert.strictEqual(b.query('INSIDE-SECRET').length, 1, 'query control failed');
        assert.ok(!b.get('notes', null).includes('linkdir'), 'category listing exposed a symlinked dir');
        assert.deepStrictEqual(b.brainList('linkdir'), [], 'brainList enumerated a symlinked category');
        assert.deepStrictEqual(b.brainList('notes'), ['good.md'], 'brainList control failed');

        // POSIX and Windows separator forms are refused on all three helpers,
        // and non-string inputs fail closed (S6 cross-platform pin).
        const sepForms = ['notes/good.md', 'notes\\good.md', '../notes', 'notes/../notes', 'C:\\brain\\good.md'];
        for (const p of sepForms) {
            assert.strictEqual(b.brainHas(p), false, 'brainHas accepted separator path ' + p);
            assert.strictEqual(b.brainRead(p), null, 'brainRead accepted separator path ' + p);
            assert.deepStrictEqual(b.brainList(p), [], 'brainList accepted separator path ' + p);
        }
        for (const p of [null, undefined, 42]) {
            assert.strictEqual(b.brainHas(p), false, 'brainHas accepted non-string ' + p);
            assert.strictEqual(b.brainRead(p), null, 'brainRead accepted non-string ' + p);
            assert.deepStrictEqual(b.brainList(p), [], 'brainList accepted non-string ' + p);
        }

        const writeDirCode = codeOf(() => b.write('linkdir', 'escaped', 'ESCAPED'));
        assert.ok(writeDirCode === 'SECURITY_SYMLINK_ATTACK' || writeDirCode === 'SECURITY_PATH_ESCAPE',
            'write through symlinked category code=' + writeDirCode);
        assert.strictEqual(fs.readFileSync(path.join(outside, 'pwn.md'), 'utf8'), 'preexisting');
        assert.ok(!fs.existsSync(path.join(outside, 'escaped.md')));

        const writeFileCode = codeOf(() => b.write('notes', 'escape.md', 'OVERWRITTEN'));
        assert.strictEqual(writeFileCode, 'SECURITY_SYMLINK_ATTACK', 'write through symlinked file code=' + writeFileCode);
        assert.strictEqual(fs.readFileSync(path.join(outside, 'secret.md'), 'utf8'), 'OUTSIDE-SECRET');
    } finally {
        refCleanup(base);
        refCleanup(outside);
    }
});

check('S2 BrainStorage.has enforces read gate, agent isolation, and symlink checks', () => {
    const base = tmp('vant-brain-s2-');
    const outside = tmp('vant-brain-s2-out-');
    try {
        fs.mkdirSync(path.join(base, 'notes'), { recursive: true });
        fs.writeFileSync(path.join(base, 'notes', 'a.md'), 'A');
        fs.writeFileSync(path.join(outside, 'secret.md'), 'OUTSIDE');
        fs.symlinkSync(outside, path.join(base, 'linkdir'));
        fs.symlinkSync(path.join(outside, 'secret.md'), path.join(base, 'notes', 'escape.md'));
        const b = new BrainStorage({ basePath: base });

        assert.strictEqual(b.has('notes', 'a.md'), true, 'control present file');
        assert.strictEqual(b.has('notes', 'missing.md'), false, 'control absent file');
        assert.strictEqual(b.has('linkdir', 'secret.md'), false, 'has followed a symlinked dir');
        assert.strictEqual(b.has('notes', 'escape.md'), false, 'has followed a symlinked file');

        const iso = require(path.join(ROOT, 'lib', 'agent-isolation'));
        const realCheck = iso.checkPath;
        iso.checkPath = () => { throw new errors.VantError('isolated probe', { code: 'E_AGENT_ISOLATED', retryable: false }); };
        let isolated;
        try { isolated = b.has('notes', 'a.md'); } finally { iso.checkPath = realCheck; }
        assert.strictEqual(isolated, false, 'has bypassed the agent-isolation check');

        const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
        const prev = sandbox.defaultSandbox.getCapabilities();
        sandbox.defaultSandbox.setCapabilities({ canRead: false });
        let deniedCode = null;
        try { b.has('notes', 'a.md'); } catch (e) { deniedCode = e && e.code; }
        // setCapabilities marks the sandbox explicitly configured; the default
        // stub's raw canWrite is false, so grant the write used by later checks.
        sandbox.defaultSandbox.setCapabilities(Object.assign({}, prev, { canRead: true, canWrite: true }));
        assert.strictEqual(deniedCode, 'STORAGE_READ_DENIED', 'has bypassed canRead:false');
        assert.strictEqual(b.has('notes', 'a.md'), true, 'control after restoring canRead');
    } finally {
        refCleanup(base);
        refCleanup(outside);
    }
});

check('S3 Cache maxPools=0 means no pooling and configure() prunes lowered pools', () => {
    const zero = new Cache({ maxPools: 0 });
    assert.strictEqual(zero.acquire('p'), null, 'maxPools=0 still handed out a pooled buffer');
    assert.strictEqual(zero.createPool('p'), null, 'maxPools=0 still created a pool');
    assert.strictEqual(zero.bounds().pools, 0);
    assert.strictEqual(zero.bounds().maxPools, 0);

    const c = new Cache({ maxPools: 4 });
    for (const name of ['a', 'b', 'c', 'd']) assert.ok(c.acquire(name), 'setup acquire ' + name);
    assert.strictEqual(c.bounds().pools, 4);
    c.configure({ maxPools: 1 });
    assert.strictEqual(c.bounds().pools, 1, 'configure did not prune pools to maxPools=1');
    assert.strictEqual(c.bounds().poolEvictions, 3);
    assert.ok(c.acquire('d'), 'newest pool should survive the prune');
    c.configure({ maxPools: 0 });
    assert.strictEqual(c.bounds().pools, 0, 'configure did not clear pools at maxPools=0');
    assert.strictEqual(c.bounds().poolEvictions, 4);
    assert.strictEqual(c.acquire('d'), null, 'acquire pooled after maxPools was lowered to 0');
    assert.strictEqual(c.bounds().pools, 0);
});

check('S4 Cache.set refuses values with no JSON form using a typed VantError', () => {
    const c = new Cache({ enableCompression: false });
    const circular = { name: 'loop' };
    circular.self = circular;
    const noJson = [undefined, function probe() {}, Symbol('probe'), 10n, circular];
    for (const value of noJson) {
        let caught = null;
        try { c.set('bad', value); } catch (e) { caught = e; }
        assert.ok(caught instanceof errors.VantError, 'raw error for ' + typeof value + ': ' + caught);
        assert.strictEqual(caught.code, 'VAF_INPUT_INVALID', 'wrong code for ' + typeof value);
    }
    c.set('obj', { a: 1 });
    assert.deepStrictEqual(c.get('obj'), { a: 1 }, 'control object value');
    c.set('bool', false);
    assert.strictEqual(c.get('bool'), false, 'control boolean value');
});

check('S5 malformed or escaping snapshot manifest rows refuse typed for restore and delete', () => {
    const dir = tmp('vant-snap-s5-');
    try {
        const store = new FileStorage({ basePath: dir });
        store.write('a.md', 'alpha');
        const snap = store.snapshot('probe');
        store.write('victim.md', 'keep');
        const manifestPath = path.join(dir, '.snapshots', snap.id, 'manifest.json');
        const good = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const badRows = [
            [{}], [null], [42], [{ path: '' }], [{ path: 42 }], [{ path: 'a.md', size: 'bad' }],
            [{ path: '../../../victim.md' }], [{ path: 'a/../../outside.md' }],
            [{ path: '..\\\\..\\\\outside.md' }], [{ path: '/tmp/abs.md' }], [{ path: 'nul\0byte.md' }],
            'not-array'
        ];
        for (const rows of badRows) {
            fs.writeFileSync(manifestPath, JSON.stringify(Object.assign({}, good, { files: rows })));
            for (const op of ['restoreSnapshot', 'deleteSnapshot']) {
                let caught = null;
                try { store[op](snap.id); } catch (e) { caught = e; }
                assert.ok(caught instanceof errors.VantError, op + ' raw error for ' + JSON.stringify(rows) + ': ' + caught);
                assert.strictEqual(caught.code, 'STORAGE_SNAPSHOT_CORRUPT', op + ' code for ' + JSON.stringify(rows));
            }
        }
        assert.strictEqual(store.read('victim.md'), 'keep', 'a traversal manifest deleted or changed a live store file');
        assert.deepStrictEqual(store.listSnapshots(), [], 'listSnapshots should skip a corrupt manifest');
        fs.writeFileSync(manifestPath, JSON.stringify(good));
        store.write('a.md', 'changed');
        const r = store.restoreSnapshot(snap.id);
        assert.strictEqual(store.read('a.md'), 'alpha', 'control restore after fixing manifest');
        assert.strictEqual(r.restored, 1);
    } finally {
        refCleanup(dir);
    }
});

check('S6 a symlink inside snapshot data cannot overwrite or delete a live store file', () => {
    const dir = tmp('vant-snap-s6-');
    try {
        const store = new FileStorage({ basePath: dir });
        store.write('a.md', 'alpha');
        const snap = store.snapshot('probe');
        store.write('victim.md', 'keep');
        const dataFile = path.join(dir, '.snapshots', snap.id, 'data', 'a.md');
        fs.unlinkSync(dataFile);
        fs.symlinkSync(path.join(dir, 'victim.md'), dataFile);

        let restoreErr = null;
        try { store.restoreSnapshot(snap.id); } catch (e) { restoreErr = e; }
        assert.ok(restoreErr instanceof errors.VantError, 'restore raw error: ' + restoreErr);
        assert.strictEqual(restoreErr.code, 'SECURITY_SYMLINK_ATTACK', 'restore code: ' + restoreErr.code);
        assert.strictEqual(store.read('victim.md'), 'keep', 'restore followed a symlink to a live file');

        // deleteSnapshot removes the link itself, never the live target.
        const del = store.deleteSnapshot(snap.id);
        assert.strictEqual(del.ok, true, 'deleteSnapshot should remove the snapshot tree: ' + JSON.stringify(del));
        assert.strictEqual(store.read('victim.md'), 'keep', 'deleteSnapshot followed a symlink to a live file');
        assert.ok(!fs.existsSync(path.join(dir, '.snapshots', snap.id)), 'snapshot dir remained');
    } finally {
        refCleanup(dir);
    }
});

check('S7 snapshot manifest id, label, createdAt and duplicate paths refuse typed', () => {
    const dir = tmp('vant-snap-s7-');
    try {
        const store = new FileStorage({ basePath: dir });
        store.write('a.md', 'alpha');
        const snap = store.snapshot('probe');
        store.write('victim.md', 'keep');
        const manifestPath = path.join(dir, '.snapshots', snap.id, 'manifest.json');
        const good = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const badManifests = [
            ['traversal id', { id: '../../x' }],
            ['non-string id', { id: 42 }],
            ['mismatched id', { id: snap.id + '-other' }],
            ['traversal label', { label: '../../x' }],
            ['empty label', { label: '' }],
            ['non-string label', { label: 42 }],
            ['invalid createdAt', { createdAt: 'not-a-date' }],
            ['non-string createdAt', { createdAt: 42 }],
            ['duplicate paths', { files: [{ path: 'a.md' }, { path: 'a.md' }] }],
            ['duplicate normalized paths', { files: [{ path: 'a.md' }, { path: './a.md' }] }],
            ['dot-only path', { files: [{ path: '.' }] }]
        ];
        for (const [label, patch] of badManifests) {
            fs.writeFileSync(manifestPath, JSON.stringify(Object.assign({}, good, patch)));
            for (const op of ['restoreSnapshot', 'deleteSnapshot']) {
                let caught = null;
                try { store[op](snap.id); } catch (e) { caught = e; }
                assert.ok(caught instanceof errors.VantError, op + ' raw error for ' + label + ': ' + caught);
                assert.strictEqual(caught.code, 'STORAGE_SNAPSHOT_CORRUPT', op + ' code for ' + label);
            }
            assert.deepStrictEqual(store.listSnapshots(), [], 'listSnapshots listed ' + label);
        }
        assert.strictEqual(store.read('victim.md'), 'keep', 'a bad manifest changed a live store file');
        assert.ok(fs.existsSync(path.join(dir, '.snapshots', snap.id, 'manifest.json')), 'refused delete removed the snapshot');
        fs.writeFileSync(manifestPath, JSON.stringify(good));
        store.write('a.md', 'changed');
        assert.strictEqual(store.restoreSnapshot(snap.id).restored, 1, 'control restore after fixing manifest');
        assert.strictEqual(store.read('a.md'), 'alpha');
    } finally {
        refCleanup(dir);
    }
});

check('S8 a hostile manifest directory is skipped by listing and pruning without blocking snapshots', () => {
    const dir = tmp('vant-snap-s8-');
    try {
        const store = new FileStorage({ basePath: dir, maxSnapshots: 2 });
        store.write('a.md', 'v1');
        const one = store.snapshot('one');
        const two = store.snapshot('two');
        // Forged directory: safe directory name, hostile manifest id.
        const evilDir = path.join(dir, '.snapshots', 'evil');
        fs.mkdirSync(path.join(evilDir, 'data'), { recursive: true });
        fs.writeFileSync(path.join(evilDir, 'manifest.json'), JSON.stringify({
            id: '../../escape', label: 'probe', createdAt: new Date().toISOString(), files: [{ path: 'a.md' }]
        }));
        store.write('a.md', 'v3');
        const three = store.snapshot('three');
        assert.ok(three && three.id && three.pruned >= 1, 'snapshot with hostile dir present did not prune cleanly: ' + JSON.stringify(three));
        const listed = store.listSnapshots();
        assert.strictEqual(listed.length, 2, 'listing counted the hostile manifest: ' + JSON.stringify(listed));
        assert.ok(listed.some((s) => s.id === three.id), 'new snapshot missing from list');
        assert.ok(!listed.some((s) => s.id === '../../escape'), 'forged id entered listSnapshots');
        assert.ok(listed.every((s) => s.id === one.id || s.id === two.id || s.id === three.id), 'unexpected snapshot id listed');
        let caught = null;
        try { store.deleteSnapshot('evil'); } catch (e) { caught = e; }
        assert.ok(caught instanceof errors.VantError && caught.code === 'STORAGE_SNAPSHOT_CORRUPT',
            'deleteSnapshot on hostile manifest should refuse typed: ' + caught);
        assert.strictEqual(store.listSnapshots().length, 2, 'hostile delete changed the good snapshot list');
    } finally {
        refCleanup(dir);
    }
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
process.exit(failed > 0 ? 1 : 0);
