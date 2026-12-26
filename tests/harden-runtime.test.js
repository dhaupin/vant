'use strict';

/**
 * Runtime hardening pins (T1093-VANT-WK29B).
 *
 * Each pin FAILS on the pre-fix tree and passes after the fix:
 *   R1  world._act: an answer with no verdict ({}) is a refusal, never a landed act.
 *   R2  recursion.lookup: the depth check is released on found and validator-refusal exits.
 *   R3  event-types: describe/route/familyFor answer own entries only (no prototype hits).
 *   R4  anomaly: IPv6 hosts are parsed without collapsing to "["; a new IPv6 host signals.
 *   R5  anomaly: a bus with only on/off (the documented contract) does not throw on a signal.
 *   R6  anomaly.toAuditRow: unknown code names (including "constructor") map to anomaly:unknown.
 *   R7  qos CircuitBreaker full mode: "__proto__"/"toString" keys never touch Object.prototype.
 *   R8  kernel.gate: a consumer-thrown KernelError is journaled as a refusal (invariant 4).
 *   R9  watch.getStackWatchConfigs: each stacked brain gets its OWN config, with no push/remove.
 *
 * Run: node tests/harden-runtime.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        pass++;
        console.log('  ✓ ' + name);
    } catch (e) {
        fail++;
        failures.push(name + ': ' + ((e && e.message) || e));
        console.log('  ✗ ' + name + ': ' + ((e && e.message) || e));
    }
}

function mkWorldSession(act) {
    return {
        world: {
            observe: async () => ({ ok: true }),
            events: async () => ({ ok: true, frame: 1, events: [] }),
            act,
        },
        door: 'fake', principal: '', log: null, cursor: null, ready: null,
        waited: 0, turns: [], acts: 0, refusals: 0, connected: false,
        drops: 0, reconnects: 0, startedAt: '',
    };
}

(async () => {
    // ── R1: world._act requires a positive verdict ───────────────────────────
    const world = require('../lib/world');

    await pin('R1a world act: {} carries no verdict and is a refusal', async () => {
        const rec = await world.turn(mkWorldSession(async () => ({})), {
            move: { handle: 'n1', verb: 'look' },
        });
        assert.strictEqual(rec.ok, false, 'an empty answer was graded as a landed act');
        assert.match(String(rec.reason || ''), /answered nothing|no verdict/i, 'reason: ' + rec.reason);
    });

    await pin('R1b CONTROL world act: explicit ok:true still lands', async () => {
        const rec = await world.turn(mkWorldSession(async () => ({ ok: true, detail: 'moved' })), {
            move: { handle: 'n1', verb: 'look' },
        });
        assert.strictEqual(rec.ok, true, 'a positive verdict was refused: ' + rec.reason);
        assert.strictEqual(rec.detail, 'moved');
    });

    // ── R2: recursion.lookup always releases its depth check ─────────────────
    const guard = require('../lib/recursion');

    await pin('R2a lookup found: depth returns to 0', async () => {
        guard.reset();
        const out = await guard.lookup('pin:lookup-found', 'a', async () => 'b', () => true);
        assert.strictEqual(out.found, true, 'the second item was not found');
        assert.strictEqual(guard.getDepth('pin:lookup-found'), 0, 'depth leaked on the found exit');
    });

    await pin('R2b lookup validator refusal: depth returns to 0', async () => {
        guard.reset();
        const out = await guard.lookup('pin:lookup-invalid', 'a', async () => 'b', () => false);
        assert.strictEqual(out.code, 'E_LOOKUP_VALIDATE');
        assert.strictEqual(guard.getDepth('pin:lookup-invalid'), 0, 'depth leaked on the validator exit');
    });

    await pin('R2c lookup end-of-chain CONTROL: depth returns to 0', async () => {
        guard.reset();
        const out = await guard.lookup('pin:lookup-end', 'a', async () => null, () => true);
        assert.strictEqual(out.code, 'E_LOOKUP_END');
        assert.strictEqual(guard.getDepth('pin:lookup-end'), 0);
    });

    await pin('R2d repeated found lookups never exhaust the depth budget', async () => {
        guard.reset();
        for (let i = 0; i < 15; i++) {
            const out = await guard.lookup('pin:lookup-loop', 'a', async () => 'b', () => true);
            assert.strictEqual(out.found, true, 'lookup #' + (i + 1) + ' failed: ' + JSON.stringify(out));
        }
        assert.strictEqual(guard.getDepth('pin:lookup-loop'), 0);
        guard.reset();
    });

    // ── R3: event-types own-property lookups ─────────────────────────────────
    const eventTypes = require('../lib/event-types');

    await pin('R3a describe() answers own catalogue entries only', async () => {
        assert.strictEqual(eventTypes.describe('toString'), undefined, 'inherited name answered a function');
        assert.strictEqual(eventTypes.describe('__proto__'), undefined, 'prototype name answered an object');
        assert.strictEqual(typeof eventTypes.describe('brain:loaded'), 'object', 'a known channel went missing');
    });

    await pin('R3b route() / familyFor() answer own mappings only', async () => {
        assert.strictEqual(eventTypes.route('toString'), undefined, 'inherited name answered a route');
        assert.strictEqual(eventTypes.route('constructor:foo'), undefined, 'constructor family answered a route');
        assert.strictEqual(eventTypes.familyFor('constructor:foo'), undefined, 'constructor family answered a family');
        assert.strictEqual(eventTypes.route('sync:push:failed'), 'threads');
        assert.strictEqual(eventTypes.familyFor('brain:loaded'), 'life');
        assert.strictEqual(eventTypes.route('era:closed'), null);
    });

    // ── R4-R6: anomaly host parsing, bus contract, audit row code ─────────────
    const { SignalDetector, CODES } = require('../lib/anomaly');

    await pin('R4 distinct IPv6 hosts are distinct; a new one raises EGRESS_NEW_HOST', async () => {
        let now = 0;
        const det = new SignalDetector({
            now: () => now, warmupMs: 10, windowMs: 1000, cooldownMs: 1,
        });
        const bus = { on() {}, off() {}, emit() {} };
        det.start(bus);
        // Warmup: first IPv6 host is learned silently.
        assert.strictEqual(det.feed('network:request:start', { url: 'http://[2001:db8::1]/x' }), null);
        now = 50; // warmup over
        const row = det.feed('network:request:start', { url: 'http://[2001:db8::2]/x' });
        assert.ok(row, 'a second IPv6 host raised no signal (both collapsed to one host)');
        assert.strictEqual(row.data.code, CODES.EGRESS_NEW_HOST);
        assert.strictEqual(det.snapshot().hosts, 2, 'IPv6 hosts learned: ' + det.snapshot().hosts);
        // Control: the same IPv6 host with a port is not a new host.
        assert.strictEqual(det.feed('network:request:start', { url: 'https://[2001:DB8::1]:8443/y' }), null);
    });

    await pin('R5 a bus with only on/off (documented contract) never throws on a signal', async () => {
        const det = new SignalDetector({ now: () => 100, warmupMs: 10, windowMs: 1000, cooldownMs: 1 });
        const bus = { on() {}, off() {} }; // no emit
        det.start(bus);
        det._startedAt = 0; // warmup over
        let row;
        assert.doesNotThrow(() => {
            row = det.feed('network:request:start', { url: 'http://new.example.com/x' });
        }, 'raising a signal threw on the documented minimal bus');
        assert.ok(row && row.data.code === CODES.EGRESS_NEW_HOST);
    });

    await pin('R6 toAuditRow maps inherited code names to anomaly:unknown', async () => {
        const det = new SignalDetector({ now: () => 100 });
        for (const code of ['constructor', 'toString', '__proto__']) {
            const row = det.toAuditRow({ code, severity: 'low', at: 1, subject: 's' });
            assert.strictEqual(typeof row.action, 'string', code + ' produced a non-string action');
            assert.strictEqual(row.action, 'anomaly:unknown', code + ' action: ' + row.action);
        }
        const known = det.toAuditRow({ code: CODES.WRITE_BURST, severity: 'low', at: 1, subject: 's' });
        assert.strictEqual(known.action, 'anomaly:write-burst');
    });

    // ── R7: CircuitBreaker full mode prototype-key safety ────────────────────
    await pin('R7 "__proto__"/"toString" provider keys stay own rows, never pollute Object.prototype', async () => {
        const { CircuitBreaker } = require('../lib/qos');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-harden-runtime-qos-'));
        try {
            const cb = new CircuitBreaker({
                mode: 'full', file: 'circuit.json', basePath: dir,
                threshold: 2, backoff: { base: 1000, max: 30000, multiplier: 2 },
            });
            for (const badKey of ['__proto__', 'toString', 'constructor']) {
                cb.recordFailure(badKey);
                cb.recordFailure(badKey);
                assert.strictEqual(({}).failures, undefined, badKey + ' leaked failures onto Object.prototype');
                assert.strictEqual(({}).open, undefined, badKey + ' leaked open onto Object.prototype');
                assert.strictEqual(({}).backoff, undefined, badKey + ' leaked backoff onto Object.prototype');
                assert.strictEqual(Object.prototype.hasOwnProperty.call(cb.getState().providers, badKey), true,
                    badKey + ' was not recorded as an own provider row');
                assert.strictEqual(cb.isClosed(badKey), false, badKey + ' should be open after 2 failures');
                assert.strictEqual(typeof ({}).toString, 'function', 'Object.prototype.toString was clobbered');
            }
            // Control: an ordinary key still opens and closes normally.
            cb.recordFailure('origin-a');
            cb.recordFailure('origin-a');
            assert.strictEqual(cb.isClosed('origin-a'), false);
            cb.recordSuccess('origin-a');
            assert.strictEqual(cb.isClosed('origin-a'), true);
        } finally {
            delete Object.prototype.failures;
            delete Object.prototype.open;
            delete Object.prototype.backoff;
            delete Object.prototype.lastFailure;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    // ── R8: kernel journals a consumer-thrown KernelError ───────────────────
    await pin('R8 kernel.gate journals a consumer-thrown KernelError as a refusal', async () => {
        const kernel = require('../lib/kernel');
        kernel._unwind();
        try {
            kernel.register({
                name: 'pin-own-refusal', scope: 'test',
                verbs: { census: () => { throw new kernel.KernelError('E_CONSUMER_OWN', 'consumer refusal'); } },
            });
            let code = null;
            try { kernel.gate('census', 'pin-own-refusal', {}); } catch (e) { code = e && e.code; }
            assert.strictEqual(code, 'E_CONSUMER_OWN', 'the typed refusal should propagate unchanged');
            const rows = kernel.journal().filter((j) => j.kind === 'refusal' && j.detail && j.detail.code === 'E_CONSUMER_OWN');
            assert.strictEqual(rows.length, 1, 'consumer-thrown KernelError left no refusal row');
            assert.strictEqual(rows[0].consumer, 'pin-own-refusal');

            // Control: a plain Error still settles as E_CONSUMER_REFUSED with one row.
            kernel.register({
                name: 'pin-plain-error', scope: 'test',
                verbs: { census: () => { throw new Error('plain boom'); } },
            });
            let plainCode = null;
            try { kernel.gate('census', 'pin-plain-error', {}); } catch (e) { plainCode = e && e.code; }
            assert.strictEqual(plainCode, 'E_CONSUMER_REFUSED');
            const plainRows = kernel.journal().filter((j) => j.kind === 'refusal' && j.detail && j.detail.code === 'E_CONSUMER_REFUSED');
            assert.strictEqual(plainRows.length, 1);
        } finally {
            kernel._unwind();
        }
    });

    // ── R9: watch stack configs read each brain, no stack mutation ───────────
    await pin('R9 getStackWatchConfigs returns each brain own config without push/remove', async () => {
        const brain = require('../lib/brain');
        const watch = require('../lib/watch');
        const original = {
            getStack: brain.getStack,
            getCurrentBrain: brain.getCurrentBrain,
            pushBrain: brain.pushBrain,
            removeBrain: brain.removeBrain,
            withActiveBrain: brain.withActiveBrain,
        };
        let active = 'pin-watch-alpha';
        let pushes = 0;
        let removes = 0;
        try {
            brain.getStack = () => ['pin-watch-alpha', 'pin-watch-beta'];
            brain.getCurrentBrain = () => active;
            brain.pushBrain = () => { pushes++; };
            brain.removeBrain = () => { removes++; };
            brain.withActiveBrain = (name, fn) => {
                const prev = active;
                active = name;
                try { return fn(); } finally { active = prev; }
            };
            active = 'pin-watch-alpha';
            watch.setBrainWatchConfig({ interval: 1111 });
            active = 'pin-watch-beta';
            watch.setBrainWatchConfig({ interval: 2222 });
            active = 'pin-watch-alpha';

            const out = watch.getStackWatchConfigs();
            assert.deepStrictEqual(out.byBrain['pin-watch-alpha'], { interval: 1111 });
            assert.deepStrictEqual(out.byBrain['pin-watch-beta'], { interval: 2222 },
                'beta got ' + JSON.stringify(out.byBrain['pin-watch-beta']) + ' (the active brain config)');
            assert.strictEqual(pushes, 0, 'status read called pushBrain ' + pushes + ' time(s)');
            assert.strictEqual(removes, 0, 'status read called removeBrain ' + removes + ' time(s)');
        } finally {
            Object.assign(brain, original);
        }
    });

    console.log('\n=== runtime hardening pins: ' + pass + ' passed, ' + fail + ' failed ===');
    if (fail) console.log(failures.join('\n'));
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
