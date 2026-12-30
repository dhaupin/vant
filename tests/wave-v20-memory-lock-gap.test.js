#!/usr/bin/env node
/**
 * Wave v20 memory lock-gap pins (T1237-VANT-TQSRE).
 *
 * Wave v19 put remember/state/learn/forget/clear behind the brain-scoped
 * memory-write lock, but distrust() and importRows() still saved outside it.
 * These pins use real child processes against a throwaway repo and force the
 * old interleavings with a delayed brain.write:
 *
 *   G1  two concurrent distrust() calls: both rules survive, both matching
 *       rows end quarantined, bytes stay parseable, no lock left behind.
 *   G2  two concurrent importRows() calls: both rows survive, no partial JSON,
 *       no lock left behind.
 *   G3  importRows() concurrent with remember(): both rows survive.
 *   G4  clear() during importRows(): clear wins and no pre-clear/imported row
 *       resurrects from a stale in-memory snapshot.
 *   G5  distrust() concurrent with importRows(): the imported row is
 *       quarantined whichever operation reaches the lock first, and the rule
 *       and row both survive.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v20-memory-lock-gap.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'lockgap';
const tempDirs = [];
let passed = 0;
let failed = 0;

function assertClean(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mem-lockgap-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN), { recursive: true });
    return dir;
}

function envFor(dir) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: BRAIN,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        HOME: dir
    });
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    delete env.VANT_MEMORY_REQUIRE_EXPECT_REV;
    return env;
}

async function runScript(dir, script, opts = {}) {
    return spawnCollect(process.execPath, ['-e', script], {
        cwd: dir,
        env: envFor(dir),
        timeoutMs: opts.timeoutMs || 30000,
        label: opts.label || 'mem-lockgap-child'
    });
}

function childScript(body) {
    return [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const { Memory } = require(ROOT + "/lib/memory");',
        '  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
        body,
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
}

function lockFiles(dir) {
    const lockDir = path.join(dir, 'models', 'private', BRAIN, '.locks');
    if (!fs.existsSync(lockDir)) return [];
    return fs.readdirSync(lockDir).filter((f) => f.endsWith('.lock'));
}

function readExperiences(dir) {
    const file = path.join(dir, 'models', 'private', BRAIN, 'memory', 'experiences.md');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assertClean(Array.isArray(parsed.experiences), 'experiences file is not { experiences: [] }');
    return parsed.experiences;
}

function readDistrustRules(dir) {
    const file = path.join(dir, 'models', 'private', BRAIN, 'state', 'taint-distrust-rules.json.md');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assertClean(parsed && parsed.value && Array.isArray(parsed.value.rules), 'distrust rule row is malformed');
    return parsed.value.rules;
}

function resultOf(run) {
    assertClean(/RESULT:/.test(run.stdout), 'child printed no RESULT: ' + run.stdout + run.stderr.slice(0, 300));
    return JSON.parse(/RESULT:(\{.*\})/.exec(run.stdout)[1]);
}

function importStore(id, type, data, taint) {
    return {
        memstruct: 1,
        records: [{
            id: 'private/' + BRAIN + '/memory/experiences/' + id + '.md',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            deletedAt: null,
            kind: 'memory',
            scope: 'private',
            body: JSON.stringify({
                type,
                data,
                timestamp: Date.now(),
                ...(taint ? { taint } : {})
            }),
            ttl: null
        }]
    };
}

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

process.on('exit', () => {
    for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

(async () => {
    console.log('\nMEMORY LOCK GAP (T1237-VANT-TQSRE)\n');

    // ------------------------------------------------------------------ G1
    await pin('G1 two concurrent distrust() calls keep both rules and quarantine both rows', async () => {
        const dir = makeRepo();
        await runScript(dir, childScript(`
            const taint = require(ROOT + "/lib/taint");
            const m = new Memory();
            await m.remember("seed-a", taint.markInPlace({ val: "alpha" }, { source: "evil:alpha" }));
            await m.remember("seed-b", taint.markInPlace({ val: "beta" }, { source: "evil:beta" }));
            console.log("RESULT:seeded");
        `), { label: 'distrust-seed' });

        const startAt = Date.now() + 500;
        const distruster = (pattern, by) => childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "state" && key === "taint-distrust-rules.json" && !delayed) {
                    delayed = true;
                    await sleep(350);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const m = new Memory();
            const r = await m.distrust(${JSON.stringify(pattern)}, { by: ${JSON.stringify(by)} });
            console.log("RESULT:" + JSON.stringify(r));
        `);

        const runs = await Promise.all([
            runScript(dir, distruster('evil:alpha', 'operator-a'), { label: 'distrust-alpha' }),
            runScript(dir, distruster('evil:beta', 'operator-b'), { label: 'distrust-beta' })
        ]);
        for (const run of runs) resultOf(run);

        const patterns = readDistrustRules(dir).map((r) => r && r.pattern).sort();
        assertClean(patterns.includes('evil:alpha') && patterns.includes('evil:beta'),
            'lost a concurrent distrust rule: ' + JSON.stringify(patterns));
        const rows = readExperiences(dir);
        assertClean(rows.length === 2, 'expected two seed rows, got ' + rows.length);
        assertClean(rows.every((e) => e && e.quarantined === true),
            'a matching row stayed unquarantined: ' + JSON.stringify(rows.map((e) => ({ id: e.id, q: e.quarantined }))));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ G2
    await pin('G2 two concurrent importRows() calls keep both imported rows', async () => {
        const dir = makeRepo();
        const startAt = Date.now() + 500;
        const importer = (store) => childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "memory" && key === "experiences" && !delayed) {
                    delayed = true;
                    await sleep(350);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const m = new Memory();
            const r = await m.importRows(${JSON.stringify(store)});
            console.log("RESULT:" + JSON.stringify(r));
        `);

        const runs = await Promise.all([
            runScript(dir, importer(importStore('imp-one', 'type-one', { val: 'one' }), 'one'), { label: 'import-one' }),
            runScript(dir, importer(importStore('imp-two', 'type-two', { val: 'two' }), 'two'), { label: 'import-two' })
        ]);
        for (const run of runs) {
            const res = resultOf(run);
            assertClean(res.imported === 1, 'import did not land one row: ' + JSON.stringify(res));
        }
        const rows = readExperiences(dir);
        const ids = rows.map((e) => e && e.id).sort();
        assertClean(ids.includes('imp-one') && ids.includes('imp-two'),
            'lost a concurrent import row: ' + JSON.stringify(ids));
        assertClean(rows.every((e) => e && e.type && e.data), 'imported row is partial: ' + JSON.stringify(rows));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ G3
    await pin('G3 importRows() concurrent with remember() keeps both rows', async () => {
        const dir = makeRepo();
        const startAt = Date.now() + 400;
        const rememberer = childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "memory" && key === "experiences" && !delayed) {
                    delayed = true;
                    await sleep(350);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const m = new Memory();
            const r = await m.remember("remember-race", { val: "remembered" });
            console.log("RESULT:" + JSON.stringify(r));
        `);
        const importer = childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "memory" && key === "experiences" && !delayed) {
                    delayed = true;
                    await sleep(350);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const m = new Memory();
            const r = await m.importRows(${JSON.stringify(importStore('imp-race', 'import-race', { val: 'imported' }))});
            console.log("RESULT:" + JSON.stringify(r));
        `);

        const runs = await Promise.all([
            runScript(dir, rememberer, { label: 'remember-race' }),
            runScript(dir, importer, { label: 'import-race' })
        ]);
        const remembered = resultOf(runs[0]);
        assertClean(remembered.persisted !== false, 'remember did not persist: ' + JSON.stringify(remembered));
        resultOf(runs[1]);

        const rows = readExperiences(dir);
        const types = rows.map((e) => e && e.type).sort();
        assertClean(types.includes('remember-race') && types.includes('import-race'),
            'lost a row in remember/import race: ' + JSON.stringify(types));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ G4
    await pin('G4 clear() during importRows() leaves no resurrected or imported row', async () => {
        const dir = makeRepo();
        await runScript(dir, childScript(`
            const m = new Memory();
            await m.remember("old-row", { val: "before-clear" });
            console.log("RESULT:seeded");
        `), { label: 'clear-import-seed' });

        const pausedPath = path.join(dir, 'import-paused.flag');
        const importer = childScript(`
            const fs = require("fs");
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "memory" && key === "experiences" && !delayed) {
                    delayed = true;
                    fs.writeFileSync(${JSON.stringify(pausedPath)}, "paused");
                    await sleep(600);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const m = new Memory();
            const r = await m.importRows(${JSON.stringify(importStore('imp-cleared', 'import-cleared', { val: 'imported' }))});
            console.log("RESULT:" + JSON.stringify(r));
        `);
        const importRun = runScript(dir, importer, { label: 'import-during-clear' });
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(pausedPath) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        assertClean(fs.existsSync(pausedPath), 'import child never reached the paused save');
        const clearRun = await runScript(dir, childScript(`
            const m = new Memory();
            const r = await m.clear();
            console.log("RESULT:" + JSON.stringify(r));
        `), { label: 'clear-during-import' });
        const imported = await importRun;
        resultOf(imported);
        const cleared = JSON.parse(/RESULT:(\{.*\})/.exec(clearRun.stdout)[1]);
        assertClean(cleared.cleared === true && cleared.persisted === true, 'clear failed: ' + JSON.stringify(cleared));

        const rows = readExperiences(dir);
        assertClean(rows.length === 0, 'row survived/resurrected after clear raced import: '
            + JSON.stringify(rows.map((e) => ({ id: e.id, type: e.type }))));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ G5
    await pin('G5 distrust() concurrent with importRows() keeps the rule and quarantines the imported row', async () => {
        const dir = makeRepo();
        const pausedPath = path.join(dir, 'import-distrust-paused.flag');
        const importer = childScript(`
            const fs = require("fs");
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "memory" && key === "experiences" && !delayed) {
                    delayed = true;
                    fs.writeFileSync(${JSON.stringify(pausedPath)}, "paused");
                    await sleep(600);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const m = new Memory();
            const r = await m.importRows(${JSON.stringify(importStore('imp-tainted', 'import-tainted', { val: 'tainted' }, {
                source: 'evil:concurrent',
                trust: 'verified',
                fetchedAt: Date.now(),
                verifiedBy: 'operator'
            }))});
            console.log("RESULT:" + JSON.stringify(r));
        `);
        const importRun = runScript(dir, importer, { label: 'import-during-distrust' });
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(pausedPath) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        assertClean(fs.existsSync(pausedPath), 'import child never reached the paused save');
        const distrustRun = await runScript(dir, childScript(`
            const m = new Memory();
            const r = await m.distrust("evil:concurrent", { by: "operator" });
            console.log("RESULT:" + JSON.stringify(r));
        `), { label: 'distrust-during-import' });
        const imp = await importRun;
        resultOf(distrustRun);
        assertClean(/RESULT:/.test(imp.stdout), 'import failed: ' + imp.stdout + imp.stderr.slice(0, 200));

        const patterns = readDistrustRules(dir).map((r) => r && r.pattern);
        assertClean(patterns.includes('evil:concurrent'), 'distrust rule was lost: ' + JSON.stringify(patterns));
        const rows = readExperiences(dir);
        const imported = rows.find((e) => e && e.id === 'imp-tainted');
        assertClean(imported, 'imported row was lost during distrust: ' + JSON.stringify(rows.map((e) => e && e.id)));
        assertClean(imported.quarantined === true,
            'imported row was not quarantined by concurrent distrust: ' + JSON.stringify(imported));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ G6
    await pin('G6 explicit-brain distrust locks and writes that brain, not the active brain', async () => {
        const dir = makeRepo();
        const other = 'lockgap-other';
        fs.mkdirSync(path.join(dir, 'models', 'private', other), { recursive: true });
        const startAt = Date.now() + 500;
        const distruster = (pattern, brainOpt, by) => childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (category, key, ...rest) => {
                if (category === "state" && key === "taint-distrust-rules.json" && !delayed) {
                    delayed = true;
                    await sleep(350);
                }
                return origWrite.call(brain, category, key, ...rest);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const m = ${brainOpt ? 'new Memory({ brain: ' + JSON.stringify(brainOpt) + ' })' : 'new Memory()'};
            const r = await m.distrust(${JSON.stringify(pattern)}, { by: ${JSON.stringify(by)} });
            console.log("RESULT:" + JSON.stringify(r));
        `);

        const runs = await Promise.all([
            runScript(dir, distruster('evil:other', other, 'operator-other'), { label: 'distrust-other-brain' }),
            runScript(dir, distruster('evil:main', null, 'operator-main'), { label: 'distrust-main-brain' })
        ]);
        for (const run of runs) resultOf(run);

        const mainRules = readDistrustRules(dir).map((r) => r && r.pattern);
        const otherFile = path.join(dir, 'models', 'private', other, 'state', 'taint-distrust-rules.json.md');
        assertClean(fs.existsSync(otherFile), 'explicit-brain distrust never wrote that brain\'s rule row');
        const otherRules = JSON.parse(fs.readFileSync(otherFile, 'utf8')).value.rules.map((r) => r && r.pattern);
        assertClean(mainRules.includes('evil:main') && !mainRules.includes('evil:other'),
            'active brain rule row was crossed by explicit-brain distrust: ' + JSON.stringify(mainRules));
        assertClean(otherRules.includes('evil:other') && !otherRules.includes('evil:main'),
            'explicit brain rule row did not stay independent: ' + JSON.stringify(otherRules));
        assertClean(lockFiles(dir).length === 0,
            'left main lock file(s): ' + lockFiles(dir).join(', '));
        const otherLocks = fs.existsSync(path.join(dir, 'models', 'private', other, '.locks'))
            ? fs.readdirSync(path.join(dir, 'models', 'private', other, '.locks')).filter((f) => f.endsWith('.lock'))
            : [];
        assertClean(otherLocks.length === 0, 'left explicit-brain lock file(s): ' + otherLocks.join(', '));
    });

    console.log('\n=== memory lock gap: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + ((e && e.stack) || e));
    process.exit(1);
});
