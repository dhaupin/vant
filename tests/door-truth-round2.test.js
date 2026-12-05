#!/usr/bin/env node
/**
 * Door truth, round 2 (bin/storage.js, bin/cron.js) - 2026-12-04
 *
 * One class: a door that prints a success without doing the thing, or crashes
 * where docs promise an answer. Found by running the doors in a scratch tree and
 * comparing what they PRINTED with what appeared on disk, not by reading them.
 *
 *   - `vant storage set k1 v1` answered "Setting: k1 = v1" and exited 0; no file
 *     was written anywhere. delete/clear did the same. Wired straight to
 *     lib/storage's module-level KV it would have written ./<key> into whatever
 *     cwd the user stood in (the factory's basePath defaults to process.cwd()),
 *     and clear would have deleted them, so the verbs refuse with a reason now.
 *   - `vant storage keys` / `stats` died with `ReferenceError: storage is not
 *     defined` (exit 1) although docs/reference/cli.md lists `vant storage` as
 *     "Storage status and stats". status/stats are measured now.
 *   - `vant storage snapshot` captured `<package>/models` - the tree the package
 *     ships in, not the active brain's - so with VANT_BRAIN/MODEL_PATH pointing
 *     at a scratch tree it wrote 182 files / 5.4 MB into the repo. It captures
 *     the RESOLVED models root and prints which one.
 *   - `vant cron add 10m "echo hi"` answered a bare "Added job: <id>" and exited
 *     0. The slot lives in a process that exits immediately, so a later
 *     `cron list` answers 0 and nothing ever runs. The caveat that the R4-F1
 *     fix intended was gated on `result.scheduled`, which the envelope never
 *     carries, so it never printed.
 *
 * Pins: D1..D5, each proved to FAIL on the reverted bin (values in the report),
 * plus C1 as the control that `vant storage` with no args still answers (it did
 * before, as a fake backend list, and does now, as a measurement).
 *
 * NOTE for anyone re-running these against a reverted tree: the pre-fix
 * `storage snapshot` writes into <package>/models. D4 runs with a scratch cwd
 * and MODEL_PATH so a post-fix run touches only that tree, but a reverted run
 * will drop a snapshot under the package's own models/ - remove it.
 *
 * Run: node tests/door-truth-round2.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

/** A scratch cwd + scratch models root, so a door's writes are measurable. */
function scratch() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'door2-'));
    const run = path.join(base, 'run');
    const models = path.join(base, 'models');
    const home = path.join(base, 'home');
    for (const d of [run, models, home]) fs.mkdirSync(d, { recursive: true });
    return { base, run, models, home, brain: 'door2-' + process.pid };
}

function runBin(t, bin, args, env2 = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: t.run,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            HOME: t.home,
            VANT_BRAIN: t.brain,
            MODEL_PATH: t.models,
            VANT_GATE_QUIET: '1',
            ...env2
        },
        input: ''
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

console.log('\n🚪 DOOR TRUTH, ROUND 2 (bin/storage.js, bin/cron.js)\n');

// ------------------------------------------------------------------ D1 ---
// "Setting: k1 = v1" was the whole implementation. The honest door refuses and
// says why, because the store it would write to is whatever cwd happens to be.
{
    const t = scratch();
    const r = runBin(t, 'storage.js', ['set', 'k1', 'v1']);
    const wrote = fs.existsSync(path.join(t.run, 'k1'));
    report('D1 `storage set` refuses instead of printing a write it did not do',
        r.code === 2 && /refused/i.test(r.out) && !/Setting:/.test(r.out) && !wrote,
        'rc=' + r.code + ' wrote=' + wrote + ' out=' + JSON.stringify(r.out.split('\n').filter(Boolean).slice(0, 2)));
    fs.rmSync(t.base, { recursive: true, force: true });
}

