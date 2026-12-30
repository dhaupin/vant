#!/usr/bin/env node
/**
 * Wave v24 crash-consistency harness (T1254-VANT-NB585).
 *
 * Kills writer processes with SIGKILL at deterministic points inside a batch:
 *   - after the temp file is written but before the atomic rename;
 *   - after writing a PARTIAL temp file (simulating a torn write);
 *   - between two committed rows of a batch;
 *   - inside the semantic memory store rewrite (partial temp before rename).
 *
 * Every scenario then checks:
 *   1. No live brain file is a partial/corrupt row. Every target file present
 *      parses as a complete value with the expected marker.
 *   2. `vant health` reports crash residue (aged write temp) with the sweep
 *      command, `vant health --sweep` removes it, and the live brain bytes are
 *      unchanged by the janitor.
 *   3. A retry of a deterministic state batch is idempotent: every requested
 *      key/marker exists exactly once and no duplicates appear.
 *
 * Usage:
 *   node scripts/crash-consistency-v24.js
 *   node scripts/crash-consistency-v24.js --json
 *
 * Exit 0 only when every required invariant holds. `diagnostics` reports two
 * adjacent gaps found while building the harness (corrupt state-row health
 * reporting; semantic remember has no replay idempotency key).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HEALTH = path.join(ROOT, 'bin', 'health.js');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v24-crash-'));
const ALL_DIRS = [];

function parseArgv(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (a === '--json') { out.json = true; continue; }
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

function freshBrain(tag) {
    const dir = path.join(TMP_ROOT, tag + '-' + process.pid);
    ALL_DIRS.push(dir);
    const brain = 'v24crash';
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', brain, 'memory'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', brain, 'state'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', brain), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: brain, stack: [brain], mode: 'dual' }));
    return {
        dir,
        brain,
        root: path.join(dir, 'models', 'private', brain),
        state: path.join(dir, 'models', 'private', brain, 'state'),
        memory: path.join(dir, 'models', 'private', brain, 'memory')
    };
}

function childEnv(fx, extra = {}) {
    const env = Object.assign({}, process.env);
    for (const k of [
        'VANT_BRAIN', 'VANT_BRAIN_SOURCE', 'VANT_BRAIN_STRICT', 'VANT_STORAGE_KEY',
        'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_MIRROR', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED',
        'VANT_MEMORY_REQUIRE_EXPECT_REV', 'VANT_WAL', 'VANT_MESH_SECRET',
        'NODE_OPTIONS', 'CRASH_GATE'
    ]) delete env[k];
    return Object.assign(env, {
        HOME: path.join(fx.dir, 'home'),
        TMPDIR: fx.dir,
        TMP: fx.dir,
        TEMP: fx.dir,
        VANT_BRAIN: fx.brain,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1'
    }, extra);
}

function runCode(fx, code, preload = '', timeoutMs = 30000) {
    const file = path.join(fx.dir, 'runner-' + Math.random().toString(36).slice(2) + '.js');
    fs.writeFileSync(file, (preload ? preload + '\n' : '') + code);
    const r = spawnSync(process.execPath, [file], {
        cwd: fx.dir,
        env: childEnv(fx),
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function runHealth(fx, args, timeoutMs = 30000) {
    const r = spawnSync(process.execPath, [HEALTH, ...args], {
        cwd: fx.dir,
        env: childEnv(fx),
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL'
    });
    let report = null;
    if (args.includes('--json')) {
        try { report = JSON.parse(r.stdout); } catch (e) { report = null; }
    }
    return {
        status: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || ''),
        report,
        check: (id) => report && Array.isArray(report.checks)
            ? report.checks.find((c) => c.id === id) : null
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Spawn a writer that blocks on a deterministic gate and then SIGKILL it.
 * The child writes `gateFile` immediately before entering its spin, so the
 * kill lands at the exact point the preload/runner selected (never a guess).
 */
function spawnKilledOnGate(fx, code, preload, gateFile, timeoutMs = 15000) {
    return new Promise((resolve) => {
        const file = path.join(fx.dir, 'kill-runner-' + Math.random().toString(36).slice(2) + '.js');
        fs.writeFileSync(file, (preload ? preload + '\n' : '') + code);
        const env = childEnv(fx, { CRASH_GATE: gateFile });
        const child = spawn(process.execPath, [file], {
            cwd: fx.dir,
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '', stderr = '', killedOnGate = false, timedOut = false;
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
        }, timeoutMs);
        const poll = setInterval(() => {
            if (!killedOnGate && fs.existsSync(gateFile)) {
                killedOnGate = true;
                try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
            }
        }, 5);
        child.on('close', (status, signal) => {
            clearTimeout(timer);
            clearInterval(poll);
            resolve({
                status, signal, stdout, stderr,
                out: stdout + stderr,
                killedOnGate, timedOut
            });
        });
    });
}

// ==================== STATE BATCH HELPERS ====================

