#!/usr/bin/env node
/**
 * Single flight for scheduled work (vant#641)
 *
 * THE GAP: two processes that share a brain each keep their own `_tasks` map
 * and their own timer for the same job id. The scheduler's `inFlight` flag is
 * per process, so both fires ran the handler: duplicate side effects are the
 * default outcome in a mesh, not an edge case.
 *
 * THE CONTRACT under test: a fire takes a durable per-job CLAIM
 * (lib/single-flight.js) in the brain's state directory, created atomically.
 * Two runners race one job and exactly ONE executes; the loser is refused with
 * `E_JOB_LEASED` and told who holds the claim. A claim left by a dead holder is
 * taken over after its TTL, through an atomic rename plus a read-back check,
 * and the takeover is recorded in the audit ledger. A running job renews its
 * claim by heartbeat, so a long fire is not taken over.
 *
 * WHY REAL CHILDREN: the claim is cross-process by construction. An in-process
 * fake (a Map) would pass against the broken tree, so every race pin here runs
 * two real child processes that start their fire at the same wall-clock
 * millisecond. That is the only honest way to grade this.
 *
 * DISCRIMINATION, measured: with the claim call removed from lib/cron.js (an
 * in-memory `--require` patch, nothing written to the tree) the S1 race ran the
 * handler TWICE (2 lines in the counter file); with the claim in place it runs
 * ONCE. S3 is the CONTROL that a normal single fire still runs exactly once,
 * so a claim that blocked everything would not pass.
 *
 * Run: node tests/single-flight.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-sf-'));
    roots.push(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant', 'state'), { recursive: true });
    return dir;
}

function countRuns(dir) {
    try {
        return fs.readFileSync(path.join(dir, 'count.txt'), 'utf8').split('\n').filter(Boolean).length;
    } catch (e) { return 0; }
}

function pause(ms) {
    try { cp.execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},' + Math.max(1, Math.floor(ms)) + ')'], { timeout: Math.max(5000, ms * 4) }); }
    catch (e) { /* a bounded child sleep; a spawn failure means the test is already lost */ }
}

/** The worker the pins spawn. It owns its own cwd, so no brain is shared with
 * the operator's tree; `VANT_BRAIN` is dropped for the same reason. */
const WORKER = `
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = process.env.SF_ROOT;
const mode = process.env.SF_MODE;
const id = process.env.SF_ID;
const count = process.env.SF_COUNT;
const ready = process.env.SF_READY;
const gate = process.env.SF_GATE;
const cron = require(path.join(ROOT, 'lib', 'cron'));
const flight = require(path.join(ROOT, 'lib', 'single-flight'));
const out = (x) => { console.log('##' + JSON.stringify(x)); };
const sleep = (ms) => {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
    catch (e) { const end = Date.now() + ms; while (Date.now() < end) { /* fallback */ } }
};
const append = () => { fs.appendFileSync(count, 'run\\n'); };
const waitGate = () => {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
        if (fs.existsSync(gate)) break;
        sleep(5);
    }
    let at = Date.now();
    try { at = JSON.parse(fs.readFileSync(gate, 'utf8')).at; } catch (e) { /* fire now */ }
    while (Date.now() < at) sleep(1);
};
const takeoverRows = () => {
    try {
        const ledger = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'models', 'private', 'vant', '.audit.json'), 'utf8'));
        return (ledger.entries || []).filter((e) => e && e.action === 'cron:lease:takeover');
    } catch (e) { return []; }
};

if (mode === 'race') {
    cron.schedule({ id, handler: () => { append(); sleep(600); return 'ok'; } });
    fs.writeFileSync(ready, String(process.pid));
    waitGate();
    const res = cron.run(id);
    Promise.resolve(res).then((r) => out({ pid: process.pid, result: r }), (e) => out({ pid: process.pid, error: e.message }));
} else if (mode === 'once') {
    cron.schedule({ id, handler: () => { append(); return 'ok'; } });
    const res = cron.run(id);
    Promise.resolve(res).then((r) => out({ pid: process.pid, result: r, status: cron.status(id) }), (e) => out({ pid: process.pid, error: e.message }));
} else if (mode === 'hold') {
    cron.schedule({ id, handler: () => { append(); return 'ok'; } });
    const claim = flight.claim(id, { ttlMs: 30000, trigger: 'probe' });
    out({ pid: process.pid, claim: { ok: claim.ok, kind: claim.kind }, list: cron.list().find((j) => j.id === id), status: cron.status(id), inspect: cron.inspectLease(id) });
} else if (mode === 'selfhold') {
    cron.schedule({ id, handler: () => { append(); return 'ok'; } });
    const held = flight.claim(id, { ttlMs: 30000, trigger: 'probe' });
    const res = cron.run(id);
    Promise.resolve(res).then((r) => out({
        pid: process.pid, held: held.ok === true, result: r, status: cron.status(id),
        ranBefore: fs.existsSync(count)
    }), (e) => out({ pid: process.pid, error: e.message }));
} else if (mode === 'dead') {
    const claim = flight.claim(id, { ttlMs: 250, trigger: 'probe' });
    out({ pid: process.pid, claim: { ok: claim.ok, kind: claim.kind, expiresAt: claim.expiresAt } });
    process.exit(0);
} else if (mode === 'takeover') {
    sleep(Number(process.env.SF_WAIT || 0));
    const claim = flight.claim(id, { ttlMs: 10000, trigger: 'probe' });
    out({
        pid: process.pid, ok: claim.ok, kind: claim.kind, previous: claim.previous || null,
        audited: claim.audited === true, auditError: claim.auditError || null,
        takeoverRows: takeoverRows().map((e) => ({ previous: e.data && e.data.previous, holder: e.data && e.data.holder, reason: e.data && e.data.reason }))
    });
    flight.release(claim);
} else if (mode === 'renewrace') {
    cron.schedule({ id, leaseTtlMs: 300, handler: async () => { await new Promise((r) => setTimeout(r, 900)); append(); return 'ok'; } });
    const res = cron.run(id);
    Promise.resolve(res).then((r) => out({ pid: process.pid, result: r }), (e) => out({ pid: process.pid, error: e.message }));
} else if (mode === 'probe') {
    const claim = flight.claim(id, { ttlMs: 300 });
    out({ pid: process.pid, ok: claim.ok, code: claim.code || null, holder: claim.holder || null, expiresAt: claim.expiresAt || null, remainingMs: claim.remainingMs });
    flight.release(claim);
} else {
    out({ error: 'unknown mode ' + mode });
}
`;

