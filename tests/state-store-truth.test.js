#!/usr/bin/env node
/**
 * State-store TRUTH gates (lib/state-store.js, 2026-12-04)
 *
 * state-store is the ONE choke point for protocol-state writes, so its contract
 * is graded by every consumer: teams, agents, consensus, market, settlement,
 * trust, org-sync, notices, ledger. Three lanes this week found callers TRUSTING
 * an answer this module gave without reading it:
 *
 *   - market's settle debited the buyer after `persistMerged` had refused;
 *   - trust and org-sync banked a `hydrate()` that had swallowed a read denial;
 *   - the habitat save path raced `persistMerged`'s lock from inside an async body.
 *
 * The findings here are the module's own:
 *
 *   S1  The markers lost to caller data. `persist`/`persistMerged` wrote
 *       `{kind, module, ...data, savedAt}`, so a payload carrying its own `kind`
 *       (or `module`/`savedAt`) OVERRODE the protocol-state marker and the file
 *       became unmarked - which `hydrate()` then ignores ("not ours"), so the
 *       rows were silently dropped on the next start.
 *   S2  `clear()` emitted `state:cleared` and audited `state:clear` for a file
 *       that was not there (or could not be probed): an event and a ledger row
 *       for a delete that never happened.
 *   S3  (control, not a finding) `clear()` under a read-denying sandbox keeps
 *       the file and does not answer true. It already behaved that way - the
 *       probe said "absent" but the delete was gated, so the catch answered
 *       false - and the pin stays as the anti-over-tightening half of S2.
 *   S4  A MERGED write over a state file that could not be parsed (a torn write,
 *       a hand-edited file) replaced the bytes with the local snapshot and
 *       returned true: the corruption was destroyed instead of preserved, along
 *       with whatever rows a peer had written.
 *   S5  A `merge()` that threw was "best-effort" and the write proceeded, so the
 *       caller's own bug silently dropped every row the disk snapshot held.
 *   S6  Under a read-denying sandbox, `persistMerged` skipped the merge
 *       (`store.has()` answers before the gate) and WROTE the local snapshot over
 *       a file it had never read - the same fail-open trust and org-sync fixed
 *       one layer up.
 *   S7  `persistMerged` collapsed four different outcomes into `false` (lock
 *       contention, unreadable disk, merge failure, write failure), so no caller
 *       could tell "try again" from "your data is unsafe".
 *   S8  `hydrate()` answered `{loaded, applied}` for a corrupt file, an unmarked
 *       file and a THROWING apply() alike, with no reason field: "your state
 *       could not be read" and "this is a fresh install" were the same answer.
 *
 *   S11  A WRITE capability denial was mapped to 'write-failed', the same reason
 *       a broken disk gets, so "try again" and "you may not" were one answer.
 *
 * Pins S1, S2, S4..S8 and S11 each fail on the reverted lib/state-store.js;
 * S3, S9 and S10 are controls that must hold on BOTH trees (clear() under a denial keeps
 * the file, a valid merge still merges and persists, a clean hydrate still
 * applies with no reason field).
 *
 * Run: node tests/state-store-truth.test.js
 * (scratch brain qc-statestore-<pid>, reaped on exit)
 */

const SCRATCH = require('./scratch-brain').scratchBrain('qc-statestore-' + process.pid.toString(36));
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const event = require(path.join(ROOT, 'lib', 'event'));
const { runNode } = require('./_child');

const BRAIN_DIR = path.join(ROOT, 'models', 'private', SCRATCH);
const STATE_DIR = path.join(BRAIN_DIR, 'state');
fs.mkdirSync(STATE_DIR, { recursive: true });

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) {
        results.passed++;
        console.log('  ✓ ' + name);
    } else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}
async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true) return report(name, true);
        report(name, false, typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
        report(name, false, 'threw: ' + (e && e.message));
    }
}

function statePath(file) {
    // 'state/x.json' -> models/private/<brain>/state/x.json
    return path.join(BRAIN_DIR, file);
}
function readRaw(file) {
    try { return fs.readFileSync(statePath(file), 'utf8'); } catch (e) { return null; }
}
function writeRaw(file, body) {
    fs.mkdirSync(path.dirname(statePath(file)), { recursive: true });
    fs.writeFileSync(statePath(file), body);
}
function readJson(file) {
    try { return JSON.parse(readRaw(file)); } catch (e) { return null; }
}
function rm(file) {
    try { fs.rmSync(statePath(file), { force: true }); } catch (e) { /* absent */ }
}
/** The shape a valid protocol-state file has (marker first, like the writer). */
function protocolFile(moduleName, data) {
    return JSON.stringify({ kind: 'vant-protocol-state', module: moduleName, ...data, savedAt: Date.now() }, null, 2);
}