const STATE_KEYS = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + '-' + i);
const MARKER_OF = (prefix, i) => prefix + '-m-' + i;

function stateRunner(prefix, n, gateAfter = -1) {
    const keys = STATE_KEYS(prefix, n);
    return `
        (async () => {
            const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
            const m = new Memory();
            const keys = ${JSON.stringify(keys)};
            for (let i = 0; i < keys.length; i++) {
                const r = await m.state(keys[i], {
                    marker: ${JSON.stringify(prefix + '-m-')} + i,
                    i, payload: 'crash-v24 row ' + i + ' ' + 'x'.repeat(60)
                });
                if (!r || r.success !== true || r.persisted === false) {
                    console.log('FAIL=' + JSON.stringify(r));
                    process.exit(3);
                }
                if (i === ${gateAfter}) {
                    require('fs').writeFileSync(process.env.CRASH_GATE, 'ready');
                    await new Promise((resolve) => setTimeout(resolve, 10000));
                }
            }
            console.log('DONE=' + JSON.stringify({ rows: keys.length }));
        })().catch((e) => { console.log('ERR=' + JSON.stringify({ code: e && e.code, message: e && e.message })); process.exit(3); });
    `;
}

function scanState(fx, prefix) {
    const targetRe = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d+)\\.json\\.md$');
    const tempUuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const names = fs.readdirSync(fx.state).sort();
    const targets = [];
    const temps = [];
    const invalid = [];
    const markers = [];
    for (const name of names) {
        const m = targetRe.exec(name);
        if (m) {
            const idx = Number(m[1]);
            const full = path.join(fx.state, name);
            let parsed = null;
            let why = null;
            try {
                parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            } catch (e) {
                why = 'not JSON: ' + e.message;
            }
            if (!why && (!parsed || typeof parsed !== 'object' || !parsed.value || typeof parsed.value !== 'object')) {
                why = 'no value object';
            }
            if (!why && parsed.value.marker !== prefix + '-m-' + idx) {
                why = 'marker mismatch: ' + JSON.stringify(parsed.value.marker);
            }
            if (!why && parsed.value.i !== idx) {
                why = 'row index mismatch: ' + JSON.stringify(parsed.value.i);
            }
            if (!why && (!Number.isFinite(parsed.rev) || typeof parsed.storedAt !== 'number')) {
                why = 'missing revision/storedAt';
            }
            if (why) invalid.push({ file: name, error: why, bytes: fs.statSync(full).size });
            else {
                targets.push(name);
                markers.push(parsed.value.marker);
            }
            continue;
        }
        // temp naming from storage/shared atomicWrite: <target>.<uuid>
        const dot = name.lastIndexOf('.');
        if (dot > 0 && tempUuidRe.test(name.slice(dot + 1)) && name.slice(0, dot).startsWith(prefix + '-')) {
            const full = path.join(fx.state, name);
            temps.push({ file: name, bytes: fs.statSync(full).size });
        }
    }
    const counts = {};
    for (const mk of markers) counts[mk] = (counts[mk] || 0) + 1;
    const duplicates = Object.entries(counts).filter(([, n]) => n > 1);
    return { targets, temps, invalid, markers, duplicates };
}

function ageTemps(fx, prefix) {
    const old = new Date(Date.now() - 5 * 60 * 1000);
    let aged = 0;
    for (const name of fs.readdirSync(fx.state)) {
        if (!name.startsWith(prefix + '-')) continue;
        const dot = name.lastIndexOf('.');
        if (dot <= 0 || !name.slice(0, dot).startsWith(prefix + '-')) continue;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name.slice(dot + 1))) continue;
        const full = path.join(fx.state, name);
        fs.utimesSync(full, old, old);
        aged++;
    }
    return aged;
}

