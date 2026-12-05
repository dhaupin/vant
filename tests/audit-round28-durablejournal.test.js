#!/usr/bin/env node
/**
 * Audit round 28 pins - durable subscriber: a torn position journal must not
 * silently open a duplicate window, and live stamping must not pay 64 KB.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round28-durablejournal.test.js
 *
 *   R28-J1  a TORN position journal used to be merely REPORTED
 *           (journalRepaired on status) while replay() kept running on the
 *           state file's older positions - the caller could neither see the
 *           duplicate window nor refuse it. replay() now refuses typed, the
 *           recovery paths are named, and reset() starts clean.
 *   R28-J2  the repair FACT survives a restart (journalRepairedAt is
 *           persisted), even when the journal on disk is clean again.
 *   R28-J3  live delivery stamps from a ~4 KB tail window per event instead of
 *           the 64 KB window (status().liveSeqBytes / liveSeqReads), and the
 *           stamp is still exact for the channel.
 *   R28-J4  CONTROL: round 27's contract is intact - a position is durable
 *           before delivery, flush() then a fresh subscriber re-delivers
 *           nothing, and a complete journal is not reported as repaired.
 */

'use strict';

const path = require('path');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r28dj' + Date.now().toString(36)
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

    ev.sinkEnable();
    const sinkPath = ev.sinkPath();
    assert(sinkPath, 'the observability sink did not enable');

    const tag = 'r28dj' + Date.now().toString(36) + ':';
    ev.emit(tag + 'warm', {});
    assert(fs.existsSync(sinkPath), 'the sink file was not created on the first emit');

    const stateFor = (name) => path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'state', name + '.json');
    const journalFor = (name) => path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'bus', name + '.json.positions');

    await check('R28-J1 a torn journal refuses replay typed, and reset() is the clean exit', async () => {
        const name = 'r28-j1';
        const sub = durableSubscriber(ev, {
            subscriber: 'j1', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'j1', () => {});
        for (let i = 0; i < 3; i++) ev.emit(tag + 'j1', { i });
        assert(sub.flush() === true, 'flush() did not persist the fixture state');

        const journal = journalFor(name);
        assert(fs.existsSync(journal), 'no position journal exists to tear: ' + journal);
        // A crash-shaped torn tail: a complete line, then an unclosed object.
        fs.appendFileSync(journal, '{"t":"' + tag + 'j1","s":999');
        assert(JSON.parse('{"ok":1}').ok === 1, 'sanity');

        const reborn = durableSubscriber(ev, {
            subscriber: 'j1', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const got = [];
        reborn.attach(tag + 'j1', (d, meta) => { if (meta && meta.replayed) got.push(d); });
        const st = reborn.status();
        assert(st.journalRepaired === true,
            'a torn journal was not reported: ' + JSON.stringify(st));
        assert(st.journalRepairedAt,
            'status() does not name WHEN the repair happened: ' + JSON.stringify(st));

        const report = reborn.replay();
        assert(report.refused === true,
            'replay() proceeded on a torn journal (delivered=' + report.delivered +
            ', got=' + JSON.stringify(got) + ')');
        assert(report.reason === 'journal-repaired',
            'the refusal does not name the reason: ' + JSON.stringify(report));
        assert(report.delivered === 0, 'a refused replay still delivered ' + report.delivered + ' event(s)');
        assert(typeof report.recovery === 'string' && /reset\(\)/.test(report.recovery),
            'the refusal does not name a recovery path: ' + report.recovery);

        // The explicit recovery: reset() clears every position, then replay
        // proceeds from the tail (duplicates are the caller's accepted cost).
        assert(typeof reborn.reset === 'function', 'reset() is not exposed');
        assert(reborn.reset() === true, 'reset() did not answer the persist verdict');
        const after = reborn.status();
        assert(after.journalRepaired === false,
            'reset() left the repair flag set: ' + JSON.stringify(after));
        assert(after.journalRepairedAt === null || after.journalRepairedAt === undefined,
            'reset() left journalRepairedAt behind: ' + JSON.stringify(after));
        const again = reborn.replay();
        assert(again.refused !== true,
            'replay() is still refused after reset(): ' + JSON.stringify(again));
        assert(again.source !== 'journal-repaired',
            'replay() still reports the journal-repaired source after reset()');
    });

    await check('R28-J2 the repair fact survives a restart on a clean journal', async () => {
        const name = 'r28-j2';
        const sub = durableSubscriber(ev, {
            subscriber: 'j2', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'j2', () => {});
        ev.emit(tag + 'j2', { v: 1 });
        sub.flush();

        const journal = journalFor(name);
        fs.appendFileSync(journal, 'not-json-at-all\n');

        const second = durableSubscriber(ev, {
            subscriber: 'j2', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        assert(second.status().journalRepaired === true, 'the tear was not detected');
        // A successful persist truncates the journal: the file is clean now,
        // the FACT must still reach the next boot through the state file.
        assert(second.flush() === true, 'flush() did not persist the repair fact');
        const onDisk = JSON.parse(fs.readFileSync(stateFor(name), 'utf8'));
        assert(Number.isFinite(onDisk.journalRepairedAt),
            'journalRepairedAt was not persisted: ' + JSON.stringify(Object.keys(onDisk)));

        const third = durableSubscriber(ev, {
            subscriber: 'j2', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const st = third.status();
        assert(st.journalLines === 0 || st.journalRepaired === true,
            'the journal was expected clean after the flush: ' + JSON.stringify(st));
        assert(st.journalRepaired === true,
            'a restart lost the repair fact (clean journal, no persisted warning): ' + JSON.stringify(st));
        assert(st.replayRefused === 'journal-repaired',
            'status() does not advertise the refusal a caller will hit: ' + JSON.stringify(st.replayRefused));
    });

    await check('R28-J3 live stamping reads a ~4 KB window per event, not 64 KB', async () => {
        const name = 'r28-j3';
        // Warm the sink with other traffic so the tail is a long mixed run.
        for (let i = 0; i < 40; i++) ev.emit(tag + 'noise', { i });
        const sub = durableSubscriber(ev, {
            subscriber: 'j3', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const got = [];
        sub.attach(tag + 'j3', (d) => { got.push(d); });
        const n = 25;
        for (let i = 0; i < n; i++) ev.emit(tag + 'j3', { i });
        const st = sub.status();
        assert(got.length === n, 'the subscriber did not see every live event: ' + got.length + '/' + n);
        assert(st.liveSeqReads >= 1,
            'live stamping performed no tail read at all: ' + JSON.stringify(st));
        const perRead = st.liveSeqBytes / st.liveSeqReads;
        console.log('     live stamping: ' + st.liveSeqReads + ' read(s), ' +
            st.liveSeqBytes + ' byte(s), ' + perRead.toFixed(0) + ' B/read');
        assert(perRead <= 16 * 1024,
            'live stamping still reads a ' + perRead.toFixed(0) + ' B window per event');
        assert(Number.isFinite(st.channels[tag + 'j3']) && st.channels[tag + 'j3'] > 0,
            'the fast window did not stamp the channel: ' + JSON.stringify(st.channels));
        // Exactness: the stamp is this channel's own newest event.
        // sinkTail answers { enabled, file, events } (newest first), not an array.
        const tail = ev.sinkTail({ max: 1, nameFilter: tag + 'j3' });
        const newest = tail && Array.isArray(tail.events) ? tail.events[0] : null;
        assert(newest && Number.isFinite(newest.seq),
            'the sink holds no record for the channel: ' + JSON.stringify(tail));
        assert(st.channels[tag + 'j3'] === newest.seq,
            'the stamp is not the channel\'s newest seq: ' + st.channels[tag + 'j3'] +
            ' vs ' + newest.seq);
    });

    await check('R28-J4 CONTROL: position durability, flush idempotence, clean journal', async () => {
        const name = 'r28-j4';
        const sub = durableSubscriber(ev, {
            subscriber: 'j4', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        sub.attach(tag + 'j4', () => {});
        for (let i = 0; i < 5; i++) ev.emit(tag + 'j4', { i });

        const journal = journalFor(name);
        assert(fs.existsSync(journal), 'no position journal was written without a flush');
        const lines = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        assert(lines.some((r) => r.t === tag + 'j4' && Number.isFinite(r.s) && r.s > 0),
            'the journal holds no position for the channel: ' + JSON.stringify(lines.slice(-3)));

        const reborn = durableSubscriber(ev, {
            subscriber: 'j4', stateFile: 'state/' + name + '.json', flushIntervalMs: 0
        });
        const st = reborn.status();
        assert(st.journalRepaired === false,
            'a complete journal was reported as repaired (a false refusal): ' + JSON.stringify(st));
        assert(st.replayRefused === null,
            'a clean subscriber advertises a refusal: ' + JSON.stringify(st.replayRefused));
        const report = reborn.replay();
        assert(report.refused !== true, 'a clean subscriber refusing replay: ' + JSON.stringify(report));
        assert(report.delivered === 0,
            'a crash-shaped exit re-delivered ' + report.delivered + ' event(s)');
        assert(Number.isFinite(reborn.status().channels[tag + 'j4']),
            'the journal position was not hydrated: ' + JSON.stringify(reborn.status().channels));
    });

    try { ev.sinkDisable(); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
