#!/usr/bin/env node
/**
 * Nature engine pins — the flywheel actually turns.
 *
 * The frame was declared and dead: tick() had zero callers (so momentum only
 * grew and no spark ever fired), start() only emitted an event, save/restore
 * were never called, backup minted a SECOND unticked Nature, and the
 * multibrain config family wrote a Map that died with the process. These pins
 * hold the revitalized engine: charge -> decay -> one spark, a real clock,
 * persisted momentum, a cosmic sample that jitters the decay, and the
 * consumers (dream, backup) attached to the one flywheel.
 *
 * Run: node tests/nature-engine.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

// This suite writes flywheel state and a config flag: own the brain, never
// the operator's (the pass-378 law).
const _SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('ne-engine-' + process.pid);

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const Nature = () => require(path.join(ROOT, 'lib', 'nature'));
const bus = () => require(path.join(ROOT, 'lib', 'event'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n⚙️  NATURE ENGINE PINS\n');

// ============================================
// THE ENGINE FIRES
// ============================================

test('threshold 0 is a VALUE, not a missing option', () => {
    const n = new (Nature())({ threshold: 0, decay: 1 });
    return n.threshold === 0 ? { success: true } : { success: false, error: 'threshold: ' + n.threshold };
});

test('below the threshold the engine never sparks, however often it ticks', () => {
    const N = Nature();
    const n = new N({ threshold: 10, decay: 1 });
    let sparks = 0;
    const onSpark = () => sparks++;
    bus().on('nature:spark', onSpark);
    try {
        n.accumulate(3);
        for (let i = 0; i < 10; i++) n.tick();
        if (sparks !== 0) return { success: false, error: 'sparked on ' + sparks + ' uncharged ticks' };
        return { success: true };
    } finally {
        bus().off('nature:spark', onSpark);
    }
});

test('a charged flywheel sparks ONCE on the decay tick, then resets', () => {
    const N = Nature();
    const n = new N({ threshold: 3, decay: 1 });
    const payloads = [];
    const onSpark = (p) => payloads.push(p);
    bus().on('nature:spark', onSpark);
    try {
        n.accumulate(2); n.accumulate(2);           // 4 >= 3 -> armed
        if (!n.charged) return { success: false, error: 'charge latch never set' };
        n.tick();                                    // 4-1 = 3 -> fire
        if (payloads.length !== 1) return { success: false, error: 'sparks: ' + payloads.length };
        if (payloads[0].threshold !== 3) return { success: false, error: 'payload threshold: ' + payloads[0].threshold };
        if (n.flywheel.get() !== 0) return { success: false, error: 'momentum not reset: ' + n.flywheel.get() };
        if (n.charged) return { success: false, error: 'still armed after the spark' };
        n.tick(); n.tick();                          // nothing left to fire
        if (payloads.length !== 1) return { success: false, error: 'fired again without a recharge: ' + payloads.length };
        return { success: true };
    } finally {
        bus().off('nature:spark', onSpark);
    }
});

asyncTest('start() runs the clock (decay happens); stop() halts it', async () => {
    const N = Nature();
    const n = new N({ threshold: 1000, decay: 1, tickInterval: 10 });
    n.accumulate(20);
    n.start();
    await sleep(70);
    n.stop();
    const afterRun = n.flywheel.get();
    if (!(afterRun < 20)) return { success: false, error: 'momentum never decayed: ' + afterRun };
    await sleep(40);
    if (n.flywheel.get() !== afterRun) return { success: false, error: 'the clock kept beating after stop()' };
    if (n.running) return { success: false, error: 'still marked running' };
    return { success: true };
});

asyncTest('the clock fires a charged flywheel without any manual tick', async () => {
    const N = Nature();
    const n = new N({ threshold: 2, decay: 1, tickInterval: 10 });
    let sparks = 0;
    const onSpark = () => sparks++;
    bus().on('nature:spark', onSpark);
    try {
        n.accumulate(5);
        n.start();
        await sleep(60);
        n.stop();
        return sparks >= 1 ? { success: true } : { success: false, error: 'the clock never sparked' };
    } finally {
        bus().off('nature:spark', onSpark);
    }
});

test('start() is idempotent (one clock per instance)', () => {
    const N = Nature();
    const n = new N({ tickInterval: 5 });
    n.start(); n.start();
    const ok = n._timer && n.running;
    n.stop();
    return ok ? { success: true } : { success: false, error: 'second start() replaced the clock' };
});

// ============================================
// THE FLYWHEEL OUTLIVES THE SESSION
// ============================================

asyncTest('momentum persists: save() then a new instance restore()s it', async () => {
    const N = Nature();
    const memory = require(path.join(ROOT, 'lib', 'memory'));
    const a = new N({ persistence: memory, threshold: 3 });
    a.accumulate(2);
    a.session();
    await a.save();

    const b = new N({ persistence: memory, threshold: 3 });
    const row = await b.restore();
    if (!row) return { success: false, error: 'no _flywheel row restored' };
    if (b.flywheel.get() !== 2) return { success: false, error: 'momentum: ' + b.flywheel.get() };
    if (b.sessions !== 1) return { success: false, error: 'sessions: ' + b.sessions };
    return { success: true };
});

test('boot restores the flywheel and starts the clock (structural)', () => {
    const src = read('lib/vant.js');
    if (!/await nature\.restore\(\)/.test(src)) return { success: false, error: 'boot never restores the flywheel' };
    if (!/nature\.start\(\)/.test(src)) return { success: false, error: 'boot never starts the clock' };
    if (!/persistence: memory/.test(src)) return { success: false, error: 'boot passes no persistence' };
    if (!/nature\.session\(\)/.test(src)) return { success: false, error: 'boot never counts the session' };
    return { success: true };
});

// ============================================
// THE COSMIC SAMPLE JITTERS THE DECAY
// ============================================

asyncTest('entropy.cosmic OFF: no fetch, no jitter', async () => {
    const conn = require(path.join(ROOT, 'lib', 'connectors', 'entropy')).entropy;
    const real = conn.fetch;
    let calls = 0;
    conn.fetch = async () => { calls++; return { source: 'noaa', data: { x: 1 }, timestamp: Date.now() }; };
    const realEnv = process.env.VANT_ENTROPY_COSMIC;
    try {
        delete process.env.VANT_ENTROPY_COSMIC;
        const n = new (Nature())();
        const sampled = await n._maybeSampleCosmic();
        if (sampled) return { success: false, error: 'sampled with the knob OFF' };
        if (calls !== 0) return { success: false, error: 'fetched ' + calls + ' time(s) with the knob OFF' };
        if (n._cosmicJitter !== 1) return { success: false, error: 'jitter: ' + n._cosmicJitter };
        return { success: true };
    } finally {
        conn.fetch = real;
        if (realEnv === undefined) delete process.env.VANT_ENTROPY_COSMIC;
        else process.env.VANT_ENTROPY_COSMIC = realEnv;
    }
});

asyncTest('entropy.cosmic ON: one sample per ttl, jitter + chaos', async () => {
    const conn = require(path.join(ROOT, 'lib', 'connectors', 'entropy')).entropy;
    const real = conn.fetch;
    let calls = 0;
    conn.fetch = async () => { calls++; return { source: 'noaa', data: { sunspots: 7 }, timestamp: Date.now() }; };
    const realEnv = process.env.VANT_ENTROPY_COSMIC;
    process.env.VANT_ENTROPY_COSMIC = '1';
    try {
        const n = new (Nature())();
        const sampled = await n._maybeSampleCosmic();
        if (!sampled) return { success: false, error: 'no sample with the knob ON' };
        if (calls !== 1) return { success: false, error: 'fetches: ' + calls };
        if (!(n._cosmicJitter > 0.5 && n._cosmicJitter <= 1.5)) return { success: false, error: 'jitter: ' + n._cosmicJitter };
        if (!(n.flywheel.get() >= 1)) return { success: false, error: 'no chaos added: ' + n.flywheel.get() };
        if (!n.status().cosmic) return { success: false, error: 'status does not report cosmic ON' };
        const again = await n._maybeSampleCosmic();
        if (again || calls !== 1) return { success: false, error: 're-fetched inside the ttl (calls: ' + calls + ')' };
        return { success: true };
    } finally {
        conn.fetch = real;
        if (realEnv === undefined) delete process.env.VANT_ENTROPY_COSMIC;
        else process.env.VANT_ENTROPY_COSMIC = realEnv;
    }
});

// ============================================
// ONE FLYWHEEL PER PROCESS
// ============================================

test('backup never mints a second Nature (structural)', () => {
    const src = read('lib/backup.js');
    if (/new\s+_nature\s*\(/.test(src)) return { success: false, error: 'backup still constructs its own Nature' };
    if (/entropyThreshold|entropyDecay/.test(src)) return { success: false, error: 'phantom backup knobs still present' };
    return { success: true };
});

// ============================================
// THE KNOBS
// ============================================

test('nature knobs: defaults resolve and get() agrees with the getter', () => {
    const config = require(path.join(ROOT, 'lib', 'config'));
    const real = { t: process.env.VANT_NATURE_THRESHOLD, d: process.env.VANT_NATURE_DECAY, i: process.env.VANT_NATURE_TICK_MS };
    try {
        delete process.env.VANT_NATURE_THRESHOLD;
        delete process.env.VANT_NATURE_DECAY;
        delete process.env.VANT_NATURE_TICK_MS;
        if (config.natureThreshold() !== 100) return { success: false, error: 'threshold: ' + config.natureThreshold() };
        if (config.natureDecay() !== 0.5) return { success: false, error: 'decay: ' + config.natureDecay() };
        if (config.natureTickIntervalMs() !== 60000) return { success: false, error: 'tick: ' + config.natureTickIntervalMs() };
        process.env.VANT_NATURE_THRESHOLD = '7';
        if (config.natureThreshold() !== 7) return { success: false, error: 'env override ignored' };
        if (config.get('nature.threshold') !== 7) return { success: false, error: 'get() disagrees: ' + config.get('nature.threshold') };
        return { success: true };
    } finally {
        if (real.t === undefined) delete process.env.VANT_NATURE_THRESHOLD; else process.env.VANT_NATURE_THRESHOLD = real.t;
        if (real.d === undefined) delete process.env.VANT_NATURE_DECAY; else process.env.VANT_NATURE_DECAY = real.d;
        if (real.i === undefined) delete process.env.VANT_NATURE_TICK_MS; else process.env.VANT_NATURE_TICK_MS = real.i;
    }
});

test('nature knobs: a persisted set (even 0) wins over the default', () => {
    const config = require(path.join(ROOT, 'lib', 'config'));
    const set = config.setConfig('nature.threshold', 0);
    if (!set || set.error) return { success: false, error: 'setConfig: ' + JSON.stringify(set) };
    const resolved = config.natureThreshold();
    config.setConfig('nature.threshold', 100); // restore the default for later pins
    return resolved === 0 ? { success: true } : { success: false, error: 'threshold: ' + resolved };
});

// ============================================
// THE OPERATOR SURFACE
// ============================================

test('vant nature status --json reports the flywheel', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'nature.js'), 'status', '--json'], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000
    });
    const start = out.indexOf('{');
    const end = out.lastIndexOf('}');
    if (start < 0 || end < start) return { success: false, error: 'no json in output' };
    const s = JSON.parse(out.slice(start, end + 1));
    for (const key of ['momentum', 'threshold', 'charged', 'tickInterval', 'cosmic']) {
        if (!(key in s)) return { success: false, error: 'missing key: ' + key };
    }
    return { success: true };
});

test('vant nature config never dumps secrets', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'nature.js'), 'config'], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000
    });
    if (!/nature\.threshold/.test(out)) return { success: false, error: 'knobs missing from output' };
    if (/token|apiKey|secret/i.test(out)) return { success: false, error: 'output carries a secret-shaped key' };
    return { success: true };
});

// ============================================
// RUN + SUMMARY
// ============================================

(async () => {
    for (const { name, fn } of _asyncTests) {
        try {
            const result = await fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }

    // The backup listener pin runs LAST: it attaches an anonymous handler to
    // the shared bus that nothing can detach.
    try {
        const backup = require(path.join(ROOT, 'lib', 'backup'));
        const sched = backup.getInstance({ enabled: false });
        const seen = [];
        const realRun = sched._runBackup;
        sched._runBackup = async (id) => { seen.push(id); };
        try {
            sched._setupNatureTrigger();
            bus().emit('nature:spark', { threshold: 1 });
            await sleep(20);
            if (seen.length === 1 && seen[0] === 'entropy') {
                results.passed++;
                console.log('  ✓ a spark reaches the backup trigger (one flywheel, shared bus)');
            } else {
                results.failed++;
                console.log('  ✗ a spark reaches the backup trigger: runs=' + JSON.stringify(seen));
            }
        } finally {
            sched._runBackup = realRun;
        }
    } catch (e) {
        results.failed++;
        console.log('  ✗ a spark reaches the backup trigger: ' + e.message);
    }

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
