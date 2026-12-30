#!/usr/bin/env node
/**
 * Wave v24 big-brain multi-process memory soak (T1255-VANT-HGYZX).
 *
 * Same workload as scripts/soak-v23.js (default state mode; 8 writers paced
 * over the wall clock while search and doctor run concurrently), optionally on
 * a scratch brain PRE-SEEDED with N valid state memories (e.g. 100,000).
 * Adds an RSS time line sampled from /proc so growth that never flattens is
 * visible, and validates that every seeded row survived the run.
 *
 * Usage:
 *   node scripts/soak-v24.js                         # 8 writers, 10k rows, 10 min
 *   node scripts/soak-v24.js --seed 100000            # seed 100k first, then soak
 *   node scripts/soak-v24.js --seed 100000 --prepare-only --keep 1
 *   node scripts/soak-v24.js --seed 100000 --seed-template /tmp/vant-v24-seed-100k
 *
 * `--seed-template <dir>` copies an already-seeded scratch tree (created by
 * `--seed 100000 --prepare-only --keep 1`) into a fresh scratch, skips
 * init/seed, and still verifies the 100k seeded rows before and after.
 * `--summary-out <file>` also writes SOAK_SUMMARY JSON to a file.
 *
 * Internal: `--worker ...` runs one writer child; `--seed-worker ...` writes
 * one slice of seed state rows. Both print a tagged JSON line.
 * Exit 0 only when every planned row persisted, the final store parses, and
 * every seeded row is still present.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');

function parseArgv(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq !== -1) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || String(next).startsWith('--')) { out[key] = true; continue; }
        out[key] = next;
        i++;
    }
    return out;
}

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[idx] * 10) / 10;
}

function summarizeSamples(values) {
    const list = values.map((v) => Number(v)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!list.length) return { n: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
    return {
        n: list.length,
        p50: percentile(list, 50),
        p95: percentile(list, 95),
        p99: percentile(list, 99),
        max: Math.round(list[list.length - 1] * 10) / 10,
        avg: Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function readEnvFile(file) {
    const env = {};
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (m) env[m[1]] = m[2];
    }
    return env;
}

function cleanEnv(home) {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: home,
        TMPDIR: home,
        TMP: home,
        TEMP: home,
        VANT_NODE_PARITY: 'off'
    };
}

function runSync(args, env, cwd, timeout = 120000) {
    const r = spawnSync(process.execPath, args, {
        cwd, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        out: String(r.stdout || '') + String(r.stderr || ''),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
    };
}

function runAsync(args, env, cwd, timeout = 120000) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '', timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
        }, timeout);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({
                code, signal, timedOut,
                ms: Date.now() - t0,
                stdout, stderr,
                out: stdout + stderr
            });
        });
    });
}

function rssMBOfPid(pid) {
    try {
        const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
        const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
        return m ? Math.round((Number(m[1]) / 1024) * 10) / 10 : 0;
    } catch (e) { return 0; }
}

// ==================== SEED MODE ====================

function runSeedWorker(argv) {
    const a = parseArgv(argv);
    const id = Number(a['seed-worker-id']);
    const total = Number(a['seed-total']);
    const workers = Number(a['seed-workers']) || 8;
    const shared = require(path.join(ROOT, 'lib', 'storage', 'shared'));
    const enc = shared.brainEncryptionConfig({});
    const salt = shared.runtimeBrainSalt ? shared.runtimeBrainSalt() : null;
    const dir = path.join(process.cwd(), 'models', 'private', 'vant', 'state');
    fs.mkdirSync(dir, { recursive: true });
    const t0 = Date.now();
    const now = Date.now();
    let written = 0;
    let failed = 0;
    let firstError = null;
    for (let i = id; i < total; i += workers) {
        const padded = String(i).padStart(6, '0');
        const entry = {
            value: { seed: true, index: i, marker: 'seed-' + i },
            expiresAt: null,
            storedAt: now,
            durable: true,
            rev: 1
        };
        try {
            let content = JSON.stringify(entry);
            if (enc.enabled) content = shared.sealBrainContent(content, enc.key, { salt });
            fs.writeFileSync(path.join(dir, 'seed-' + padded + '.json.md'), content, { mode: 0o600 });
            written++;
        } catch (e) {
            failed++;
            if (!firstError) firstError = (e && e.message) || String(e);
        }
    }
    process.stdout.write('SEED_WORKER=' + JSON.stringify({
        worker: id, written, failed, ms: Date.now() - t0, firstError
    }) + '\n');
}

function seedVerifyCode(seedCount) {
    const expected = Number(seedCount) || 0;
    const samples = [0, 1, 7, 123, 4567, Math.max(0, expected - 1)].filter((v, i, arr) => arr.indexOf(v) === i && v < Math.max(1, expected));
    return [
        'const fs = require("fs");',
        'const path = require("path");',
        'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
        '(async () => {',
        '  const stateDir = path.join(process.cwd(), "models", "private", "vant", "state");',
        '  let names = [];',
        '  try { names = fs.readdirSync(stateDir); } catch (e) { names = []; }',
        '  const seedNames = names.filter((n) => /^seed-\\d+\\.json(?:\\.md)?$/.test(n));',
        '  const sampleOk = [];',
        '  for (const idx of ' + JSON.stringify(samples) + ') {',
        '    const key = "state/seed-" + String(idx).padStart(6, "0") + ".json";',
        '    try {',
        '      const got = await brain.load(key, { fresh: true });',
        '      const raw = got && typeof got === "object" && typeof got.content === "string" ? got.content : got;',
        '      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;',
        '      const val = parsed && parsed.value ? parsed.value : parsed;',
        '      sampleOk.push({ index: idx, ok: !!(val && val.seed === true && val.index === idx) });',
        '    } catch (e) { sampleOk.push({ index: idx, ok: false, error: e.message }); }',
        '  }',
        '  const parseOk = sampleOk.every((s) => s.ok);',
        '  console.log("SEED_VERIFY=" + JSON.stringify({ rows: seedNames.length, expected: ' + expected + ', sampleOk, parseOk }));',
        '})().catch((e) => { console.error(e.stack || e); process.exit(1); });'
    ].join('\n');
}

async function runSeedPhase(scratch, workerEnv, seedCount, seedWorkers) {
    const t0 = Date.now();
    const children = [];
    for (let id = 0; id < seedWorkers; id++) {
        const args = [
            __filename, '--seed-worker',
            '--seed-worker-id', String(id),
            '--seed-total', String(seedCount),
            '--seed-workers', String(seedWorkers)
        ];
        const child = spawn(process.execPath, args, {
            cwd: scratch, env: workerEnv, stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        const exit = new Promise((resolve) => {
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (e) { /* done */ } }, 300000);
            child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, timedOut }); });
        });
        children.push({ id, exit, get stdout() { return stdout; }, get stderr() { return stderr; } });
    }
    const exits = await Promise.all(children.map((c) => c.exit));
    let written = 0;
    let failed = 0;
    const errors = [];
    for (let i = 0; i < children.length; i++) {
        const c = children[i];
        const line = c.stdout.split(/\r?\n/).find((l) => l.startsWith('SEED_WORKER='));
        let parsed = null;
        if (line) { try { parsed = JSON.parse(line.slice('SEED_WORKER='.length)); } catch (e) { parsed = null; } }
        if (!parsed || exits[i].code !== 0) {
            errors.push({ worker: c.id, code: exits[i].code, signal: exits[i].signal || null, timedOut: exits[i].timedOut, tail: ((c.stderr || '') + '\n' + (c.stdout || '')).slice(0, 500) });
            continue;
        }
        written += parsed.written || 0;
        failed += parsed.failed || 0;
        if (parsed.firstError) errors.push({ worker: c.id, error: parsed.firstError });
    }
    const verify = runSync(['-e', seedVerifyCode(seedCount)], workerEnv, scratch, 120000);
    let verifyData = null;
    if (verify.stdout) {
        const line = verify.stdout.split(/\r?\n/).find((l) => l.startsWith('SEED_VERIFY='));
        if (line) { try { verifyData = JSON.parse(line.slice('SEED_VERIFY='.length)); } catch (e) { verifyData = null; } }
    }
    const info = {
        expected: seedCount,
        workers: seedWorkers,
        written,
        failed,
        errors: errors.slice(0, 8),
        ms: Date.now() - t0,
        verify: verifyData,
        verifyExit: verify.code,
        verifyTail: verifyData ? '' : verify.out.slice(-300)
    };
    const ok = failed === 0 && errors.length === 0 && written === seedCount &&
        verifyData && verifyData.rows === seedCount && verifyData.parseOk === true;
    if (!ok) throw new Error('seed validation failed: ' + JSON.stringify(info));
    return info;
}