async function scenarioStateMidWrite() {
    const fx = freshBrain('state-mid-write');
    const prefix = 'crash-state';
    const n = 8;
    const gate = path.join(fx.dir, 'gate-mid');
    const preload = `
        const fs = require('fs');
        const origRename = fs.renameSync;
        fs.renameSync = function (src, dst) {
            const s = String(src).replace(/\\\\/g, '/');
            if (!global.__crashGate && s.includes('/state/${prefix}-3.json.md.')) {
                global.__crashGate = true;
                if (process.env.CRASH_GATE) fs.writeFileSync(process.env.CRASH_GATE, 'ready');
                const sab = new Int32Array(new SharedArrayBuffer(4));
                while (true) Atomics.wait(sab, 0, 0, 100);
            }
            return origRename.call(fs, src, dst);
        };
    `;
    const kill = await spawnKilledOnGate(fx, stateRunner(prefix, n), preload, gate);
    const crashed = scanState(fx, prefix);
    const crashedBytes = new Map();
    for (const name of crashed.targets) crashedBytes.set(name, fs.readFileSync(path.join(fx.state, name), 'utf8'));

    // Health must name the aged temp, --sweep must remove it, live must stay put.
    const aged = ageTemps(fx, prefix);
    const h1 = runHealth(fx, ['--json']);
    const debris1 = h1.check('debris');
    const mi1 = h1.check('memory-integrity');
    const h2 = runHealth(fx, ['--sweep', '--json']);
    const debris2 = h2.check('debris');
    const afterSweep = scanState(fx, prefix);
    const liveUnchangedBySweep = crashed.targets.every((name) =>
        fs.existsSync(path.join(fx.state, name))
        && fs.readFileSync(path.join(fx.state, name), 'utf8') === crashedBytes.get(name));

    const retry = runCode(fx, stateRunner(prefix, n));
    const final = scanState(fx, prefix);
    const expectedMarkers = Array.from({ length: n }, (_, i) => MARKER_OF(prefix, i)).sort();
    const finalMarkersSorted = final.markers.slice().sort();
    const facts = {
        signal: kill.signal,
        killedOnGate: kill.killedOnGate,
        crashed: {
            targets: crashed.targets.length,
            temps: crashed.temps.length,
            tempBytes: crashed.temps.map((t) => t.bytes),
            invalid: crashed.invalid,
            markers: crashed.markers.slice().sort(),
            duplicates: crashed.duplicates
        },
        health: {
            aged,
            report: !!h1.report,
            debris1: debris1 ? { status: debris1.status, detail: debris1.detail } : null,
            memory1: mi1 ? { status: mi1.status } : null,
            debris2: debris2 ? { status: debris2.status, detail: debris2.detail } : null
        },
        afterSweep: { temps: afterSweep.temps.length, invalid: afterSweep.invalid.length, liveUnchangedBySweep },
        retry: {
            exit: retry.status,
            targets: final.targets.length,
            invalid: final.invalid,
            temps: final.temps.length,
            markers: finalMarkersSorted,
            duplicates: final.duplicates
        },
        violations: []
    };
    if (kill.signal !== 'SIGKILL' && kill.status !== null) facts.violations.push('writer was not SIGKILLed: ' + JSON.stringify({ status: kill.status, signal: kill.signal }));
    if (!kill.killedOnGate) facts.violations.push('kill did not land on the rename gate');
    if (crashed.invalid.length) facts.violations.push('live partial/corrupt rows after kill: ' + JSON.stringify(crashed.invalid));
    if (crashed.temps.length < 1) facts.violations.push('expected a stranded temp after the pre-rename kill');
    if (crashed.targets.length !== 3) facts.violations.push('expected rows 0-2 committed before row 3 temp, got ' + crashed.targets.length);
    if (crashed.duplicates.length) facts.violations.push('duplicate rows after crash: ' + JSON.stringify(crashed.duplicates));
    if (!h1.report) facts.violations.push('health --json did not parse');
    if (!debris1 || debris1.status !== 'warn' || !/--sweep/.test(String(debris1.detail))) facts.violations.push('health did not report aged crash temp: ' + JSON.stringify(debris1));
    if (!debris2 || debris2.status !== 'ok' || !/swept \d+/.test(String(debris2.detail))) facts.violations.push('health --sweep did not remove the temp: ' + JSON.stringify(debris2));
    if (afterSweep.temps.length !== 0) facts.violations.push('temp survived health --sweep');
    if (!liveUnchangedBySweep) facts.violations.push('health --sweep changed a live row');
    if (retry.status !== 0) facts.violations.push('retry writer failed: ' + retry.out.slice(-300));
    if (final.invalid.length) facts.violations.push('retry left invalid rows: ' + JSON.stringify(final.invalid));
    if (final.targets.length !== n) facts.violations.push('retry produced ' + final.targets.length + ' rows, expected ' + n);
    if (JSON.stringify(finalMarkersSorted) !== JSON.stringify(expectedMarkers)) facts.violations.push('retry markers mismatch: ' + JSON.stringify(finalMarkersSorted));
    if (final.duplicates.length) facts.violations.push('retry produced duplicate markers: ' + JSON.stringify(final.duplicates));
    if (final.temps.length) facts.violations.push('retry left temps: ' + JSON.stringify(final.temps));
    return facts;
}

