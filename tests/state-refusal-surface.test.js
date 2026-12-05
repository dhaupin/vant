#!/usr/bin/env node
/**
 * STATE-REFUSAL SURFACE (lib/state-store.js `stateRefusals`, lib/health-report.js `state`)
 * 2026-12-05
 *
 * Wave 7 gave the merged state write a NAMED refusal (persisted | locked |
 * read-denied | disk-corrupt | merge-failed | write-failed | unavailable |
 * capability-denied, plus hydrate's corrupt | unmarked | apply-failed) and then
 * told nobody: the reason reached a console line, so an install whose state file
 * is torn kept refusing every write and the operator had no query for it.
 *
 *   F1  A refused merged write was invisible. It is now readable through
 *       `stateRefusals()` with its module, file, reason and detail.
 *   F2  (control) A clean install records nothing - "no refusal" and "the
 *       surface is missing" must not look the same, so the accessor answers an
 *       empty array and the health row is `ok`.
 *   F3  The health row was absent. A recorded refusal is now a `warn` naming the
 *       file and the reason (never `fail`: the refusal is what protected the
 *       file), and its `data` carries every row.
 *   F4  The registry must not grow without bound: a watcher retrying against a
 *       torn file refuses once a second forever. Past 50 files the oldest file
 *       is dropped, and a repeat refusal for the same file refreshes it rather
 *       than appending.
 *   F5  Recording a refusal, and reading it back, writes NOTHING - the refusal
 *       path must not create a file (that is what refusing means) and the
 *       accessor is read-only.
 *   F6  (control) The rows are copies: a caller editing one cannot edit the
 *       registry.
 *
 * Measured against the reverted lib/state-store.js and lib/health-report.js:
 * 1 passed, 5 failed. F1, F4 and F6 fail because no accessor exists; F2 fails
 * for the same reason (it can only prove "nothing was recorded" through a
 * surface that exists); F3 fails because health has no `state` row at all. F5
 * holds on both trees by construction - the pre-fix code recorded nothing, so
 * there was nothing to leak - and exists to keep this registry from ever writing
 * (a refusal path that writes is the one thing refusing must not do).
 *
 * Run: node tests/state-refusal-surface.test.js
 * (scratch brain qc-statesurface-<pid>, reaped on exit)
 */

'use strict';

const SCRATCH = require('./scratch-brain').scratchBrain('qc-statesurface-' + process.pid.toString(36));
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const healthReport = require(path.join(ROOT, 'lib', 'health-report'));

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
    return path.join(BRAIN_DIR, file);
}
function writeRaw(file, body) {
    fs.mkdirSync(path.dirname(statePath(file)), { recursive: true });
    fs.writeFileSync(statePath(file), body);
}
function readRaw(file) {
    try { return fs.readFileSync(statePath(file), 'utf8'); } catch (e) { return null; }
}
function rm(file) {
    try { fs.rmSync(statePath(file), { force: true }); } catch (e) { /* absent */ }
}
function accessorRows() {
    if (typeof stateStore.stateRefusals !== 'function') return null;
    const rows = stateStore.stateRefusals();
    return Array.isArray(rows) ? rows : null;
}
function healthRow() {
    const report = healthReport.collect();
    return (report.checks || []).find((c) => c.id === 'state') || null;
}
/** A torn protocol-state file: the shape a merged write must refuse. */
function torn(file) {
    rm(file);
    writeRaw(file, '{not json');
}

console.log('\n🧾 STATE-REFUSAL SURFACE (stateRefusals + health row)\n');