// ==================== WORKER MODE ====================

async function runWorker(argv) {
    const a = parseArgv(argv);
    const id = Number(a['worker-id']);
    const writes = Number(a['worker-writes']);
    const intervalMs = Number(a['worker-interval']);
    const startAt = Number(a['worker-start']);
    const total = Number(a['worker-total']);
    const mode = String(a['worker-mode'] || a.mode || 'state');
    const workerDeadline = Number(a['worker-deadline']) > 0 ? Number(a['worker-deadline']) : Number.MAX_SAFE_INTEGER;
    const lock = require(path.join(ROOT, 'lib', 'lock'));
    const origWithLock = lock.withLock;
    const origWithSharedLock = lock.withSharedLock;
    const waitSamples = [];
    const wrapWait = (orig) => function wrappedLock(lockPath, fn, opts) {
        const queueStart = process.hrtime.bigint();
        const wrapped = typeof fn === 'function'
            ? function (res) {
                waitSamples.push(Number(process.hrtime.bigint() - queueStart) / 1e6);
                return fn(res);
            }
            : fn;
        return orig.call(this, lockPath, wrapped, opts);
    };
    // Measure queue wait only: timestamp when the lock call is entered vs when
    // the body callback is invoked (inside the mutex).
    lock.withLock = wrapWait(origWithLock);
    lock.withSharedLock = wrapWait(origWithSharedLock);

    const memoryMod = require(path.join(ROOT, 'lib', 'memory'));
    const m = new memoryMod.Memory();
    // The default semantic cap is 1000; raise it so all 10k rows are retained
    // and a lost concurrent write is visible as a missing marker, not an
    // intentional oldest-row eviction.
    m.maxExperiences = total + 1000;
    if (mode === 'semantic') await m._ready;

    const startRss = process.memoryUsage().rss / 1048576;
    let peakRss = startRss;
    const latencies = [];
    const failures = [];
    let persistedFalse = 0;
    let attempted = 0;
    let success = 0;
    let skipped = 0;
    const wallStart = Date.now();

    for (let i = 0; i < writes; i++) {
        if (Date.now() > workerDeadline) { skipped = writes - i; break; }
        const target = startAt + i * intervalMs;
        const wait = target - Date.now();
        if (wait > 0) await sleep(wait);
        if (Date.now() > workerDeadline) { skipped = writes - i; break; }

        const t0 = process.hrtime.bigint();
        attempted++;
        try {
            const row = {
                soak: true,
                worker: id,
                seq: i,
                marker: 'w' + id + '-' + i,
                payload: 'soak-v24 memory row worker ' + id + ' seq ' + i + ' sample payload'
            };
            const res = mode === 'semantic'
                ? await m.remember('soak-v24', row)
                : await m.state('soak-v24-w' + id + '-' + i, row);
            const ms = Number(process.hrtime.bigint() - t0) / 1e6;
            latencies.push(ms);
            if (res && (res.persisted === false || res.success === false)) {
                persistedFalse++;
                failures.push({ i, error: res.persistError || res.error || 'persist-false' });
            } else {
                success++;
            }
        } catch (e) {
            const ms = Number(process.hrtime.bigint() - t0) / 1e6;
            latencies.push(ms);
            failures.push({ i, code: (e && e.code) || null, error: (e && e.message) || String(e) });
        }
        const rss = process.memoryUsage().rss / 1048576;
        if (rss > peakRss) peakRss = rss;
    }

    const elapsedMs = Date.now() - wallStart;
    const result = {
        worker: id,
        planned: writes,
        attempted,
        success,
        skipped,
        failed: failures.length,
        persistedFalse,
        failures: failures.slice(0, 10),
        elapsedMs,
        writeLatencyMs: summarizeSamples(latencies),
        lockWaitMs: summarizeSamples(waitSamples),
        rss: {
            startMB: Math.round(startRss * 10) / 10,
            peakMB: Math.round(peakRss * 10) / 10,
            endMB: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10
        },
        lockStats: lock.stats()
    };
    process.stdout.write('SOAK_WORKER=' + JSON.stringify(result) + '\n');
}

