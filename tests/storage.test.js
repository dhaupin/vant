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
                s.read('sub') === null,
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

// ConfigStorage.set() walked dotted keys with obj = obj[part]: '__proto__.x'
// or 'constructor.prototype.x' landed on Object.prototype. transform.restore
// replays every key of a backup's configStorage section through set(), so a
// crafted backup polluted every object in the restoring process.
test('config storage: dotted keys cannot reach Object.prototype', () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cfgstore-'));
    try {
        const { ConfigStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const c = new ConfigStorage({ filePath: path.join(dir, 'vant.config.js') });
        for (const k of ['__proto__.vantPolluted', 'constructor.prototype.vantPolluted']) {
            try { c.set(k, true); } catch (e) { /* refusal is the fix */ }
        }
        const polluted = ({}).vantPolluted !== undefined;
        delete Object.prototype.vantPolluted; // never leak into later pins
        c.set('storage.autoSync', true);
        return { success: !polluted && c.get('storage.autoSync') === true, error: 'polluted=' + polluted };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// IslandStorage joined the island NAME into a file path unchecked, and
// transform.restore replays a backup's islandState keys through set(): a
// crafted '../../x' key wrote x.json OUTSIDE the store.
test('island storage: names cannot escape the island store', () => {
    const fs = require('fs');
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-islandstore-'));
    try {
        const { IslandStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const isl = new IslandStorage({ basePath: path.join(tmp, 'models', 'private', 'vant') });
        let refused = false;
        try { isl.set('../../../escaped-island', { pwned: true }); } catch (e) { refused = true; }
        const escaped = fs.existsSync(path.join(tmp, 'escaped-island.json'));
        isl.set('github', { ok: 1 });
        const roundTrip = isl.has('github') && isl.get('github').ok === 1 && isl.get('../../../escaped-island') === null;
        return { success: refused && !escaped && roundTrip, error: JSON.stringify({ refused, escaped, roundTrip }) };
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

// BrainStorage.write() mkdir'ed the RAW category before _getFilePath ran its
// traversal check: a refused '../../..' category still created a directory
// OUTSIDE the brain root.
test('brain storage: a refused traversal category creates nothing outside the root', () => {
    const fs = require('fs');
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brainstore-'));
    try {
        const { BrainStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const b = new BrainStorage({ basePath: path.join(tmp, 'models', 'private', 'vant') });
        let refused = false;
        try { b.write('../../../escaped-dir', 'k', 'x'); } catch (e) { refused = /traversal/i.test(e.message); }
        const escaped = fs.existsSync(path.join(tmp, 'escaped-dir'));
        return { success: refused && !escaped, error: 'refused=' + refused + ' escapedDirCreated=' + escaped };
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

// VectorStorage's local fallback hashes text through lib/hash; the Wave D
// split left require('./hash') relative to lib/storage/ (no such file), so
// every sync add()/search() threw "Cannot find module './hash'".
test('vector storage: local add() + search() work without a connector', () => {
    const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage'));
    const v = new VectorStorage();
    v.add('doc-a', 'the quick brown fox');
    v.add('doc-b', 'an unrelated sentence');
    const hits = v.search('the quick brown fox', { topK: 1 });
    return { success: hits.length === 1 && hits[0].id === 'doc-a', error: JSON.stringify(hits) };
});

// ReposStorage.pull() referenced getStorage/audit, which the Wave D split
// never bound in lib/storage/remote.js: `vant repos --pull` threw a
// ReferenceError instead of honoring the storage.autoSync opt-in gate.
asyncTest('repos seat: pull answers the autoSync gate (no ReferenceError)', async () => {
    const fs = require('fs');
    const os = require('os');
    const tmpRepos = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-repos-'));
    try {
        const { ReposStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const repos = new ReposStorage({ reposDir: tmpRepos });
        repos.register('vant', 'https://github.com/dhaupin/vant');
        await repos.mount('vant');
        let err = null;
        let out = null;
        try { out = await repos.pull(); } catch (e) { err = e; }
        // autoSync defaults to false: the documented refusal, never a crash.
        const gated = err && !(err instanceof ReferenceError) && /Auto-sync disabled/.test(err.message);
        const pulled = !err && Array.isArray(out);
        return { success: gated || pulled, error: err ? err.constructor.name + ': ' + err.message : JSON.stringify(out) };
    } finally {
        fs.rmSync(tmpRepos, { recursive: true, force: true });
    }
});

// StateStorage's object-form setCurrent()/setStatic() sanitize through
// _sanitizeObject(), which called a bare `_vaf` the Wave D split never
// carried into lib/storage/state.js -- every object-form call threw
// ReferenceError. The sanitizer must also still strip __proto__.
test('state storage: object-form setCurrent/setStatic persist (and stay sanitized)', () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-statestore-'));
    try {
        const { StateStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const s = new StateStorage({ privatePath: path.join(dir, 'p', '.state.json'), publicPath: path.join(dir, 'q', '.state.json') });
        s.setCurrent(JSON.parse('{"task":"probe","__proto__":{"polluted":true}}'));
        s.setStatic({ tier: 'v1' });
        const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'p', '.state.json'), 'utf8'));
        const ok = s.getCurrent('task') === 'probe' && s.getStatic('tier') === 'v1' &&
            onDisk.current.task === 'probe' && ({}).polluted === undefined &&
            !Object.prototype.hasOwnProperty.call(onDisk.current, '__proto__');
        return { success: ok, error: JSON.stringify(onDisk) };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// _cosineSimilarity divided 0/0 for a zero vector (embed returns all-zero
// vectors for stopword-only text like "a b"), scoring the doc NaN; NaN
// poisons the sort comparator, so a zero-vector doc outranked an exact match.
asyncTest('vector storage: a zero-vector doc cannot outrank an exact match', async () => {
    const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage'));
    const v = new VectorStorage();
    await v.addAsync('zero', 'a b');
    await v.addAsync('good', 'hello world vant memory');
    const hits = await v.searchAsync('hello world vant memory', { topK: 2 });
    const ok = hits[0].id === 'good' && hits.every(h => Number.isFinite(h.score));
    return { success: ok, error: JSON.stringify(hits.map(h => [h.id, h.score])) };
});

// BrainStorage.write() stores 'day' as day.md, but append() read the bare
// key ('day' -> null) and wrote existing('') + content through write():
// every append to a write()-created entry replaced the file's contents.
test('brain storage: append() extends a write()-created entry instead of replacing it', () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brainappend-'));
    try {
        const { BrainStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const b = new BrainStorage({ basePath: dir });
        b.write('notes', 'day', 'line1\n');
        b.append('notes', 'day', 'line2\n');
        const got = fs.readFileSync(path.join(dir, 'notes', 'day.md'), 'utf8');
        return { success: got === 'line1\nline2\n', error: JSON.stringify(got) };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// StateStorage.get*() read from disk, but set*() wrote back the snapshot
// taken at construction: a second instance's set() erased every key the
// first had saved since (lost update across instances / processes).
test('state storage: set() on one instance keeps keys another instance saved', () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-statelost-'));
    try {
        const { StateStorage } = require(path.join(ROOT, 'lib', 'storage'));
        const opts = { privatePath: path.join(dir, 'p.json'), publicPath: path.join(dir, 'q.json') };
        const a = new StateStorage(opts);
        const b = new StateStorage(opts);
        a.set('task', 'A');
        b.setStatic('tier', 'v1');
        const ok = a.get('task') === 'A' && a.getStatic('tier') === 'v1';
        return { success: ok, error: fs.readFileSync(opts.privatePath, 'utf8') };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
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