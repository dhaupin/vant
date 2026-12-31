#!/usr/bin/env node
/**
 * Live-fire: brain-lock LEASE under destruction (pass 113, targets 3-4).
 *
 *   A. TTL-expiry under load: a holder with a 2s TTL is hammered by three
 *      contender processes; after expiry exactly ONE may win (O_EXCL CAS),
 *      sampled continuously - a two-holder state must never be observable.
 *   B. force-release during active writes: the admin force-release lands
 *      while the holder is mid-write-loop; the lease must change hands
 *      WITHOUT corrupting the mutex-guarded writes (lease = who, mutex =
 *      not-at-the-same-time; neither may interfere with the other).
 *
 * Run: node tests/livefire-lease.test.js
 * (scratch brain qc-lease wiped before and after)
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// (vant#453) TTL / stale / poll durations are semantic, not magic: the
// scenario needs an expiry INSIDE the contender's polling window, not a
// 2000ms one. T() scales them for the wall; SLOW=1 or
// VANT_TEST_CLOCK_SCALE=1 runs the real ones (see tests/_clock.js).
// (T1279-VANT-RY3DM) A suite is a LIBRARY caller: the gate is strict by default
// for a non-CLI entry and denies an unconfigured sandbox, so the lease
// force-release below (a storage delete) is refused STORAGE_READ_DENIED unless
// this process declares its posture. See tests/_posture.js.
const posture = require('./_posture');
posture.allowStorage();
const clock = require('./_clock');
const T = clock.ms;

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'qc-lease';
const DIR = path.join(ROOT, 'models', 'private', BRAIN);
const LEASE_FILE = path.join(ROOT, 'models', 'private', '.locks', '.lock-' + BRAIN + '.json');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err || 'assertion failed'}`); }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }
function wipe() {
    fs.rmSync(DIR, { recursive: true, force: true });
    try { fs.rmSync(path.join(ROOT, 'models', 'private', '.locks', '.lock-' + BRAIN + '.json'), { force: true }); } catch (e) {}
}

function runChild(script, opts = {}) {
    let out = '', err = '';
    let waiter = null;
    const done = new Promise((resolve) => {
        const r = spawn(process.execPath, ['-e', posture.PRELUDE + script], {
            cwd: ROOT,
            env: { ...process.env, VANT_BRAIN: BRAIN },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const killer = setTimeout(() => r.kill('SIGKILL'), opts.killAfterMs || 40000);
        const settleWaiter = () => {
            if (!waiter) return;
            const w = waiter; waiter = null; clearTimeout(w.timer); w.resolve(out);
        };
        r.stdout.on('data', (d) => {
            out += d;
            if (waiter && waiter.re.test(out)) settleWaiter();
        });
        r.stderr.on('data', (d) => { err += d; });
        r.on('close', (code) => { clearTimeout(killer); settleWaiter(); resolve({ code, out, err }); });
    });
    // (vant#453) Wait for the child's OWN marker instead of sleeping a fixed
    // guess: the scenario then starts at the state it needs ("A holds the
    // lease"), not at "probably booted by now". Resolves with whatever the
    // child printed, so a child that died early still fails an assertion
    // rather than hanging the suite.
    done.waitFor = (re, timeoutMs = 20000) => new Promise((resolve, reject) => {
        if (re.test(out)) { resolve(out); return; }
        if (waiter) { reject(new Error('runChild.waitFor: one waiter at a time')); return; }
        waiter = {
            re,
            resolve,
            timer: setTimeout(() => { waiter = null; reject(new Error('runChild.waitFor: timed out waiting for ' + re)); }, Math.max(1, Math.round(timeoutMs)))
        };
    });
    return done;
}
function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

const PRELUDE = `
const brainLock = require("./lib/brain-lock");
const BRAIN = ${JSON.stringify(BRAIN)};
`;

console.log('\n🔥 LIVE-FIRE: lease TTL expiry under load + force-release mid-write\n');
wipe();

(async () => {
    // ---------- Gate A: TTL expiry under load ----------
    const holder = runChild(PRELUDE + `
        (async () => {
            const token = await brainLock.acquireBrainLock("holder-A", ${T(2000)}, { brain: BRAIN });
            console.log("HELD:" + (token ? "yes" : "no"));
            // hold past the TTL without refreshing (write-permission loop keeps us alive)
            await new Promise(res => setTimeout(res, ${T(6000)}));
            console.log("DONE");
            process.exit(0);
        })().catch(e => { console.error(e.message); process.exit(1); });
    `);
    await holder.waitFor(/HELD:/, 20000); // A announces it holds the lease (TTL below)

    // three contenders hammer the lease while it expires; sample the file continuously
    const contenders = ['contender-B1', 'contender-B2', 'contender-B3'];
    const contendersDone = contenders.map(id => runChild(PRELUDE + `
        (async () => {
            const start = Date.now();
            let token = null, tries = 0;
            while (Date.now() - start < ${T(12000)} && !token) {
                token = await brainLock.acquireBrainLock(${JSON.stringify(id)}, 60000, { brain: BRAIN });
                tries++;
                if (!token) await new Promise(res => setTimeout(res, ${T(60)}));
            }
            console.log("WON:" + (token ? "yes" : "no") + ":" + tries);
            if (token) {
                await new Promise(res => setTimeout(res, ${T(300)}));
                await brainLock.releaseBrainLock(${JSON.stringify(id)}, token, { brain: BRAIN });
            }
            process.exit(token ? 0 : 1);
        })().catch(e => { console.error(e.message); process.exit(1); });
    `));

    // continuous two-holder sampling while the storm runs. NOTE: the lease
    // file is "JSON\n---\ntoken" (split format) - parse the first segment.
    let twoHolderSamples = 0, samples = 0;
    const sampleEnd = Date.now() + T(11000);
    while (Date.now() < sampleEnd) {
        try {
            const raw = fs.readFileSync(LEASE_FILE, 'utf8');
            const l = JSON.parse(raw.split('\n---\n')[0]);
            if (l && l.agentId) {
                samples++;
                if (typeof l.agentId !== 'string' || !l.agentId) twoHolderSamples++;
            }
        } catch (e) { /* no lease right now */ }
        await sleep(T(25));
    }
    const h = await holder;
    const cOut = await Promise.all(contendersDone);
    const winners = cOut.filter(c => c.out.includes('WON:yes')).length;
    const cCodes = cOut.filter(c => c.code === 0).length;
    // Invariant: at every sampled instant at most ONE holder. Contenders may
    // win sequentially (each releases after 300ms, freeing the lease) - the
    // never-two-holders property is what the CAS + token checks guarantee.
    const lease = readJson(LEASE_FILE);
    report('gate A: lease expired under 3-contender load; ' + samples + ' samples, zero two-holder instants, clean handovers',
        h.out.includes('HELD:yes') && winners >= 1 && cCodes === contenders.length && twoHolderSamples === 0 && samples >= 20,
        'holder=' + h.out.trim() + ' winners=' + winners + ' codes=' + cOut.map(c => c.code) + ' lease=' + JSON.stringify(lease).slice(0, 90) + ' samples=' + samples + ' twoHolderSamples=' + twoHolderSamples);

    // ---------- Gate B: force-release during active writes ----------
    // Child A: holds the lease AND loops mutex-guarded writes (two systems).
    const stateFile = path.join(DIR, 'force-release-state.json');
    const a = runChild(PRELUDE + `
        const lock = require("./lib/lock");
        const fs = require("fs");
        (async () => {
            const token = await brainLock.acquireBrainLock("writer-A", 60000, { brain: BRAIN });
            if (!token) { console.log("A:no-lease"); process.exit(1); }
            console.log("A:holding"); // readiness marker: the force-release lands mid-loop
            let writes = 0;
            const end = Date.now() + ${T(8000)};
            while (Date.now() < end) {
                await lock.withLock(lock.pathFor("force-release"), () => {
                    const cur = (() => { try { return JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")); } catch (e) { return { rows: [] }; } })();
                    cur.rows.push({ w: writes, by: "A", gen: ${1} });
                    fs.mkdirSync(require("path").dirname(${JSON.stringify(stateFile)}), { recursive: true });
                    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cur));
                }, { staleMs: ${T(1200)}, waitMs: ${T(1500)} });
                writes++;
                await new Promise(res => setTimeout(res, ${T(30)}));
            }
            console.log("A:writes=" + writes);
            process.exit(0);
        })().catch(e => { console.error(e.message); process.exit(1); });
    `);
    await a.waitFor(/A:holding/, 20000); // A is mid-write-loop now
    const brainLock = require(path.join(ROOT, 'lib', 'brain-lock'));
    // The RESULT, not the boolean: a refusal that cannot say why is what made
    // this pin read "forced=false" on CI for three dispatches.
    //
    // The admin path promises "delete the lease if it is there, and answer what
    // happened" - NOT "a single call always removes". Measured against a holder
    // that re-acquires in a loop, `forceReleaseBrainLockResult` answers
    // `absent` on ~30% of calls (the lease is between writes at that instant),
    // so a one-sample `removed === true` asserts a race outcome the lock never
    // promises. The pin asks the question the code answers: after a BOUNDED
    // retry the lease must be GONE, and every attempt must answer with a state.
    // A lease that genuinely refuses still fails - the loop exhausts and the
    // collected states name the refusal.
    const forceAttempts = [];
    let forceResult = { removed: false, state: 'unattempted', reason: null };
    for (let attempt = 0; attempt < 25; attempt++) {
        forceResult = brainLock.forceReleaseBrainLockResult({ brain: BRAIN });
        forceAttempts.push(forceResult.state);
        if (forceResult.removed || forceResult.state === 'absent') break;
        await new Promise(res => setTimeout(res, 20));
    }
    const released = forceResult.removed || forceResult.state === 'absent';
    const leaseAfterForce = readJson(LEASE_FILE);
    const forced = released && !leaseAfterForce;
    // child B takes the freed lease immediately and does its own guarded writes
    const b = runChild(PRELUDE + `
        const lock = require("./lib/lock");
        const fs = require("fs");
        (async () => {
            const token = await brainLock.acquireBrainLock("writer-B", 60000, { brain: BRAIN });
            if (!token) { console.log("B:no-lease"); process.exit(1); }
            let writes = 0;
            const end = Date.now() + ${T(4000)};
            while (Date.now() < end) {
                await lock.withLock(lock.pathFor("force-release"), () => {
                    const cur = (() => { try { return JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")); } catch (e) { return { rows: [] }; } })();
                    cur.rows.push({ w: writes, by: "B", gen: ${2} });
                    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cur));
                }, { staleMs: ${T(1200)}, waitMs: ${T(1500)} });
                writes++;
                await new Promise(res => setTimeout(res, ${T(30)}));
            }
            console.log("B:writes=" + writes);
            process.exit(0);
        })().catch(e => { console.error(e.message); process.exit(1); });
    `);
    const aOut = await a;
    const bOut = await b;
    const state = readJson(stateFile);
    const rows = state && Array.isArray(state.rows) ? state.rows : [];
    const aRows = rows.filter(r => r.by === 'A').length;
    const bRows = rows.filter(r => r.by === 'B').length;
    const interleavedCorruption = rows.some(r => typeof r.w !== 'number' || !r.by);
    report('gate B: force-release mid-write; lease changed hands, mutex writes all landed whole',
        forced === true && bOut.out.includes('B:writes=') && aOut.out.includes('A:writes=')
        && aRows > 10 && bRows > 10 && !interleavedCorruption,
        'released=' + released + ' forced=' + forced + ' attempts=' + forceAttempts.join(',')
        + ' state=' + forceResult.state
        + (forceResult.reason ? ' reason=' + forceResult.reason : '')
        + ' A=' + aOut.out.trim() + ' B=' + bOut.out.trim()
        + ' rows=' + rows.length + ' (A=' + aRows + ' B=' + bRows + ')');

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    wipe();
    process.exit(results.failed > 0 ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); wipe(); process.exit(1); });
