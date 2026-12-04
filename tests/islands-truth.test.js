#!/usr/bin/env node
/**
 * Islands TRUTH gates (lib/islands.js, 2026-12-04)
 *
 * One class, six faces: the module answered about a table that had nothing to do
 * with the install, and then wrote that table over the install.
 *
 *   - `_getManifestSync()` was DEFAULTS ONLY: seeded once, never read the brain's
 *     manifest, and it aliased DEFAULT_ISLANDS. So every sync surface (`getAvailable`,
 *     `findTriggers`, `bin/islands list`, `globalScript status`) reported the ten
 *     built-ins while `getManifest()` fetched the real file and threw it away.
 *   - the first MUTATION wrote that defaults-only object to disk, destroying every
 *     island the brain had declared. Measured: a manifest declaring `custom` came
 *     back as the ten defaults after `enableIsland('identity')`.
 *   - a manifest that could not be read fell back to defaults SILENTLY, so a corrupt
 *     file read as a brain with no islands, and the next write replaced it.
 *   - `enabled` was written by enableIsland/disableIsland and read by NOTHING: a
 *     disabled island still loaded and still auto-hydrated.
 *   - `bulkCreate`/`bulkDelete` counted ATTEMPTS (`created: results.length`), so an
 *     island that already existed counted as created.
 *   - `save()` fired-and-forgot the manifest write, so a manifest that failed to
 *     update left the island data on disk with the process reporting success.
 *
 * Pins: I1..I7, each proved to FAIL on the reverted lib/islands.js (pre-fix values
 * are quoted in the failure text), plus I8 as the control that holds both ways.
 * Every pin drives the real module in a throwaway cwd (the manifest root is
 * cwd-anchored) and cross-process pins use real child processes - nothing here is
 * mocked except I7's write failure, which is a real directory where the manifest
 * file belongs.
 *
 * Run: node tests/islands-truth.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// The manifest root and the brain path are both cwd-anchored (lib/islands.js
// computes _islandsModelRoot from process.cwd()), so a scratch cwd keeps this
// suite out of the checkout entirely.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-islands-truth-'));
const BRAIN = 'isl-' + process.pid.toString(36);
const PRIVATE = path.join(SANDBOX, 'models', 'private');
const MANIFEST = path.join(PRIVATE, 'islands.json');

fs.mkdirSync(PRIVATE, { recursive: true });
process.chdir(SANDBOX);
process.env.VANT_BRAIN = BRAIN;

const islands = require(path.join(ROOT, 'lib', 'islands'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function writeManifest(islandMap, extra = {}) {
    fs.writeFileSync(MANIFEST, JSON.stringify({
        version: '1.0',
        islands: islandMap,
        loaded: [],
        hydrated: [],
        ...extra
    }, null, 2));
}

function customOnly() {
    return { custom: { name: 'Custom', type: 'static', source: 'corpus', triggers: ['kustom'] } };
}

/** Run a snippet in a fresh process with the same scratch cwd + brain. */
function child(body) {
    const script = `
        const islands = require(${JSON.stringify(path.join(ROOT, 'lib', 'islands'))});
        (async () => { ${body} })().catch((e) => { console.log(JSON.stringify({ __error: e.code || e.message })); });
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: SANDBOX,
        env: { ...process.env, VANT_BRAIN: BRAIN },
        encoding: 'utf8',
        timeout: 60000
    });
    const line = String(r.stdout || '').split('\n').filter((l) => l.trim().startsWith('{')).pop();
    try { return JSON.parse(line); } catch (e) { return { __error: 'no json from child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(-200) }; }
}

function onDisk() {
    try { return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (e) { return null; }
}

console.log('\n🏝️  ISLANDS TRUTH (lib/islands.js)\n');

(async () => {
    // ------------------------------------------------------------------ I1 ---
    // The sync surfaces must answer about THIS brain's manifest. Pre-fix the
    // cache never read the file: getAvailable() was the ten defaults, a custom
    // trigger matched nothing, and getStatus().count was 10.
    writeManifest(customOnly());
    const i1 = child(`
        const keys = islands.getAvailable().map((i) => i.key);
        const status = islands.getStatus();
        console.log(JSON.stringify({ keys, triggers: islands.findTriggers('kustom'), count: status.count, state: status.manifestState }));
    `);
    report('I1 the sync surfaces read the brain manifest (custom island, trigger, count)',
        !!i1 && !i1.__error && i1.keys.includes('custom') && i1.triggers.includes('custom')
            && i1.count === i1.keys.length && i1.state === 'loaded',
        JSON.stringify(i1) + ' (pre-fix: defaults only, trigger [], count 10)');

    // ------------------------------------------------------------------ I2 ---
    // A mutation must not write a defaults-only table over the install. Pre-fix
    // `enableIsland('identity')` replaced the manifest with the ten defaults and
    // `custom` was gone from disk.
    const i2 = child(`
        const before = islands.enableIsland('identity');
        console.log(JSON.stringify({ before }));
    `);
    const after2 = onDisk();
    report('I2 a mutation does not clobber the islands the brain declared',
        !!after2 && !!after2.islands && !!after2.islands.custom && !!i2 && !i2.__error,
        'after enableIsland: ' + JSON.stringify(after2 && Object.keys(after2.islands || {})) + ' (pre-fix: custom destroyed)');

    // ------------------------------------------------------------------ I3 ---
    // A manifest that cannot be parsed is recoverable by hand and must never be
    // replaced. Pre-fix: createIsland threw nothing and the file became the
    // ten defaults, so the user's declaration was gone.
    fs.writeFileSync(MANIFEST, '{broken');
    const i3 = child(`
        const manifest = await islands.getManifest();
        let thrown = null;
        try { islands.createIsland('after-corrupt'); } catch (e) { thrown = e.code; }
        console.log(JSON.stringify({ thrown, degraded: manifest.degraded, state: manifest.manifestState, keys: islands.getAvailable().map((k) => k.key) }));
    `);
    const fileAfter3 = fs.readFileSync(MANIFEST, 'utf8');
    report('I3 a corrupt manifest refuses writes, is preserved, and reads as degraded',
        !!i3 && i3.thrown === 'E_ISLAND_MANIFEST_UNREADABLE' && i3.degraded === true
            && i3.state === 'corrupt' && fileAfter3 === '{broken'
            && Array.isArray(i3.keys) && i3.keys.length > 0,
        JSON.stringify(i3) + ' file=' + JSON.stringify(fileAfter3) + ' (pre-fix: no throw, file replaced)');

    // ------------------------------------------------------------------ I4 ---
    // `enabled` must mean something. Pre-fix: disableIsland reported success,
    // status() had no `enabled` field, load() returned data anyway and
    // findTriggers still matched the prompt trigger.
    writeManifest(customOnly());
    const i4 = child(`
        islands.disableIsland('custom');
        const st = await islands.status('custom');
        let loadErr = null, loaded = null;
        try { loaded = await islands.load('custom'); } catch (e) { loadErr = e.code; }
        const triggers = islands.findTriggers('kustom');
        const summary = islands.getStatus();
        islands.enableIsland('custom');
        let loadAfter = null, afterErr = null;
        try { loadAfter = await islands.load('custom'); } catch (e) { afterErr = e.code; }
        console.log(JSON.stringify({ enabled: st.enabled, exists: st.exists, loadErr, loaded: loaded === null ? 'null' : 'data',
            triggers, disabledCount: summary.disabled, loadAfter: loadAfter === null ? 'null' : 'ok', afterErr }));
    `);
    // The discriminator is the REFUSAL, not the payload: this island has no
    // corpus file in the scratch brain, so load() answers null on both trees - but
    // only the fixed tree says WHY. Pre-fix `loadErr` was null (the disabled
    // island was loaded exactly like an enabled one) and `enabled` was undefined.
    report('I4 a disabled island is refused by load, named by status, skipped by triggers, and enable clears the refusal',
        !!i4 && i4.enabled === false && i4.exists === true && i4.loadErr === 'E_ISLAND_DISABLED'
            && Array.isArray(i4.triggers) && !i4.triggers.includes('custom')
            && i4.disabledCount === 1 && i4.afterErr === null && i4.loadAfter === 'null',
        JSON.stringify(i4) + ' (pre-fix: enabled undefined, loadErr null, trigger still matched)');

    // ------------------------------------------------------------------ I5 ---
    // Bulk counts must count what happened. Pre-fix: two islands, one already
    // present, answered created: 2 with failed: undefined.
    writeManifest(customOnly());
    const i5 = child(`
        const created = islands.bulkCreate([{ name: 'custom' }, { name: 'fresh-' + process.pid }]);
        const removed = islands.bulkDelete(['never-existed', 'fresh-' + process.pid]);
        console.log(JSON.stringify({ created: created.created, createdFailed: created.failed, deleted: removed.deleted, deletedFailed: removed.failed }));
    `);
    report('I5 bulkCreate/bulkDelete count successes, not attempts',
        !!i5 && i5.created === 1 && i5.createdFailed === 1 && i5.deleted === 1 && i5.deletedFailed === 1,
        JSON.stringify(i5) + ' (pre-fix: created 2, deleted 2, failed undefined)');

    // ------------------------------------------------------------------ I6 ---
    // getStatus() must not hardcode its answer. Pre-fix the module-level one was
    // literally {enabled:true} with no count and no manifest state.
    writeManifest(customOnly());
    const i6 = child(`
        console.log(JSON.stringify(islands.getStatus()));
    `);
    report('I6 getStatus() reports the real count, disabled count and manifest state',
        !!i6 && i6.count === 11 && i6.disabled === 0 && i6.manifestState === 'loaded' && i6.enabled === true,
        JSON.stringify(i6) + ' (pre-fix: {enabled:true})');

    // ------------------------------------------------------------------ I7 ---
    // save() must not report success for a manifest it failed to update. A
    // directory where the manifest belongs is a real, unfakeable write failure.
    writeManifest(customOnly());
    fs.rmSync(MANIFEST, { force: true });
    fs.mkdirSync(MANIFEST);
    let saveErr = null;
    try {
        islands.save('custom', { hello: 'world' });
    } catch (e) {
        saveErr = e.code || e.message;
    }
    fs.rmSync(MANIFEST, { recursive: true, force: true });
    report('I7 save() surfaces a manifest write failure instead of claiming success',
        saveErr === 'E_ISLAND_MANIFEST_UNREADABLE',
        'saveErr=' + JSON.stringify(saveErr) + ' (pre-fix: VAF_INPUT_INVALID out of the island store, with the manifest failure swallowed)');

    // ------------------------------------------------------------------ I8 ---
    // Cross-process: a create in one process must be visible to the next one -
    // both through the async manifest AND through the sync surfaces, which is
    // exactly where the defaults-only cache lied. Pre-fix: triggers [] (the cache
    // never read the file, so findTriggers could not see it).
    writeManifest(customOnly());
    const madeName = 'cross-' + process.pid;
    const i8 = child(`
        const made = islands.createIsland(${JSON.stringify(madeName)}, { type: 'static', triggers: ['crossy'] });
        console.log(JSON.stringify({ made }));
    `);
    const seen = child(`
        const st = await islands.status(${JSON.stringify(madeName)});
        console.log(JSON.stringify({ exists: st.exists, populated: st.populated, triggers: islands.findTriggers('crossy') }));
    `);
    const disk8 = onDisk();
    const leaked = disk8 ? Object.keys(disk8).filter((k) => k.startsWith('_')) : ['<unreadable>'];
    report('I8 a create in one process is visible to the next through both surfaces',
        !!i8 && !i8.__error && !!seen && seen.exists === true && seen.populated === true
            && Array.isArray(seen.triggers) && seen.triggers.includes(madeName)
            && leaked.length === 0,
        JSON.stringify({ made: i8, seen, leaked }) + ' (pre-fix: trigger [] from the defaults-only cache)');

    // ------------------------------------------------------------------ I9 ---
    // Control (holds on BOTH trees, so the pins above are measuring the fix and
    // not a suite that cannot pass): an unknown island is absent rather than an
    // error, and a manifest this module writes stays plain JSON.
    writeManifest(customOnly());
    const unknown = await islands.status('no-such-island-' + process.pid);
    child(`
        islands.enableIsland('custom');
        console.log(JSON.stringify({ done: true }));
    `);
    const disk9 = onDisk();
    const keys9 = disk9 ? Object.keys(disk9).sort().join(',') : '<unreadable>';
    report('I9 control: an unknown island is absent, and a written manifest keeps its four documented keys',
        !!unknown && unknown.exists === false && unknown.populated === false && keys9 === 'hydrated,islands,loaded,version',
        JSON.stringify({ unknown, keys: keys9 }) + ' (this pin holds both ways)');

    fs.rmSync(SANDBOX, { recursive: true, force: true });
    console.log(`\n=== islands truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (err) { /* best effort */ }
    process.exit(1);
});
