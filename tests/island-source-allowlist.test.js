#!/usr/bin/env node
/**
 * Island source taxonomy (vant#625, lane: brain)
 *
 * THE GAP, measured on this tree before the fix. An island DEFINITION is brain
 * data - the manifest is a file the brain owns, and a shared or imported brain
 * brings its own - and its `source` decided which branch `load()` took while
 * nothing validated the value:
 *
 *   {"weird":      {"source": "module"}}   -> load('weird')      answered null
 *   {"escape":     {"source": "runtime"}}  -> load('escape')     answered null
 *
 * Null is the same answer as "a declared slot with no data yet", so a manifest
 * could name a source the runtime does not have and the runtime reported it as
 * empty rather than wrong. The runtime branch was also a ternary chain
 * (`name === 'trust' ? './trust' : name === 'market' ? './market' : null`), so
 * adding a runtime island meant editing a branch instead of a table.
 *
 * THE RULE NOW: a definition may declare one of `ISLAND_SOURCES`
 * (corpus, storage, runtime) or NO source at all. No source is a declared slot
 * with nothing wired (bitbucket, linear, evolution) and still answers null. An
 * unknown source, or a runtime island outside `RUNTIME_ISLANDS`, is a typed
 * refusal (`E_ISLAND_SOURCE_UNKNOWN` / `E_ISLAND_RUNTIME_UNKNOWN`). A module
 * path is read from the frozen allow-list, never from the definition.
 *
 * DISCRIMINATION, stated honestly:
 *   T4, T5 and T9 fail on the pre-fix tree (they read null where the fix
 *   refuses). T10 fails pre-fix too (the suffix is matched against a
 *   definition, not a table). T6 is a SHAPE GUARD: `vaf.check` already refused
 *   a traversal name before this change (SECURITY_PATH_TRAVERSAL), so it grades
 *   "still refused, still coded", not the new rule. T1-T3 and T7-T8 are
 *   controls: the valid runtime island, the unwired slots and the table shape
 *   must hold in both trees.
 *
 * ISOLATION: scratch brain + per-run island names + a snapshot of the SHARED
 * private manifest (`models/private/islands.json` is side-scoped, not
 * brain-scoped), restored on exit - the tests/island-boundaries.test.js pattern.
 *
 * Run: node tests/island-source-allowlist.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('r625-' + process.pid.toString(36));

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'models', 'private', 'islands.json');
const MANIFEST_BEFORE = (() => { try { return fs.readFileSync(MANIFEST_PATH, 'utf8'); } catch (e) { return null; } })();
process.once('exit', () => {
    try {
        if (MANIFEST_BEFORE === null) fs.rmSync(MANIFEST_PATH, { force: true });
        else fs.writeFileSync(MANIFEST_PATH, MANIFEST_BEFORE);
    } catch (e) { /* best effort - the sweep census names any residue */ }
});

const RUN = process.pid.toString(36) + Date.now().toString(36).slice(-4);
const RUNTIME_ESCAPE = ('escrt-' + RUN).toLowerCase();
const SOURCE_UNKNOWN = ('escsrc-' + RUN).toLowerCase();
const NO_SOURCE = ('declared-' + RUN).toLowerCase();
const DEF_MODULE = ('defmod-' + RUN).toLowerCase();
const DEF_MODULE_PATH = '../../../../etc/passwd';

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const ok = await fn();
        if (ok === false) throw new Error('assertion failed');
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

