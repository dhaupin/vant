#!/usr/bin/env node
/**
 * Wave v21 100,000-memory scale pin (T1243-VANT-BQT0H).
 *
 * Builds a real encrypted brain in an isolated scratch folder with 100,000
 * semantic memory rows in `models/private/vant/memory/experiences.md`, then
 * measures the five user commands against fresh child processes:
 *
 *   remember, search, onboard read identity.md, doctor, health
 *
 * Pins:
 *   S1  the 100k fixture is readable (Memory loads exactly 100000 rows).
 *   S2  Memory is LAZY: requiring lib/memory or constructing a Memory loads no
 *       semantic rows until a semantic method (or `_ready`) asks for them.
 *       The old eager constructor loaded 100k rows for `vant remember`.
 *   S3  brain.loadCorpus() skips runtime system brain dirs (`memory/` etc):
 *       the 40 MB internal semantic store is not searchable text, and
 *       `vant search` still finds a normal notes/ document.
 *   S4  health's integrity check reads the large semantic store ONCE from the
 *       manifest instead of re-reading it in currentRoot/manifest/verify.
 *   S5  command wall time and peak RSS stay bounded (old: remember 2.45s/212MB,
 *       search 1.90s/301MB, doctor 1.28s/185MB, health 1.29s/264MB).
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v21-memory-scale.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const BIN = {
    search: path.join(ROOT, 'bin', 'search.js'),
    onboard: path.join(ROOT, 'bin', 'onboard.js'),
    doctor: path.join(ROOT, 'bin', 'doctor.js'),
    health: path.join(ROOT, 'bin', 'health.js')
};
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v21-scale-'));
process.once('exit', () => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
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

function cleanEnv() {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: SCRATCH,
        TMPDIR: SCRATCH,
        TMP: SCRATCH,
        TEMP: SCRATCH,
        VANT_NODE_PARITY: 'off'
    };
}

function envFromDotEnv() {
    const env = Object.assign(cleanEnv(), {
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_REPO_ROOT: ROOT
    });
    try {
        const text = fs.readFileSync(path.join(SCRATCH, '.env'), 'utf8');
        for (const line of text.split(/\r?\n/)) {
            const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
            if (m) env[m[1]] = m[2];
        }
    } catch (e) { /* init was asserted before this is called */ }
    return env;
}

function runVant(args, env = cleanEnv()) {
    const r = spawnSync(process.execPath, [VANT, ...args], {
        cwd: SCRATCH,
        env,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        out: String(r.stdout || '') + String(r.stderr || ''),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
    };
}

function runChild(code, env = envFromDotEnv()) {
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd: SCRATCH,
        env,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        out: String(r.stdout || '') + String(r.stderr || ''),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
    };
}

/** Spawn one command and sample /proc/<pid>/status for peak RSS. */
function measure(binPath, args, env) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, [binPath, ...args], {
            cwd: SCRATCH,
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '', err = '', peakMB = 0;
        const sample = () => {
            try {
                const status = fs.readFileSync('/proc/' + child.pid + '/status', 'utf8');
                const m = /VmRSS:\s+(\d+) kB/.exec(status);
                if (m) peakMB = Math.max(peakMB, Number(m[1]) / 1024);
            } catch (e) { /* non-Linux or child exited */ }
        };
        const timer = setInterval(sample, 10);
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => {
            clearInterval(timer);
            sample();
            resolve({
                code,
                ms: Date.now() - t0,
                peakMB: Math.round(peakMB * 10) / 10,
                stdout: out,
                stderr: err,
                out: out + err
            });
        });
    });
}

