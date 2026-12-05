#!/usr/bin/env node
/**
 * Audit round 24 pins — the checkpoint log's boundary and its writers.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round24-checkpoint.test.js
 *
 *   R24-C1   recover() trusted `cp.seq`; a snapshot whose seq was "abc" made
 *            _seq NaN, so every later record wrote {seq:null} and every new
 *            snapshot was named NaN-<hash>.snap — invisible to the ranker's
 *            digits-only filter, so recovery froze at the OLD checkpoint and
 *            replayed records it already covered. The boundary now validates
 *            and falls back to the file-name seq.
 *   R24-C1b  the "same checkpoint? one string" contract was never checked on
 *            restore: a snapshot whose state no longer hashes to its id was
 *            restored as if it were real.
 *   R24-C2   two instances constructed before either appended both started at
 *            seq 1; the first snapshot swept the other's record and recovery
 *            answered success. Appends now serialize on a dir lock and a
 *            snapshot may only claim coverage it has applied.
 *   R24-C3   CONTROL: a normal single-writer append/snapshot/recover cycle is
 *            unchanged.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { SnapshottedLog } = require('../lib/state/checkpoint');

let passed = 0, failed = 0;
const failures = [];
const dirs = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function scratch() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r24cp-'));
    dirs.push(d);
    return d;
}

/** One writer: a fresh in-memory state folded by applyRecord. */
function writer(dir) {
    const state = { v: 0, items: [] };
    const log = new SnapshottedLog({
        dir,
        applyRecord: (r) => { state.v += (r.n || 0); state.items.push(r.tag); },
        serialize: () => JSON.stringify(state),
        restore: (s) => { const p = JSON.parse(s); state.v = p.v; state.items = p.items.slice(); },
        everyN: 100000, // no interval snapshots: the pins drive them
        keepK: 5
    });
    return { log, state };
}

function readLog(dir) {
    return fs.readFileSync(path.join(dir, 'wal.log'), 'utf8')
        .split('\n').filter(Boolean).map(l => JSON.parse(l));
}

try {
    check('R24-C1 a poisoned snapshot seq recovers on the file-name boundary', () => {
        const dir = scratch();
        const a = writer(dir);
        a.log.append({ n: 1, tag: 'a1' });
        a.log.append({ n: 2, tag: 'a2' });
        const snap = a.log.snapshot('poison-source');

        const cp = JSON.parse(fs.readFileSync(snap.file, 'utf8'));
        cp.seq = 'abc'; // the measured poison
        fs.writeFileSync(snap.file, JSON.stringify(cp));

        const b = writer(dir);
        const verdict = b.log.recover();

        assert(Number.isInteger(b.log._seq) && b.log._seq >= 0,
            'recover left _seq unusable: ' + b.log._seq);
        assert(verdict.fromSeq === 2,
            'the boundary did not fall back to the file-name seq: ' + JSON.stringify(verdict));

        // the next snapshot must be rankable (digits) and carry a real boundary
        b.log.append({ n: 4, tag: 'a3' });
        const next = b.log.snapshot('after-poison');
        const base = path.basename(next.file);
        assert(/^[0-9]+-[0-9a-f]{64}\.snap$/.test(base), 'snapshot name is not rankable: ' + base);
        const fresh = writer(dir);
        assert(fresh.log._rankedSnapshots().some(s => s.name === base),
            'a fresh instance cannot rank the new snapshot: ' + JSON.stringify(fresh.log._rankedSnapshots()));
    });

    check('R24-C1b a snapshot whose state does not match its id is refused', () => {
        const dir = scratch();
        const a = writer(dir);
        a.log.append({ n: 1, tag: 'x' });
        const snap = a.log.snapshot('tamper');

        const cp = JSON.parse(fs.readFileSync(snap.file, 'utf8'));
        cp.state = JSON.stringify({ v: 999, items: ['forged'] });
        fs.writeFileSync(snap.file, JSON.stringify(cp)); // id left stale on purpose

        const b = writer(dir);
        let code = null;
        try { b.log.recover(); } catch (e) { code = e && e.code; }
        assert(code === 'E_SNAPSHOT_DENIED', 'a tampered snapshot answered ' + code);
    });

    check('R24-C2 two writers get distinct seqs and a partial writer cannot claim coverage', () => {
        const dir = scratch();
        const A = writer(dir);
        const B = writer(dir); // BOTH constructed before either appended
        for (let i = 0; i < 20; i++) {
            A.log.append({ n: 1, tag: 'a' + i });
            B.log.append({ n: 1, tag: 'b' + i });
        }

        const recs = readLog(dir);
        assert(recs.length === 40, 'log holds ' + recs.length + ' records, expected 40');
        const seqs = recs.map(r => r.seq);
        assert(seqs.every(s => Number.isInteger(s) && s >= 1),
            'a record has no usable seq: ' + JSON.stringify(seqs.filter(s => !Number.isInteger(s))));
        const dupes = [...new Set(seqs.filter((s, i) => seqs.indexOf(s) !== i))];
        assert(dupes.length === 0, 'duplicate seqs (the pre-fix shape): ' + JSON.stringify(dupes));

        // A folded only its own appends, so its boundary would cover records it
        // never applied. That is a refusal, not a silent truncation.
        let code = null;
        try { A.log.snapshot('partial'); } catch (e) { code = e && e.code; }
        assert(code === 'E_SNAPSHOT_COVERAGE', 'a partial writer claimed coverage: ' + code);

        // A writer that folds the whole log still gets every record.
        const C = writer(dir);
        const v = C.log.recover();
        assert(v.recovered === true, 'recovery failed: ' + JSON.stringify(v));
        assert(C.state.items.length === 40,
            'recovery folded ' + C.state.items.length + ' of 40 records');
    });

    check('R24-C3 CONTROL a single-writer snapshot/recover cycle is unchanged', () => {
        const dir = scratch();
        const A = writer(dir);
        for (let i = 0; i < 5; i++) A.log.append({ n: 1, tag: 's' + i });
        A.log.snapshot('control');
        A.log.append({ n: 1, tag: 's5' });

        const B = writer(dir);
        const v = B.log.recover();
        assert(v.recovered === true, 'recover did not report success');
        assert(v.replayed === 1, 'replayed ' + v.replayed + ', expected 1');
        assert(B.state.items.length === 6,
            'recovered ' + B.state.items.length + ' items, expected 6 (5 in the snapshot + 1 replayed)');
    });
} finally {
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