(async () => {
    // ------------------------------------------------------------------ F2 ---
    // F2 runs FIRST: the health row is per process, so "no refusal recorded" can
    // only be observed before anything has refused.

    await test('F2 (control) a clean install records no refusal and the row is ok', async () => {
        const rows = accessorRows();
        if (!rows) return 'no stateRefusals() accessor on lib/state-store.js';
        const file = 'state/f2-clean.json';
        rm(file);
        const out = await stateStore.persistMergedResult({
            moduleName: 'probe-f2',
            stateFile: file,
            merge: () => {},
            serialize: () => ({ rows: ['ok'] }),
        });
        if (!out || out.ok !== true) return 'the healthy write refused: ' + JSON.stringify(out);
        if (rows.some((r) => r.stateFile === file)) return 'a successful write left a refusal row';
        const row = healthRow();
        if (!row) return 'health has no state row at all';
        if (row.status !== 'ok') return 'a clean write still warns: ' + JSON.stringify(row);
        return true;
    });

    // ------------------------------------------------------------------ F1 ---
    await test('F1 a refused merged write is readable with its reason', async () => {
        if (!accessorRows()) return 'no stateRefusals() accessor on lib/state-store.js - a refusal is a console line only';
        const file = 'state/f1.json';
        torn(file);
        const out = await stateStore.persistMergedResult({
            moduleName: 'probe-f1',
            stateFile: file,
            merge: () => { /* never reached on a torn file */ },
            serialize: () => ({ rows: ['local-row'] }),
        });
        if (!out || out.ok !== false) return 'the torn file was not refused: ' + JSON.stringify(out);
        if (out.reason !== 'disk-corrupt') return 'unexpected refusal reason: ' + JSON.stringify(out);
        const row = accessorRows().find((r) => r.stateFile === file);
        if (!row) return 'the refusal is not readable through stateRefusals(): ' + JSON.stringify(accessorRows());
        if (row.reason !== 'disk-corrupt') return 'the row does not carry the reason: ' + JSON.stringify(row);
        if (row.module !== 'probe-f1') return 'the row does not carry the module: ' + JSON.stringify(row);
        if (typeof row.at !== 'number' || row.at <= 0) return 'the row has no timestamp: ' + JSON.stringify(row);
        if (readRaw(file) !== '{not json') return 'the torn bytes were not preserved';
        return true;
    });

    // ------------------------------------------------------------------ F6 ---
    await test('F6 (control) the rows are copies, not the registry itself', async () => {
        const rows = accessorRows();
        if (!rows) return 'no stateRefusals() accessor on lib/state-store.js';
        const file = 'state/f1.json';
        const before = rows.find((r) => r.stateFile === file);
        if (!before) return 'F1 no longer has a row to test against';
        before.reason = 'edited-by-caller';
        const after = accessorRows().find((r) => r.stateFile === file);
        if (!after) return 'the row vanished after a caller edit';
        if (after.reason === 'edited-by-caller') return 'the accessor handed out the live registry row';
        return true;
    });

    // ------------------------------------------------------------------ F3 ---
    await test('F3 health warns with the file and the reason, never fails', async () => {
        const file = 'state/f3.json';
        torn(file);
        await stateStore.persistMergedResult({
            moduleName: 'probe-f3',
            stateFile: file,
            merge: () => {},
            serialize: () => ({ rows: ['local-row'] }),
        });
        const row = healthRow();
        if (!row) return 'health has no state row - the refusal is still invisible to the operator';
        if (row.status === 'fail') return 'a refusal was reported as a FAIL (it protected the file): ' + JSON.stringify(row);
        if (row.status !== 'warn') return 'a recorded refusal is not a warn: ' + JSON.stringify(row);
        if (!row.detail.includes(file)) return 'the row does not name the state file: ' + row.detail;
        if (!row.detail.includes('disk-corrupt')) return 'the row does not name the reason: ' + row.detail;
        const data = row.data || {};
        if (!Array.isArray(data.refusals) || !data.refusals.some((r) => r.stateFile === file && r.reason === 'disk-corrupt')) {
            return 'the row carries no structured refusals: ' + JSON.stringify(data);
        }
        if (data.count !== data.refusals.length) return 'count disagrees with the rows: ' + JSON.stringify({ count: data.count, rows: data.refusals.length });
        return true;
    });

    // ------------------------------------------------------------------ F5 ---
    await test('F5 recording and reading a refusal writes nothing', async () => {
        const file = 'state/f5.json';
        torn(file);
        const before = { body: readRaw(file), mtime: fs.statSync(statePath(file)).mtimeMs };
        const listingBefore = fs.readdirSync(STATE_DIR).sort();
        await stateStore.persistMergedResult({
            moduleName: 'probe-f5',
            stateFile: file,
            merge: () => {},
            serialize: () => ({ rows: ['local-row'] }),
        });
        accessorRows();
        healthRow();
        const after = { body: readRaw(file), mtime: fs.statSync(statePath(file)).mtimeMs };
        const listingAfter = fs.readdirSync(STATE_DIR).sort();
        if (after.body !== before.body) return 'the refusal rewrote the file it refused to touch';
        if (after.mtime !== before.mtime) return 'the refusal touched the file it refused to touch';
        if (JSON.stringify(listingAfter) !== JSON.stringify(listingBefore)) {
            return 'the refusal/accessor created files: ' + JSON.stringify({ added: listingAfter.filter((f) => !listingBefore.includes(f)) });
        }
        return true;
    });

    // ------------------------------------------------------------------ F4 ---
    // Run LAST: this pin deliberately overflows the bounded registry.
    await test('F4 the registry is bounded at 50 files and refreshes a repeat refusal', async () => {
        if (!accessorRows()) return 'no stateRefusals() accessor on lib/state-store.js';
        const total = 60;
        for (let i = 0; i < total; i++) {
            const file = 'state/f4-' + i + '.json';
            torn(file);
            await stateStore.persistMergedResult({
                moduleName: 'probe-f4',
                stateFile: file,
                merge: () => {},
                serialize: () => ({ rows: [i] }),
            });
        }
        const rows = accessorRows();
        if (rows.length > 50) return 'the registry grew past its bound: ' + rows.length + ' rows';
        const kept = rows.filter((r) => /^state\/f4-\d+\.json$/.test(r.stateFile));
        if (kept.length !== 50) return 'expected the last 50 files, got ' + kept.length;
        if (!kept.some((r) => r.stateFile === 'state/f4-59.json')) return 'the newest refusal was evicted';
        if (kept.some((r) => r.stateFile === 'state/f4-0.json')) return 'the oldest refusal was not evicted';

        // A repeat refusal for one file must refresh it, not append a second row.
        torn('state/f4-10.json');
        await stateStore.persistMergedResult({
            moduleName: 'probe-f4-again',
            stateFile: 'state/f4-10.json',
            merge: () => {},
            serialize: () => ({ rows: [10] }),
        });
        const again = accessorRows().filter((r) => r.stateFile === 'state/f4-10.json');
        if (again.length !== 1) return 'a repeat refusal appended a row: ' + again.length;
        if (again[0].module !== 'probe-f4-again') return 'the repeat refusal did not refresh the row: ' + JSON.stringify(again[0]);
        return true;
    });

    for (const f of fs.readdirSync(STATE_DIR)) rm(path.join('state', f));

    console.log(`\n=== state-refusal surface: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR:', (e && e.stack) || e);
    process.exit(1);
});
