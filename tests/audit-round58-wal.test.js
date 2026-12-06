#!/usr/bin/env node
/**
 * Audit round 58 — the WAL recovery surface must not read a denial as absence.
 *
 *   W1  a journal whose bytes cannot be read is DENIED, not "No WAL journal":
 *       `vant wal --status` exits 1 and says the journal is unreadable.
 *   W2  a non-empty journal with no parseable record is CORRUPT (exit 1), not
 *       `records: 0` (exit 0).
 *   W3  the drill path cannot certify recovery from a journal it could
 *       not read or parse: `--drill` exits 1 and names it.
 *   W4  a REAL journal still reports its pending intent and exits 0 (control).
 *   W5  the library verdict: `pendingVerdict()` names absent/readable/corrupt/
 *       denied, and `destroy()` refuses to erase a journal it could not read.
 *   W6  `compact()` on an oversized journal whose every line is unparseable
 *       reports what it discarded (`corrupt:true`, `dropped:N`).
 *
 * Run: node tests/audit-round58-wal.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');
const { Wal, MAX_LOG_BYTES } = require(path.join(ROOT, 'lib', 'wal'));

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

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const BIN = path.join(ROOT, 'bin', 'wal.js');
const scratch = [];

function newBase(tag) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r58-wal-' + tag + '-'));
    scratch.push(base);
    fs.mkdirSync(path.join(base, '.wal'), { recursive: true });
    return base;
}

function journal(base) { return path.join(base, '.wal', 'wal.log'); }

/** A directory where the journal file should be: exists, but its bytes cannot be read. */
function plantDenied(base) {
    fs.mkdirSync(journal(base), { recursive: true });
}

async function runStatus(base) {
    try {
        const stdout = await runBin(BIN, ['--status', base], { cwd: ROOT, timeoutMs: 20000 });
        return { code: 0, stdout, stderr: '' };
    } catch (e) {
        return { code: e.code, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
}

async function runDrill(base) {
    try {
        const stdout = await runBin(BIN, ['--drill', base], { cwd: ROOT, timeoutMs: 30000 });
        return { code: 0, stdout, stderr: '' };
    } catch (e) {
        return { code: e.code, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
}

(async () => {
    console.log('\n\u23f1 AUDIT ROUND 58 (WAL RECOVERY SURFACE)\n');

    await check('W1 an unreadable journal is DENIED, not "No WAL journal"', async () => {
        const base = newBase('denied');
        plantDenied(base);
        const r = await runStatus(base);
        assert(r.code === 1, 'status exited ' + r.code + ' for an unreadable journal (expected 1): ' + (r.stdout + r.stderr).trim().slice(-200));
        assert(!/No WAL journal/.test(r.stdout), 'an unreadable journal was reported as absent: ' + r.stdout.trim());
        assert(/UNREADABLE|DENIED/.test(r.stdout + r.stderr), 'the denial was not named: ' + (r.stdout + r.stderr).trim().slice(-200));
    });

    await check('W2 a garbage-only journal is CORRUPT, not records: 0', async () => {
        const base = newBase('corrupt');
        fs.writeFileSync(journal(base), 'this is not json\n{"torn":\n');
        const r = await runStatus(base);
        assert(r.code === 1, 'status exited ' + r.code + ' for a corrupt journal (expected 1)');
        assert(/CORRUPT/.test(r.stdout + r.stderr), 'the corruption was not named: ' + (r.stdout + r.stderr).trim().slice(-200));
        assert(!/records: 0/.test(r.stdout), 'a corrupt journal was printed as an empty one: ' + r.stdout.trim());
    });

    await check('W3 --drill refuses to certify an unreadable or corrupt journal', async () => {
        const denied = newBase('drill-denied');
        plantDenied(denied);
        const d = await runDrill(denied);
        assert(d.code === 1, 'drill exited ' + d.code + ' over a denied journal (expected 1): ' + (d.stdout + d.stderr).trim().slice(-200));
        assert(/DENIED|UNREADABLE|denied/.test(d.stdout + d.stderr), 'drill did not name the denial: ' + (d.stdout + d.stderr).trim().slice(-200));

        const corrupt = newBase('drill-corrupt');
        fs.writeFileSync(journal(corrupt), 'garbage\nmore garbage\n');
        const c = await runDrill(corrupt);
        assert(c.code === 1, 'drill exited ' + c.code + ' over a corrupt journal (expected 1)');
        assert(/CORRUPT/.test(c.stdout + c.stderr), 'drill did not name the corruption');
    });

    await check('W4 control: a real journal reports its pending intent and exits 0', async () => {
        const base = newBase('readable');
        fs.writeFileSync(journal(base), JSON.stringify({ ts: Date.now(), op: 'write', file: 'a.txt' }) + '\n');
        const r = await runStatus(base);
        assert(r.code === 0, 'status exited ' + r.code + ' for a readable journal: ' + (r.stdout + r.stderr).trim().slice(-200));
        assert(/records: 1/.test(r.stdout), 'the real record was not counted: ' + r.stdout.trim());
        assert(/pending intents: 1/.test(r.stdout), 'the pending intent was not reported: ' + r.stdout.trim());
    });

    await check('W5 pendingVerdict names the state and reset() refuses an unreadable journal', async () => {
        const absent = newBase('absent');
        fs.rmSync(path.join(absent, '.wal'), { recursive: true, force: true });
        assert(new Wal(absent, { enabled: false }).pendingVerdict().state === 'absent', 'an absent journal was not named absent');

        const readable = newBase('lib-readable');
        fs.writeFileSync(journal(readable), JSON.stringify({ ts: Date.now(), op: 'write', file: 'b.txt' }) + '\n');
        const pv = new Wal(readable, { enabled: false }).pendingVerdict();
        assert(pv.state === 'readable' && pv.count === 1, 'a readable journal was not reported: ' + JSON.stringify(pv));

        const corrupt = newBase('lib-corrupt');
        fs.writeFileSync(journal(corrupt), 'not json\n');
        const cv = new Wal(corrupt, { enabled: false }).pendingVerdict();
        assert(cv.state === 'corrupt' && cv.code === 'WAL_JOURNAL_CORRUPT', 'a corrupt journal was not named: ' + JSON.stringify(cv));

        const denied = newBase('lib-denied');
        plantDenied(denied);
        const w = new Wal(denied, { enabled: false });
        const dv = w.pendingVerdict();
        assert(dv.state === 'denied' && dv.code === 'WAL_JOURNAL_DENIED', 'a denied journal was not named: ' + JSON.stringify(dv));
        assert(w.reset() === false, 'reset() erased a journal it could not read');
        assert(fs.existsSync(path.join(denied, '.wal')), 'reset() removed the unreadable journal despite answering false');
    });

    await check('W6 compact() reports corruption it discarded', async () => {
        const base = newBase('compact');
        const line = 'x'.repeat(64) + '\n';
        const buf = Buffer.alloc(MAX_LOG_BYTES + 8192, line);
        fs.writeFileSync(journal(base), buf);
        const w = new Wal(base, { enabled: false });
        const v = w.compact();
        assert(v && v.compacted === true, 'an oversized garbage journal was not bounded: ' + JSON.stringify(v));
        assert(v.corrupt === true, 'compact() did not name the corruption: ' + JSON.stringify(v));
        assert(Number.isFinite(v.dropped) && v.dropped > 0, 'compact() did not report the dropped lines: ' + JSON.stringify(v));
        assert(!/^x+$/m.test(String(fs.readFileSync(journal(base), 'utf8'))), 'the garbage journal was not cleared');
    });

    for (const base of scratch) { try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* best effort */ } }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
