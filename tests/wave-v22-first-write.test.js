#!/usr/bin/env node
/**
 * Wave v22 first-write and piggyback backup pins (T1245-VANT-HD72M).
 *
 * A fresh 100k-memory install used to pay the full piggyback backup on the
 * first brain write: ~2.3-2.9s and ~238MB RSS, even when the write left the
 * backup payload unchanged. Pins:
 *
 *   F1  the backup fingerprint is cheap: warm call < 150ms and never reads the
 *       40MB semantic store (old code decrypted every small file with scrypt).
 *   F2  an idempotent FIRST write on a fresh 100k install skips the piggyback
 *       backup entirely: no receipt, no artifact, bounded time and peak RSS.
 *   F3  a changed FIRST write on a fresh 100k install still lands exactly one
 *       valid backup and stays under the old cost ceilings (time + peak RSS).
 *   F4  when the receipt is stale but the input is unchanged, piggybackPush
 *       returns why:'unchanged' without a new artifact; changing a file still
 *       produces one backup (control).
 *   F5  one-backup-at-a-time: concurrent piggyback calls never start two
 *       pushes; the second answers why:'in-flight'.
 *   F6  the streamed JSON artifact writer emits valid JSON for NaN and
 *       Infinity (null, like JSON.stringify) instead of invalid tokens.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v22-first-write.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v22-first-'));
const CONC = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v22-conc-'));
process.once('exit', () => {
    for (const d of [SCRATCH, CONC]) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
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

function runVant(args, env = cleanEnv(), cwd = SCRATCH) {
    const r = spawnSync(process.execPath, [VANT, ...args], {
        cwd,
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

function runChild(code, env = envFromDotEnv(), cwd = SCRATCH) {
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd,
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
function measure(args, env, cwd = SCRATCH) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, args, {
            cwd,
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

function artifacts() {
    const dir = path.join(SCRATCH, '.vant', 'horcrux-backups');
    try { return fs.readdirSync(dir); } catch (e) { return []; }
}

function parseSentinel(out, tag) {
    const m = new RegExp(tag + '=(\\{.*\\})').exec(out);
    assert.ok(m, 'child did not print ' + tag + ': ' + String(out).slice(-300));
    return JSON.parse(m[1]);
}

(async () => {
    console.log('\nT1245-VANT-HD72M wave v22 first-write pins\n');

    // ---- Setup: real encrypted brain with 100k semantic rows ----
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
        const memoryDir = path.join(T, 'models', 'private', 'vant', 'memory');
        fs.mkdirSync(memoryDir, { recursive: true });
        const json = JSON.stringify({ experiences: rows, savedAt: Date.now() });
        fs.writeFileSync(path.join(memoryDir, 'experiences.md'), shared.sealBrainContent(json, key));
        const notesDir = path.join(T, 'models', 'private', 'vant', 'notes');
        fs.mkdirSync(notesDir, { recursive: true });
        const idemContent = '# idem\\n\\nsame bytes\\n';
        fs.writeFileSync(path.join(notesDir, 'idem-note.md'), shared.sealBrainContent(idemContent, key));
        fs.writeFileSync(path.join(notesDir, 'scale-note.md'), shared.sealBrainContent('# Scale Note\\n\\noriginal note\\n', key));
        console.log('GENERATED=' + rows.length);
    `;
    const gen = runChild(genScript, Object.assign(cleanEnv(), { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }));
    assert.strictEqual(gen.code, 0, 'fixture generation failed: ' + gen.out.slice(-500));
    assert.ok(/GENERATED=100000/.test(gen.stdout), 'fixture did not generate 100k rows: ' + gen.stdout.slice(0, 200));

    const env = envFromDotEnv();

    // ---- F1: fingerprint is fast and does not read the 40MB semantic store ----
    const fp = runChild(`
        const fs = require('fs');
        require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
        const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform'))});
        const orig = fs.readFileSync;
        let largeReads = 0;
        fs.readFileSync = function (p, ...rest) {
            if (String(p).replace(/\\\\/g, '/').endsWith('/memory/experiences.md')) largeReads++;
            return orig.call(fs, p, ...rest);
        };
        (async () => {
            await transform.fingerprintBackupInput();
            const t0 = Date.now();
            const r = await transform.fingerprintBackupInput();
            console.log('FP=' + JSON.stringify({ ms: Date.now() - t0, ok: r.ok, files: r.files, largeReads }));
        })().catch((e) => { console.error(e.stack || e); process.exit(1); });
    `, env);
    const fpData = fp.code === 0 ? parseSentinel(fp.out, 'FP') : null;

    check('F1 backup fingerprint is cheap and never reads the 40MB semantic store', () => {
        assert.ok(fpData, 'fingerprint child failed: ' + fp.out.slice(-400));
        assert.strictEqual(fpData.ok, true, 'fingerprint failed: ' + JSON.stringify(fpData));
        assert.strictEqual(fpData.largeReads, 0, 'fingerprint read the large semantic store ' + fpData.largeReads + ' times');
        assert.ok(fpData.ms <= 150, 'warm fingerprint took ' + fpData.ms + 'ms (limit 150ms; old scrypt walk ~230ms)');
    });

    // ---- F2: idempotent FIRST write on fresh 100k install skips backup ----
    const idem = await measure(['-e', `
        require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
        const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
        (async () => {
            await brain.write('notes', 'idem-note', '# idem\\n\\nsame bytes\\n');
            console.log('IDEM_WROTE');
        })().catch((e) => { console.error(e.stack || e); process.exit(1); });
    `], env);

    const f2Limits = { ms: 2000, mb: 155 };
    check(`F2 idempotent first write skips backup, stays under ${f2Limits.ms}ms / ${f2Limits.mb}MB`, () => {
        assert.strictEqual(idem.code, 0, 'idempotent child exit ' + idem.code + ': ' + idem.out.slice(-300));
        assert.ok(/IDEM_WROTE/.test(idem.stdout), 'idempotent write did not complete');
        assert.strictEqual(fs.existsSync(path.join(SCRATCH, 'models', 'backup-receipts.json')), false,
            'idempotent first write created a backup receipt');
        assert.strictEqual(artifacts().length, 0, 'idempotent first write created backup artifact(s): ' + artifacts().join(', '));
        assert.ok(idem.ms <= f2Limits.ms, 'idempotent first write took ' + idem.ms + 'ms (limit ' + f2Limits.ms + 'ms)');
        assert.ok(idem.peakMB <= f2Limits.mb, 'idempotent first write peak RSS ' + idem.peakMB + 'MB (limit ' + f2Limits.mb + 'MB)');
    });

    // ---- F3: changed FIRST write still backs up, under old cost ceilings ----
    const firstWrite = await measure([VANT, 'remember', 'first-key', 'first-value'], env);
    const f3Limits = { ms: 2400, mb: 205 };
    let firstReceipt = null;
    try { firstReceipt = JSON.parse(fs.readFileSync(path.join(SCRATCH, 'models', 'backup-receipts.json'), 'utf8')); } catch (e) { /* reported below */ }
    const firstArtifacts = artifacts();

    check(`F3 changed first write still lands one backup, under ${f3Limits.ms}ms / ${f3Limits.mb}MB`, () => {
        assert.strictEqual(firstWrite.code, 0, 'first write exit ' + firstWrite.code + ': ' + firstWrite.out.slice(-400));
        assert.ok(/Remembered: first-key/.test(firstWrite.out), 'first write output missing receipt: ' + firstWrite.out.slice(0, 200));
        assert.strictEqual(firstArtifacts.length, 1, 'expected one backup artifact, got ' + firstArtifacts.length + ': ' + firstArtifacts.join(', '));
        const row = firstReceipt && firstReceipt.byBrain && firstReceipt.byBrain.vant;
        assert.ok(row && typeof row.fingerprint === 'string' && row.fingerprint.length > 20, 'receipt lacks input fingerprint: ' + JSON.stringify(firstReceipt));
        assert.ok(row.artifact, 'receipt lacks artifact path');
        const abs = path.resolve(SCRATCH, 'models', row.artifact);
        assert.ok(fs.existsSync(abs), 'receipt artifact does not exist: ' + abs);
        assert.ok(fs.statSync(abs).size > 1000000, 'backup artifact is suspiciously small: ' + fs.statSync(abs).size);
        assert.ok(firstWrite.ms <= f3Limits.ms, 'changed first write took ' + firstWrite.ms + 'ms (limit ' + f3Limits.ms + 'ms; old ~2300-2900ms)');
        assert.ok(firstWrite.peakMB <= f3Limits.mb, 'changed first write peak RSS ' + firstWrite.peakMB + 'MB (limit ' + f3Limits.mb + 'MB; old ~238MB)');
    });

    // ---- F4: stale receipt + unchanged input skips; changed input still pushes ----
    const ledgerPath = path.join(SCRATCH, 'models', 'backup-receipts.json');
    const oldFingerprint = firstReceipt && firstReceipt.byBrain && firstReceipt.byBrain.vant && firstReceipt.byBrain.vant.fingerprint;
    let staleSkip = null;
    let changedAfterSkip = null;
    if (firstReceipt && firstReceipt.byBrain && firstReceipt.byBrain.vant) {
        const aged = JSON.parse(JSON.stringify(firstReceipt));
        aged.byBrain.vant.at = Date.now() - 3 * 60 * 60 * 1000;
        fs.writeFileSync(ledgerPath, JSON.stringify(aged, null, 2) + '\n');
        const skipRun = runChild(`
            const fs = require('fs');
            require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
            const backup = require(${JSON.stringify(path.join(ROOT, 'lib', 'backup'))});
            const dest = ${JSON.stringify(path.join(SCRATCH, '.vant', 'horcrux-backups'))};
            (async () => {
                const before = fs.readdirSync(dest).length;
                const r = await backup.getInstance({ schedules: [], activeBrainWatchdog: false }).piggybackPush({ brains: ['vant'] });
                console.log('SKIP=' + JSON.stringify({ piggybacked: r.piggybacked, why: r.why || null, fingerprint: r.fingerprint || null, delta: fs.readdirSync(dest).length - before }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `, env);
        if (skipRun.code === 0) {
            try { staleSkip = parseSentinel(skipRun.out, 'SKIP'); } catch (e) { staleSkip = null; }
        }
        const changedRun = runChild(`
            const fs = require('fs');
            const path = require('path');
            const shared = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'shared'))});
            require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))}).loadEnvFile();
            const key = /^VANT_STORAGE_KEY=(.+)$/m.exec(fs.readFileSync('.env', 'utf8'))[1].trim();
            const p = path.join('models', 'private', 'vant', 'notes', 'scale-note.md');
            fs.writeFileSync(p, shared.sealBrainContent('# Scale Note\\n\\nchanged input\\n', key));
            const backup = require(${JSON.stringify(path.join(ROOT, 'lib', 'backup'))});
            const dest = ${JSON.stringify(path.join(SCRATCH, '.vant', 'horcrux-backups'))};
            (async () => {
                const before = fs.readdirSync(dest).length;
                const r = await backup.getInstance({ schedules: [], activeBrainWatchdog: false }).piggybackPush({ brains: ['vant'] });
                console.log('CHANGED=' + JSON.stringify({ piggybacked: r.piggybacked, why: r.why || null, delta: fs.readdirSync(dest).length - before }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `, env);
        if (changedRun.code === 0) {
            try { changedAfterSkip = parseSentinel(changedRun.out, 'CHANGED'); } catch (e) { changedAfterSkip = null; }
        }
    }
    let newFingerprint = null;
    try { newFingerprint = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).byBrain.vant.fingerprint; } catch (e) { /* reported below */ }

    check('F4 stale receipt skips when input is unchanged, and changed input still backs up', () => {
        assert.ok(staleSkip, 'stale-skip child did not report SKIP');
        assert.strictEqual(staleSkip.piggybacked, false, 'unchanged input still pushed a backup: ' + JSON.stringify(staleSkip));
        assert.strictEqual(staleSkip.why, 'unchanged', 'unchanged input returned why=' + staleSkip.why);
        assert.strictEqual(staleSkip.delta, 0, 'unchanged input created a new artifact');
        assert.strictEqual(staleSkip.fingerprint, oldFingerprint, 'skip fingerprint differs from receipt');
        assert.ok(changedAfterSkip, 'changed control child did not report CHANGED');
        assert.strictEqual(changedAfterSkip.piggybacked, true, 'changed input did not back up: ' + JSON.stringify(changedAfterSkip));
        assert.strictEqual(changedAfterSkip.delta, 1, 'changed input did not land exactly one new artifact: ' + JSON.stringify(changedAfterSkip));
        assert.ok(newFingerprint && newFingerprint !== oldFingerprint, 'changed input receipt kept the old fingerprint');
    });

    // ---- F5: one-backup-at-a-time under concurrent calls ----
    fs.mkdirSync(path.join(CONC, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(CONC, 'models', 'private', 'vant', 'identity.md'), '# conc\n');
    fs.writeFileSync(path.join(CONC, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    const concDest = path.join(CONC, 'dest');
    fs.mkdirSync(concDest, { recursive: true });
    const conc = runChild(`
        const backup = require(${JSON.stringify(path.join(ROOT, 'lib', 'backup'))});
        const S = backup.getInstance({ schedules: [], activeBrainWatchdog: false }).constructor;
        const inst = new S({ schedules: [], activeBrainWatchdog: false, activeBrainDestination: ${JSON.stringify(concDest)} });
        let pushes = 0;
        inst._activeBrainPush = async () => {
            pushes++;
            await new Promise((resolve) => setTimeout(resolve, 120));
            return { ok: true, target: 'stub' };
        };
        (async () => {
            const [a, b] = await Promise.all([inst.piggybackPush(), inst.piggybackPush()]);
            console.log('CONC=' + JSON.stringify({
                pushes,
                aPushed: a.piggybacked,
                aWhy: a.why || null,
                bPushed: b.piggybacked,
                bWhy: b.why || null,
                inFlightAfter: inst._piggybackInFlight
            }));
        })().catch((e) => { console.error(e.stack || e); process.exit(1); });
    `, Object.assign({}, env, { HOME: CONC, TMPDIR: CONC, TMP: CONC, TEMP: CONC }), CONC);
    const concData = conc.code === 0 ? parseSentinel(conc.out, 'CONC') : null;

    check('F5 concurrent piggyback calls start one backup and refuse the second as in-flight', () => {
        assert.ok(concData, 'concurrency child failed: ' + conc.out.slice(-400));
        assert.strictEqual(concData.pushes, 1, 'concurrent calls started ' + concData.pushes + ' pushes');
        assert.strictEqual(concData.aPushed, true, 'first call did not push: ' + JSON.stringify(concData));
        assert.strictEqual(concData.bPushed, false, 'second call pushed too: ' + JSON.stringify(concData));
        assert.strictEqual(concData.bWhy, 'in-flight', 'second call returned why=' + concData.bWhy);
        assert.strictEqual(concData.inFlightAfter, false, 'in-flight flag did not reset');
    });

    check('F6 streamed JSON writer emits strict JSON for NaN and Infinity', () => {
        const writer = require(path.join(ROOT, 'lib', 'backup'))._writeJsonStreamAtomic;
        assert.strictEqual(typeof writer, 'function', 'streaming writer is not exported');
        const out = path.join(SCRATCH, 'stream-number.json');
        writer(out, { a: NaN, b: Infinity, c: -Infinity, d: [NaN, 1], ok: true });
        const text = fs.readFileSync(out, 'utf8');
        assert.deepStrictEqual(JSON.parse(text), { a: null, b: null, c: null, d: [null, 1], ok: true });
    });

    console.log('  measured: ' + JSON.stringify({
        fingerprintMs: fpData && fpData.ms,
        idempotent: { ms: idem.ms, peakMB: idem.peakMB },
        changedFirstWrite: { ms: firstWrite.ms, peakMB: firstWrite.peakMB }
    }));
    console.log('\n=== T1245-VANT-HD72M wave v22 first-write: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