async function scenarioStatePartialTemp() {
    const fx = freshBrain('state-partial-temp');
    const prefix = 'crash-partial';
    const n = 6;
    const gate = path.join(fx.dir, 'gate-partial');
    const preload = `
        const fs = require('fs');
        const origWrite = fs.writeFileSync;
        fs.writeFileSync = function (target, data, ...rest) {
            const s = String(target).replace(/\\\\/g, '/');
            if (!global.__crashGate && s.includes('/state/${prefix}-2.json.md.')) {
                global.__crashGate = true;
                origWrite.call(fs, target, String(data).slice(0, 9), ...rest);
                if (process.env.CRASH_GATE) origWrite.call(fs, process.env.CRASH_GATE, 'ready');
                const sab = new Int32Array(new SharedArrayBuffer(4));
                while (true) Atomics.wait(sab, 0, 0, 100);
            }
            return origWrite.call(fs, target, data, ...rest);
        };
    `;
    const kill = await spawnKilledOnGate(fx, stateRunner(prefix, n), preload, gate);
    const crashed = scanState(fx, prefix);
    const targetRow2AbsentBeforeRetry = !fs.existsSync(path.join(fx.state, prefix + '-2.json.md'));
    const tempContents = crashed.temps.map((t) => {
        try { return fs.readFileSync(path.join(fx.state, t.file), 'utf8'); } catch (e) { return ''; }
    });
    const aged = ageTemps(fx, prefix);
    const h1 = runHealth(fx, ['--json']);
    const debris1 = h1.check('debris');
    const h2 = runHealth(fx, ['--sweep', '--json']);
    const debris2 = h2.check('debris');
    const retry = runCode(fx, stateRunner(prefix, n));
    const final = scanState(fx, prefix);
    const expectedMarkers = Array.from({ length: n }, (_, i) => MARKER_OF(prefix, i)).sort();
    const finalMarkersSorted = final.markers.slice().sort();
    const facts = {
        signal: kill.signal,
        killedOnGate: kill.killedOnGate,
        crashed: {
            targets: crashed.targets.length,
            temps: crashed.temps.length,
            partialTempBytes: crashed.temps.map((t) => t.bytes),
            tempContents,
            targetRow2AbsentBeforeRetry,
            invalid: crashed.invalid,
            markers: crashed.markers.slice().sort(),
            duplicates: crashed.duplicates
        },
        health: {
            aged,
            report: !!h1.report,
            debris1: debris1 ? { status: debris1.status, detail: debris1.detail } : null,
            debris2: debris2 ? { status: debris2.status, detail: debris2.detail } : null
        },
        retry: {
            exit: retry.status,
            targets: final.targets.length,
            invalid: final.invalid,
            temps: final.temps.length,
            markers: finalMarkersSorted,
            duplicates: final.duplicates
        },
        violations: []
    };
    if (kill.signal !== 'SIGKILL' && kill.status !== null) facts.violations.push('writer was not SIGKILLed');
    if (!kill.killedOnGate) facts.violations.push('kill did not land on the partial-temp gate');
    if (crashed.invalid.length) facts.violations.push('live partial/corrupt rows after kill: ' + JSON.stringify(crashed.invalid));
    if (crashed.targets.length !== 2) facts.violations.push('expected rows 0-1 committed, got ' + crashed.targets.length);
    if (!facts.crashed.targetRow2AbsentBeforeRetry) facts.violations.push('partial target row 2 became live');
    if (crashed.temps.length !== 1) facts.violations.push('expected one partial temp, got ' + JSON.stringify(crashed.temps));
    if (crashed.temps.length && crashed.temps[0].bytes !== 9) facts.violations.push('temp was not the partial 9-byte write: ' + crashed.temps[0].bytes);
    if (!h1.report || !debris1 || debris1.status !== 'warn' || !/--sweep/.test(String(debris1.detail))) facts.violations.push('health did not report aged partial temp');
    if (!debris2 || debris2.status !== 'ok' || !/swept 1/.test(String(debris2.detail))) facts.violations.push('health --sweep did not sweep one partial temp: ' + JSON.stringify(debris2));
    if (retry.status !== 0) facts.violations.push('retry failed: ' + retry.out.slice(-300));
    if (final.invalid.length) facts.violations.push('retry left invalid rows: ' + JSON.stringify(final.invalid));
    if (final.targets.length !== n) facts.violations.push('retry rows ' + final.targets.length + ' != ' + n);
    if (JSON.stringify(finalMarkersSorted) !== JSON.stringify(expectedMarkers)) facts.violations.push('retry markers mismatch');
    if (final.duplicates.length) facts.violations.push('retry duplicates: ' + JSON.stringify(final.duplicates));
    if (final.temps.length) facts.violations.push('retry left temps: ' + JSON.stringify(final.temps));
    return facts;
}

