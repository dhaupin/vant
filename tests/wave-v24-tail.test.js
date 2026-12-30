#!/usr/bin/env node
/**
 * Wave v24 latency/tail and big-brain pins (T1253-VANT-A37G3, T1255-VANT-HGYZX).
 *
 *   T1  memory state writes queue their audit receipt instead of taking the
 *       ledger lock on the save path; the receipt flushes on process exit.
 *   T2  brain-quota totals-only measure (summary) streams entries without the
 *       per-file rows array; status(fresh) and checkWrite both use it and
 *       report the same totals as the full report.
 *   T3  a large file-count brain schedules the piggyback backup in a detached
 *       fixed-argv child instead of gathering inline, and a held cross-process
 *       piggyback lock answers in-flight without spawning or pushing.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v24-tail.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v24-tail-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0, failed = 0;
const failures = [];
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function cleanEnv(dir, brain) {
    const env = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: dir,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        VANT_NODE_PARITY: 'off',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_REPO_ROOT: ROOT
    };
    if (brain) env.VANT_BRAIN = brain;
    return env;
}

function runChild(code, cwd, env, timeoutMs = 60000) {
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function parseSentinel(text, name) {
    const line = String(text).split(/\r?\n/).find((l) => l.startsWith(name + '='));
    if (!line) return null;
    try { return JSON.parse(line.slice(name.length + 1)); } catch (e) { return null; }
}

function makeBrainDir(tag, brain) {
    const dir = path.join(TMP, tag);
    fs.mkdirSync(path.join(dir, 'models', 'private', brain, 'state'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', brain, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: brain, stack: [brain], mode: 'dual' }));
    return dir;
}

console.log('\nT1253-VANT-A37G3 / T1255-VANT-HGYZX wave v24 tail pins\n');

// ---- T1: audit batching ---------------------------------------------------
const auditDir = makeBrainDir('audit-batch', 'tailpin');
const auditEnv = cleanEnv(auditDir, 'tailpin');
const auditChild1 = runChild(`
    const ROOT = ${JSON.stringify(ROOT)};
    const { Memory } = require(ROOT + '/lib/memory');
    const audit = require(ROOT + '/lib/audit');
    (async () => {
        const m = new Memory();
        const r = await m.state('audit-batch-probe', { a: 1 });
        const fs = require('fs');
        const path = require('path');
        const entries = audit.getLedger().entries.filter((e) => e.action === 'memory_state');
        const stateDir = path.join(process.cwd(), 'models', 'private', 'tailpin', 'state');
        const stateExists = fs.readdirSync(stateDir).some((f) => f.endsWith('.json.md'));
        console.log('BEFORE=' + JSON.stringify({ persisted: r.persisted !== false && r.success === true, stateExists, count: entries.length }));
    })().catch((e) => { console.error(e.stack || e); process.exit(1); });
`, auditDir, auditEnv);
const auditBefore = parseSentinel(auditChild1.stdout, 'BEFORE');
const auditChild2 = runChild(`
    const audit = require(${JSON.stringify(path.join(ROOT, 'lib', 'audit'))});
    const entries = audit.getLedger().entries.filter((e) => e.action === 'memory_state');
    console.log('AFTER=' + JSON.stringify({ count: entries.length }));
`, auditDir, auditEnv);
const auditAfter = parseSentinel(auditChild2.stdout, 'AFTER');

check('T1 state write queues its audit receipt and flushes it on exit', () => {
    assert.ok(auditBefore, 'first child did not print BEFORE: ' + auditChild1.out.slice(-400));
    assert.strictEqual(auditBefore.persisted, true, 'state write did not persist');
    assert.ok(auditBefore.stateExists, 'state row file was not written');
    assert.strictEqual(auditBefore.count, 0, 'audit receipt was written synchronously on the save path');
    assert.ok(auditAfter, 'second child did not print AFTER: ' + auditChild2.out.slice(-400));
    assert.strictEqual(auditAfter.count, 1, 'queued audit receipt did not flush on exit');
});

// ---- T2: quota summary measure -------------------------------------------
const bigDir = makeBrainDir('big-quota', 'vant');
const bigState = path.join(bigDir, 'models', 'private', 'vant', 'state');
const BIG_FILES = 4105;
for (let i = 0; i < BIG_FILES; i++) {
    fs.writeFileSync(path.join(bigState, 'f' + String(i).padStart(5, '0') + '.json.md'), '{}');
}
const quota = require(path.join(ROOT, 'lib', 'brain-quota'));
const full = quota.measure(bigState);
const summary = quota.measure(bigState, { summary: true });
quota.resetCache();
const freshStatus = quota.status(bigState, { fresh: true });
quota.resetCache();
const checked = quota.checkWrite({ root: bigState, incomingBytes: 2 });
quota.resetCache();

check('T2 summary measure streams totals without rows and status/checkWrite agree', () => {
    assert.strictEqual(summary.files, full.files, 'summary file count differs from full measure');
    assert.strictEqual(summary.bytes, full.bytes, 'summary byte count differs from full measure');
    assert.strictEqual(summary.byFile.length, 0, 'summary measure allocated per-file rows');
    assert.strictEqual(full.byFile.length, 20, 'full measure report rows changed');
    assert.ok(freshStatus && freshStatus.files === full.files && freshStatus.bytes === full.bytes, 'fresh status totals differ');
    assert.ok(checked && checked.ok === true && checked.details && checked.details.bytes === full.bytes, 'checkWrite totals differ: ' + JSON.stringify(checked));
});

// ---- T3: large-brain piggyback scheduling and cross-process lock ----------
const bigEnv = cleanEnv(bigDir, 'vant');
const sched = runChild(`
    const fs = require('fs');
    const path = require('path');
    const ROOT = ${JSON.stringify(ROOT)};
    const cp = require('child_process');
    const backup = require(ROOT + '/lib/backup');
    const lock = require(ROOT + '/lib/lock');
    const S = backup.getInstance({ schedules: [], activeBrainWatchdog: false }).constructor;
    const dest = path.join(process.cwd(), 'dest');
    fs.mkdirSync(dest, { recursive: true });
    (async () => {
        const inst = new S({ schedules: [], activeBrainWatchdog: false, activeBrainDestination: dest });
        let pushes = 0;
        inst._activeBrainPush = async () => { pushes++; return { ok: true, target: 'stub' }; };
        const spawned = [];
        const origSpawn = cp.spawn;
        cp.spawn = function (cmd, args, opts) {
            spawned.push({ cmd: path.basename(String(cmd)), args: Array.isArray(args) ? args.slice() : [], detached: !!(opts && opts.detached) });
            return { unref() {} };
        };
        let r1;
        try {
            const isLarge = inst._piggybackNeedsBackground(['vant']);
            r1 = await inst.piggybackPush({ brains: ['vant'] });
            r1.isLarge = isLarge;
        } finally {
            cp.spawn = origSpawn;
        }
        const inst2 = new S({ schedules: [], activeBrainWatchdog: false, activeBrainDestination: dest });
        let pushes2 = 0;
        inst2._activeBrainPush = async () => { pushes2++; return { ok: true, target: 'stub' }; };
        const lp = lock.pathFor('backup', 'piggyback', { brain: inst2._currentBrainName() || 'vant' });
        fs.mkdirSync(path.dirname(lp), { recursive: true });
        let r2 = null;
        await lock.withLock(lp, async () => {
            let spawns2 = 0;
            cp.spawn = function () { spawns2++; return { unref() {} }; };
            try { r2 = await inst2.piggybackPush({ brains: ['vant'] }); }
            finally { cp.spawn = origSpawn; }
            r2.spawns = spawns2;
        }, { waitMs: 2000, staleMs: 30000 });
        console.log('SCHED=' + JSON.stringify({
            isLarge: r1.isLarge, why1: r1.why || null, pushed1: r1.piggybacked, pushes,
            spawned, why2: r2 && r2.why || null, pushed2: r2 && r2.piggybacked, pushes2, spawns2: r2 && r2.spawns
        }));
    })().catch((e) => { console.error(e.stack || e); process.exit(1); });
`, bigDir, bigEnv, 60000);
const schedData = parseSentinel(sched.stdout, 'SCHED');

check('T3 large brain schedules a detached child; held lock answers in-flight', () => {
    assert.ok(schedData, 'scheduler child failed: ' + sched.out.slice(-500));
    assert.strictEqual(schedData.isLarge, true, 'large brain probe returned false');
    assert.strictEqual(schedData.why1, 'scheduled', 'large brain did not schedule background push: ' + JSON.stringify(schedData));
    assert.strictEqual(schedData.pushed1, false, 'large brain pushed inline');
    assert.strictEqual(schedData.pushes, 0, 'inline push ran for large brain');
    assert.strictEqual(schedData.spawned.length, 1, 'expected one spawned child: ' + JSON.stringify(schedData.spawned));
    assert.strictEqual(schedData.spawned[0].detached, true, 'child was not detached');
    assert.ok(schedData.spawned[0].args.includes('--brains') && schedData.spawned[0].args.includes('vant'), 'child argv wrong: ' + JSON.stringify(schedData.spawned[0].args));
    assert.strictEqual(schedData.why2, 'in-flight', 'held lock did not answer in-flight: ' + JSON.stringify(schedData));
    assert.strictEqual(schedData.pushed2, false, 'held lock still pushed');
    assert.strictEqual(schedData.pushes2, 0, 'inline push ran under held lock');
    assert.strictEqual(schedData.spawns2, 0, 'held lock still spawned a child');
});

console.log('\n=== T1253-VANT-A37G3 / T1255-VANT-HGYZX wave v24 tail: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
