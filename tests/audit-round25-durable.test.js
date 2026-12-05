#!/usr/bin/env node
/**
 * Audit round 25 pins - durable subscriber delivery semantics.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round25-durable.test.js
 *
 *   R25-D1  one global watermark lost events on the other channel: emit a1
 *           (live), detach a, emit a2, emit b1 -> b1's stamp moved the global
 *           watermark past a2 and replay delivered nothing. Positions are now
 *           per channel, so a2 is delivered.
 *   R25-D2  the factory's own Event INSTANCE disabled dedupe (sinkPath lives on
 *           the module, not the instance), so the next replay re-delivered the
 *           live event. The instance now stamps through the module's sink.
 *   R25-D3  a sibling type sharing a prefix (`x` vs `x:closed`) supplied this
 *           channel's sequence via the old startsWith filter. The live stamp
 *           must require an EXACT type.
 *   R25-D4  a failed persist was invisible (state-store returns false and never
 *           throws, so the old try/catch was dead). It is now named on status()
 *           and emitted as bus:durable:persist-failed.
 *   R25-D5  a legacy single-watermark file is honoured as a floor for channels
 *           with no position yet (never silently dropped).
 *   R25-D6  CONTROL: a normal attach/emit/replay cycle is unchanged, a second
 *           replay delivers zero, and live delivery does NOT read the whole
 *           sink through sinkTail (the 200x cost).
 */

'use strict';

const path = require('path');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r25dur' + Date.now().toString(36)
);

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

(async () => {
    const fs = require('fs');
    const ROOT = path.resolve(__dirname, '..');
    const ev = require('../lib/event');
    const { durableSubscriber } = require('../lib/bus-durable');
    const store = require('../lib/state-store');

    ev.sinkEnable();
    const sinkPath = ev.sinkPath();
    assert(sinkPath, 'the observability sink did not enable');

    const tag = 'r25' + Date.now().toString(36) + ':';
    // The sink path is assigned at enable time; the FILE appears on the first
    // append (the engine opens it lazily).
    ev.emit(tag + 'warm', {});
    assert(fs.existsSync(sinkPath), 'the sink file was not created on the first emit');
    const stateFor = (name) => path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'state', name + '.json');

    await check('R25-D1 a detached channel still gets its event after another channel advances', async () => {
        const sub = durableSubscriber(ev, { subscriber: 'd1', stateFile: 'state/r25-d1.json' });
        const got = [];
        // replay() hands the handler (data, {seq, replayed:true}); a live attach
        // hands it (data). Only replayed deliveries matter here.
        const onReplay = (d, meta) => { if (meta && meta.replayed) got.push(d); };
        let unA = sub.attach(tag + 'a', onReplay);
        const unB = sub.attach(tag + 'b', () => {});
        ev.emit(tag + 'a', { n: 1 });          // live: stamps a
        unA();                                  // detached
        ev.emit(tag + 'a', { n: 2 });          // missed on a
        ev.emit(tag + 'b', { n: 1 });          // live: stamps b (pre-fix: global jump)
        unB();
        sub.attach(tag + 'a', onReplay);
        const report = sub.replay();
        const seqs = got.map(d => d && d.n);
        assert(seqs.includes(2),
            'the event missed on channel a was NOT replayed (delivered=' + report.delivered +
            ', got=' + JSON.stringify(seqs) + ')');
        assert(!seqs.includes(1), 'a live-delivered event was re-delivered by replay: ' + JSON.stringify(seqs));
    });

    await check('R25-D2 an Event INSTANCE bus still stamps and does not re-deliver', async () => {
        const inst = ev.create();
        const sub = durableSubscriber(inst, { subscriber: 'd2', stateFile: 'state/r25-d2.json' });
        let delivered = 0;
        sub.attach(tag + 'inst', () => { delivered++; });
        inst.emit(tag + 'inst', { v: 1 });
        assert(delivered === 1, 'the instance bus did not deliver live');
        const st = sub.status();
        assert(Number.isFinite(st.channels[tag + 'inst']) && st.channels[tag + 'inst'] > 0,
            'the live event was not stamped through the module sink: ' + JSON.stringify(st.channels));
        const report = sub.replay();
        assert(report.delivered === 0,
            'the live event was re-delivered by replay (delivered=' + report.delivered + ')');
    });

    await check('R25-D3 a prefix-sibling type does not supply this channel\'s sequence', async () => {
        const sub = durableSubscriber(ev, { subscriber: 'd3', stateFile: 'state/r25-d3.json' });
        ev.emit(tag + 'era:closed', { v: 1 });    // sibling only, never tag+'era'
        const st = sub.status();
        const wrong = st.channels[tag + 'era'];
        assert(!Number.isFinite(wrong) || wrong === 0,
            'the prefix sibling stamped channel "' + tag + 'era" with seq ' + wrong);
    });

    await check('R25-D4 a failed persist is observable, not silent', async () => {
        const original = store.persist;
        const receipts = [];
        const capture = (d) => receipts.push(d);
        ev.on('bus:durable:persist-failed', capture);
        try {
            store.persist = () => false;   // state-store's real failure verdict
            const sub = durableSubscriber(ev, { subscriber: 'd4', stateFile: 'state/r25-d4.json' });
            sub.attach(tag + 'persist', () => {});
            ev.emit(tag + 'persist', { v: 1 });
            const st = sub.status();
            assert(st.lastPersistError && st.lastPersistError.reason,
                'status() did not name the failed persist: ' + JSON.stringify(st.lastPersistError));
            assert(receipts.length >= 1,
                'no bus:durable:persist-failed receipt was emitted');
            assert(receipts[0].effect && /duplicate/i.test(receipts[0].effect),
                'the receipt does not name the duplicate risk: ' + JSON.stringify(receipts[0]));
        } finally {
            store.persist = original;
            ev.off('bus:durable:persist-failed', capture);
        }
    });

    await check('R25-D5 a legacy single watermark is honoured as a per-channel floor', async () => {
        const file = stateFor('r25-d5');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({
            kind: 'vant-protocol-state',
            module: 'bus-durable',
            subscriber: 'legacy',
            watermark: 5,
            log: [{ seq: 5, type: 'legacy:ch', data: {}, t: Date.now() }]
        }, null, 2));
        const sub = durableSubscriber(ev, { subscriber: 'd5', stateFile: 'state/r25-d5.json' });
        const st = sub.status();
        assert(st.legacyFloor === 5, 'the legacy watermark was dropped: ' + JSON.stringify(st));
        assert(st.hydrated === 'ok', 'a readable legacy file was not reported as ok: ' + st.hydrated);
    });

    await check('R25-D6 CONTROL: normal cycle unchanged, replay idempotent, no whole-sink read per event', async () => {
        const sub = durableSubscriber(ev, { subscriber: 'd6', stateFile: 'state/r25-d6.json' });
        let n = 0;
        const originalTail = ev.sinkTail;
        ev.sinkTail = (...args) => { n++; return originalTail.apply(ev, args); };
        try {
            sub.attach(tag + 'ctl', () => {});
            for (let i = 0; i < 20; i++) ev.emit(tag + 'ctl', { i });
        } finally {
            ev.sinkTail = originalTail;
        }
        assert(n === 0, 'live delivery still read the whole sink via sinkTail ' + n + ' time(s)');
        const first = sub.replay();
        assert(first.delivered === 0, 'a fully live-seen channel replayed ' + first.delivered + ' event(s)');
        const second = sub.replay();
        assert(second.delivered === 0, 'a second replay was not idempotent: ' + second.delivered);
    });

    try { ev.sinkDisable(); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