async function scenarioStateBetweenRows() {
    const fx = freshBrain('state-between-rows');
    const prefix = 'crash-between';
    const n = 6;
    const gate = path.join(fx.dir, 'gate-between');
    const kill = await spawnKilledOnGate(fx, stateRunner(prefix, n, 1), '', gate);
    const crashed = scanState(fx, prefix);
    const aged = ageTemps(fx, prefix);
    const h1 = runHealth(fx, ['--json']);
    const debris1 = h1.check('debris');
    const retry = runCode(fx, stateRunner(prefix, n));
    const final = scanState(fx, prefix);
    const expectedMarkers = Array.from({ length: n }, (_, i) => MARKER_OF(prefix, i)).sort();
    const finalMarkersSorted = final.markers.slice().sort();
    const facts = {
        signal: kill.signal,
        killedOnGate: kill.killedOnGate,
        crashed: {
            targets: crashed.targets.length,
            temps: crashed.temps.length,
            invalid: crashed.invalid,
            markers: crashed.markers.slice().sort(),
            duplicates: crashed.duplicates
        },
        health: {
            aged,
            report: !!h1.report,
            debris1: debris1 ? { status: debris1.status, detail: debris1.detail } : null
        },
        retry: {
            exit: retry.status,
            targets: final.targets.length,
            invalid: final.invalid,
            temps: final.temps.length,
            markers: finalMarkersSorted,
            duplicates: final.duplicates
        },
        violations: []
    };
    if (kill.signal !== 'SIGKILL' && kill.status !== null) facts.violations.push('writer was not SIGKILLed');
    if (!kill.killedOnGate) facts.violations.push('kill did not land between rows');
    if (crashed.targets.length !== 2) facts.violations.push('expected 2 committed rows before kill, got ' + crashed.targets.length);
    if (crashed.invalid.length) facts.violations.push('live partial/corrupt rows between rows: ' + JSON.stringify(crashed.invalid));
    if (crashed.temps.length) facts.violations.push('unexpected temp between rows: ' + JSON.stringify(crashed.temps));
    if (crashed.duplicates.length) facts.violations.push('duplicate rows before retry: ' + JSON.stringify(crashed.duplicates));
    if (!h1.report) facts.violations.push('health --json did not parse');
    if (!debris1 || debris1.status !== 'ok') facts.violations.push('health debris not clean with no residue: ' + JSON.stringify(debris1));
    if (retry.status !== 0) facts.violations.push('retry failed: ' + retry.out.slice(-300));
    if (final.invalid.length) facts.violations.push('retry left invalid rows: ' + JSON.stringify(final.invalid));
    if (final.targets.length !== n) facts.violations.push('retry rows ' + final.targets.length + ' != ' + n);
    if (JSON.stringify(finalMarkersSorted) !== JSON.stringify(expectedMarkers)) facts.violations.push('retry markers mismatch');
    if (final.duplicates.length) facts.violations.push('retry produced duplicates: ' + JSON.stringify(final.duplicates));
    if (final.temps.length) facts.violations.push('retry left temps: ' + JSON.stringify(final.temps));
    return facts;
}

// ==================== SEMANTIC MEMORY HELPERS ====================

function scanSemantic(fx) {
    const file = path.join(fx.memory, 'experiences.md');
    const temps = fs.readdirSync(fx.memory)
        .filter((f) => f.startsWith('experiences.md.') && !f.includes('.corrupt-'))
        .map((f) => ({ file: f, bytes: fs.statSync(path.join(fx.memory, f)).size }));
    const evidence = fs.readdirSync(fx.memory).filter((f) => f.startsWith('experiences.md.corrupt-'));
    if (!fs.existsSync(file)) return { exists: false, bytes: null, rows: [], markers: [], invalid: 'missing', temps, evidence };
    const bytes = fs.readFileSync(file, 'utf8');
    let parsed = null;
    let invalid = null;
    try { parsed = JSON.parse(bytes); } catch (e) { invalid = 'not JSON: ' + e.message; }
    if (!invalid && (!parsed || !Array.isArray(parsed.experiences))) invalid = 'no experiences array';
    const rows = invalid ? [] : parsed.experiences;
    for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.type !== 'string' || typeof row.id !== 'string' || !row.data || typeof row.data !== 'object') {
            invalid = invalid || 'incomplete experience row';
            break;
        }
    }
    const markers = invalid ? [] : rows.map((r) => r.data && r.data.marker).filter((m) => typeof m === 'string');
    const counts = {};
    for (const mk of markers) counts[mk] = (counts[mk] || 0) + 1;
    return {
        exists: true,
        bytes,
        rows: rows.length,
        markers,
        invalid,
        temps,
        evidence,
        duplicates: Object.entries(counts).filter(([, n]) => n > 1)
    };
}

function rememberRunner(type, marker, idempotencyKey) {
    const idem = idempotencyKey != null ? `, { idempotencyKey: ${JSON.stringify(idempotencyKey)} }` : '';
    return `
        (async () => {
            const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
            const m = new Memory();
            const r = await m.remember(${JSON.stringify(type)}, { marker: ${JSON.stringify(marker)}, payload: 'semantic crash v24' }${idem});
            console.log('RES=' + JSON.stringify(r));
        })().catch((e) => { console.log('ERR=' + JSON.stringify({ code: e && e.code, message: e && e.message })); process.exit(3); });
    `;
}

