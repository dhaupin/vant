#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-storage');

/**
 * Storage Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { brainPath, activeBrainName } = require('./brain-path');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };
const _asyncTests = [];

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

async function asyncTest(name, fn) {
    _asyncTests.push({ name, fn });
}

async function _runAsyncTests() {
    for (const { name, fn } of _asyncTests) {
        try {
            const result = await fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
}

console.log('\n💾 STORAGE MODULE TESTS\n');

// ============================================
// LOAD
// ============================================

test('storage module loads', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: !!Storage };
});

test('storage has get function', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.get === 'function' };
});

test('storage has FileStorage', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: !!Storage.FileStorage };
});

test('storage has BrainStorage', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: !!Storage.BrainStorage };
});

test('storage has VectorStorage', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: !!Storage.VectorStorage };
});

test('storage has ConfigStorage', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: !!Storage.ConfigStorage };
});

test('storage has version', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.version === 'string' };
});

test('storage has getLayerStatus', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.getLayerStatus === 'function' };
});

test('storage has isOperationAllowed', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.isOperationAllowed === 'function' };
});

test('storage has getStatus', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.getStatus === 'function' };
});

// ============================================
// GET
// ============================================

test('storage.get works for brain type', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const brain = Storage.get('brain');
    return { success: !!brain || brain === null };
});

test('storage.get works for vector type', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const vector = Storage.get('vector');
    return { success: !!vector || vector === null };
});

// ============================================
// STATUS
// ============================================

test('getStatus returns object', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const status = Storage.getStatus();
    return { success: typeof status === 'object' };
});

test('getLayerStatus returns object', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const status = Storage.getLayerStatus();
    return { success: typeof status === 'object' };
});

// ============================================
// PERMISSIONS
// ============================================

test('isOperationAllowed returns object', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const result = Storage.isOperationAllowed('read');
    return { success: typeof result === 'object' };
});

// ============================================
// MULTIBRAIN STACK TESTS
// ============================================

console.log('\n📚 STACK SUPPORT TESTS\n');

test('storage has listStack function', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.listStack === 'function' };
});

test('storage has readStack function', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.readStack === 'function' };
});

test('storage has existsStack function', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.existsStack === 'function' };
});

test('storage has getStackStats function', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.getStackStats === 'function' };
});

test('listStack returns array', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const files = Storage.listStack();
    return { success: Array.isArray(files) };
});

test('existsStack returns object', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const result = Storage.existsStack('nonexistent');
    return { success: typeof result === 'object' };
});

test('getStackStats returns object with source stack', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const stats = Storage.getStackStats();
    return { success: stats && stats.source === 'stack' };
});

// ============================================
// 0.8.6 PIPELINE-BACKED VARIANTS
// ============================================
asyncTest('storage: readSecured returns content for existing file', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    const content = await s.readSecured('identity.md');
    return { success: typeof content === 'string' && content.length > 0 };
});

asyncTest('storage: readSecured returns null for missing file', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    const content = await s.readSecured('does-not-exist-' + Date.now() + '.md');
    return { success: content === null };
});

asyncTest('storage: writeSecured writes and readSecured reads back', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const tmpBase = brainPath('.test-tmp');
    require('fs').mkdirSync(tmpBase, { recursive: true });
    const s = Storage.get('file', { basePath: tmpBase });
    const f = 'pipeline-test-' + Date.now() + '.md';
    try {
        const wrote = await s.writeSecured(f, 'hello pipeline');
        if (!wrote) return { success: false, error: 'writeSecured returned falsy' };
        const back = await s.readSecured(f);
        return { success: back === 'hello pipeline' };
    } finally {
        try { s.deleteSecured(f); } catch (e) {}
        try { require('fs').rmdirSync(tmpBase); } catch (e) {}
    }
});

asyncTest('storage: deleteSecured removes a file', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const tmpBase = brainPath('.test-tmp');
    require('fs').mkdirSync(tmpBase, { recursive: true });
    const s = Storage.get('file', { basePath: tmpBase });
    const f = 'pipeline-delete-' + Date.now() + '.md';
    try {
        await s.writeSecured(f, 'tmp');
        const removed = await s.deleteSecured(f);
        const still = await s.readSecured(f);
        return { success: removed === true && still === null };
    } finally {
        try { s.delete(f); } catch (e) {}
        try { require('fs').rmdirSync(tmpBase); } catch (e) {}
    }
});

asyncTest('storage: listSecured returns array', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    const result = await s.listSecured('*.md');
    return { success: Array.isArray(result) };
});

asyncTest('storage: Secured variants throw on path traversal', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    let blocked = false;
    try {
        await s.readSecured('../../../etc/passwd');
    } catch (e) {
        blocked = e.message.includes('blocked') || e.message.includes('Path');
    }
    return { success: blocked, error: blocked ? null : 'expected path-traversal block' };
});

// ==================== 0.8.6 SAFE-BY-DEFAULT ====================

test('storage module exports readRaw', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.readRaw === 'function' };
});

test('storage module exports writeRaw', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.writeRaw === 'function' };
});

test('storage module exports deleteRaw', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.deleteRaw === 'function' };
});

test('storage module exports listRaw', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof Storage.listRaw === 'function' };
});

test('FileStorage has readRaw method', () => {
    const { FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof FileStorage.prototype.readRaw === 'function' };
});

test('FileStorage has writeRaw method', () => {
    const { FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof FileStorage.prototype.writeRaw === 'function' };
});

test('FileStorage has deleteRaw method', () => {
    const { FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof FileStorage.prototype.deleteRaw === 'function' };
});

test('FileStorage has listRaw method', () => {
    const { FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
    return { success: typeof FileStorage.prototype.listRaw === 'function' };
});

test('safe read still works (VAF check, not blocked)', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    const content = s.read('identity.md');
    return { success: typeof content === 'string' && content.length > 0 };
});

test('safe read blocks path traversal', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    let blocked = false;
    try {
        s.read('../../../etc/passwd');
    } catch (e) {
        blocked = e.message.includes('blocked') || e.message.includes('Path');
    }
    return { success: blocked, error: blocked ? null : 'expected path-traversal block' };
});

test('readRaw does NOT block path traversal (explicit unsafe)', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    // readRaw should not throw on traversal; it either returns the content
    // or null. The point is it does not do the vaf check.
    let threw = false;
    
    try {
        _result = s.readRaw('../../../etc/passwd');
    } catch (e) {
        threw = true;
    }
    return { success: !threw, error: threw ? 'readRaw should not throw on traversal' : null };
});

asyncTest('readSecured throws on path traversal', async () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const s = Storage.get('file', { basePath: path.join(ROOT, 'models', 'public', 'vant') });
    let blocked = false;
    try {
        await s.readSecured('../../../etc/passwd');
    } catch (e) {
        blocked = true;
    }
    return { success: blocked, error: blocked ? null : 'readSecured should block traversal' };
});

// (wave 14) the repos seat's first native grade (was typeof-only in the
// coverage smoke battery): the mount registry against a THROWAWAY
// reposDir - the sweep's own models tree is never touched.
asyncTest('repos seat: register writes the url into the registry', async () => {
    const fs = require('fs');
    const os = require('os');
    const tmpRepos = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-repos-'));
    const ReposStorage = require(path.join(ROOT, 'lib', 'storage')).ReposStorage;
    const repos = new ReposStorage({ reposDir: tmpRepos });
    const ok = repos.register('vant', 'https://github.com/dhaupin/vant', { branch: 'axolotl' }) === true;
    const stored = JSON.parse(fs.readFileSync(path.join(tmpRepos, 'config.json'), 'utf8'));
    const saved = stored.repos.vant && stored.repos.vant.url === 'https://github.com/dhaupin/vant' && stored.repos.vant.branch === 'axolotl';
    fs.rmSync(tmpRepos, { recursive: true, force: true });
    return { success: ok && saved };
});

asyncTest('repos seat: mount of an unknown name answers null (not a throw)', async () => {
    const fs = require('fs');
    const os = require('os');
    const tmpRepos = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-repos-'));
    const ReposStorage = require(path.join(ROOT, 'lib', 'storage')).ReposStorage;
    const repos = new ReposStorage({ reposDir: tmpRepos });
    return { success: (await repos.mount('ghost')) === null };
});

asyncTest('repos seat: mount flags the repo mounted and unmount clears it', async () => {
    const fs = require('fs');
    const os = require('os');
    const tmpRepos = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-repos-'));
    const ReposStorage = require(path.join(ROOT, 'lib', 'storage')).ReposStorage;
    const repos = new ReposStorage({ reposDir: tmpRepos });
    repos.register('vant', 'https://github.com/dhaupin/vant');
    const record = await repos.mount('vant');
    const afterMount = JSON.parse(fs.readFileSync(path.join(tmpRepos, 'config.json'), 'utf8'));
    const mountedOk = record && record.url === 'https://github.com/dhaupin/vant' && afterMount.mounted.includes('vant');
    const unmounted = repos.unmount('vant') === true;
    const afterUnmount = JSON.parse(fs.readFileSync(path.join(tmpRepos, 'config.json'), 'utf8'));
    const clearedOk = unmounted && afterUnmount.mounted.length === 0;
    fs.rmSync(tmpRepos, { recursive: true, force: true });
    return { success: mountedOk && clearedOk };
});

// perf(storage): has()/read() answer existence from the containment lstat
// instead of a second existsSync probe (and a miss no longer throws ENOENT).
// The verdicts must be the old ones for present / absent / final symlink /
// dangling symlink / symlinked dir / file-as-dir (ENOTDIR) paths.
asyncTest('FileStorage has()/read() verdicts unchanged, one existence probe', async () => {
    const fs = require('fs');
    const os = require('os');
    const { FileStorage } = require(path.join(ROOT, 'lib', 'storage'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-has-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-has-out-'));
    try {
        fs.mkdirSync(path.join(base, 'sub'));
        fs.writeFileSync(path.join(base, 'sub', 'a.md'), 'A');
        fs.writeFileSync(path.join(base, 'plain'), 'P');
        fs.writeFileSync(path.join(outside, 'x.md'), 'X');
        fs.symlinkSync(path.join(base, 'sub', 'a.md'), path.join(base, 'sub', 'link.md'));
        fs.symlinkSync(path.join(base, 'sub', 'gone.md'), path.join(base, 'sub', 'dangling.md'));
        fs.symlinkSync(outside, path.join(base, 'linkdir'));
        const s = new FileStorage({ basePath: base });
        const throws = (f) => { try { f(); return false; } catch (e) { return /Security/.test(e.message); } };
        const origExists = fs.existsSync;
        let probes = 0;
        fs.existsSync = function () { probes++; return origExists.apply(this, arguments); };
        let verdicts;
        try {
            verdicts = [
                s.has('sub/a.md') === true,
                s.has('sub/missing.md') === false,
                s.has('missing-dir/x.md') === false,
                s.has('sub/link.md') === false,
                s.has('sub/dangling.md') === false,
                s.has('linkdir/x.md') === false,
                s.read('sub/a.md') === 'A',
                s.read('sub/missing.md') === null,
                throws(() => s.read('sub/link.md')),
                throws(() => s.read('sub/dangling.md')),
                throws(() => s.read('linkdir/x.md'))
            ];
        } finally { fs.existsSync = origExists; }
        // ENOTDIR (a file used as a dir) is an ignored lstat error: still absent
        const enotdir = s.has('plain/x.md') === false && s.read('plain/x.md') === null;
        // base: one existsSync per has()/read() that passed the checks (5)
        return { success: verdicts.every(Boolean) && enotdir && probes === 0,
            error: `verdicts=${verdicts.map(Number).join('')} enotdir=${enotdir} existsSync probes=${probes}` };
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

// ============================================
// SUMMARY
// ============================================

async function _printResults() {
    await _runAsyncTests();
    
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Skipped: ${results.skipped}`);
    console.log(`  Total:   ${results.passed + results.failed + results.skipped}`);

    process.exit(results.failed > 0 ? 1 : 0);
}

_printResults();