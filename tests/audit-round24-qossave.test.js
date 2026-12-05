#!/usr/bin/env node
/**
 * Audit round 24 pins - the circuit breaker's snapshot is shared state.
 *
 *   R24-Q1a  a SECOND, stale instance (loaded before the first wrote) used to
 *            replace the whole snapshot, erasing the peer's breaker. The save
 *            now merges under the cross-process lock, so both origins survive.
 *   R24-Q1b  two real PROCESSES racing on one snapshot both keep their rows
 *            (the same law, across the process boundary the lock exists for).
 *   R24-Q2   getStatus() for an origin the map has never seen answers an
 *            explicit unknown, not `{}` (an empty disclosure that reads as
 *            "nothing wrong here").
 *   R24-C    CONTROL: a normal trip / success / reload cycle is unchanged.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round24-qossave.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round24-qos');
const FILE = 'circuit.json';

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function fresh(name) {
    const d = path.join(SCRATCH, name);
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
    return d;
}
function readSnapshot(dir) {
    return JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
}
function makeBreaker(dir) {
    const { CircuitBreaker } = require('../lib/qos');
    return new CircuitBreaker({
        mode: 'full',
        file: FILE,
        basePath: dir,
        threshold: 2,
        backoff: { base: 1000, max: 30000, multiplier: 2 }
    });
}

/** One racing child: load the snapshot, wait for the peer, then record. */
const CHILD = `
const fs = require('fs');
const path = require('path');
const { CircuitBreaker } = require(process.env.R24_ROOT + '/lib/qos');
const dir = process.env.R24_DIR, me = process.env.R24_ME, origin = process.env.R24_ORIGIN;
const b = new CircuitBreaker({ mode: 'full', file: ${JSON.stringify(FILE)}, basePath: dir, threshold: 2,
    backoff: { base: 1000, max: 30000, multiplier: 2 } });
fs.writeFileSync(path.join(dir, 'ready-' + me), 'x');
const peer = path.join(dir, 'ready-' + (me === 'a' ? 'b' : 'a'));
const t0 = Date.now();
while (!fs.existsSync(peer)) {
    if (Date.now() - t0 > 8000) { console.error('BARRIER TIMEOUT'); process.exit(3); }
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch (e) {}
}
for (let i = 0; i < 3; i++) b.recordFailure(origin);
if (!b.getStatus(origin).state.open) { console.error('the child breaker did not open'); process.exit(4); }
console.log('R24CHILD ' + origin);
`;

function runChild(env) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', CHILD], {
            cwd: ROOT,
            env: Object.assign({}, process.env, { VANT_BRAIN: '' }, env)
        });
        let out = '', err = '';
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
            reject(new Error('child timed out (bounded at 20s)'));
        }, 20000);
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { err += c; });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error('child rc=' + code + (signal ? ' signal=' + signal : '') + ': ' + err.slice(0, 300)));
            resolve(out);
        });
    });
}

(async () => {
    await check('R24-Q1a a stale second instance does not erase the first breaker', async () => {
        const dir = fresh('stale');
        const first = makeBreaker(dir);      // both load the empty snapshot
        const second = makeBreaker(dir);
        first.recordFailure('origin-a');
        assert(readSnapshot(dir).providers['origin-a'], 'the first breaker never landed');

        second.recordFailure('origin-b');    // its in-memory copy predates origin-a
        const snap = readSnapshot(dir);
        assert(snap.providers['origin-b'], 'the second breaker never landed');
        assert(snap.providers['origin-a'],
            'the stale instance replaced the snapshot and erased origin-a: ' + JSON.stringify(snap.providers));
    });

    await check('R24-Q1b two processes racing on one snapshot keep both rows', async () => {
        const dir = fresh('race');
        const base = { R24_ROOT: ROOT, R24_DIR: dir };
        const [a, b] = await Promise.all([
            runChild(Object.assign({ R24_ME: 'a', R24_ORIGIN: 'proc-a' }, base)),
            runChild(Object.assign({ R24_ME: 'b', R24_ORIGIN: 'proc-b' }, base))
        ]);
        assert(/R24CHILD proc-a/.test(a), 'child a did not report: ' + a);
        assert(/R24CHILD proc-b/.test(b), 'child b did not report: ' + b);
        const snap = readSnapshot(dir);
        assert(snap.providers['proc-a'] && snap.providers['proc-b'],
            'a process lost its breaker in the shared snapshot: ' + JSON.stringify(Object.keys(snap.providers)));
    });

    await check('R24-Q2 an unseen origin answers an explicit unknown, not {}', async () => {
        const dir = fresh('status');
        const breaker = makeBreaker(dir);
        const unseen = breaker.getStatus('never-sent-a-request');
        assert(unseen && unseen.state && typeof unseen.state === 'object',
            'no state object: ' + JSON.stringify(unseen));
        assert(Object.keys(unseen.state).length > 0, 'the unseen origin still answers an empty object');
        assert(unseen.state.state === 'unknown',
            'the unseen origin is not marked unknown: ' + JSON.stringify(unseen.state));
        assert(unseen.state.open === false, 'an unseen origin is not explicitly closed');

        // The same readable word on a KNOWN tripped row (an additive field; a
        // `.state.open` reader is unaffected).
        breaker.recordFailure('api.example');
        breaker.recordFailure('api.example');
        const known = breaker.getStatus('api.example');
        assert(known.state.open === true && known.state.state === 'open',
            'a known open row does not say so: ' + JSON.stringify(known.state));
    });

    await check('R24-C CONTROL: a normal trip, success and reload still behave', async () => {
        const dir = fresh('cycle');
        const breaker = makeBreaker(dir);
        breaker.recordFailure('api.example');   // threshold 2: one is not enough
        assert(breaker.isClosed('api.example'), 'one failure of two already opened the breaker');
        breaker.recordFailure('api.example');

        const open = breaker.getStatus('api.example');
        assert(open.state.open === true, 'the breaker did not open at the threshold: ' + JSON.stringify(open.state));

        breaker.recordSuccess('api.example');
        assert(breaker.isClosed('api.example'), 'a success did not close the breaker');

        const reloaded = makeBreaker(dir);
        const row = reloaded.getStatus('api.example');
        assert(row.state.open === false && row.state.failures === 0,
            'the success did not survive a reload: ' + JSON.stringify(row.state));
        assert(Object.keys(readSnapshot(dir).providers).length === 1,
            'the snapshot should hold exactly the one origin');
    });

    fs.rmSync(SCRATCH, { recursive: true, force: true });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