console.log('\n🧮 STATE-STORE TRUTH (lib/state-store.js)\n');

(async () => {
    // ------------------------------------------------------------------ S1 ---
    // A payload with its own `kind` used to override the marker.
    await test('S1 a payload field cannot override the protocol-state marker', async () => {
        const file = 'state/s1.json';
        rm(file);
        const ok = stateStore.persist({
            moduleName: 'probe',
            stateFile: file,
            data: { kind: 'caller-kind', rows: [1, 2, 3] }
        });
        if (ok !== true) return 'persist answered ' + JSON.stringify(ok);
        const disk = readJson(file);
        if (!disk) return 'no parseable state file was written';
        if (disk.kind !== 'vant-protocol-state') {
            return 'the file is unmarked (kind=' + JSON.stringify(disk.kind) + '), so hydrate ignores the rows it holds';
        }
        let applied = null;
        stateStore.hydrate({ moduleName: 'probe', stateFile: file, apply: (d) => { applied = d; } });
        if (!applied || JSON.stringify(applied.rows) !== JSON.stringify([1, 2, 3])) {
            return 'hydrate did not apply the rows: ' + JSON.stringify(applied);
        }
        return true;
    });

    // ------------------------------------------------------------------ S2 ---
    await test('S2 clear() does not announce a delete that did not happen', async () => {
        const file = 'state/s2.json';
        rm(file);
        const seen = [];
        const onCleared = (d) => seen.push(d);
        event.on('state:cleared', onCleared);
        let out;
        try {
            out = stateStore.clear(file);
        } finally {
            event.off('state:cleared', onCleared);
        }
        if (seen.length) {
            return 'emitted state:cleared for a file that never existed (' + JSON.stringify(seen[0].stateFile) + ')' +
                (out === true ? ', and answered true' : '');
        }
        return true;
    });

    // ------------------------------------------------------------------ S3 ---
    // clear() under a read denial: the probe answered before the gate, so the
    // file survived while clear() said otherwise.
    await test('S3 clear() refuses (and keeps the file) when the state cannot be read', async () => {
        const file = 'state/s3.json';
        writeRaw(file, protocolFile('probe', { rows: ['keep-me'] }));
        const before = readRaw(file);
        const script = `
            const sandbox = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'))});
            const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'state-store.js'))});
            sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true });
            let out, threw = null;
            try { out = store.clear('${file}'); } catch (e) { threw = e.code || e.message; }
            console.log('@@' + JSON.stringify({ out, threw }));
        `;
        const line = await runNode(script, { label: 's3', timeoutMs: 30000, env: { ...process.env, VANT_BRAIN: SCRATCH } });
        const reading = JSON.parse(String(line).split('\n').filter((l) => l.startsWith('@@')).pop().slice(2));
        const after = readRaw(file);
        if (after !== before) return 'the unreadable file was deleted anyway (before=' + (before || '').length + 'b, after=' + (after || '').length + 'b)';
        if (reading.out === true) return 'clear() answered true for a state it never read, and the file survived: ' + JSON.stringify(reading);
        return true;
    });

    // ------------------------------------------------------------------ S4 ---
    await test('S4 a merged write does not destroy a state file it could not parse', async () => {
        const file = 'state/s4.json';
        const corrupt = '{"kind":"vant-protocol-state","module":"peer","rows":["peer-row"]';
        writeRaw(file, corrupt);
        let out = null;
        try {
            out = await stateStore.persistMerged({
                moduleName: 'probe',
                stateFile: file,
                merge: () => { throw new Error('merge should never see a torn file'); },
                serialize: () => ({ rows: ['local-row'] })
            });
        } catch (e) { out = { threw: e.message }; }
        const after = readRaw(file);
        if (after !== corrupt) {
            return 'the torn file was replaced (was ' + corrupt.length + 'b, now ' + (after || '').length + 'b) and persistMerged answered ' +
                JSON.stringify(out) + ' - the peer bytes are gone';
        }
        return true;
    });

    // ------------------------------------------------------------------ S5 ---
    await test('S5 a throwing merge() refuses the write instead of dropping the disk rows', async () => {
        const file = 'state/s5.json';
        const peer = protocolFile('probe', { rows: ['peer-row'] });
        writeRaw(file, peer);
        let out = null;
        try {
            out = await stateStore.persistMerged({
                moduleName: 'probe',
                stateFile: file,
                merge: () => { throw new Error('caller merge exploded'); },
                serialize: () => ({ rows: ['local-row'] })
            });
        } catch (e) { out = { threw: e.message }; }
        const disk = readJson(file);
        if (JSON.stringify(disk && disk.rows) === JSON.stringify(['local-row'])) {
            return 'the write proceeded after merge() threw, so the peer row was dropped (disk rows=' +
                JSON.stringify(disk.rows) + ', persistMerged answered ' + JSON.stringify(out) + ')';
        }
        return true;
    });

    // ------------------------------------------------------------------ S6 ---
    await test('S6 a merged write refuses when the state file cannot be READ', async () => {
        const file = 'state/s6.json';
        writeRaw(file, protocolFile('probe', { rows: ['peer-row'] }));
        const before = readRaw(file);
        const script = `
            const sandbox = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'))});
            const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'state-store.js'))});
            sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true });
            (async () => {
                let out, threw = null;
                try {
                    out = await store.persistMerged({
                        moduleName: 'probe',
                        stateFile: '${file}',
                        merge: () => { /* never reached under a denial */ },
                        serialize: () => ({ rows: ['local-row'] })
                    });
                } catch (e) { threw = e.code || e.message; }
                console.log('@@' + JSON.stringify({ out, threw }));
            })();
        `;
        const line = await runNode(script, { label: 's6', timeoutMs: 30000, env: { ...process.env, VANT_BRAIN: SCRATCH } });
        const reading = JSON.parse(String(line).split('\n').filter((l) => l.startsWith('@@')).pop().slice(2));
        const after = readRaw(file);
        if (after !== before) {
            return 'the local snapshot was written over a file this process could not read (' +
                JSON.stringify(readJson(file) && readJson(file).rows) + '), persistMerged answered ' + JSON.stringify(reading);
        }
        return true;
    });

    // ------------------------------------------------------------------ S7 ---
    await test('S7 persistMerged names WHY it refused (persistMergedResult)', async () => {
        if (typeof stateStore.persistMergedResult !== 'function') {
            return 'no result form: persistMerged answers false for lock contention, an unreadable disk, a throwing merge and a write failure alike';
        }
        const file = 'state/s7.json';
        writeRaw(file, '{not json');
        const r = await stateStore.persistMergedResult({
            moduleName: 'probe',
            stateFile: file,
            merge: () => {},
            serialize: () => ({ rows: [] })
        });
        if (!r || r.ok !== false) return 'expected a refusal, got ' + JSON.stringify(r);
        if (typeof r.reason !== 'string' || !r.reason) return 'a refusal carried no reason: ' + JSON.stringify(r);
        const okCase = await stateStore.persistMergedResult({
            moduleName: 'probe',
            stateFile: 'state/s7b.json',
            merge: () => {},
            serialize: () => ({ rows: ['r'] })
        });
        if (!okCase || okCase.ok !== true) return 'a healthy merge did not report ok: ' + JSON.stringify(okCase);
        return true;
    });

    // ------------------------------------------------------------------ S8 ---
    await test('S8 hydrate() names corrupt / unmarked / apply-failed instead of one silent answer', async () => {
        const corrupt = 'state/s8-corrupt.json';
        writeRaw(corrupt, '{not json');
        const unmarked = 'state/s8-unmarked.json';
        writeRaw(unmarked, JSON.stringify({ hello: 'world' }));
        const throwing = 'state/s8-apply.json';
        writeRaw(throwing, protocolFile('probe', { rows: [1] }));

        const a = stateStore.hydrate({ moduleName: 'probe', stateFile: corrupt, apply: () => {} });
        const b = stateStore.hydrate({ moduleName: 'probe', stateFile: unmarked, apply: () => {} });
        const c = stateStore.hydrate({ moduleName: 'probe', stateFile: throwing, apply: () => { throw new Error('apply exploded'); } });
        if (a.reason !== 'corrupt') return 'corrupt answered ' + JSON.stringify(a);
        if (b.reason !== 'unmarked') return 'unmarked answered ' + JSON.stringify(b);
        if (c.reason !== 'apply-failed') return 'a throwing apply() answered ' + JSON.stringify(c) + ' (same shape as a corrupt file)';
        return true;
    });

    // ------------------------------------------------------------- S9 control ---
    await test('S9 control: a valid merge still merges unseen rows and persists', async () => {
        const file = 'state/s9.json';
        writeRaw(file, protocolFile('probe', { rows: ['peer-row'] }));
        const rows = ['local-row'];
        const ok = await stateStore.persistMerged({
            moduleName: 'probe',
            stateFile: file,
            merge: (disk) => { for (const r of disk.rows) if (!rows.includes(r)) rows.push(r); },
            serialize: () => ({ rows })
        });
        const disk = readJson(file);
        if (ok !== true) return 'a healthy merged write refused: ' + JSON.stringify(ok);
        if (!disk || disk.kind !== 'vant-protocol-state') return 'the merged file is not protocol state: ' + JSON.stringify(disk);
        if (JSON.stringify(disk.rows) !== JSON.stringify(['local-row', 'peer-row'])) {
            return 'the peer row was not adopted (rows=' + JSON.stringify(disk.rows) + ')';
        }
        return true;
    });

    // ------------------------------------------------------------- S10 control ---
    await test('S10 control: a clean hydrate still applies with no reason field', async () => {
        const file = 'state/s10.json';
        writeRaw(file, protocolFile('probe', { rows: ['a', 'b'] }));
        let seen = null;
        const out = stateStore.hydrate({ moduleName: 'probe', stateFile: file, apply: (d) => { seen = d; } });
        if (!out.loaded || !out.applied) return 'clean hydrate did not apply: ' + JSON.stringify(out);
        if (!seen || seen.rows.length !== 2) return 'applied payload was ' + JSON.stringify(seen);
        if (out.reason !== undefined) return 'a clean hydrate now carries a reason: ' + JSON.stringify(out.reason);
        return true;
    });

    // ------------------------------------------------------------------ S11 ---
    // A WRITE capability denial is the sandbox saying no, not a broken disk: the
    // catch mapped every throw to 'write-failed', so a caller could not tell
    // "try again" from "you may not". (CI's round-10 census flagged the same
    // catch as a swallowed gate; this pin is the behavioural half of that red.)
    await test('S11 a write capability denial answers capability-denied, not write-failed', async () => {
        const file = 'state/s11.json';
        rm(file);
        writeRaw(file, protocolFile('probe', { rows: ['peer-row'] }));
        const script = `
            const sandbox = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'))});
            const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'state-store.js'))});
            sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });
            (async () => {
                let out, threw = null;
                try {
                    out = await store.persistMergedResult({
                        moduleName: 'probe',
                        stateFile: '${file}',
                        merge: () => { /* never reached under a denial */ },
                        serialize: () => ({ rows: ['local-row'] })
                    });
                } catch (e) { threw = e.code || e.message; }
                console.log('@@' + JSON.stringify({ out, threw }));
            })();
        `;
        const line = await runNode(script, { label: 's11', timeoutMs: 30000, env: { ...process.env, VANT_BRAIN: SCRATCH } });
        const reading = JSON.parse(String(line).split('\n').filter((l) => l.startsWith('@@')).pop().slice(2));
        if (reading.threw) return 'it threw instead of answering a refusal: ' + reading.threw;
        const out = reading.out || {};
        if (out.ok !== false) return 'it did not refuse: ' + JSON.stringify(out);
        if (out.reason !== 'capability-denied') return 'the refusal does not name the gate: ' + JSON.stringify(out);
        const disk = readRaw(file);
        if (!disk || !disk.includes('peer-row')) return 'it wrote over a file the denial should have protected (' + JSON.stringify(readJson(file)) + ')';
        return true;
    });

    for (const f of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's7b', 's8-corrupt', 's8-unmarked', 's8-apply', 's9', 's10', 's11']) rm('state/' + f + '.json');

    console.log(`\n=== state-store truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR:', (e && e.stack) || e);
    process.exit(1);
});