// ------------------------------------------------------------------ D2 ---
// keys/stats referenced an undeclared `storage`: a ReferenceError and exit 1.
{
    const t = scratch();
    const keys = runBin(t, 'storage.js', ['keys']);
    report('D2 `storage keys` answers (refusal, exit 2) instead of a ReferenceError',
        keys.code === 2 && /refused/i.test(keys.out) && !/storage is not defined/.test(keys.out),
        'rc=' + keys.code + ' out=' + JSON.stringify(keys.out.split('\n')[0]));
    fs.rmSync(t.base, { recursive: true, force: true });
}

// ------------------------------------------------------------------ D3 ---
// docs promise `vant storage` as status and stats; stats crashed.
{
    const t = scratch();
    const r = runBin(t, 'storage.js', ['stats']);
    const okShape = /active brain:/.test(r.out) && /files: \d+/.test(r.out) && /storage module:/.test(r.out);
    report('D3 `storage stats` reports the resolved brain, a file count and the module version',
        r.code === 0 && okShape && /refused/.test(r.out) === false,
        'rc=' + r.code + ' out=' + JSON.stringify(r.out.split('\n').filter(Boolean).slice(0, 5)));
    fs.rmSync(t.base, { recursive: true, force: true });
}

// ------------------------------------------------------------------ D4 ---
// The snapshot captured the package's own models tree, not the active one.
{
    const t = scratch();
    // The brain root the CLI resolves with VANT_BRAIN pinned is <cwd>/models
    // (a legacy MODEL_PATH is reported as a conflict and not obeyed - the
    // resolver's documented rule), so the marker and the expectation live there.
    const expectedRoot = path.join(t.run, 'models');
    fs.mkdirSync(path.join(expectedRoot, 'private', t.brain), { recursive: true });
    fs.writeFileSync(path.join(expectedRoot, 'private', t.brain, 'identity.md'), '# door probe\n');
    const r = runBin(t, 'storage.js', ['snapshot', 'door2']);
    const namedRoot = (r.out.split('\n').find((l) => l.includes('models root:')) || '').trim();
    const snaps = path.join(expectedRoot, '.snapshots');
    report('D4 `storage snapshot` captures the RESOLVED models root and names it',
        r.code === 0 && namedRoot.includes(expectedRoot) && /files: 1\b/.test(r.out) && fs.existsSync(snaps),
        'rc=' + r.code + ' named=' + JSON.stringify(namedRoot) + ' snaps=' + fs.existsSync(snaps) + ' out=' + JSON.stringify(r.out.split('\n').filter(Boolean).slice(0, 4)));
    fs.rmSync(t.base, { recursive: true, force: true });
}

// ------------------------------------------------------------------ D5 ---
// "Added job:" with no caveat, for a slot that dies with the process.
{
    const t = scratch();
    const r = runBin(t, 'cron.js', ['add', '10m', 'echo door2']);
    const caveatIdx = r.out.indexOf('only - not persisted');
    const idIdx = r.out.indexOf('Added job:');
    report('D5 `cron add` says the slot dies with this process, before the id',
        r.code === 0 && caveatIdx !== -1 && idIdx !== -1 && caveatIdx < idIdx,
        'rc=' + r.code + ' caveat=' + caveatIdx + ' id=' + idIdx + ' out=' + JSON.stringify(r.out.split('\n').filter(Boolean).slice(0, 3)));
    fs.rmSync(t.base, { recursive: true, force: true });
}

// ------------------------------------------------------------------ C1 ---
// Control: `vant storage` with no args answered rc 0 before (a fake backend
// list) and must still answer rc 0 now (a measurement).
{
    const t = scratch();
    const r = runBin(t, 'storage.js', []);
    report('C1 `storage` with no args still answers with exit 0 (control)', r.code === 0 && r.out.trim().length > 0,
        'rc=' + r.code + ' out=' + JSON.stringify(r.out.split('\n')[0]));
    fs.rmSync(t.base, { recursive: true, force: true });
}

console.log(`\n=== door truth round 2: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed ? 1 : 0);
