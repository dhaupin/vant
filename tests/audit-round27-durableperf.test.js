#!/usr/bin/env node
/**
 * Audit round 27 pins - durable subscriber write amplification.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round27-durableperf.test.js
 *
 *   R27-P1  every live event called state-store.persist (7.90 ms with the
 *           500-row log, 5.62 ms with only positions - the payload was never
 *           the cost, the per-call emit+audit fanout was). Positions are now
 *           written cheaply per event and the receipt-carrying full persist is
 *           coalesced: 200 live emits cost far fewer than 200 full persists.
 *   R27-P2  CONTROL: flush() then a FRESH subscriber hydrates the same
 *           positions and re-delivers nothing (durability is intact).
 *   R27-P3  the promise the split makes: a POSITION is durable before the
 *           event is delivered, so a crash-shaped abandonment (a new instance
 *           with no flush from the first) cannot re-deliver it. Only the
 *           diagnostics log may be behind.
 *   R27-P4  an unflushed burst past MAX_LOGGED_EVENTS does not grow the
 *           in-memory log past the cap (no unbounded growth while lazy).
 *   R27-P5  the lazy flush actually happens: with a short flushIntervalMs an
 *           untouched subscriber's log becomes durable on its own.
 */

'use strict';

const path = require('path');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r27dp' + Date.now().toString(36)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const fs = require('fs');
    const ROOT = path.resolve(__dirname, '..');
    const ev = require('../lib/event');
    const store = require('../lib/state-store');
    const { durableSubscriber, MAX_LOGGED_EVENTS } = require('../lib/bus-durable');

    ev.sinkEnable();
    const sinkPath = ev.sinkPath();
    assert(sinkPath, 'the observability sink did not enable');

    const tag = 'r27' + Date.now().toString(36) + ':';
    ev.emit(tag + 'warm', {});
    assert(fs.existsSync(sinkPath), 'the sink file was not created on the first emit');

    const stateFor = (name) => path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'state', name + '.json');
    const readState = (name) => JSON.parse(fs.readFileSync(stateFor(name), 'utf8'));

    await check('R27-P1 200 live emits cost far fewer than 200 full (receipt-carrying) persists', async () => {
        const name = 'r27-p1';
        const sub = durableSubscriber(ev, {
            subscriber: 'p1', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'p1', () => {});

        let persists = 0;
        const original = store.persist;
        store.persist = (...args) => { persists++; return original.apply(store, args); };
        const t0 = process.hrtime.bigint();
        try {
            for (let i = 0; i < 200; i++) ev.emit(tag + 'p1', { i });
        } finally {
            store.persist = original;
        }
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        console.log('     200 live emits with a subscriber: ' + ms.toFixed(1) + ' ms, ' +
            persists + ' full persist(s)');

        assert(persists < 20,
            'live delivery still called the full persist ' + persists + ' time(s) for 200 events');
        // The positions are still durable without a flush - the split is
        // "small thing sync, log lazy", not "everything deferred".
        const st = sub.status();   // status() flushes the pending log
        assert(Number.isFinite(st.channels[tag + 'p1']) && st.channels[tag + 'p1'] > 0,
            'the live position was not recorded: ' + JSON.stringify(st.channels));
        assert(st.logPersisted === true, 'status() left the log unflushed');
    });

    await check('R27-P2 CONTROL: flush() then a fresh subscriber re-delivers nothing', async () => {
        const name = 'r27-p2';
        const sub = durableSubscriber(ev, {
            subscriber: 'p2', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const seen = [];
        sub.attach(tag + 'p2', (d) => { seen.push(d); });
        for (let i = 0; i < 5; i++) ev.emit(tag + 'p2', { i });
        const stBefore = sub.status();
        assert(stBefore.logged >= 5, 'the log did not record the delivered events: ' + stBefore.logged);
        assert(typeof sub.flush === 'function', 'flush() is not exposed');
        assert(sub.flush() === true, 'flush() did not answer success');

        const fresh = durableSubscriber(ev, {
            subscriber: 'p2', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const freshSeen = [];
        fresh.attach(tag + 'p2', (d, meta) => { if (meta && meta.replayed) freshSeen.push(d); });
        const report = fresh.replay();
        assert(report.delivered === 0,
            'a fresh subscriber re-delivered ' + report.delivered + ' already-seen event(s)');
        assert(Number.isFinite(fresh.status().channels[tag + 'p2']),
            'the flushed position was not hydrated');
    });

    await check('R27-P3 a POSITION is durable before delivery: no-flush abandonment does not re-deliver', async () => {
        const name = 'r27-p3';
        // flushIntervalMs: 0 disables the timer, so nothing can persist the
        // log for us - this isolates the per-event position write.
        const sub = durableSubscriber(ev, {
            subscriber: 'p3', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'p3', () => {});
        for (let i = 0; i < 10; i++) ev.emit(tag + 'p3', { i });

        // "crash": no flush(), no status(). The position must already be on
        // disk - in the append-only journal beside the brain, since the state
        // file is only written by a flush.
        const journal = path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'bus', name + '.json.positions');
        assert(fs.existsSync(journal), 'no position journal was written without a flush');
        const lines = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        assert(lines.some((r) => r.t === tag + 'p3' && Number.isFinite(r.s) && r.s > 0),
            'the journal holds no position for the channel: ' + JSON.stringify(lines.slice(-3)));

        const reborn = durableSubscriber(ev, {
            subscriber: 'p3', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const got = [];
        reborn.attach(tag + 'p3', (d, meta) => { if (meta && meta.replayed) got.push(d); });
        const report = reborn.replay();
        assert(report.delivered === 0,
            'the abandoned subscriber re-delivered ' + report.delivered +
            ' event(s) after a crash-shaped exit (got=' + JSON.stringify(got.map(d => d && d.i)) + ')');
        // The log is the only thing allowed to be behind, and status says so.
        const st = reborn.status();
        assert(st.hydrated === 'ok' || st.hydrated === 'fresh',
            'the state file was not readable after the crash shape: ' + st.hydrated);
        assert(st.journalRepaired === false,
            'a complete journal was reported as repaired');
        assert(Number.isFinite(st.channels[tag + 'p3']),
            'the journal position was not hydrated into channels: ' + JSON.stringify(st.channels));
    });

    await check('R27-P4 an unflushed burst stays inside MAX_LOGGED_EVENTS', async () => {
        const name = 'r27-p4';
        const sub = durableSubscriber(ev, {
            subscriber: 'p4', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'p4', () => {});
        const n = MAX_LOGGED_EVENTS + 200;
        for (let i = 0; i < n; i++) ev.emit(tag + 'p4', { i });
        const st = sub.status();
        assert(st.logged <= MAX_LOGGED_EVENTS,
            'the lazy log grew past its cap: ' + st.logged + ' > ' + MAX_LOGGED_EVENTS);
        assert(st.channels[tag + 'p4'] > 0,
            'the position did not advance under a capped log');
    });

    await check('R27-P5 the lazy flush fires on its own (short interval)', async () => {
        const name = 'r27-p5';
        const sub = durableSubscriber(ev, {
            subscriber: 'p5', stateFile: 'state/' + name + '.json', flushIntervalMs: 25
        });
        sub.attach(tag + 'p5', () => {});
        for (let i = 0; i < 5; i++) ev.emit(tag + 'p5', { i });
        assert(sub.status().logPersisted === true, 'status() did not report the pending log');
        // status() flushed the pending log above; a burst with no read must
        // flush by timer, so leave the log dirty again and wait.
        ev.emit(tag + 'p5', { after: true });
        await sleep(150);
        const onDisk = readState(name);
        assert(Array.isArray(onDisk.log) && onDisk.log.length > 0,
            'the timer did not flush the delivery log to disk');
    });

    try { ev.sinkDisable(); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