async function scenarioSemanticMidSave() {
    const fx = freshBrain('semantic-mid-save');
    const prefix = 'semantic';
    const seed1 = runCode(fx, rememberRunner(prefix, 'old-1'));
    const seed2 = runCode(fx, rememberRunner(prefix, 'old-2'));
    const before = scanSemantic(fx);
    const gate = path.join(fx.dir, 'gate-semantic');
    const preload = `
        const fs = require('fs');
        const origWrite = fs.writeFileSync;
        fs.writeFileSync = function (target, data, ...rest) {
            const s = String(target).replace(/\\\\/g, '/');
            if (!global.__crashGate && s.includes('/memory/experiences.md.')) {
                global.__crashGate = true;
                origWrite.call(fs, target, String(data).slice(0, 11), ...rest);
                if (process.env.CRASH_GATE) origWrite.call(fs, process.env.CRASH_GATE, 'ready');
                const sab = new Int32Array(new SharedArrayBuffer(4));
                while (true) Atomics.wait(sab, 0, 0, 100);
            }
            return origWrite.call(fs, target, data, ...rest);
        };
    `;
    const kill = await spawnKilledOnGate(fx, rememberRunner(prefix, 'sem-killed'), preload, gate);
    const crashed = scanSemantic(fx);
    const old = new Date(Date.now() - 5 * 60 * 1000);
    for (const t of crashed.temps) fs.utimesSync(path.join(fx.memory, t.file), old, old);
    const h1 = runHealth(fx, ['--json']);
    const mi1 = h1.check('memory-integrity');
    const debris1 = h1.check('debris');
    const h2 = runHealth(fx, ['--sweep', '--json']);
    const debris2 = h2.check('debris');
    const afterSweep = scanSemantic(fx);
    const retry = runCode(fx, rememberRunner(prefix, 'sem-killed'));
    const final = scanSemantic(fx);
    const facts = {
        signal: kill.signal,
        killedOnGate: kill.killedOnGate,
        seeds: { s1: seed1.status, s2: seed2.status },
        before: { rows: before.rows, markers: before.markers.slice() },
        crashed: {
            rows: crashed.rows,
            liveEqualBefore: crashed.bytes === before.bytes,
            invalid: crashed.invalid,
            temps: crashed.temps,
            evidence: crashed.evidence,
            markers: crashed.markers.slice(),
            duplicates: crashed.duplicates
        },
        health: {
            report: !!h1.report,
            memory1: mi1 ? { status: mi1.status, detail: mi1.detail } : null,
            debris1: debris1 ? { status: debris1.status, detail: debris1.detail } : null,
            debris2: debris2 ? { status: debris2.status, detail: debris2.detail } : null
        },
        afterSweep: { temps: afterSweep.temps.length, liveEqualBefore: afterSweep.bytes === before.bytes, rows: afterSweep.rows },
        retry: {
            exit: retry.status,
            rows: final.rows,
            markers: final.markers.slice(),
            invalid: final.invalid,
            duplicates: final.duplicates,
            temps: final.temps.length,
            evidence: final.evidence
        },
        violations: []
    };
    if (seed1.status !== 0 || seed2.status !== 0) facts.violations.push('semantic seed failed: ' + seed1.out.slice(-200) + ' / ' + seed2.out.slice(-200));
    if (kill.signal !== 'SIGKILL' && kill.status !== null) facts.violations.push('semantic writer was not SIGKILLed');
    if (!kill.killedOnGate) facts.violations.push('semantic kill did not land on the temp-write gate');
    if (crashed.invalid) facts.violations.push('live semantic store invalid after kill: ' + crashed.invalid);
    if (!facts.crashed.liveEqualBefore) facts.violations.push('live semantic bytes changed after mid-write kill');
    if (crashed.rows !== 2) facts.violations.push('old semantic rows not preserved: ' + crashed.rows);
    if (crashed.temps.length !== 1) facts.violations.push('expected one semantic partial temp, got ' + JSON.stringify(crashed.temps));
    if (crashed.temps.length && crashed.temps[0].bytes !== 11) facts.violations.push('semantic temp was not partial 11-byte write');
    if (crashed.evidence.length) facts.violations.push('kill produced corrupt evidence unexpectedly: ' + JSON.stringify(crashed.evidence));
    if (!h1.report || !mi1 || mi1.status !== 'ok' || !/2 experiences/.test(String(mi1.detail))) facts.violations.push('health memory-integrity did not read the intact store: ' + JSON.stringify(mi1));
    if (!debris1 || debris1.status !== 'warn' || !/--sweep/.test(String(debris1.detail))) facts.violations.push('health did not report semantic partial temp');
    if (!debris2 || debris2.status !== 'ok' || !/swept 1/.test(String(debris2.detail))) facts.violations.push('health --sweep did not remove semantic temp');
    if (afterSweep.temps.length !== 0) facts.violations.push('semantic temp survived health --sweep');
    if (!facts.afterSweep.liveEqualBefore) facts.violations.push('health --sweep changed semantic live bytes');
    if (retry.status !== 0) facts.violations.push('semantic retry failed: ' + retry.out.slice(-300));
    if (final.invalid) facts.violations.push('semantic retry left invalid store: ' + final.invalid);
    if (final.rows !== 3) facts.violations.push('semantic retry rows ' + final.rows + ' != 3');
    const sortedMarkers = final.markers.slice().sort();
    if (JSON.stringify(sortedMarkers) !== JSON.stringify(['old-1', 'old-2', 'sem-killed'])) facts.violations.push('semantic markers mismatch: ' + JSON.stringify(sortedMarkers));
    if (final.duplicates.length) facts.violations.push('semantic retry duplicates: ' + JSON.stringify(final.duplicates));
    if (final.evidence.length) facts.violations.push('semantic retry left corrupt evidence: ' + JSON.stringify(final.evidence));
    return facts;
}

