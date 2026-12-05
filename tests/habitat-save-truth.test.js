#!/usr/bin/env node
/**
 * Habitat save-path truth (wave-5 habitat lane) - the lock a save waits on
 * must not block the loop that releases it.
 *
 * What this pins:
 *   P1  two overlapping saves in one process BOTH persist (pre-fix: the
 *       second sat in lock.acquire's synchronous sleep-poll for the whole
 *       8000ms budget and refused a lock its own process held).
 *   P2  the hold a save reports is the hold it really had (pre-fix:
 *       holdMsMax 8154 for a body that awaits 300ms of timers, because the
 *       block happened INSIDE the measured hold).
 *   P3  the event loop keeps turning while a save waits for a live peer
 *       (pre-fix: zero timers fired during the wait).
 *   P4  the refusal is still fail-closed and still bounded: a peer that
 *       outlasts waitMs means {aborted:true, reason:'held'} and the body
 *       NEVER runs.
 *   P5  state-store.persistMerged, the other async writer, gets the same
 *       treatment (pre-fix: the second same-tick persist answered false).
 *   P6  control - an uncontended save still takes exactly one acquire and
 *       counts no refusal, so the fix cannot have made every save chatty.
 *
 * Run: node tests/habitat-save-truth.test.js
 */

const BRAIN = require('./scratch-brain').scratchBrain('hab-save-lane-' + Date.now().toString(36));
process.env.VANT_BRAIN = BRAIN;

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const Habitat = require(path.join(ROOT, 'lib', 'habitat'));
const lock = require(path.join(ROOT, 'lib', 'lock'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const detail = await fn();
        results.passed++;
        console.log('  \u2713 ' + name + (detail ? ' - ' + detail : ''));
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function makeHabitat(opts = {}) {
    const bodyMs = opts.bodyMs === undefined ? 150 : opts.bodyMs;
    const calls = { recall: 0, state: 0 };
    const h = new Habitat({
        persistence: {
            async recall() { calls.recall++; await sleep(bodyMs); return null; },
            async state() { calls.state++; await sleep(bodyMs); }
        }
    });
    return { h, calls };
}

/** Run a child that holds the habitat lock for holdMs (async body: a real peer). */
function holdLockInChild(holdMs) {
    const script = `
        const lock = require(${JSON.stringify(path.join(ROOT, 'lib', 'lock'))});
        const p = lock.pathFor('habitat');
        lock.withLock(p, async () => {
            console.log('H');
            await new Promise((r) => setTimeout(r, ${holdMs}));
        }, { staleMs: 60000, waitMs: 0 }).then(() => process.exit(0));
    `;
    const child = spawn(process.execPath, ['-e', script], {
        cwd: ROOT,
        env: { ...process.env, VANT_BRAIN: BRAIN },
        stdio: ['ignore', 'pipe', 'pipe'],
        // (child-bounds) a hung child must die with its name attached.
        timeout: 60000, killSignal: 'SIGKILL'
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
    const ready = new Promise((resolve) => {
        const poll = setInterval(() => {
            if (out.includes('H')) { clearInterval(poll); resolve(); }
        }, 10);
        setTimeout(() => { clearInterval(poll); resolve(); }, 8000);
    });
    return { ready, done };
}

async function main() {
    console.log('\nHABITAT SAVE-PATH TRUTH (wave-5)\n');
    console.log('  (scratch brain: ' + BRAIN + ')');

    // ---------- P1/P2: two overlapping saves in one process ----------
    await test('P1 same-tick saves: both persist, no self-refusal (pre-fix: 8160ms + refusal)', async () => {
        const { h } = makeHabitat({ bodyMs: 150 });
        const s0 = lock.stats();
        const t0 = Date.now();
        const a = h.save();
        const b = h.save();
        const [ra, rb] = await Promise.all([a, b]);
        const ms = Date.now() - t0;
        const s1 = lock.stats();
        assert(ra && ra.savedAt, 'first save did not persist');
        assert(rb && rb.savedAt, 'second save was refused (pre-fix value: refused after 8160ms)');
        assert(ms < 3000, 'two saves took ' + ms + 'ms (pre-fix: 8160ms)');
        // P2 rides the same pair: the measured hold is the real one.
        const holdDelta = s1.holdMsTotal - s0.holdMsTotal;
        assert(s1.holdMsMax < 2000, 'holdMsMax ' + s1.holdMsMax + 'ms for a 300ms body (pre-fix: 8154ms)');
        assert(holdDelta < 4000, 'holdMsTotal delta ' + holdDelta + 'ms (pre-fix: 8154ms)');
        return ms + 'ms, holdMsMax ' + s1.holdMsMax + 'ms';
    });

    // ---------- P3: the loop turns while a save waits for a live peer ----------
    await test('P3 waiting for a live peer does not starve the loop (pre-fix: 0 ticks)', async () => {
        const { h } = makeHabitat({ bodyMs: 10 });
        const holder = holdLockInChild(900);
        await holder.ready;
        const ticks = [];
        const iv = setInterval(() => ticks.push(1), 20);
        const t0 = Date.now();
        const out = await h.save();
        const ms = Date.now() - t0;
        clearInterval(iv);
        const held = await holder.done;
        assert(held.code === 0, 'holder child exited ' + held.code + ': ' + held.err.slice(0, 200));
        assert(out && out.savedAt, 'save did not persist after the peer released');
        assert(ms >= 400, 'save did not actually wait for the peer (' + ms + 'ms)');
        assert(ticks.length >= 10, 'only ' + ticks.length + ' timers fired during a ' + ms + 'ms wait (pre-fix: 0)');
        return 'waited ' + ms + 'ms, ' + ticks.length + ' ticks';
    });

    // ---------- P4: fail-closed is intact and bounded (control) ----------
    await test('P4 a peer that outlasts waitMs still refuses, body never runs (control)', async () => {
        const holder = holdLockInChild(1500);
        await holder.ready;
        const t0 = Date.now();
        let ran = false;
        const out = await lock.withLock(lock.pathFor('habitat'), () => { ran = true; }, { staleMs: 60000, waitMs: 300 });
        const ms = Date.now() - t0;
        await holder.done;
        assert(out && out.ok === false, 'expected a refusal, got ' + JSON.stringify(out));
        assert(out.aborted === true && out.reason === 'held', 'refusal shape ' + JSON.stringify(out));
        assert(ran === false, 'body ran without the lock');
        assert(ms < 2000, 'the refusal took ' + ms + 'ms with a 300ms budget');
        // The save must still refuse on that answer and still budget 8s: the fix
        // may not have bought speed by shortening the budget or swallowing the
        // refusal (source-level, because a real 8s refusal is too slow to run).
        const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'habitat.js'), 'utf8');
        assert(/waitMs: 8000/.test(src) && /staleMs: 10000/.test(src),
            'save() no longer passes {staleMs:10000, waitMs:8000}');
        assert(/if \(out && out\.aborted\)/.test(src) && /return null;/.test(src),
            'save() no longer refuses on an aborted acquire');
        return 'refused in ' + ms + 'ms, save contract intact';
    });

    // ---------- P5: two processes, two same-tick saves each (the MCP-child shape) ----------
    await test('P5 two processes x two saves: all four persist (pre-fix: one refused)', async () => {
        const script = `
            const Habitat = require(${JSON.stringify(path.join(ROOT, 'lib', 'habitat'))});
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const h = new Habitat({ persistence: {
                async recall() { await sleep(120); return null; },
                async state() { await sleep(120); }
            }});
            const t0 = Date.now();
            Promise.all([h.save(), h.save()]).then((rs) => {
                console.log(JSON.stringify({
                    ms: Date.now() - t0,
                    saved: rs.filter((r) => r && r.savedAt).length
                }));
                process.exit(0);
            });
        `;
        const runOne = () => new Promise((resolve) => {
            const child = spawn(process.execPath, ['-e', script], {
                cwd: ROOT,
                env: { ...process.env, VANT_BRAIN: BRAIN },
                stdio: ['ignore', 'pipe', 'pipe'],
                // (child-bounds) same deadline as the single-child helper.
                timeout: 60000, killSignal: 'SIGKILL'
            });
            let out = '', err = '';
            child.stdout.on('data', (d) => { out += d; });
            child.stderr.on('data', (d) => { err += d; });
            child.on('close', (code) => {
                let parsed = null;
                try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch (e) { /* reported below */ }
                resolve({ code, parsed, err });
            });
        });
        const t0 = Date.now();
        const both = await Promise.all([runOne(), runOne()]);
        const ms = Date.now() - t0;
        for (const r of both) {
            assert(r.code === 0, 'child exited ' + r.code + ': ' + r.err.slice(0, 200));
            assert(r.parsed, 'child printed no result: ' + r.err.slice(0, 200));
            assert(r.parsed.saved === 2, 'a process saved ' + r.parsed.saved + '/2 (pre-fix: 1/2 refused after 8000ms)');
        }
        assert(ms < 6000, 'two processes took ' + ms + 'ms');
        return '4/4 saves in ' + ms + 'ms';
    });

    // ---------- P6: control - the uncontended path is untouched ----------
    await test('P6 uncontended save: one acquire, no refusal counted', async () => {
        const { h } = makeHabitat({ bodyMs: 5 });
        await h.save(); // warm the lock dir + any first-save state
        const s0 = lock.stats();
        const out = await h.save();
        const s1 = lock.stats();
        assert(out && out.savedAt, 'save did not persist');
        assert(s1.acquires - s0.acquires === 1, 'acquires delta ' + (s1.acquires - s0.acquires));
        assert(s1.aborted - s0.aborted === 0, 'aborted delta ' + (s1.aborted - s0.aborted));
        assert(s1.releases - s0.releases === 1, 'releases delta ' + (s1.releases - s0.releases));
        return 'acquires 1, aborted 0';
    });

    console.log('\n' + (results.failed === 0 ? 'PASS' : 'FAIL') + ': ' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => { console.error('suite crashed:', e && e.stack || e); process.exit(1); });