function workerScript(dir) {
    const file = path.join(dir, 'worker.js');
    fs.writeFileSync(file, WORKER);
    return file;
}

/** Spawn one worker; resolve with its parsed ## line once it exits. */
function spawnWorker(dir, mode, extra = {}) {
    const script = workerScript(dir);
    const tag = extra.tag || mode;
    const env = Object.assign({}, process.env, {
        SF_ROOT: ROOT,
        SF_MODE: mode,
        SF_ID: extra.id || 'sf-job',
        SF_COUNT: path.join(dir, 'count.txt'),
        SF_READY: path.join(dir, 'ready-' + tag),
        SF_GATE: path.join(dir, 'gate.json'),
        SF_WAIT: String(extra.wait || 0)
    }, extra.env || {});
    delete env.VANT_BRAIN;
    const child = cp.spawn(process.execPath, [script], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const done = new Promise((resolve) => {
        const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 30000);
        child.on('exit', (code, signal) => {
            clearTimeout(kill);
            const lines = String(stdout || '').split('\n').filter((l) => l.startsWith('##'));
            let json = null;
            try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
            resolve({ code, signal, json, stdout, stderr });
        });
    });
    return { child, done, ready: path.join(dir, 'ready-' + tag) };
}

/** Wait (bounded) until `n` ready files exist, then open the gate at +250ms. */
function openGate(dir, readies, waitMs = 15000) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
        if (readies.every((f) => fs.existsSync(f))) break;
        pause(15);
    }
    const at = Date.now() + 250;
    fs.writeFileSync(path.join(dir, 'gate.json'), JSON.stringify({ at }));
    return at;
}

function leaseDir(dir) {
    return path.join(dir, 'models', 'private', 'vant', 'state', 'cron-leases');
}