// ==================== POST-CRASH REPAIR / REPLAY SCENARIOS ====================

/** C5: a corrupt live state row is named by health, swept to evidence, retry works. */
async function scenarioCorruptStateHealth() {
    const fx = freshBrain('corrupt-state-health');
    const row = path.join(fx.state, 'corrupt-row.json.md');
    const torn = '{"value":{"marker":"torn"';
    fs.writeFileSync(row, torn);
    const h1 = runHealth(fx, ['--json']);
    const state1 = h1.check('state');
    const h2 = runHealth(fx, ['--sweep', '--json']);
    const state2 = h2.check('state');
    const evidence = fs.readdirSync(fx.state).filter((f) => f.startsWith('corrupt-row.json.md.corrupt-'));
    const evidenceBytes = evidence.length ? fs.readFileSync(path.join(fx.state, evidence[0]), 'utf8') : null;
    const liveAfterSweep = fs.existsSync(row);
    const h3 = runHealth(fx, ['--json']);
    const state3 = h3.check('state');
    const retry = runCode(fx, `
        (async () => {
            const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
            const m = new Memory();
            const r = await m.state('corrupt-row', { marker: 'repaired' });
            const back = await m.recall('corrupt-row', { fresh: true });
            console.log('OUT=' + JSON.stringify({ r, back }));
        })().catch((e) => { console.log('OUT=' + JSON.stringify({ error: e && e.message })); process.exit(3); });
    `);
    const rowLine = retry.stdout.split(/\r?\n/).find((l) => l.startsWith('OUT='));
    let retryOut = null;
    try { retryOut = rowLine ? JSON.parse(rowLine.slice(4)) : null; } catch (e) { retryOut = null; }
    const facts = {
        health1: state1 ? { status: state1.status, detail: state1.detail } : null,
        health2: state2 ? { status: state2.status, detail: state2.detail } : null,
        health3: state3 ? { status: state3.status, detail: state3.detail } : null,
        evidence: evidence.slice(),
        evidencePreserved: evidenceBytes === torn,
        liveAfterSweep,
        retryExit: retry.status,
        retryPersisted: !!(retryOut && retryOut.r && retryOut.r.persisted !== false && retryOut.r.success === true),
        retryValue: retryOut && retryOut.back && retryOut.back.marker,
        violations: []
    };
    if (!state1 || state1.status !== 'fail' || !/corrupt state row/.test(String(state1.detail)) || !/--sweep/.test(String(state1.detail))) facts.violations.push('health did not clearly fail a corrupt state row: ' + JSON.stringify(state1));
    if (!state2 || state2.status !== 'warn' || !/quarantined/.test(String(state2.detail))) facts.violations.push('health --sweep did not quarantine the corrupt row: ' + JSON.stringify(state2));
    if (evidence.length !== 1) facts.violations.push('expected exactly one evidence file, got ' + JSON.stringify(evidence));
    if (!facts.evidencePreserved) facts.violations.push('evidence bytes changed');
    if (liveAfterSweep) facts.violations.push('corrupt live row survived sweep');
    if (!state3 || state3.status !== 'warn' || !/evidence kept/.test(String(state3.detail))) facts.violations.push('health did not report kept evidence after sweep: ' + JSON.stringify(state3));
    if (retry.status !== 0 || !facts.retryPersisted || facts.retryValue !== 'repaired') facts.violations.push('retry after sweep failed: ' + retry.out.slice(-300));
    return facts;
}

/** C6: a replayed semantic remember with the same idempotency key stays one row. */
async function scenarioSemanticKeyedReplay() {
    const fx = freshBrain('semantic-keyed-replay');
    const key = 'replay-key-1';
    const a = runCode(fx, rememberRunner('semantic-keyed', 'keyed-row', key));
    const b = runCode(fx, rememberRunner('semantic-keyed', 'keyed-row', key));
    const final = scanSemantic(fx);
    const facts = {
        exitA: a.status,
        exitB: b.status,
        rows: final.rows,
        markerCount: final.markers.filter((m) => m === 'keyed-row').length,
        duplicates: final.duplicates,
        invalid: final.invalid,
        violations: []
    };
    if (a.status !== 0 || b.status !== 0) facts.violations.push('keyed remember process failed: ' + a.out.slice(-200) + ' / ' + b.out.slice(-200));
    if (final.invalid) facts.violations.push('semantic store invalid: ' + final.invalid);
    if (final.rows !== 1) facts.violations.push('keyed replay created ' + final.rows + ' rows, expected 1');
    if (facts.markerCount !== 1) facts.violations.push('keyed marker count ' + facts.markerCount + ' != 1');
    if (final.duplicates.length) facts.violations.push('keyed replay duplicate markers: ' + JSON.stringify(final.duplicates));
    return facts;
}