(async () => {
    console.log('\nT1243-VANT-BQT0H wave v21 100k-memory scale pins\n');

    // ---- Setup: real encrypted brain, seeded with the 100k semantic store ----
    const init = runVant(['init']);
    assert.strictEqual(init.code, 0, 'init failed: ' + init.out.slice(-400));
    const start = runVant(['start']);
    assert.strictEqual(start.code, 0, 'start failed: ' + start.out.slice(-400));

    const genScript = `
        const fs = require('fs');
        const path = require('path');
        const shared = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'shared'))});
        const T = ${JSON.stringify(SCRATCH)};
        const envText = fs.readFileSync(path.join(T, '.env'), 'utf8');
        const key = /^VANT_STORAGE_KEY=(.+)$/m.exec(envText)[1].trim();
        const rows = [];
        const base = 1767000000000;
        for (let i = 0; i < 100000; i++) {
            rows.push({
                id: 'scale-' + i.toString(36),
                type: 'scale-' + (i % 20),
                data: { n: i, text: 'scale memory row ' + i + ' with a sample payload for search and recall' },
                timestamp: base + i,
                vector: [i % 7, (i % 11) / 10, (i % 13) / 100, 0.5, 0.25, 0.125, 0.0625, i / 100000]
            });
        }
        const dir = path.join(T, 'models', 'private', 'vant', 'memory');
        fs.mkdirSync(dir, { recursive: true });
        const json = JSON.stringify({ experiences: rows, savedAt: Date.now() });
        fs.writeFileSync(path.join(dir, 'experiences.md'), shared.sealBrainContent(json, key));
        const notes = path.join(T, 'models', 'private', 'vant', 'notes');
        fs.mkdirSync(notes, { recursive: true });
        fs.writeFileSync(path.join(notes, 'scale-note.md'),
            shared.sealBrainContent('# Scale Note\\n\\nscale needle belongs to a normal user document.\\n', key));
        console.log('GENERATED=' + rows.length + ' JSON_BYTES=' + json.length);
    `;
    const gen = runChild(genScript, Object.assign(cleanEnv(), { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }));
    assert.strictEqual(gen.code, 0, 'fixture generation failed: ' + gen.out.slice(-500));
    assert.ok(/GENERATED=100000 /.test(gen.stdout), 'fixture did not generate 100k rows: ' + gen.stdout.slice(0, 200));

    // Anchor the seeded tree so health measures a healthy install, not divergence.
    const anchor = runChild(
        `require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();` +
        `const { reanchorCurrent } = require(${JSON.stringify(path.join(ROOT, 'lib', 'state', 'brain-verify'))});` +
        `const r = reanchorCurrent('wave v21 scale fixture'); if (!r.anchored) { console.error(JSON.stringify(r)); process.exit(1); }` +
        `console.log('ANCHORED');`
    );
    assert.strictEqual(anchor.code, 0, 'anchor failed: ' + anchor.out.slice(-400));

    const env = envFromDotEnv();

    // ---- S1/S2: readable count + lazy Memory load ----
    const lazy = runChild(`
        const { memory, Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
        const desc = Object.getOwnPropertyDescriptor(memory, '_ready');
        const eagerDataPromise = !!(desc && desc.value && typeof desc.value.then === 'function');
        const immediateSingleton = memory.experiences.length;
        const m = new Memory();
        const immediateNew = m.experiences.length;
        (async () => {
            await memory._ready;
            await m._ready;
            console.log('LAZY=' + JSON.stringify({
                eagerDataPromise,
                immediateSingleton,
                immediateNew,
                loadedSingleton: memory.experiences.length,
                loadedNew: m.experiences.length,
                patterns: memory.patterns.size
            }));
        })().catch((e) => { console.error('CHILD-FAIL:' + (e && e.stack || e)); process.exit(1); });
    `, env);
    let lazyData = null;
    try {
        const m = /LAZY=(\{.*\})/.exec(lazy.stdout);
        assert.ok(m, 'lazy child printed no LAZY line: ' + lazy.out.slice(-400));
        lazyData = JSON.parse(m[1]);
    } catch (e) { /* reported by the check below */ }

    check('S1 the 100k semantic fixture is readable and exactly 100000 rows', () => {
        assert.ok(lazyData, 'lazy/count child failed: ' + lazy.out.slice(-400));
        assert.strictEqual(lazyData.loadedSingleton, 100000, 'singleton loaded count mismatch');
        assert.strictEqual(lazyData.loadedNew, 100000, 'new Memory loaded count mismatch');
        assert.ok(lazyData.patterns > 0, 'semantic type index was not built after load');
    });

    check('S2 Memory loads no semantic rows until a semantic caller asks', () => {
        assert.ok(lazyData, 'lazy/count child failed: ' + lazy.out.slice(-400));
        assert.strictEqual(lazyData.eagerDataPromise, false, 'constructor still started an eager _ready load');
        assert.strictEqual(lazyData.immediateSingleton, 0, 'module singleton loaded 100k rows on require');
        assert.strictEqual(lazyData.immediateNew, 0, 'new Memory loaded 100k rows in the constructor');
    });

    // ---- S3: corpus skips runtime system dirs, normal docs still searchable ----
    const corpus = runChild(`
        require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
        const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
        brain.loadCorpus().then((c) => console.log('IDS=' + JSON.stringify(c.map((x) => x.id))));
    `, env);
    let corpusIds = [];
    try {
        const m = /IDS=(\[.*\])/.exec(corpus.stdout);
        if (m) corpusIds = JSON.parse(m[1]);
    } catch (e) { /* reported below */ }

    check('S3 brain.loadCorpus skips memory/ runtime store and keeps normal category docs', () => {
        assert.strictEqual(corpus.code, 0, 'corpus child failed: ' + corpus.out.slice(-400));
        assert.ok(corpusIds.includes('notes/scale-note'), 'normal category doc missing from corpus: ' + JSON.stringify(corpusIds));
        assert.ok(corpusIds.includes('identity'), 'identity missing from corpus');
        assert.ok(!corpusIds.some((id) => /^memory\//.test(id)), 'internal memory store listed as searchable corpus: ' + JSON.stringify(corpusIds));
    });

    // ---- S4: health reads the large semantic store once ----
    const healthReads = runChild(`
        const fs = require('fs');
        require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
        const orig = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = function (p, ...rest) {
            if (String(p).replace(/\\\\/g, '/').endsWith('/memory/experiences.md')) reads++;
            return orig.call(fs, p, ...rest);
        };
        const { collect } = require(${JSON.stringify(path.join(ROOT, 'lib', 'health-report'))});
        const r = collect();
        console.log('HEALTH_READS=' + reads + ' STATUS=' + r.status);
    `, env);

    check('S4 health reads the sealed 100k semantic store once, not three times', () => {
        assert.strictEqual(healthReads.code, 0, 'health-reads child failed: ' + healthReads.out.slice(-400));
        const m = /HEALTH_READS=(\d+) STATUS=(\w+)/.exec(healthReads.stdout);
        assert.ok(m, 'health-reads child printed no result: ' + healthReads.out.slice(-300));
        assert.strictEqual(Number(m[1]), 1, 'health read memory/experiences.md ' + m[1] + ' times (want 1)');
        assert.ok(m[2] !== 'fail', 'health status was fail: ' + m[2]);
    });

    // ---- S5: command wall time and peak RSS ceilings ----
    // The FIRST brain write on a fresh install triggers the #252 piggyback
    // backup (lib/backup.js + lib/transform.js read and serialize the whole
    // brain). Warm that one-time receipt before measuring steady-state
    // `remember`; S2 already pins the eager-load regression structurally.
    const warm = runVant(['remember', 'scale-warmup', 'warmup-value'], env);
    assert.strictEqual(warm.code, 0, 'warmup remember failed: ' + warm.out.slice(-400));
    const results = {};
    results.remember = await measure(VANT, ['remember', 'scale-key', 'scale-value'], env);
    results.search = await measure(BIN.search, ['scale'], env);
    results.onboard = await measure(BIN.onboard, ['read', 'identity.md'], env);
    results.doctor = await measure(BIN.doctor, [], env);
    results.health = await measure(BIN.health, ['--quiet'], env);

    const summary = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { code: v.code, ms: v.ms, peakMB: v.peakMB }]));
    console.log('  measured: ' + JSON.stringify(summary));

    // Time ceilings are deliberately generous for slower CI runners; the
    // structural pins (S2/S3/S4) and RSS ceilings catch the old eager/multi-read
    // cost deterministically, while these stop gross wall-time creep.
    const limits = {
        remember: { ms: 4000, mb: 160 },
        search: { ms: 3000, mb: 160 },
        onboard: { ms: 3000, mb: 160 },
        doctor: { ms: 4000, mb: 150 },
        health: { ms: 4000, mb: 200 }
    };
    const expect = {
        remember: [/Remembered: scale-key/],
        search: [/notes\/scal/, /Fused: 1/],
        onboard: [/NAME: vant/],
        doctor: [/checks=17/, /fail=0/, /unknown=0/],
        health: [/Health:/]
    };

    for (const name of Object.keys(limits)) {
        check('S5 ' + name + ' stays under ' + limits[name].ms + 'ms / ' + limits[name].mb + 'MB and succeeds', () => {
            const r = results[name];
            assert.strictEqual(r.code, 0, name + ' exit ' + r.code + ': ' + r.out.slice(-400));
            for (const re of expect[name]) {
                assert.ok(re.test(r.out), name + ' output missing ' + re + ': ' + r.out.slice(0, 400));
            }
            if (name === 'search') assert.ok(!/memory\/exp/.test(r.stdout), 'search exposed the internal memory store hit');
            if (name === 'health') assert.ok(!/Health: FAIL/.test(r.out), 'health failed: ' + r.out.slice(-300));
            assert.ok(r.ms <= limits[name].ms, name + ' took ' + r.ms + 'ms (limit ' + limits[name].ms + 'ms)');
            if (r.peakMB > 0) {
                assert.ok(r.peakMB <= limits[name].mb, name + ' peak RSS ' + r.peakMB + 'MB (limit ' + limits[name].mb + 'MB)');
            }
        });
    }

    console.log('\n=== T1243-VANT-BQT0H wave v21 memory scale: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
