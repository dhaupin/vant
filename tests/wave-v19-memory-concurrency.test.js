#!/usr/bin/env node
/**
 * Wave v19 memory concurrency pins (T1235-VANT-XPRCS).
 *
 * Every pin runs in its own throwaway repo (cwd = temp dir, VANT_BRAIN=race)
 * with real child processes. The four races measured on the pre-fix tree:
 *
 *   C1  two processes calling remember() at the same time: both fresh-disk
 *       merges read the old snapshot, and the later save erased the peer row.
 *   C2  remember()/state() and learn() to the same key at the same time: both
 *       store shapes must land and recall keeps state precedence.
 *   C3  clear() during a write: clear during checked learn() wiped the
 *       revision while the document landed afterwards (orphan document), and
 *       clear during remember() let the pre-clear row resurrect after clear.
 *   C4  a process SIGKILLed while holding the memory locks: the next checked
 *       write must reclaim the stale locks inside one call (the old 10s wait
 *       ended before the 12s stale+grace window, so the lock stayed stuck and
 *       the call refused with LOCK_TIMEOUT), roll back the crash intent, and
 *       leave coherent bytes with no lockfiles behind.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v19-memory-concurrency.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'race';
const tempDirs = [];
let passed = 0;
let failed = 0;

function assertClean(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mem-conc-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN), { recursive: true });
    return dir;
}

function envFor(dir) {
    return Object.assign({}, process.env, {
        VANT_BRAIN: BRAIN,
        VANT_BRAIN_QUIET: '1',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        HOME: dir
    });
}

async function runScript(dir, script, opts = {}) {
    const res = await spawnCollect(process.execPath, ['-e', script], {
        cwd: dir,
        env: envFor(dir),
        timeoutMs: opts.timeoutMs || 30000,
        label: opts.label || 'mem-concurrency-child'
    });
    return res;
}

function childScript(body) {
    return [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const { Memory } = require(ROOT + "/lib/memory");',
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
    console.log('\nMEMORY CONCURRENCY (T1235-VANT-XPRCS)\n');

    // ------------------------------------------------------------------ C1
    await pin('C1 two processes remember() at once: both rows survive, bytes stay parseable, no lock left', async () => {
        const dir = makeRepo();
        const startAt = Date.now() + 500;
        const writer = (val) => childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (...args) => {
                if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 350)); }
                return origWrite.apply(brain, args);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            const m = new Memory();
            const r = await m.remember("race", { val: ${JSON.stringify(val)} });
            console.log("RESULT:" + JSON.stringify({ persisted: r.persisted, total: r.total }));
        `);

        const expPath = path.join(dir, 'models', 'private', BRAIN, 'memory', 'experiences.md');
        let readerError = null;
        let sampling = true;
        const reader = (async () => {
            while (sampling) {
                if (fs.existsSync(expPath)) {
                    try {
                        const raw = fs.readFileSync(expPath, 'utf8');
                        const parsed = JSON.parse(raw);
                        if (!Array.isArray(parsed.experiences)) throw new Error('experiences missing');
                    } catch (e) { readerError = e; break; }
                }
                await new Promise((r) => setTimeout(r, 5));
            }
        })();

        const runs = await Promise.all([
            runScript(dir, writer('alpha'), { label: 'remember-alpha' }),
            runScript(dir, writer('beta'), { label: 'remember-beta' })
        ]);
        sampling = false;
        await reader;

        assertClean(!readerError, 'reader saw partial/corrupt experiences: ' + (readerError && readerError.message));
        for (const run of runs) {
            assertClean(/RESULT:/.test(run.stdout), 'writer printed no RESULT: ' + run.stdout + run.stderr.slice(0, 200));
            const result = JSON.parse(/RESULT:(\{.*\})/.exec(run.stdout)[1]);
            assertClean(result.persisted === true, 'writer reported persisted=false: ' + JSON.stringify(result));
        }
        const rows = readExperiences(dir);
        const vals = rows.map((e) => e && e.data && e.data.val);
        assertClean(new Set(vals).size === 2 && vals.includes('alpha') && vals.includes('beta'),
            'lost a concurrent remember row: ' + JSON.stringify(vals));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ C2
    await pin('C2 remember() and learn() to the same key at once: both stores land, recall keeps state precedence', async () => {
        const dir = makeRepo();
        const key = 'shared-key';
        const startAt = Date.now() + 400;
        const stateChild = childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (...args) => {
                if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 200)); }
                return origWrite.apply(brain, args);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            const m = new Memory();
            const r = await m.state(${JSON.stringify(key)}, "remembered", { ttl: 600000 });
            console.log("RESULT:" + JSON.stringify({ persisted: r.persisted !== false }));
        `);
        const learnChild = childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (...args) => {
                if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 200)); }
                return origWrite.apply(brain, args);
            };
            const wait = ${startAt} - Date.now();
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            const m = new Memory();
            const r = await m.learn(${JSON.stringify(key)}, "learned", { ttl: 600000 });
            console.log("RESULT:" + JSON.stringify({ success: r.success }));
        `);

        const runs = await Promise.all([
            runScript(dir, stateChild, { label: 'same-key-state' }),
            runScript(dir, learnChild, { label: 'same-key-learn' })
        ]);
        for (const run of runs) assertClean(/RESULT:/.test(run.stdout), 'operation printed no RESULT: ' + run.stdout + run.stderr.slice(0, 200));

        const stateFile = path.join(dir, 'models', 'private', BRAIN, 'state', key + '.json.md');
        const docFile = path.join(dir, 'models', 'private', BRAIN, key, 'default.md');
        assertClean(fs.existsSync(stateFile), 'state row missing after same-key race');
        assertClean(fs.existsSync(docFile), 'learn document missing after same-key race');
        const stateRow = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assertClean(stateRow && stateRow.value === 'remembered', 'state row wrong: ' + JSON.stringify(stateRow));
        assertClean(fs.readFileSync(docFile, 'utf8') === 'learned', 'learn document wrong: ' + fs.readFileSync(docFile, 'utf8'));

        const recall = await runScript(dir, childScript(`
            const m = new Memory();
            const v = await m.recall(${JSON.stringify(key)}, { fresh: true });
            console.log("RESULT:" + JSON.stringify({ value: v }));
        `), { label: 'same-key-recall' });
        const parsed = JSON.parse(/RESULT:(\{.*\})/.exec(recall.stdout)[1]);
        assertClean(parsed.value === 'remembered', 'recall did not keep state precedence: ' + JSON.stringify(parsed));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ C3a
    await pin('C3a clear() during a checked learn(): no orphan document without its revision', async () => {
        const dir = makeRepo();
        const key = 'docs/clear-race';
        await runScript(dir, childScript(`
            const m = new Memory();
            await m.learn(${JSON.stringify(key)}, "seed", { ttl: 600000, expectRev: 0 });
            console.log("RESULT:seeded");
        `), { label: 'clear-learn-seed' });

        const pausedPath = path.join(dir, 'learn-paused.flag');
        const learnChild = childScript(`
            const fs = require("fs");
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            brain.write = async (category, fileKey, ...rest) => {
                if (category === "docs" && fileKey === "clear-race") {
                    fs.writeFileSync(${JSON.stringify(pausedPath)}, "paused");
                    await new Promise((r) => setTimeout(r, 700));
                }
                return origWrite.call(brain, category, fileKey, ...rest);
            };
            const m = new Memory();
            await m.learn(${JSON.stringify(key)}, "newval", { ttl: 600000, expectRev: 1 });
            console.log("RESULT:learned");
        `);
        const learnRun = runScript(dir, learnChild, { label: 'clear-during-learn' });
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(pausedPath) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        assertClean(fs.existsSync(pausedPath), 'learn child never reached the paused document write');
        const clearRun = await runScript(dir, childScript(`
            const m = new Memory();
            const r = await m.clear();
            console.log("RESULT:" + JSON.stringify(r));
        `), { label: 'clear-during-learn-clear' });
        const learned = await learnRun;
        assertClean(/RESULT:learned/.test(learned.stdout), 'learn child failed: ' + learned.stdout + learned.stderr.slice(0, 200));
        const cleared = JSON.parse(/RESULT:(\{.*\})/.exec(clearRun.stdout)[1]);
        assertClean(cleared.cleared === true && cleared.persisted === true, 'clear failed: ' + JSON.stringify(cleared));

        const docFile = path.join(dir, 'models', 'private', BRAIN, 'docs', 'clear-race.md');
        const stateDir = path.join(dir, 'models', 'private', BRAIN, 'state');
        const revFiles = fs.existsSync(stateDir)
            ? fs.readdirSync(stateDir).filter((f) => /^learn-rev\.[0-9a-f]{32}\.json\.md$/.test(f))
            : [];
        if (fs.existsSync(docFile)) {
            assertClean(fs.readFileSync(docFile, 'utf8') === 'newval', 'document is partial/corrupt: ' + fs.readFileSync(docFile, 'utf8'));
            assertClean(revFiles.length === 1, 'orphan document: revision row missing after clear raced learn');
            const revRow = JSON.parse(fs.readFileSync(path.join(stateDir, revFiles[0]), 'utf8'));
            assertClean(Number(revRow.rev) >= 1, 'document survived without a committed revision: ' + JSON.stringify(revRow));
        } else {
            assertClean(revFiles.length === 0, 'revision survived after clear removed its document');
        }
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ C3b
    await pin('C3b clear() during remember(): no pre-clear row resurrection and no partial JSON', async () => {
        const dir = makeRepo();
        await runScript(dir, childScript(`
            const m = new Memory();
            await m.remember("race", { val: "old" });
            console.log("RESULT:seeded");
        `), { label: 'clear-remember-seed' });

        const writer = childScript(`
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            let delayed = false;
            brain.write = async (...args) => {
                if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 500)); }
                return origWrite.apply(brain, args);
            };
            const m = new Memory();
            await m.remember("race", { val: "new" });
            console.log("RESULT:remembered");
        `);
        const writeRun = runScript(dir, writer, { label: 'clear-during-remember' });
        await new Promise((r) => setTimeout(r, 120));
        const clr = await runScript(dir, childScript(`
            const m = new Memory();
            const r = await m.clear();
            console.log("RESULT:" + JSON.stringify(r));
        `), { label: 'clear-during-remember-clear' });
        const wrote = await writeRun;
        assertClean(/RESULT:remembered/.test(wrote.stdout), 'remember child failed: ' + wrote.stdout + wrote.stderr.slice(0, 200));
        const cleared = JSON.parse(/RESULT:(\{.*\})/.exec(clr.stdout)[1]);
        assertClean(cleared.cleared === true && cleared.persisted === true, 'clear failed: ' + JSON.stringify(cleared));

        const rows = readExperiences(dir);
        const vals = rows.map((e) => e && e.data && e.data.val);
        assertClean(!vals.includes('old'), 'a pre-clear row resurrected after clear: ' + JSON.stringify(vals));
        assertClean(vals.every((v) => v === 'new'), 'clear race left unexpected rows: ' + JSON.stringify(vals));
        assertClean(lockFiles(dir).length === 0, 'left lock file(s): ' + lockFiles(dir).join(', '));
    });

    // ------------------------------------------------------------------ C4
    await pin('C4 SIGKILLed writer: one next checked write reclaims the stale locks, heals the intent, and lands', async () => {
        const dir = makeRepo();
        const key = 'docs/crash-lock';
        await runScript(dir, childScript(`
            const m = new Memory();
            await m.learn(${JSON.stringify(key)}, "v1", { ttl: 600000, expectRev: 0 });
            console.log("RESULT:seeded");
        `), { label: 'crash-seed' });

        const heldPath = path.join(dir, 'crash-held.flag');
        const crashScript = childScript(`
            const fs = require("fs");
            const brain = require(ROOT + "/lib/brain");
            const origWrite = brain.write;
            brain.write = async (category, fileKey, ...rest) => {
                if (category === "docs" && fileKey === "crash-lock") {
                    fs.writeFileSync(${JSON.stringify(heldPath)}, "held");
                    process.kill(process.pid, "SIGKILL");
                }
                return origWrite.call(brain, category, fileKey, ...rest);
            };
            const m = new Memory();
            await m.learn(${JSON.stringify(key)}, "v2", { ttl: 600000, expectRev: 1 });
        `);
        let crashError = null;
        try {
            await runScript(dir, crashScript, { label: 'crash-holder', timeoutMs: 15000 });
        } catch (e) {
            crashError = e;
        }
        assertClean(crashError && crashError.signal === 'SIGKILL', 'holder was not SIGKILLed: ' + (crashError && crashError.message));
        assertClean(fs.existsSync(heldPath), 'holder died before reaching the document write');
        const stuckLocks = lockFiles(dir);
        assertClean(stuckLocks.some((f) => f.startsWith('memory-cas__')),
            'checked-write lock was not left behind: ' + JSON.stringify(stuckLocks));
        assertClean(stuckLocks.includes('memory-write__write.lock'),
            'memory write lock was not left behind: ' + JSON.stringify(stuckLocks));

        const started = Date.now();
        const next = await runScript(dir, childScript(`
            const m = new Memory();
            const r = await m.learn(${JSON.stringify(key)}, "v3", { ttl: 600000, expectRev: 1 });
            const rev = await m.learnRev(${JSON.stringify(key)});
            console.log("RESULT:" + JSON.stringify({ r, rev }));
        `), { label: 'crash-recovery-write', timeoutMs: 25000 });
        const elapsed = Date.now() - started;
        assertClean(/RESULT:/.test(next.stdout), 'next checked write refused instead of reclaiming the crashed lock: ' + next.stdout + next.stderr.slice(0, 200));
        const result = JSON.parse(/RESULT:(\{.*\})/.exec(next.stdout)[1]);
        assertClean(result.r && result.r.success === true && result.r.rev === 2,
            'recovered write did not land at rev 2: ' + JSON.stringify(result));
        assertClean(result.rev && result.rev.rev === 2, 'final revision is not 2: ' + JSON.stringify(result.rev));
        assertClean(elapsed >= 9000 && elapsed < 24000,
            'recovery did not wait through the stale takeover window (elapsed ' + elapsed + 'ms)');
        const docFile = path.join(dir, 'models', 'private', BRAIN, 'docs', 'crash-lock.md');
        assertClean(fs.readFileSync(docFile, 'utf8') === 'v3', 'final document is not the recovered write: ' + fs.readFileSync(docFile, 'utf8'));
        assertClean(lockFiles(dir).length === 0, 'stale lock(s) survived recovery: ' + lockFiles(dir).join(', '));
    });

    console.log('\n=== memory concurrency: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + ((e && e.stack) || e));
    process.exit(1);
});
