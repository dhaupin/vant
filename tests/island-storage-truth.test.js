#!/usr/bin/env node
/**
 * Island-store TRUTH gates (lib/storage/island.js, 2026-12-04)
 *
 * The storage tier behind `lib/islands.js`'s lazy islands answers four questions
 * badly, all one class: a fact that could not be read reported as absence.
 *
 *   S1  an UNREADABLE island (a directory at the island path, EISDIR) read as
 *       absent, so `lib/islands.js status()` said `populated:false`.
 *   S2  a CORRUPT island (body is not JSON) read as absent, same answer.
 *   S3  a SYMLINK at the island path was FOLLOWED: the name was contained, the
 *       FILE was not, and `get()` answered JSON from outside the brain while
 *       every other storage tier refuses a symlinked read. Measured pre-fix:
 *       get('leak') returned {"secret":"outside-the-brain"}.
 *   S4  there was NO list(), and `lib/transform.js gatherIslandState()` does
 *       `islandStorage.list ? ... : []` — so every backup captured zero storage
 *       islands and reported no error. Measured pre-fix: storage {}.
 *   S5  a CORRUPT islands.json answered the DEFAULTS from getManifest(), and
 *       saveManifest() then wrote those defaults over the only copy.
 *   S6  `set(name, undefined)` reached writeFileSync(path, undefined) and threw
 *       a raw TypeError out of a public API.
 *   S7  `get()` ran no capability gate at all (FileStorage.readJson does).
 *
 * Every pin is proved to FAIL on the reverted lib/storage/island.js; the pre-fix
 * value is in each failure message. S5b and S6b are the controls that hold on
 * both trees (the force path still writes; getManifest keeps its shape and hides
 * its state). S9 measures the backup end to end, which is the finding behind S4.
 *
 * Run: node tests/island-storage-truth.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { IslandStorage } = require(path.join(ROOT, 'lib', 'storage', 'island'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  \u2713 ${name}`); }
    else { results.failed++; console.log(`  \u2717 ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function tmpBase() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-island-store-'));
    fs.mkdirSync(base, { recursive: true });
    return base;
}

// A child so a configured sandbox cannot poison this suite's process, and so a
// real backup (which reads the ACTIVE brain) can be measured without pinning
// VANT_BRAIN here.
function child(script) {
    const out = execFileSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    const line = out.split('\n').filter((l) => l.startsWith('@@')).pop();
    if (!line) throw new Error('child printed no reading: ' + out.slice(-300));
    return JSON.parse(line.slice(2));
}

console.log('\n\ud83d\udce6 ISLAND STORE TRUTH (lib/storage/island.js)\n');

// ---------------------------------------------------------------- S1/S2 ---
{
    const base = tmpBase();
    const isl = new IslandStorage({ basePath: base });
    fs.mkdirSync(path.join(base, 'broken.json'));              // present, unreadable (EISDIR)
    fs.writeFileSync(path.join(base, 'garbled.json'), '{not json');
    const dir = typeof isl.getResult === 'function' ? isl.getResult('broken') : null;
    const corrupt = typeof isl.getResult === 'function' ? isl.getResult('garbled') : null;
    report('S1 an unreadable island is NAMED, not reported as absent',
        !!dir && dir.state === 'unreadable' && dir.present === true && dir.readable === false
            && dir.reason === 'island-path-is-a-directory' && isl.get('broken') === null,
        'getResult=' + JSON.stringify(dir));
    report('S2 a corrupt island is NAMED, not reported as absent',
        !!corrupt && corrupt.state === 'corrupt' && corrupt.present === true && corrupt.readable === false
            && isl.get('garbled') === null,
        'getResult=' + JSON.stringify(corrupt));
    fs.rmSync(base, { recursive: true, force: true });
}

// -------------------------------------------------------------------- S3 ---
{
    const base = tmpBase();
    const outside = path.join(os.tmpdir(), 'vant-island-victim-' + process.pid + '.json');
    fs.writeFileSync(outside, JSON.stringify({ secret: 'outside-the-brain' }));
    fs.symlinkSync(outside, path.join(base, 'leak.json'));
    const isl = new IslandStorage({ basePath: base });
    let got = null, threw = null;
    try { got = isl.get('leak'); } catch (e) { threw = e.code || e.message; }
    const state = typeof isl.stateOf === 'function' ? isl.stateOf('leak') : null;
    report('S3 a symlinked island file is REFUSED (never followed out of the brain)',
        threw === 'SECURITY_SYMLINK_ATTACK' && got === null
            && !!state && state.state === 'refused' && state.reason === 'island-file-is-a-symbolic-link',
        'get=' + JSON.stringify(got) + ' threw=' + threw + ' state=' + JSON.stringify(state));
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
}

// -------------------------------------------------------------------- S4 ---
{
    const base = tmpBase();
    fs.writeFileSync(path.join(base, 'islands.json'), JSON.stringify({
        version: '1.0', islands: { alpha: {}, beta: {} }, loaded: ['alpha', 'beta'], hydrated: []
    }));
    fs.writeFileSync(path.join(base, 'alpha.json'), JSON.stringify({ a: 1 }));
    fs.writeFileSync(path.join(base, 'beta.json'), '{corrupt');
    fs.writeFileSync(path.join(base, 'undeclared.json'), JSON.stringify({ nope: true }));
    const isl = new IslandStorage({ basePath: base });
    const listed = typeof isl.list === 'function' ? isl.list() : undefined;
    const result = typeof isl.listResult === 'function' ? isl.listResult() : null;
    report('S4 list() names the islands a backup must capture (and the ones it could not read)',
        Array.isArray(listed) && listed.join(',') === 'alpha'
            && !!result && result.unreadable.some((u) => u.name === 'beta' && u.state === 'corrupt'),
        'list=' + JSON.stringify(listed) + ' listResult=' + JSON.stringify(result));

    // A corrupt manifest used to answer [] from list() and "zero islands" from the
    // backup. It must refuse instead: an empty backup is not an empty store.
    fs.writeFileSync(path.join(base, 'islands.json'), '{not json');
    let listErr = null;
    try { isl.list(); } catch (e) { listErr = e.code || e.message; }
    report('S4b list() refuses on an unreadable manifest instead of answering "no islands"',
        listErr === 'E_ISLAND_STORAGE_MANIFEST_UNREADABLE', 'list threw=' + listErr);
    fs.rmSync(base, { recursive: true, force: true });
}

// -------------------------------------------------------------------- S5 ---
{
    const base = tmpBase();
    const manifestPath = path.join(base, 'islands.json');
    fs.writeFileSync(manifestPath, '{not json');
    const isl = new IslandStorage({ basePath: base });
    const found = typeof isl.getManifestResult === 'function' ? isl.getManifestResult() : null;
    let saveErr = null;
    try { isl.saveManifest({ version: '1.0', islands: {}, loaded: [], hydrated: [] }); } catch (e) { saveErr = e.code || e.message; }
    const after = fs.readFileSync(manifestPath, 'utf8');
    report('S5 a corrupt islands.json is NAMED and NOT overwritten by saveManifest',
        !!found && found.state === 'corrupt' && saveErr === 'E_ISLAND_STORAGE_MANIFEST_UNREADABLE'
            && after === '{not json',
        'getManifestResult=' + JSON.stringify(found && { state: found.state }) + ' saveErr=' + saveErr + ' bytes=' + JSON.stringify(after));

    // force:true is the documented way to replace it.
    fs.writeFileSync(manifestPath, '{not json');
    isl.saveManifest({ version: '1.0', islands: { a: {} }, loaded: ['a'], hydrated: [] }, { force: true });
    const forced = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    report('S5b saveManifest({force:true}) is the explicit way to replace it (control)',
        forced && forced.loaded && forced.loaded[0] === 'a', JSON.stringify(forced));
    fs.rmSync(base, { recursive: true, force: true });
}

// -------------------------------------------------------------------- S6 ---
{
    const base = tmpBase();
    const isl = new IslandStorage({ basePath: base });
    let undefErr = null, circErr = null;
    try { isl.set('nothing', undefined); } catch (e) { undefErr = e.code || e.name + ': ' + e.message; }
    const circular = {}; circular.self = circular;
    try { isl.set('circle', circular); } catch (e) { circErr = e.code || e.name + ': ' + e.message; }
    const manifest = isl.getManifest();
    report('S6 a payload with no JSON form is a TYPED refusal (never a raw TypeError)',
        undefErr === 'VAF_INPUT_INVALID' && circErr === 'VAF_INPUT_INVALID'
            && fs.existsSync(path.join(base, 'nothing.json')) === false,
        'undefined=' + undefErr + ' circular=' + circErr);
    report('S6b getManifest() keeps its shape and hides the state non-enumerably (control)',
        !!manifest && Array.isArray(manifest.loaded) && !Object.keys(manifest).includes('_state'),
        JSON.stringify(Object.keys(manifest || {})));
    fs.rmSync(base, { recursive: true, force: true });
}

// -------------------------------------------------------------------- S7 ---
{
    const base = tmpBase();
    fs.writeFileSync(path.join(base, 'denied.json'), JSON.stringify({ x: 1 }));
    const reading = child(`
      try {
        const sb = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))});
        sb.defaultSandbox.setCapabilities({ canRead: false });
        const { IslandStorage } = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'island'))});
        const isl = new IslandStorage({ basePath: ${JSON.stringify(base)} });
        let threw = null, got = null;
        try { got = isl.get('denied'); } catch (e) { threw = e.code || e.message; }
        const state = typeof isl.stateOf === 'function' ? isl.stateOf('denied').state : null;
        console.log('@@' + JSON.stringify({ threw, got, state }));
      } catch (e) { console.log('@@' + JSON.stringify({ error: e.message })); }
    `);
    report('S7 a configured canRead:false REFUSES the island read (like FileStorage.readJson)',
        /STORAGE_READ_DENIED|CAPABILITY_NOT_ALLOWED/.test(String(reading.threw)) && reading.got === null
            && reading.state === 'denied',
        JSON.stringify(reading));
    fs.rmSync(base, { recursive: true, force: true });
}

// -------------------------------------------------------------------- S9 ---
{
    // The backup measurement: a real gather over a real active brain. Pre-fix the
    // storage map was {} because IslandStorage had no list().
    const reading = child(`
      try {
        process.env.VANT_BRAIN = 'islbk-' + process.pid;
        const fs = require('fs'), path = require('path');
        const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
        const base = brain.getBrainPath();
        fs.mkdirSync(base, { recursive: true });
        fs.writeFileSync(path.join(base, 'islands.json'), JSON.stringify({ version: '1.0', islands: { notes: {} }, loaded: ['notes'], hydrated: [] }));
        fs.writeFileSync(path.join(base, 'notes.json'), JSON.stringify({ note: 'kept' }));
        const { IslandStorage } = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'island'))});
        const isl = new IslandStorage({ basePath: base });
        isl.set('fresh', { n: 2 });
        const roundTrip = isl.get('fresh');
        const freshState = typeof isl.stateOf === 'function' ? isl.stateOf('fresh').state : null;
        const listed = typeof isl.list === 'function' ? isl.list() : null;
        const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform'))});
        transform.gatherIslandState().then((state) => {
            console.log('@@' + JSON.stringify({ roundTrip, freshState, listed, storage: state && state.storage }));
            fs.rmSync(base, { recursive: true, force: true });
        }).catch((e) => {
            console.log('@@' + JSON.stringify({ error: e.message }));
            fs.rmSync(base, { recursive: true, force: true });
        });
      } catch (e) { console.log('@@' + JSON.stringify({ error: e.message })); }
    `);
    // The manifest is the index (lib/islands.js save() appends to `loaded` after
    // island.set()), so a name written by set() alone is readable but not listed -
    // that is the documented contract, not this pin's subject. What the pin holds
    // is: a written island reads back, and a real backup captures the indexed one.
    report('S9 a real backup captures the islands (measured through gatherIslandState)',
        !!reading.roundTrip && reading.roundTrip.n === 2 && reading.freshState === 'present'
            && Array.isArray(reading.listed) && reading.listed.includes('notes')
            && !!reading.storage && !!reading.storage.notes && reading.storage.notes.note === 'kept',
        JSON.stringify(reading));
}

console.log(`\n=== island store truth: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed ? 1 : 0);