// ==================== ORCHESTRATOR MODE ====================

async function runOrchestrator(argv) {
    const a = parseArgv(argv);
    const durationMs = Number(a['duration-ms']) > 0 ? Number(a['duration-ms']) : 600000;
    const totalWrites = Number(a.writes) > 0 ? Number(a.writes) : 10000;
    const workerCount = Number(a.workers) > 0 ? Number(a.workers) : 8;
    const searchEveryMs = Number(a['search-every-ms']) > 0 ? Number(a['search-every-ms']) : 10000;
    const doctorEveryMs = Number(a['doctor-every-ms']) > 0 ? Number(a['doctor-every-ms']) : 30000;
    const mode = String(a.mode || 'state');
    if (mode !== 'state' && mode !== 'semantic') throw new Error('mode must be state or semantic');
    const prepareOnly = a['prepare-only'] === true || a['prepare-only'] === '1' || a['prepare-only'] === 'true';
    const keep = a.keep === true || a.keep === '1' || a.keep === 'true' || prepareOnly;
    const seedCount = Number(a.seed) > 0 ? Number(a.seed) : 0;
    const seedWorkers = Number(a['seed-workers']) > 0 ? Number(a['seed-workers']) : 8;
    const seedTemplate = a['seed-template'] ? path.resolve(String(a['seed-template'])) : null;
    const rssSampleMs = Number(a['rss-sample-ms']) > 0 ? Number(a['rss-sample-ms']) : 10000;
    const summaryOut = a['summary-out'] ? path.resolve(String(a['summary-out'])) : null;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v24-soak-'));
    const cleanup = () => { if (!keep) { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* best effort */ } } };

    const baseEnv = cleanEnv(scratch);
    let seedInfo = null;
    if (seedTemplate) {
        if (!fs.existsSync(path.join(seedTemplate, 'models'))) {
            cleanup();
            throw new Error('seed template missing models/: ' + seedTemplate);
        }
        fs.cpSync(seedTemplate, scratch, { recursive: true, force: true });
    } else {
        const init = runSync([VANT, 'init'], baseEnv, scratch);
        if (init.code !== 0) {
            cleanup();
            throw new Error('vant init failed (' + init.code + '): ' + init.out.slice(-500));
        }
        const start = runSync([VANT, 'start'], baseEnv, scratch);
        if (start.code !== 0) {
            cleanup();
            throw new Error('vant start failed (' + start.code + '): ' + start.out.slice(-500));
        }
    }
    const workerEnv = Object.assign({}, baseEnv, readEnvFile(path.join(scratch, '.env')), {
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_REPO_ROOT: ROOT
    });
    if (!seedTemplate && seedCount > 0) {
        seedInfo = await runSeedPhase(scratch, workerEnv, seedCount, seedWorkers);
        console.log('SEED_PROGRESS=' + JSON.stringify({ seeded: seedInfo.written, ms: seedInfo.ms, rows: seedInfo.verify && seedInfo.verify.rows }));
    } else if (seedTemplate) {
        const t0 = Date.now();
        const verify = runSync(['-e', seedVerifyCode(seedCount)], workerEnv, scratch, 120000);
        let verifyData = null;
        if (verify.stdout) {
            const line = verify.stdout.split(/\r?\n/).find((l) => l.startsWith('SEED_VERIFY='));
            if (line) { try { verifyData = JSON.parse(line.slice('SEED_VERIFY='.length)); } catch (e) { verifyData = null; } }
        }
        const expected = seedCount > 0 ? seedCount : (verifyData ? verifyData.rows : -1);
        seedInfo = {
            expected,
            template: seedTemplate,
            verify: verifyData,
            verifyExit: verify.code,
            verifyTail: verifyData ? '' : verify.out.slice(-300),
            ms: Date.now() - t0
        };
        if (!verifyData || (seedCount > 0 && verifyData.rows !== seedCount) || verifyData.parseOk !== true) {
            cleanup();
            throw new Error('seed template validation failed: ' + JSON.stringify(seedInfo));
        }
        console.log('SEED_PROGRESS=' + JSON.stringify({ template: seedTemplate, rows: verifyData.rows, ms: seedInfo.ms }));
    } else if (seedCount > 0) {
        seedInfo = { expected: seedCount };
    }
    if (prepareOnly) {
        console.log('SEED_SUMMARY=' + JSON.stringify({ scratch: keep ? scratch : null, seed: seedInfo, config: { prepareOnly: true } }));
        return;
    }

    const perWorker = Math.floor(totalWrites / workerCount);
    const remainder = totalWrites % workerCount;
    const workers = [];
    let startAt = Date.now() + 3000;
    for (let id = 0; id < workerCount; id++) {
        const writes = perWorker + (id < remainder ? 1 : 0);
        const interval = writes > 0 ? durationMs / writes : durationMs;
        workers.push({ id, writes, interval, peakSampledMB: 0, stdout: '', stderr: '' });
    }
    // Spread the remainder workers across the same overall duration.
    startAt = Date.now() + 3000;
    workers.map((w) => {
        const args = [
            __filename, '--worker',
            '--worker-id', String(w.id),
            '--worker-writes', String(w.writes),
            '--worker-interval', String(w.interval),
            '--worker-start', String(startAt),
            '--worker-total', String(totalWrites),
            '--worker-mode', mode,
            '--worker-deadline', String(startAt + durationMs + 30000)
        ];
        const child = spawn(process.execPath, args, {
            cwd: scratch, env: workerEnv, stdio: ['ignore', 'pipe', 'pipe']
        });
        w.pid = child.pid;
        child.stdout.on('data', (d) => { w.stdout += d; });
        child.stderr.on('data', (d) => { w.stderr += d; });
        w.exit = new Promise((resolve) => {
            child.on('close', (code, signal) => { w.done = true; resolve({ code, signal }); });
        });
        return child;
    });

    // Sample /proc RSS for every writer while it runs.
    const sampler = setInterval(() => {
        for (const w of workers) {
            if (!w.pid || w.done) continue;
            const mb = rssMBOfPid(w.pid);
            if (mb > w.peakSampledMB) w.peakSampledMB = mb;
        }
    }, 500);
    // Time line of writer RSS so growth that never flattens is visible.
    const rssTimeline = [];
    const rssTimer = setInterval(() => {
        const vals = workers.filter((w) => !w.done).map((w) => rssMBOfPid(w.pid || 0)).filter((v) => v > 0);
        if (!vals.length) return;
        rssTimeline.push({
            elapsedMs: Math.max(0, Date.now() - startAt + 3000),
            alive: vals.length,
            maxMB: Math.round(Math.max(...vals) * 10) / 10,
            avgMB: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10
        });
    }, rssSampleMs);
    rssTimer.unref();

    let stopLoops = false;
    let loopWaitCancel = null;
    const loopSleep = (ms) => new Promise((resolve) => {
        const t = setTimeout(() => { loopWaitCancel = null; resolve(); }, ms);
        loopWaitCancel = () => { clearTimeout(t); loopWaitCancel = null; resolve(); };
    });
    const searches = [];
    const doctors = [];
    const searchLoop = (async () => {
        while (!stopLoops) {
            const r = await runAsync([path.join(ROOT, 'bin', 'search.js'), 'soak-v24', '--mode', 'basic', '-l', '5'], workerEnv, scratch, 60000);
            searches.push({ code: r.code, signal: r.signal || null, timedOut: r.timedOut, ms: r.ms, tail: r.out.slice(-160) });
            if (stopLoops) break;
            await loopSleep(searchEveryMs);
        }
    })();
    const doctorLoop = (async () => {
        while (!stopLoops) {
            const r = await runAsync([path.join(ROOT, 'bin', 'doctor.js'), '--json'], workerEnv, scratch, 90000);
            let failCount = null;
            let failingRows = null;
            try {
                const parsed = JSON.parse(r.stdout);
                if (parsed && Array.isArray(parsed.rows)) {
                    const bad = parsed.rows.filter((c) => c && c.status !== 'ok' && c.status !== 'warn');
                    failCount = bad.length;
                    if (bad.length) failingRows = bad.slice(0, 4).map((c) => ({ id: c.id, status: c.status, detail: c.detail || c.reason || c.message || c.question || null }));
                } else if (parsed && Array.isArray(parsed.checks)) {
                    const bad = parsed.checks.filter((c) => c && c.status !== 'ok' && c.status !== 'warn');
                    failCount = bad.length;
                    if (bad.length) failingRows = bad.slice(0, 4);
                }
            } catch (e) { /* non-JSON output recorded via tail */ }
            doctors.push({ code: r.code, signal: r.signal || null, timedOut: r.timedOut, ms: r.ms, failCount, failingRows, tail: r.out.slice(-160) });
            if (stopLoops) break;
            await loopSleep(doctorEveryMs);
        }
    })();

    const progress = setInterval(() => {
        const rss = workers.reduce((m, w) => Math.max(m, rssMBOfPid(w.pid || 0)), 0);
        console.log('PROGRESS elapsedMs=' + (Date.now() - startAt + 3000) +
            ' alive=' + workers.filter((w) => !w.done).length +
            ' maxSampledRssMB=' + rss.toFixed(1) +
            ' searches=' + searches.length + ' doctors=' + doctors.length);
    }, Math.min(30000, Math.max(1000, Math.floor(durationMs / 4))));
    progress.unref();

    const exits = await Promise.all(workers.map((w) => w.exit));
    clearInterval(sampler);
    clearInterval(rssTimer);
    clearInterval(progress);
    stopLoops = true;
    if (loopWaitCancel) loopWaitCancel();
    await Promise.all([searchLoop, doctorLoop]);

    const results = [];
    for (let i = 0; i < workers.length; i++) {
        const w = workers[i];
        const line = w.stdout.split(/\r?\n/).find((l) => l.startsWith('SOAK_WORKER='));
        let parsed = null;
        if (line) { try { parsed = JSON.parse(line.slice('SOAK_WORKER='.length)); } catch (e) { parsed = null; } }
        results.push({
            worker: w.id,
            pid: w.pid,
            exitCode: exits[i].code,
            signal: exits[i].signal || null,
            peakSampledMB: w.peakSampledMB,
            result: parsed,
            stdoutTail: parsed ? '' : w.stdout.slice(-300),
            stderrTail: w.stderr.slice(-300)
        });
    }

    // Final read-back from the persisted store. State mode checks the row files
    // by name and samples one decrypted row per worker; semantic mode parses
    // the single experiences document.
    const verifyCode = mode === 'state' ? [
        'const fs = require("fs");',
        'const path = require("path");',
        'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
        '(async () => {',
        '  const stateDir = path.join(process.cwd(), "models", "private", "vant", "state");',
        '  let names = [];',
        '  try { names = fs.readdirSync(stateDir); } catch (e) { names = []; }',
        '  const markers = new Set();',
        '  const perWorker = {};',
        '  let rows = 0;',
        '  let seedRows = 0;',
        '  for (const name of names) {',
        '    if (/^seed-\\d+\\.json(?:\\.md)?$/.test(name)) { seedRows++; continue; }',
        '    const m = /^soak-v24-w(\\d+)-(\\d+)\\.json(?:\\.md)?$/.exec(name);',
        '    if (!m) continue;',
        '    rows++;',
        '    markers.add("w" + m[1] + "-" + m[2]);',
        '    perWorker[m[1]] = (perWorker[m[1]] || 0) + 1;',
        '  }',
        '  const sampleOk = [];',
        '  for (let w = 0; w < ' + workerCount + '; w++) {',
        '    const want = ' + JSON.stringify(workers.map((w) => w.writes)) + '[w];',
        '    if (!want) { sampleOk.push({ worker: w, ok: true }); continue; }',
        '    const key = "state/soak-v24-w" + w + "-" + (want - 1) + ".json";',
        '    try {',
        '      const got = await brain.load(key, { fresh: true });',
        '      const raw = got && typeof got === "object" && typeof got.content === "string" ? got.content : got;',
        '      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;',
        '      const val = parsed && parsed.value ? parsed.value : parsed;',
        '      sampleOk.push({ worker: w, ok: !!(val && val.marker === ("w" + w + "-" + (want - 1))) });',
        '    } catch (e) { sampleOk.push({ worker: w, ok: false, error: e.message }); }',
        '  }',
        '  const missing = [];',
        '  for (let w = 0; w < ' + workerCount + '; w++) {',
        '    const want = ' + JSON.stringify(workers.map((w) => w.writes)) + '[w];',
        '    const got = perWorker[String(w)] || 0;',
        '    if (got !== want) missing.push({ worker: w, want, got });',
        '  }',
        '  let seedSampleOk = true;',
        '  if (' + seedCount + ' > 0) {',
        '    try {',
        '      const got = await brain.load("state/seed-000000.json", { fresh: true });',
        '      const raw = got && typeof got === "object" && typeof got.content === "string" ? got.content : got;',
        '      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;',
        '      const val = parsed && parsed.value ? parsed.value : parsed;',
        '      seedSampleOk = !!(val && val.seed === true && val.index === 0);',
        '    } catch (e) { seedSampleOk = false; }',
        '  }',
        '  const parseOk = sampleOk.every((s) => s.ok);',
        '  console.log("VERIFY=" + JSON.stringify({ parseOk, rows, uniqueMarkers: markers.size, duplicates: Math.max(0, rows - markers.size), expected: ' + totalWrites + ', seedRows, seedExpected: ' + seedCount + ', seedSampleOk, missingWorkers: missing, perWorker, sampleOk }));',
        '})().catch((e) => { console.error(e.stack || e); process.exit(1); });'
    ].join('\n') : [
        'const path = require("path");',
        'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
        '(async () => {',
        '  const row = await brain.load("memory/experiences", { fresh: true });',
        '  let doc = row;',
        '  if (row && typeof row.content === "string") { try { doc = JSON.parse(row.content); } catch (e) { doc = null; } }',
        '  const list = doc && Array.isArray(doc.experiences) ? doc.experiences : [];',
        '  const markers = new Set();',
        '  let duplicates = 0;',
        '  const perWorker = {};',
        '  for (const exp of list) {',
        '    const m = exp && exp.data && exp.data.marker;',
        '    if (typeof m !== "string") continue;',
        '    if (markers.has(m)) { duplicates++; continue; }',
        '    markers.add(m);',
        '    const wid = String(exp.data.worker);',
        '    perWorker[wid] = (perWorker[wid] || 0) + 1;',
        '  }',
        '  const missing = [];',
        '  for (let w = 0; w < ' + workerCount + '; w++) {',
        '    const want = ' + JSON.stringify(workers.map((w) => w.writes)) + '[w];',
        '    const got = perWorker[String(w)] || 0;',
        '    if (got !== want) missing.push({ worker: w, want, got });',
        '  }',
        '  let parseOk = true;',
        '  if (!doc || !Array.isArray(doc.experiences)) parseOk = false;',
        '  console.log("VERIFY=" + JSON.stringify({ parseOk, rows: list.length, uniqueMarkers: markers.size, duplicates, expected: ' + totalWrites + ', missingWorkers: missing, perWorker }));',
        '})().catch((e) => { console.error(e.stack || e); process.exit(1); });'
    ].join('\n');
    const verify = runSync(['-e', verifyCode], workerEnv, scratch, 120000);
    let verifyData = null;
    if (verify.stdout) {
        const line = verify.stdout.split(/\r?\n/).find((l) => l.startsWith('VERIFY='));
        if (line) { try { verifyData = JSON.parse(line.slice('VERIFY='.length)); } catch (e) { verifyData = null; } }
    }

    let totalAttempted = 0, totalSuccess = 0, totalFailed = 0, totalPersistedFalse = 0, totalSkipped = 0;
    let workerError = 0;
    const failureSamples = [];
    for (const r of results) {
        if (r.exitCode !== 0 || !r.result) { workerError++; continue; }
        totalAttempted += r.result.attempted || 0;
        totalSuccess += r.result.success || 0;
        totalSkipped += r.result.skipped || 0;
        totalFailed += r.result.failed || 0;
        totalPersistedFalse += r.result.persistedFalse || 0;
        for (const f of (r.result.failures || [])) failureSamples.push({ worker: r.worker, ...f });
    }
    // Re-read per-write samples is not retained in the worker JSON (only
    // summary); report the worst per-worker percentiles/max across workers.
    const latencyWorkers = results.map((r) => r.result && r.result.writeLatencyMs).filter(Boolean);
    const waitWorkers = results.map((r) => r.result && r.result.lockWaitMs).filter(Boolean);
    const worst = (samples, key) => samples.reduce((m, s) => Math.max(m, Number(s[key]) || 0), 0);
    const maxWorker = (list, key) => list.reduce((m, s) => Math.max(m, Number(s[key]) || 0), 0);

    const searchesNonZero = searches.filter((s) => s.code !== 0 || s.timedOut);
    const doctorsNonZero = doctors.filter((d) => d.code !== 0 || d.timedOut || (d.failCount && d.failCount > 0));
    const finalFile = path.join(scratch, 'models', 'private', 'vant', 'memory', 'experiences.md');
    let finalBytes = 0;
    try { finalBytes = fs.statSync(finalFile).size; } catch (e) { finalBytes = 0; }

    const summary = {
        config: { mode, durationMs, totalWrites, workerCount, searchEveryMs, doctorEveryMs, seedCount, seedTemplate: seedTemplate || null, rssSampleMs },
        wall: {
            startedAt: new Date(startAt).toISOString(),
            finishedAt: new Date().toISOString(),
            elapsedMs: Date.now() - startAt
        },
        seed: seedInfo,
        rssTimeline,
        writes: {
            requested: totalWrites,
            attempted: totalAttempted,
            success: totalSuccess,
            skipped: totalSkipped,
            failed: totalFailed,
            persistedFalse: totalPersistedFalse,
            workerErrors: workerError,
            shortfall: verifyData ? Math.max(0, totalWrites - verifyData.uniqueMarkers) : null,
            lostAttempted: verifyData ? Math.max(0, totalAttempted - verifyData.uniqueMarkers) : null,
            failureSamples: failureSamples.slice(0, 20),
            verify: verifyData,
            verifyExit: verify.code,
            finalFileBytes: finalBytes
        },
        latencyMs: {
            worstPerWorker: {
                p50: maxWorker(latencyWorkers, 'p50'),
                p95: maxWorker(latencyWorkers, 'p95'),
                p99: maxWorker(latencyWorkers, 'p99'),
                max: worst(latencyWorkers, 'max')
            },
            perWorker: results.map((r) => ({ worker: r.worker, latency: r.result && r.result.writeLatencyMs, lockWait: r.result && r.result.lockWaitMs }))
        },
        lockWaitMs: {
            worstPerWorker: {
                p50: maxWorker(waitWorkers, 'p50'),
                p95: maxWorker(waitWorkers, 'p95'),
                p99: maxWorker(waitWorkers, 'p99'),
                max: worst(waitWorkers, 'max')
            }
        },
        rssMB: {
            workers: results.map((r) => ({
                worker: r.worker,
                start: r.result ? r.result.rss.startMB : null,
                peakSelf: r.result ? r.result.rss.peakMB : null,
                peakSampled: r.peakSampledMB,
                end: r.result ? r.result.rss.endMB : null
            })),
            maxPeakSelf: worst(results.map((r) => r.result && r.result.rss).filter(Boolean), 'peakMB'),
            maxPeakSampled: maxWorker(results.map((r) => ({ peak: r.peakSampledMB })), 'peak')
        },
        search: {
            count: searches.length,
            failures: searchesNonZero.length,
            maxMs: worst(searches, 'ms'),
            avgMs: searches.length ? Math.round(searches.reduce((a, s) => a + s.ms, 0) / searches.length) : 0,
            exitCodes: [...new Set(searches.map((s) => s.code))],
            sampleFailure: searchesNonZero[0] || null
        },
        doctor: {
            count: doctors.length,
            failures: doctorsNonZero.length,
            maxMs: worst(doctors, 'ms'),
            avgMs: doctors.length ? Math.round(doctors.reduce((a, d) => a + d.ms, 0) / doctors.length) : 0,
            exitCodes: [...new Set(doctors.map((d) => d.code))],
            failingRows: (doctorsNonZero.find((d) => d.failingRows && d.failingRows.length) || {}).failingRows || null,
            sample: doctors[0] || null,
            sampleFailure: doctorsNonZero[0] || null
        },
        workerExits: results.map((r) => ({ worker: r.worker, code: r.exitCode, signal: r.signal, stdoutTail: r.stdoutTail, stderrTail: r.stderrTail })),
        scratch: keep ? scratch : null
    };

    console.log('SOAK_SUMMARY=' + JSON.stringify(summary));
    if (summaryOut) {
        try {
            fs.mkdirSync(path.dirname(summaryOut), { recursive: true });
            fs.writeFileSync(summaryOut, JSON.stringify(summary, null, 2));
        } catch (e) { console.error('summary-out write failed: ' + e.message); }
    }
    const seedOk = mode !== 'state' || !seedInfo || !seedInfo.expected ||
        (verifyData && verifyData.seedRows === seedInfo.expected && verifyData.seedSampleOk !== false);
    cleanup();
    const ok = workerError === 0 && totalFailed === 0 && totalPersistedFalse === 0 &&
        totalAttempted === totalWrites && totalSkipped === 0 &&
        verifyData && verifyData.parseOk && verifyData.uniqueMarkers === totalWrites &&
        verifyData.duplicates === 0 && verifyData.missingWorkers.length === 0 && seedOk &&
        searchesNonZero.length === 0 && doctorsNonZero.length === 0;
    if (!ok) process.exitCode = 1;
}

const isSeedWorker = process.argv.includes('--seed-worker');
const isWorker = process.argv.includes('--worker');
const entry = isSeedWorker ? Promise.resolve().then(() => runSeedWorker(process.argv.slice(2)))
    : (isWorker ? runWorker(process.argv.slice(2)) : runOrchestrator(process.argv.slice(2)));
entry.catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