async function main() {
    // ---------------------------------------------------------------- S1 ---
    // THE RACE. Two real child processes fire the same job id at the same
    // millisecond. Exactly one execution, and the other is refused by name.
    // Measured pre-fix (claim call removed in memory): 2 executions.
    {
        const dir = sandbox();
        const a = spawnWorker(dir, 'race', { tag: 'a', id: 'sf-race' });
        const b = spawnWorker(dir, 'race', { tag: 'b', id: 'sf-race' });
        openGate(dir, [a.ready, b.ready]);
        const [ra, rb] = await Promise.all([a.done, b.done]);
        const lines = countRuns(dir);
        const refusals = [ra.json, rb.json].filter((j) => j && j.result && j.result.skipped === true
            && j.result.reason === 'leased' && j.result.code === 'E_JOB_LEASED');
        const ran = [ra.json, rb.json].filter((j) => j && j.result && j.result.runs === 1);
        report('S1 two racing processes execute the job exactly once, the other is refused E_JOB_LEASED',
            ra.code === 0 && rb.code === 0 && lines === 1 && ran.length === 1 && refusals.length === 1
                && refusals[0].result.holder && Number.isFinite(refusals[0].result.holder.pid),
            JSON.stringify({ lines, a: ra.json, b: rb.json, aerr: ra.stderr.slice(-200), berr: rb.stderr.slice(-200) }));
    }

    // ---------------------------------------------------------------- S2 ---
    // A DEAD HOLDER does not wedge the job: its claim expires, the next runner
    // takes it over, and the takeover is an audit row naming both pids.
    {
        const dir = sandbox();
        const dead = spawnWorker(dir, 'dead', { tag: 'dead', id: 'sf-take' });
        const deadRun = await dead.done;
        const taker = spawnWorker(dir, 'takeover', { tag: 'taker', id: 'sf-take', wait: 400 });
        const taken = await taker.done;
        const j = taken.json || {};
        report('S2 an expired claim is taken over after its TTL and the takeover is audited',
            deadRun.code === 0 && deadRun.json && deadRun.json.claim.ok === true
                && taken.code === 0 && j.ok === true && j.kind === 'takeover'
                && j.previous && j.previous.pid === deadRun.json.pid
                && j.audited === true && Array.isArray(j.takeoverRows) && j.takeoverRows.length >= 1
                && j.takeoverRows.some((r) => r.previous && r.previous.pid === deadRun.json.pid
                    && r.holder && r.holder.pid === j.pid),
            JSON.stringify({ dead: deadRun.json, j, err: taken.stderr.slice(-300) }));
    }

    // ---------------------------------------------------------------- S3 ---
    // CONTROL: one process, one fire, exactly one run. A claim that blocked
    // every fire would pass S1 and fail here.
    {
        const dir = sandbox();
        const one = spawnWorker(dir, 'once', { tag: 'one', id: 'sf-once' });
        const r = await one.done;
        const j = r.json || {};
        report('S3 CONTROL: a single fire runs once, and its claim is released afterwards',
            r.code === 0 && countRuns(dir) === 1 && j.result && j.result.runs === 1
                && j.status && j.status.lease === null && j.status.skips === 0,
            JSON.stringify({ lines: countRuns(dir), j, err: r.stderr.slice(-300) }));
    }

    // ---------------------------------------------------------------- S4 ---
    // A FIRE THAT CANNOT TAKE THE CLAIM RUNS NOTHING. Same process here, to
    // prove the refusal is not only a cross-process accident.
    {
        const dir = sandbox();
        const held = spawnWorker(dir, 'selfhold', { tag: 'self', id: 'sf-self' });
        const r = await held.done;
        const j = r.json || {};
        report('S4 a fire refused by a held claim does not run the handler, and the task says so',
            r.code === 0 && j.held === true && countRuns(dir) === 0 && j.ranBefore === false
                && j.result && j.result.skipped === true && j.result.code === 'E_JOB_LEASED'
                && j.status && j.status.skips === 1 && j.status.lastSkip === 'leased' && j.status.runs === 0,
            JSON.stringify({ lines: countRuns(dir), j, err: r.stderr.slice(-300) }));
    }

    // ---------------------------------------------------------------- S5 ---
    // The lease is VISIBLE: `cron.list()` and `cron.status()` carry the holder,
    // and the exported `inspectLease()` answers the same file.
    {
        const dir = sandbox();
        const held = spawnWorker(dir, 'hold', { tag: 'hold', id: 'sf-visible' });
        const r = await held.done;
        const j = r.json || {};
        const lease = (j.list && j.list.lease) || {};
        report('S5 the held lease is visible in list(), status() and inspectLease()',
            r.code === 0 && j.claim && j.claim.ok === true
                && lease.held === true && lease.holder && lease.holder.pid === j.pid
                && Number.isFinite(lease.expiresAt) && lease.expired === false
                && j.status && j.status.lease && j.status.lease.holder.pid === j.pid
                && j.inspect && j.inspect.held === true && j.inspect.expired === false,
            JSON.stringify({ j, err: r.stderr.slice(-300) }));
    }

    // ---------------------------------------------------------------- S6 ---
    // HEARTBEAT: a long fire keeps its claim alive past the TTL, so a second
    // runner arriving after the TTL is still refused. Without renewal the claim
    // would have expired and the second fire would run the job again.
    {
        const dir = sandbox();
        const long = spawnWorker(dir, 'renewrace', { tag: 'long', id: 'sf-heart' });
        // Wait until the claim exists (the fire is in flight), then a little
        // longer than its 300ms TTL.
        const started = Date.now();
        while (Date.now() < started + 5000) {
            let names = [];
            try { names = fs.readdirSync(leaseDir(dir)).filter((f) => f.endsWith('.json')); } catch (e) { names = []; }
            if (names.length > 0) break;
            pause(20);
        }
        await new Promise((r) => setTimeout(r, 400));
        const probe = spawnWorker(dir, 'probe', { tag: 'probe', id: 'sf-heart' });
        const probed = await probe.done;
        const longRun = await long.done;
        const p = probed.json || {};
        const l = longRun.json || {};
        report('S6 a running job renews its claim: a probe after the TTL is still refused',
            longRun.code === 0 && l.result && l.result.runs === 1 && countRuns(dir) === 1
                && probed.code === 0 && p.ok === false && p.code === 'E_JOB_LEASED'
                && p.holder && Number.isFinite(p.remainingMs) && p.remainingMs > 0,
            JSON.stringify({ p, l, lines: countRuns(dir), err: probed.stderr.slice(-300) }));
    }
}

main().catch((e) => {
    report('suite body', false, e && e.stack ? e.stack : String(e));
}).finally(() => {
    for (const dir of roots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
    console.log(`\n=== single flight: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed > 0 ? 1 : 0);
});