// ==================== DIAGNOSTIC PROBES ====================

/** Real gap probe: does health name a corrupt live state row? (currently no) */
function diagnosticCorruptStateRow() {
    const fx = freshBrain('diag-corrupt-state');
    const file = path.join(fx.state, 'corrupt-row.json.md');
    fs.writeFileSync(file, '{"value":{"marker":"torn"');
    const h = runHealth(fx, ['--json']);
    let reported = false;
    let m = null;
    if (h.report) {
        m = h.report.checks.find((c) => c.id === 'state'
            || (c.status !== 'ok' && /corrupt-row|state row|state\/corrupt/i.test(String(c.detail || ''))));
        reported = !!(m && m.status !== 'ok');
    }
    let recall = { result: null, threw: null };
    const r = runCode(fx, `
        (async () => {
            const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
            try {
                const v = await new Memory().recall('corrupt-row', { fresh: true });
                console.log('OUT=' + JSON.stringify({ ok: true, value: v === undefined ? null : v }));
            } catch (e) {
                console.log('OUT=' + JSON.stringify({ ok: false, code: e && e.code, message: e && e.message }));
            }
        })();
    `);
    const line = r.stdout.split(/\r?\n/).find((x) => x.startsWith('OUT='));
    if (line) {
        try {
            const parsed = JSON.parse(line.slice(4));
            recall = { result: parsed.value, threw: parsed.ok ? null : (parsed.code || parsed.message) };
        } catch (e) { /* leave defaults */ }
    }
    return {
        plantedCorruptRow: path.relative(fx.dir, file),
        healthReported: reported,
        healthRow: m ? { id: m.id, status: m.status, detail: m.detail } : null,
        recallReturnedUndefined: recall.result === null && recall.threw === null,
        recallThrew: recall.threw
    };
}

/** Real gap probe: replaying the same semantic remember adds a duplicate row. */
function diagnosticSemanticReplay() {
    const fx = freshBrain('diag-semantic-replay');
    const a = runCode(fx, rememberRunner('replay', 'same-row'));
    const b = runCode(fx, rememberRunner('replay', 'same-row'));
    const final = scanSemantic(fx);
    return {
        exitA: a.status,
        exitB: b.status,
        rows: final.rows,
        markerCount: final.markers.filter((x) => x === 'same-row').length,
        duplicateOnUnkeyedRetry: final.markers.filter((x) => x === 'same-row').length > 1
    };
}

async function runAll() {
    const stateMidWrite = await scenarioStateMidWrite();
    const statePartialTemp = await scenarioStatePartialTemp();
    const stateBetweenRows = await scenarioStateBetweenRows();
    const semanticMidSave = await scenarioSemanticMidSave();
    const corruptStateHealth = await scenarioCorruptStateHealth();
    const semanticKeyedReplay = await scenarioSemanticKeyedReplay();
    const diagnostics = {
        corruptStateRow: diagnosticCorruptStateRow(),
        semanticReplay: diagnosticSemanticReplay()
    };
    const scenarios = { stateMidWrite, statePartialTemp, stateBetweenRows, semanticMidSave, corruptStateHealth, semanticKeyedReplay };
    const violations = [];
    for (const [name, facts] of Object.entries(scenarios)) {
        for (const v of facts.violations || []) violations.push(name + ': ' + v);
    }
    return { ok: violations.length === 0, scenarios, diagnostics, violations };
}

function cleanup() {
    for (const dir of ALL_DIRS) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

module.exports = {
    runAll,
    cleanup,
    scenarioStateMidWrite,
    scenarioStatePartialTemp,
    scenarioStateBetweenRows,
    scenarioSemanticMidSave,
    scenarioCorruptStateHealth,
    scenarioSemanticKeyedReplay,
    diagnosticCorruptStateRow,
    diagnosticSemanticReplay,
    scanState,
    scanSemantic,
    freshBrain,
    runCode
};

if (require.main === module) {
    (async () => {
        const args = parseArgv(process.argv.slice(2));
        try {
            const result = await runAll();
            if (args.json) {
                console.log(JSON.stringify(result, null, 2));
            } else {
                for (const [name, facts] of Object.entries(result.scenarios)) {
                    console.log((facts.violations.length ? 'FAIL ' : 'PASS ') + name
                        + (facts.violations.length ? ': ' + facts.violations.join('; ') : ''));
                }
                console.log('CRASH_V24=' + JSON.stringify({
                    ok: result.ok,
                    violations: result.violations,
                    diagnostics: result.diagnostics
                }));
            }
            process.exitCode = result.ok ? 0 : 1;
        } catch (e) {
            console.error(e && e.stack ? e.stack : e);
            process.exitCode = 1;
        } finally {
            cleanup();
        }
    })();
}