(async () => {
    console.log('\n\ud83e\udded  ISLAND SOURCE TAXONOMY (#625)\n');
    console.log('  (scratch brain: ' + SCRATCH_BRAIN + ')');

    // The manifest is brain data this suite supplies: one entry for every way a
    // definition can be wrong, plus a declared slot with no source.
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
        version: '1.0',
        islands: {
            [RUNTIME_ESCAPE]: { name: 'EscapeRt', type: 'lazy', source: 'runtime', triggers: [RUNTIME_ESCAPE] },
            [SOURCE_UNKNOWN]: { name: 'EscapeSrc', type: 'lazy', source: 'module', triggers: [SOURCE_UNKNOWN] },
            [NO_SOURCE]: { name: 'Declared', type: 'lazy', triggers: [NO_SOURCE] },
            [DEF_MODULE]: { name: 'DefModule', type: 'lazy', source: 'runtime', module: DEF_MODULE_PATH, triggers: [DEF_MODULE] }
        },
        loaded: [],
        hydrated: []
    }, null, 2));

    const islands = require(path.join(ROOT, 'lib', 'islands'));
    const trust = require(path.join(ROOT, 'lib', 'trust'));
    const { VantError } = require(path.join(ROOT, 'lib', 'error'));

    // ------------------------------------------------------------- controls ---
    await test('T1 CONTROL: a listed runtime island still loads its module and data', async () => {
        const loaded = await islands.load('trust');
        assert(loaded, 'trust returned null');
        assert(loaded.type === 'runtime', 'type ' + loaded.type);
        assert(loaded.module === trust, 'module is not lib/trust');
        assert(loaded.data && typeof loaded.data === 'object', 'no data payload');
    });

    await test('T2 CONTROL: a declared runtime slot with no module (evolution) still answers null', async () => {
        assert((await islands.load('evolution')) === null, 'evolution did not answer null');
    });

    await test('T3 CONTROL: a definition with NO source is a declared slot, not a refusal', async () => {
        assert((await islands.load(NO_SOURCE)) === null, 'a source-less definition did not answer null');
    });

    // ------------------------------------------------------ the discriminating ---
    await test('T4 a runtime island outside the allow-list refuses with E_ISLAND_RUNTIME_UNKNOWN', async () => {
        let threw = null;
        try { await islands.load(RUNTIME_ESCAPE); } catch (e) { threw = e; }
        assert(threw, 'load answered instead of refusing (pre-fix: null)');
        assert(threw instanceof VantError, 'not a typed VantError');
        assert(threw.code === 'E_ISLAND_RUNTIME_UNKNOWN', 'code ' + threw.code);
        assert(/runtime allow-list/.test(threw.message), 'message does not name the allow-list');
    });

    await test('T5 an unknown source refuses with E_ISLAND_SOURCE_UNKNOWN and names the allowed set', async () => {
        let threw = null;
        try { await islands.load(SOURCE_UNKNOWN); } catch (e) { threw = e; }
        assert(threw, 'load answered instead of refusing (pre-fix: null)');
        assert(threw.code === 'E_ISLAND_SOURCE_UNKNOWN', 'code ' + threw.code);
        assert(/corpus, storage, runtime/.test(threw.message), 'message does not name the allowed sources');
    });

    await test('T6 SHAPE GUARD: a traversal name is refused, with a code (vaf refused it pre-fix too)', async () => {
        let threw = null;
        try { await islands.load('../../etc/passwd'); } catch (e) { threw = e; }
        assert(threw, 'a traversal name loaded');
        assert(typeof threw.code === 'string' && threw.code.length > 0, 'refusal has no code');
    });

    await test('T9 a module path in the DEFINITION is never read (only the allow-list is)', async () => {
        let threw = null;
        try { await islands.load(DEF_MODULE); } catch (e) { threw = e; }
        assert(threw, 'a definition-named module path was not refused (pre-fix: null)');
        assert(threw.code === 'E_ISLAND_RUNTIME_UNKNOWN', 'code ' + threw.code);
        // The refusal must name the allow-list, not try to open the path.
        assert(!/ENOENT|Cannot find module/.test(threw.message), 'the refusal tried to resolve the path');
    });

    await test('T10 the gather records the bad definition as an error row, not a silent skip', async () => {
        const hydrated = await islands.autoHydrate('please load ' + RUNTIME_ESCAPE);
        assert(!hydrated.includes(RUNTIME_ESCAPE), 'a refused island was reported hydrated');
        assert(Array.isArray(hydrated.errors), 'no errors array');
        const row = hydrated.errors.find((e) => e.name === RUNTIME_ESCAPE);
        assert(row, 'no error row for the refused island (pre-fix: it was skipped)');
        assert(row.code === 'E_ISLAND_RUNTIME_UNKNOWN', 'row code ' + row.code);
    });

    // ------------------------------------------------------------- the table ---
    await test('T7 the allow-list is frozen and every listed module resolves on disk', async () => {
        assert(Array.isArray(islands.ISLAND_SOURCES), 'ISLAND_SOURCES is not exported');
        assert(Object.isFrozen(islands.ISLAND_SOURCES), 'ISLAND_SOURCES is not frozen');
        assert(Object.isFrozen(islands.RUNTIME_ISLANDS), 'RUNTIME_ISLANDS is not frozen');
        const sources = islands.ISLAND_SOURCES.slice().sort();
        assert(JSON.stringify(sources) === JSON.stringify(['corpus', 'runtime', 'storage']),
            'sources are ' + sources.join(','));
        assert(new Set(sources).size === sources.length, 'a source is listed twice');
        for (const [name, entry] of Object.entries(islands.RUNTIME_ISLANDS)) {
            assert(Object.isFrozen(entry), name + ' entry is not frozen');
            if (entry.module === null) continue;
            assert(/^\.\/[A-Za-z0-9_-]+$/.test(entry.module), name + ' module is not a relative lib path: ' + entry.module);
            const file = path.join(ROOT, 'lib', entry.module.replace(/^\.\//, '') + '.js');
            assert(fs.existsSync(file), name + ' module file does not exist: ' + file);
            assert(entry.read === 'export' || entry.read === 'stats', name + ' has an unknown reader ' + entry.read);
        }
        assert(Object.prototype.hasOwnProperty.call(islands.RUNTIME_ISLANDS, 'evolution')
            && islands.RUNTIME_ISLANDS.evolution.module === null, 'evolution is no longer a listed, unwired slot');
    });

    await test('T8 islandTaxonomy grades a definition without throwing', async () => {
        assert(islands.islandTaxonomy('x', { source: 'corpus' }).ok, 'corpus refused');
        assert(islands.islandTaxonomy('x', {}).ok, 'a source-less definition refused');
        const bad = islands.islandTaxonomy('x', { source: 'runtime' });
        assert(bad.ok === false, 'a runtime name outside the table was allowed');
        assert(bad.code === 'E_ISLAND_RUNTIME_UNKNOWN', 'code ' + bad.code);
        const unknown = islands.islandTaxonomy('x', { source: 42 });
        assert(unknown.ok === false && unknown.code === 'E_ISLAND_SOURCE_UNKNOWN', 'a non-string source was allowed');
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + results.passed);
    console.log('  Failed:  ' + results.failed);
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
