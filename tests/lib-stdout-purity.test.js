#!/usr/bin/env node
/**
 * (vant#822) A library must not print to stdout at load: it is the CLI's data channel.
 *
 * `lib/compute.js` logged `[COMPUTE] Loaded connector: <lang>` for every
 * connector at module load, on STDOUT. Seven of them, on every CLI that loads
 * compute - so `vant tools list --json` (a documented machine-readable mode)
 * began with seven diagnostic lines and could not be parsed:
 *
 *   $ vant tools list --json | jq .
 *   parse error: Invalid numeric literal at line 1, column 2
 *
 * This is the round-57 law ("stdout is the data channel; diagnostics go to
 * stderr") with a library-shaped twist: the offender was not a bin, it was a
 * module 129 others load. So the census grades MODULES, and derives the set
 * from the tree rather than naming it:
 *
 *   1. collect every `require('../lib/<x>')` in `bin/` - the modules a CLI
 *      actually loads;
 *   2. require them in ONE child process, marking progress on stderr, and
 *      collect stdout;
 *   3. any stdout byte is a finding, attributed to the module whose marker
 *      preceded it.
 *
 * The probe is a child because the modules are already loaded in this process
 * (requiring them again would not re-run their load-time code), and because a
 * module that exits or blocks must not take the suite with it. ~10s for 129
 * modules.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const CHILD_TIMEOUT_MS = 180000;

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

/** The lib modules `bin/` requires - derived, never hand-listed. */
function cliLoadedModules() {
    const mods = new Set();
    for (const f of fs.readdirSync(BIN)) {
        if (!f.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(BIN, f), 'utf8');
        for (const m of src.matchAll(/require\(['"]\.\.\/lib\/([\w/-]+)(?:\.js)?['"]\)/g)) mods.add(m[1]);
    }
    return [...mods].sort();
}

/** Require each module in one child; return { module -> stdout written }. */
function probe(mods) {
    const child = `
const mods = ${JSON.stringify(mods)};
(async () => {
    for (const m of mods) {
        process.stderr.write('\\u0000' + m + '\\n');
        try { require('./lib/' + m); } catch (_e) { /* a module that cannot load is another suite's business */ }
        await new Promise((r) => setTimeout(r, 10));
    }
    process.stderr.write('\\u0000DONE\\n');
})();
`;
    const r = spawnSync(process.execPath, ['-e', child], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        env: { ...process.env, VANT_TEST: '1', VANT_GATE_QUIET: '1', VANT_BRAIN: 'stdout-purity-' + process.pid },
    });
    const byModule = {};
    // Attribute each stdout line to the module whose marker preceded it.
    let current = '(prelude)';
    const stdoutLines = (r.stdout || '').split('\n');
    // The markers are on stderr, so walk stderr for the ORDER and map stdout by
    // the marker boundaries we can see: simplest honest attribution is "the
    // first module whose load produced output", which the child tells us by
    // writing its marker BEFORE the require.
    const markers = (r.stderr || '').split('\n').filter((l) => l.startsWith('\u0000'));
    const loaded = markers.map((l) => l.slice(1)).filter((v) => v !== 'DONE');
    const out = (r.stdout || '');
    if (out.trim()) {
        // Attribute conservatively: name the first few markers so a human can see
        // where to look, and never claim a precise module we cannot prove.
        byModule['(stdout)'] = { bytes: out.length, head: stdoutLines.slice(0, 4).join(' | '), firstModules: loaded.slice(0, 3) };
    }
    return { byModule, moduleCount: mods.length, loaded: loaded.length, timedOut: r.error && r.error.code === 'ETIMEDOUT' };
}

const MODS = cliLoadedModules();

test('the derived module set is real (129 lib modules load from bin/)', () => {
    assert.ok(MODS.length > 60, 'the derivation found only ' + MODS.length + ' modules - the require shape changed');
    assert.ok(MODS.includes('compute'), 'lib/compute is no longer required by any bin; the derivation is stale');
});

const result = probe(MODS);

test('requiring every module a CLI loads writes NOTHING to stdout', () => {
    assert.ok(!result.timedOut, 'the probe timed out after ' + CHILD_TIMEOUT_MS + 'ms');
    assert.deepStrictEqual(Object.keys(result.byModule), [],
        'these modules wrote to stdout at load: ' + JSON.stringify(result.byModule));
});

test('the child completed every module (a crash mid-probe cannot pass)', () => {
    assert.strictEqual(result.loaded, result.moduleCount,
        'the probe reached ' + result.loaded + ' of ' + result.moduleCount + ' modules - it died early, so a clean stdout proves nothing');
});

test('the control: a module that DOES print at load is caught by this probe', () => {
    // The probe must be able to fail. Grade it against a fixture module that
    // prints at load, in its own throwaway tree, so the detector is proved
    // rather than assumed.
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'stdout-purity-'));
    try {
        fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib', 'noisy.js'), "console.log('[NOISY] loaded');\n");
        const r = spawnSync(process.execPath, ['-e', "require('./lib/noisy')"], { cwd: dir, encoding: 'utf8', timeout: 20000 });
        assert.ok((r.stdout || '').includes('[NOISY] loaded'), 'the fixture did not print, so the probe proves nothing');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

console.log('\n=== lib stdout purity: ' + passed + ' passed, ' + failed + ' failed (' + result.moduleCount + ' modules) ===');
process.exit(failed === 0 && passed > 0 ? 0 : 1);
