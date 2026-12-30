#!/usr/bin/env node
/**
 * Wave v23 multi-process soak pins (T1250-VANT-0Z51Z).
 *
 * Pins:
 *   S1  shared locks admit concurrent readers, an exclusive shared-aware lock
 *       waits for them to drain, and a stale reader marker is reclaimed.
 *   S2  memory.state() on distinct keys writes concurrently (shared memory
 *       gate + per-key lock) instead of serializing on the brain-wide gate.
 *   S3  clear() (exclusive gate) waits for an in-flight state write and no
 *       state row resurrects after the wipe.
 *   S4  scripts/soak-v23.js small soak: 4 workers/16 state memories with
 *       concurrent search + doctor, 0 lost writes, 0 failures, bounded latency
 *       and RSS, and no reader/lock residue.
 *   S5  audit.verify() under a concurrent audit writer stays valid and never
 *       reports a false anchor mismatch/truncation (snapshot under the ledger
 *       lock).
 *   S6  the encrypted audit ledger is compressed before sealing (smaller on
 *       disk, still decrypts and verifies), and an encrypted store with WAL
 *       off creates no .wal directory when no journal exists.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v23-soak.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LOCK = require(path.join(ROOT, 'lib', 'lock'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v23-soak-pin-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function childEnv(dir, brain) {
    const env = Object.assign({}, process.env, {
        HOME: dir,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN: brain
    });
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    delete env.VANT_MEMORY_REQUIRE_EXPECT_REV;
    return env;
}

function makeBrainDir(tag) {
    const dir = path.join(TMP, tag);
    fs.mkdirSync(path.join(dir, 'models', 'private', 'soakpin', 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: 'soakpin', stack: ['soakpin'], mode: 'dual' }));
    return dir;
}

function runScript(dir, body, timeoutMs = 60000) {
    const code = [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const { Memory } = require(ROOT + "/lib/memory");',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
        body,
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
    return spawnSync(process.execPath, ['-e', code], {
        cwd: dir,
        env: childEnv(dir, 'soakpin'),
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL'
    });
}

function runScriptAsync(dir, body, timeoutMs = 60000) {
    const code = [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const { Memory } = require(ROOT + "/lib/memory");',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
        body,
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, ['-e', code], {
            cwd: dir, env: childEnv(dir, 'soakpin'), stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '', stderr = '', timedOut = false;
        const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ status: code, signal, timedOut, ms: Date.now() - t0, stdout, stderr });
        });
    });
}

function resultOf(r) {
    assert.strictEqual(r.status, 0, 'child failed: ' + String(r.stderr || r.stdout).slice(-500));
    const m = /RESULT:(\{.*\})/.exec(String(r.stdout || ''));
    assert.ok(m, 'child printed no result: ' + String(r.stdout || '').slice(-400));
    return JSON.parse(m[1]);
}

function leftoverLockFiles(dir) {
    const lockDir = path.join(dir, 'models', 'private', 'soakpin', '.locks');
    if (!fs.existsSync(lockDir)) return [];
    return fs.readdirSync(lockDir);
}

(async () => {
    console.log('\nT1250-VANT-0Z51Z wave v23 soak pins\n');

    await check('S1 shared lock concurrency, exclusive drain, stale reader cleanup', async () => {
        const dir = path.join(TMP, 's1-lock');
        fs.mkdirSync(dir, { recursive: true });
        const p = path.join(dir, 'shared-test.lock');
        let active = 0, maxActive = 0;
        const t0 = Date.now();
        const [a, b] = await Promise.all([
            LOCK.withSharedLock(p, async () => { active++; maxActive = Math.max(maxActive, active); await sleep(200); active--; return 'a'; }, { waitMs: 1000 }),
            LOCK.withSharedLock(p, async () => { active++; maxActive = Math.max(maxActive, active); await sleep(200); active--; return 'b'; }, { waitMs: 1000 })
        ]);
        const elapsed = Date.now() - t0;
        assert.strictEqual(a, 'a');
        assert.strictEqual(b, 'b');
        assert.strictEqual(maxActive, 2, 'shared readers did not overlap (maxActive=' + maxActive + ')');
        assert.ok(elapsed < 600, 'two shared readers took ' + elapsed + 'ms; expected overlap');

        const order = [];
        const reader = LOCK.withSharedLock(p, async () => {
            order.push('reader-in');
            await sleep(250);
            order.push('reader-out');
        }, { waitMs: 1000 });
        await sleep(40);
        const writer = LOCK.withLock(p, () => {
            order.push('writer-in');
            return 'writer-done';
        }, { sharedAware: true, waitMs: 3000 });
        const [readerOut, writerOut] = await Promise.all([reader, writer]);
        assert.strictEqual(readerOut === undefined || readerOut === null ? undefined : readerOut, undefined);
        assert.strictEqual(writerOut, 'writer-done');
        assert.deepStrictEqual(order, ['reader-in', 'reader-out', 'writer-in'],
            'exclusive writer entered before reader drained: ' + order.join(','));

        // A dead reader marker older than staleMs+grace must be reclaimed.
        const dead = p + '.reader-999999-dead';
        fs.writeFileSync(dead, JSON.stringify({ pid: 999999 }));
        const old = (Date.now() - 10000) / 1000;
        fs.utimesSync(dead, old, old);
        const reclaimed = await LOCK.withLock(p, () => 'ok', { sharedAware: true, staleMs: 100, graceMs: 0, waitMs: 1500 });
        assert.strictEqual(reclaimed, 'ok');
        assert.strictEqual(fs.existsSync(dead), false, 'stale reader marker was not removed');
        const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.lock') || n.includes('.reader-'));
        assert.deepStrictEqual(leftovers, [], 'lock debris left behind: ' + leftovers.join(', '));
    });

    await check('S2 two processes state() distinct keys write concurrently', async () => {
        const dir = makeBrainDir('s2-state');
        const startAt = Date.now() + 1200;
        const body = (key) => `
            const origWrite = brain.write;
            brain.write = async (category, k, ...rest) => {
                if (category === "state" && k === ${JSON.stringify(key + '.json')}) await sleep(700);
                return origWrite.call(brain, category, k, ...rest);
            };
            const m = new Memory();
            m._auditLog = () => {};
            const wait = ${startAt} - Date.now();
            if (wait > 0) await sleep(wait);
            const t0 = Date.now();
            const r = await m.state(${JSON.stringify(key)}, { marker: ${JSON.stringify(key)} });
            console.log("RESULT:" + JSON.stringify({ key: ${JSON.stringify(key)}, ms: Date.now() - t0, ok: r.success === true && r.persisted !== false }));
        `;
        const t0 = Date.now();
        const [ra, rb] = await Promise.all([
            Promise.resolve().then(() => runScript(dir, body('parallel-a'))),
            Promise.resolve().then(() => runScript(dir, body('parallel-b')))
        ]);
        const a = resultOf(ra);
        const b = resultOf(rb);
        assert.ok(a.ok && b.ok, 'state write failed: ' + JSON.stringify({ a, b }));
        assert.ok(Math.max(a.ms, b.ms) < 1500,
            'distinct-key state writes serialized: a=' + a.ms + 'ms b=' + b.ms + 'ms (each has a 700ms write)');
        const locks = leftoverLockFiles(dir).filter((n) => n.endsWith('.lock') || n.includes('.reader-'));
        assert.deepStrictEqual(locks, [], 'state locks left behind: ' + locks.join(', '));
        assert.ok(Date.now() - t0 < 6000);
    });

    await check('S3 clear() waits for an in-flight state write and leaves no resurrected row', async () => {
        const dir = makeBrainDir('s3-clear');
        const r = runScript(dir, `
            const origWrite = brain.write;
            brain.write = async (category, k, ...rest) => {
                if (category === "state" && k === "race-clear.json") await sleep(700);
                return origWrite.call(brain, category, k, ...rest);
            };
            const m = new Memory();
            m._auditLog = () => {};
            const stateP = m.state("race-clear", { marker: "keep?" });
            await sleep(120);
            const tClear = Date.now();
            const cleared = await m.clear();
            const clearMs = Date.now() - tClear;
            const stateRes = await stateP;
            const after = await m.recall("race-clear", { fresh: true });
            console.log("RESULT:" + JSON.stringify({ stateOk: stateRes.success === true, clearOk: cleared.cleared === true, clearMs, after: after === undefined || after === null ? null : after }));
        `);
        const data = resultOf(r);
        assert.strictEqual(data.stateOk, true, 'in-flight state write failed: ' + JSON.stringify(data));
        assert.strictEqual(data.clearOk, true, 'clear failed: ' + JSON.stringify(data));
        assert.ok(data.clearMs >= 300, 'clear did not wait for the in-flight shared reader (elapsed ' + data.clearMs + 'ms)');
        assert.strictEqual(data.after, null, 'state row survived/resurrected after clear: ' + JSON.stringify(data.after));
        const locks = leftoverLockFiles(dir).filter((n) => n.endsWith('.lock') || n.includes('.reader-'));
        assert.deepStrictEqual(locks, [], 'locks left behind after clear: ' + locks.join(', '));
    });

    await check('S4 small multi-process soak loses no writes and keeps search/doctor healthy', async () => {
        const r = spawnSync(process.execPath, [
            path.join(ROOT, 'scripts', 'soak-v23.js'),
            '--mode', 'state',
            '--duration-ms', '2500',
            '--writes', '24',
            '--workers', '4',
            '--search-every-ms', '900',
            '--doctor-every-ms', '1500'
        ], {
            cwd: TMP,
            encoding: 'utf8',
            timeout: 120000,
            killSignal: 'SIGKILL'
        });
        assert.strictEqual(r.status, 0, 'soak exited ' + r.status + ': ' + String(r.stderr || '').slice(-300) + ' ' + String(r.stdout || '').slice(-800));
        const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('SOAK_SUMMARY='));
        assert.ok(line, 'soak printed no summary: ' + String(r.stdout || '').slice(-400));
        const s = JSON.parse(line.slice('SOAK_SUMMARY='.length));
        assert.strictEqual(s.config.mode, 'state');
        assert.strictEqual(s.writes.requested, 24);
        assert.strictEqual(s.writes.attempted, 24);
        assert.strictEqual(s.writes.success, 24);
        assert.strictEqual(s.writes.skipped, 0);
        assert.strictEqual(s.writes.lostAttempted, 0);
        assert.strictEqual(s.writes.verify.uniqueMarkers, 24);
        assert.strictEqual(s.writes.verify.duplicates, 0);
        assert.strictEqual(s.writes.verify.parseOk, true);
        assert.strictEqual(s.search.failures, 0, 'search failed during soak: ' + JSON.stringify(s.search));
        assert.strictEqual(s.doctor.failures, 0, 'doctor failed during soak: ' + JSON.stringify(s.doctor));
        assert.ok(s.rssMB.maxPeakSampled > 0 && s.rssMB.maxPeakSampled < 350,
            'worker RSS out of bounds: ' + s.rssMB.maxPeakSampled + 'MB');
        assert.ok(s.latencyMs.worstPerWorker.p95 < 10000,
            'p95 write latency out of bounds: ' + s.latencyMs.worstPerWorker.p95 + 'ms');
        assert.ok(s.lockWaitMs.worstPerWorker.max < 3000,
            'lock wait out of bounds: ' + s.lockWaitMs.worstPerWorker.max + 'ms');
    });

    await check('S5 verify() stays consistent while an audit writer appends', async () => {
        const dir = makeBrainDir('s5-audit');
        const writer = runScriptAsync(dir, `
            const audit = require(ROOT + "/lib/audit");
            for (let i = 0; i < 140; i++) audit.log("pin-writer", { i, pad: "x".repeat(80) });
            console.log("RESULT:" + JSON.stringify({ wrote: 140 }));
        `);
        const verifier = runScriptAsync(dir, `
            const audit = require(ROOT + "/lib/audit");
            const checks = [];
            for (let i = 0; i < 120; i++) {
                await sleep(4);
                const v = audit.verify();
                checks.push({ valid: v.valid === true, reason: v.reason || null, anchorMissing: v.anchorMissing === true, tampered: v.tampered === true, entries: v.entries });
            }
            const bad = checks.filter((c) => !c.valid || c.anchorMissing || c.tampered);
            console.log("RESULT:" + JSON.stringify({ checks: checks.length, bad: bad.slice(0, 3), badCount: bad.length, maxEntries: Math.max(...checks.map((c) => c.entries || 0)) }));
        `);
        const [w, v] = await Promise.all([writer, verifier]);
        assert.strictEqual(w.status, 0, 'writer child failed: ' + String(w.stderr || w.stdout).slice(-400));
        assert.strictEqual(v.status, 0, 'verifier child failed: ' + String(v.stderr || v.stdout).slice(-400));
        const vdata = resultOf(v);
        assert.strictEqual(vdata.badCount, 0, 'verify raced the writer: ' + JSON.stringify(vdata.bad));
        assert.ok(vdata.checks >= 100, 'verifier ran too few checks: ' + vdata.checks);
        const final = await runScriptAsync(dir, `
            const audit = require(ROOT + "/lib/audit");
            const v = audit.verify();
            console.log("RESULT:" + JSON.stringify({ valid: v.valid === true, entries: v.entries, tampered: v.tampered === true }));
        `);
        assert.strictEqual(final.status, 0, 'final verifier failed: ' + String(final.stderr || final.stdout).slice(-300));
        const fdata = resultOf(final);
        assert.strictEqual(fdata.valid, true, 'final ledger did not verify: ' + JSON.stringify(fdata));
        assert.strictEqual(fdata.tampered, false, 'final ledger reported tamper: ' + JSON.stringify(fdata));
        assert.ok(fdata.entries >= 140, 'writer entries lost: ' + JSON.stringify(fdata));
        const ended = runScriptAsync(dir, `
            const fs = require("fs"); const path = require("path");
            const raw = fs.readFileSync(path.join(process.cwd(), "models", "private", "soakpin", ".audit.json"), "utf8");
            const parsed = JSON.parse(raw);
            console.log("RESULT:" + JSON.stringify({ compact: !raw.includes("\\n  "), entries: parsed.entries.length }));
        `);
        const er = await ended;
        assert.strictEqual(er.status, 0, 'ledger format reader failed: ' + String(er.stderr || er.stdout).slice(-300));
        const edata = resultOf(er);
        assert.strictEqual(edata.compact, true, 'hot ledger write is not compact JSON');
    });

    await check('S6 encrypted ledger compresses at rest and WAL-off leaves no .wal dir', async () => {
        const dir = makeBrainDir('s6-enc');
        const code = [
            '(async () => {',
            '  const ROOT = ' + JSON.stringify(ROOT) + ';',
            '  process.env.VANT_WAL = "0";',
            '  process.env.VANT_STORAGE_ENCRYPT = "required";',
            '  process.env.VANT_STORAGE_KEY = "k".repeat(48);',
            '  const fs = require("fs"); const path = require("path");',
            '  const audit = require(ROOT + "/lib/audit");',
            '  for (let i = 0; i < 40; i++) audit.log("pin-enc", { i, pad: "x".repeat(200) });',
            '  const v = audit.verify();',
            '  const file = path.join(process.cwd(), "models", "private", "soakpin", ".audit.json");',
            '  const raw = fs.readFileSync(file, "utf8");',
            '  const Storage = require(ROOT + "/lib/storage");',
            '  const store = new Storage.FileStorage({ basePath: path.join(process.cwd(), "models") });',
            '  const back = store.read("private/soakpin/.audit.json");',
            '  const parsed = JSON.parse(back);',
            '  console.log("RESULT:" + JSON.stringify({',
            '    sealed: raw.startsWith("vant-enc:v1:"), compressed: raw.length < back.length * 0.8,',
            '    entries: parsed.entries.length, valid: v.valid === true,',
            '    walDir: fs.existsSync(path.join(process.cwd(), "models", ".wal"))',
            '  }));',
            '})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });'
        ].join('\n');
        const r = spawnSync(process.execPath, ['-e', code], {
            cwd: dir,
            env: Object.assign({}, childEnv(dir, 'soakpin'), { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }),
            encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL'
        });
        const data = resultOf(r);
        assert.strictEqual(data.sealed, true, 'encrypted ledger lost its seal prefix');
        assert.strictEqual(data.compressed, true, 'encrypted ledger was not compressed at rest: ' + JSON.stringify(data));
        assert.strictEqual(data.entries, 40, 'ledger entries did not round-trip: ' + JSON.stringify(data));
        assert.strictEqual(data.valid, true, 'compressed ledger did not verify: ' + JSON.stringify(data));
        assert.strictEqual(data.walDir, false, 'WAL-off encrypted store created a .wal directory');
    });

    console.log('\n=== T1250-VANT-0Z51Z wave v23 soak: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
