#!/usr/bin/env node
/**
 * Wave v23 multi-process memory soak (T1250-VANT-0Z51Z).
 *
 * Spawns N writer processes that remember rows into ONE scratch brain over a
 * fixed wall-clock duration while search and doctor processes run concurrently.
 * Measures write latency, lock wait, RSS, lost writes and read/doctor outcomes.
 *
 * Usage:
 *   node scripts/soak-v23.js                    # 8 writers, 10,000 rows, 10 min
 *   node scripts/soak-v23.js --duration-ms 600000 --writes 10000 --workers 8
 *   node scripts/soak-v23.js --duration-ms 3000 --writes 40 --workers 4
 *
 * Internal: `--worker ...` runs one writer child and prints SOAK_WORKER=<json>.
 * Exit 0 only when every planned row persisted and the final store parses.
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
                payload: 'soak-v23 memory row worker ' + id + ' seq ' + i + ' sample payload'
            };
            const res = mode === 'semantic'
                ? await m.remember('soak-v23', row)
                : await m.state('soak-v23-w' + id + '-' + i, row);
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
    const keep = a.keep === true || a.keep === '1' || a.keep === 'true';
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v23-soak-'));
    const cleanup = () => { if (!keep) { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* best effort */ } } };

    const baseEnv = cleanEnv(scratch);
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
    const workerEnv = Object.assign({}, baseEnv, readEnvFile(path.join(scratch, '.env')), {
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_REPO_ROOT: ROOT
    });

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
            const r = await runAsync([path.join(ROOT, 'bin', 'search.js'), 'soak-v23', '--mode', 'basic', '-l', '5'], workerEnv, scratch, 60000);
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
        '  for (const name of names) {',
        '    const m = /^soak-v23-w(\\d+)-(\\d+)\\.json(?:\\.md)?$/.exec(name);',
        '    if (!m) continue;',
        '    rows++;',
        '    markers.add("w" + m[1] + "-" + m[2]);',
        '    perWorker[m[1]] = (perWorker[m[1]] || 0) + 1;',
        '  }',
        '  const sampleOk = [];',
        '  for (let w = 0; w < ' + workerCount + '; w++) {',
        '    const want = ' + JSON.stringify(workers.map((w) => w.writes)) + '[w];',
        '    if (!want) { sampleOk.push({ worker: w, ok: true }); continue; }',
        '    const key = "state/soak-v23-w" + w + "-" + (want - 1) + ".json";',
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
        '  const parseOk = sampleOk.every((s) => s.ok);',
        '  console.log("VERIFY=" + JSON.stringify({ parseOk, rows, uniqueMarkers: markers.size, duplicates: Math.max(0, rows - markers.size), expected: ' + totalWrites + ', missingWorkers: missing, perWorker, sampleOk }));',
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
        config: { mode, durationMs, totalWrites, workerCount, searchEveryMs, doctorEveryMs },
        wall: {
            startedAt: new Date(startAt).toISOString(),
            finishedAt: new Date().toISOString(),
            elapsedMs: Date.now() - startAt
        },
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
    cleanup();
    const ok = workerError === 0 && totalFailed === 0 && totalPersistedFalse === 0 &&
        totalAttempted === totalWrites && totalSkipped === 0 &&
        verifyData && verifyData.parseOk && verifyData.uniqueMarkers === totalWrites &&
        verifyData.duplicates === 0 && verifyData.missingWorkers.length === 0 &&
        searchesNonZero.length === 0 && doctorsNonZero.length === 0;
    if (!ok) process.exitCode = 1;
}

const isWorker = process.argv.includes('--worker');
const entry = isWorker ? runWorker(process.argv.slice(2)) : runOrchestrator(process.argv.slice(2));
entry.catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
