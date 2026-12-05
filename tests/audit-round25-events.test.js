#!/usr/bin/env node
/**
 * Audit round 25 pins - the observability sink's tail cost and its census.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round25-events.test.js
 *
 *   R25-E1  a {max:1..50} tail on a multi-MB sink read the WHOLE file
 *           (readFileSync + split), and a durable subscriber calls it once per
 *           delivered event: measured 200 emits 4.7 ms -> 981 ms on a 2.1 MB
 *           sink. A tail read must now touch a small fraction of the file and
 *           return exactly the same records.
 *   R25-E1b the small-file tail is byte-identical to the naive split (CONTROL:
 *           the fast path must not change what a tail answers).
 *   R25-E2  the ring rewrite was a bare writeFileSync (a crash left a torn
 *           sink) and `events` was a LIFETIME count printed beside the file's
 *           real `bytes`. After a truncation the census must describe the file
 *           on disk, and the rewrite must leave no temp behind.
 *   R25-E3  a torn tail line is still tolerated (round-21 class).
 *   R25-E4  append/emit/stats on a small sink are unchanged (CONTROL).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ev = require(path.join(ROOT, 'lib', 'event'));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function linesOnDisk(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}
function record(i, pad) {
    return JSON.stringify({ t: 1700000000000 + i, seq: i, type: 'r25:fill', data: { pad } });
}

const file = ev.sinkEnable();
assert(typeof file === 'string' && file.length > 0, 'sinkEnable did not name a file');

function reset(n, pad) {
    try { fs.rmSync(file, { force: true }); } catch { /* absent */ }
    const rows = [];
    for (let i = 1; i <= n; i++) rows.push(record(i, pad));
    fs.writeFileSync(file, rows.join('\n') + '\n');
}

(async () => {
    check('R25-E1 a tail read touches a fraction of a multi-MB sink', () => {
        reset(1600, 'x'.repeat(1000)); // ~1.7 MB
        const size = fs.statSync(file).size;
        assert(size > 1_000_000, 'fixture is not multi-MB: ' + size);

        const fsm = require('fs');
        const origReadSync = fsm.readSync;
        const origReadFileSync = fsm.readFileSync;
        let bytes = 0;
        fsm.readSync = function (fd, buf, off, len, pos) {
            bytes += len;
            return origReadSync.call(fsm, fd, buf, off, len, pos);
        };
        fsm.readFileSync = function (p, enc) {
            const s = origReadFileSync.call(fsm, p, enc);
            if (p === file) bytes += Buffer.byteLength(String(s));
            return s;
        };
        let tail;
        try {
            tail = ev.sinkTail({ max: 2 });
        } finally {
            fsm.readSync = origReadSync;
            fsm.readFileSync = origReadFileSync;
        }

        assert(Array.isArray(tail.events) && tail.events.length === 2,
            'tail answered ' + (tail.events || []).length + ' events, expected 2');
        assert(tail.events[0].seq === 1600 && tail.events[1].seq === 1599,
            'tail returned the wrong records: ' + JSON.stringify(tail.events.map(e => e.seq)));
        assert(bytes < size * 0.25,
            'tail read ' + bytes + ' of ' + size + ' bytes (' +
            (100 * bytes / size).toFixed(1) + '%); it is not a tail read');
    });

    check('R25-E1b a small-file tail is unchanged (CONTROL)', () => {
        reset(4, 'y');
        const tail = ev.sinkTail({ max: 50 });
        const naive = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
            .map(l => JSON.parse(l)).reverse();
        assert(JSON.stringify(tail.events.map(e => e.seq)) === JSON.stringify(naive.map(e => e.seq)),
            'small-file tail order/content changed: ' + JSON.stringify(tail.events.map(e => e.seq)));
        const one = ev.sinkTail({ max: 1 });
        assert(one.events.length === 1 && one.events[0].seq === 4, 'max:1 did not answer the newest record');
        const bad = ev.sinkTail({ max: 'nope' });
        assert(Array.isArray(bad.events) && bad.events.length >= 1, 'a non-numeric max broke the tail');
    });

    check('R25-E2 the ring census describes the file, and the rewrite is atomic', () => {
        reset(1, 'seed');
        // Grow past SINK_MAX_BYTES (5 MB) with ~1 KB rows, then append one real
        // event so the ring truncation fires on the append path.
        const big = [];
        for (let i = 0; i < 5600; i++) big.push(record(i, 'z'.repeat(1000)));
        fs.writeFileSync(file, big.join('\n') + '\n');
        assert(fs.statSync(file).size > 5 * 1024 * 1024, 'fixture did not exceed the ring bound');

        ev.emit('r25:after-ring', { ok: true });

        const stats = ev.sinkStats();
        const onDisk = linesOnDisk(file);
        assert(stats.bytes === fs.statSync(file).size, 'bytes is not the file size');
        assert(stats.events === onDisk,
            'events (' + stats.events + ') does not describe the file (' + onDisk + ' records)');
        // The emit also records the recursion guard's own event (the sink is
        // how a guard check is observed), so the lifetime count is small but
        // not exactly 1; the point is that it is NOT the 5 600 filler rows.
        assert(stats.eventsSinceStart >= 1 && stats.eventsSinceStart < 10,
            'the lifetime count changed meaning: ' + stats.eventsSinceStart);
        const left = fs.readdirSync(path.dirname(file)).filter(f => f.includes('.ring-') && f.includes('.tmp'));
        assert(left.length === 0, 'the ring rewrite left temp file(s): ' + left.join(','));
        const last = fs.readFileSync(file, 'utf8').trim().split('\n').pop();
        const rec = JSON.parse(last);
        assert(rec.type === 'r25:after-ring', 'the appended event did not survive the ring rewrite');
    });

    check('R25-E3 a torn tail line is skipped, not fatal', () => {
        try { fs.rmSync(file, { force: true }); } catch { /* absent */ }
        fs.writeFileSync(file, record(1, 'a') + '\n' + record(2, 'b') + '\n' + '{"t":3,"seq":3,');
        const tail = ev.sinkTail({ max: 5 });
        assert(tail.events.length === 2, 'a torn tail line changed the count: ' + tail.events.length);
        assert(tail.events[0].seq === 2 && tail.events[1].seq === 1, 'torn tail returned the wrong records');
    });

    check('R25-E4 a normal append/emit/stats cycle is unchanged (CONTROL)', () => {
        try { fs.rmSync(file, { force: true }); } catch { /* absent */ }
        // An out-of-band removal (operator rotation) is not a lifetime count:
        // the census must say 0, not the previous file's number.
        assert(ev.sinkStats().events === 0, 'a removed sink still reported records: ' + ev.sinkStats().events);
        for (let i = 0; i < 5; i++) ev.emit('r25:control', { i });
        const stats = ev.sinkStats();
        assert(stats.enabled === true, 'the sink disabled itself');
        // Each emit appends its own record plus the recursion guard's
        // `recursion:check` row, so the census counts both - what matters is
        // that it describes the file and keeps counting.
        assert(stats.events === linesOnDisk(file),
            'events (' + stats.events + ') does not match the file (' + linesOnDisk(file) + ')');
        assert(stats.eventsSinceStart >= 5, 'eventsSinceStart did not count the appends');
        const tail = ev.sinkTail({ max: 3, nameFilter: 'r25:control' });
        assert(tail.events.length === 3, 'named tail answered ' + tail.events.length + ' events');
        assert(tail.events[0].data.i === 4, 'the newest record is not first: ' + JSON.stringify(tail.events[0].data));
    });

    ev.sinkDisable();
    try { fs.rmSync(file, { force: true }); } catch { /* absent */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
