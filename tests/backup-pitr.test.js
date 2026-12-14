#!/usr/bin/env node
/**
 * Point-in-time restore and retention (vant#590)
 *
 * THE MEASURED GAP. `vant backup restore` took a FILE only. There was no
 * timeline, no "restore to before the bad write at 14:02", and pruning counted
 * artifacts by age alone: `_applyRetention` could delete the newest restorable
 * snapshot because a newer DELTA package pushed it past the retention window.
 * A backup directory could therefore hold nothing an operator could restore.
 *
 * WHAT THIS SUITE GRADES
 *   - `restoreAt(at)` picks the nearest RESTORABLE snapshot at or before `at`,
 *     and names every snapshot newer than that moment (the delta it discards).
 *   - A delta package is not a snapshot and is never chosen.
 *   - `--at` refuses an unparseable timestamp with `E_BACKUP_AT_INVALID`, and
 *     refuses a moment with no snapshot with `E_BACKUP_NO_SNAPSHOT`.
 *   - `_applyRetention` never deletes the last known-good snapshot, even when
 *     it sits past the per-schedule window AND past `maxBackups`.
 *   - Every row carries a sha256 content address.
 *   - The CLI exposes `restore --at <ts>` and `--dry-run`.
 *   - The retention rule and the `--at` semantics are documented.
 *
 * DISCRIMINATION. The selection and pruning pins are behavioural: they build a
 * SYNTHETIC timeline (no brain is written) and fail on the pre-#590 tree
 * because `restoreAt` did not exist and pruning had no protected row. The CLI
 * pin fails pre-fix with "Unknown action" / a missing `--at` in help. The doc
 * pin fails because the page did not exist.
 *
 * Run: node tests/backup-pitr.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const backup = require(path.join(ROOT, 'lib', 'backup'));

const results = { passed: 0, failed: 0 };
async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String(e && e.message ? e.message : e).split('\n')[0]);
    }
}

console.log('\n\u23f1 POINT-IN-TIME RESTORE + RETENTION (vant#590)\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pitr-'));
const sched = backup.getInstance({
    backupPath: root,
    maxBackups: 10,
    schedules: [{ id: 'daily', cron: '0 2 * * *', retention: 7 }]
});

/** Use an isolated artifact directory and reset the knobs for one pin. */
function useDir(name, cfg = {}) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    sched.config.backupPath = dir;
    sched.config.maxBackups = cfg.maxBackups === undefined ? 10 : cfg.maxBackups;
    sched.config.schedules = [{ id: 'daily', cron: '0 2 * * *', retention: cfg.retention === undefined ? 7 : cfg.retention }];
    return dir;
}

/** Write one synthetic artifact. `kind`: json | svg | delta. */
function writeSnapshot(dir, { id = 'daily', ts, kind = 'json' }) {
    const name = kind === 'delta'
        ? `backup-${id}-${ts}.delta.json`
        : `backup-${id}-${ts}.${kind === 'svg' ? 'svg' : 'json'}`;
    const file = path.join(dir, name);
    let body;
    if (kind === 'delta') {
        body = JSON.stringify({ timestamp: ts, backupType: 'incremental', restorable: false, base: 'earlier' });
    } else if (kind === 'svg') {
        body = '<svg xmlns="http://www.w3.org/2000/svg"><!-- vant backup --></svg>';
    } else {
        body = JSON.stringify({
            timestamp: ts,
            version: '0.8.6',
            type: 'vant-horcrux',
            backupType: 'json',
            payload: { brains: {}, marker: name }
        });
    }
    fs.writeFileSync(file, body);
    return file;
}

const names = (rows) => rows.map((r) => path.basename(r.filepath || r.path)).sort();

const T0 = 1700000000000;
const T1 = T0 + 60 * 60 * 1000;
const T2 = T1 + 60 * 60 * 1000;

(async () => {
    // ---------------------------------------------------------------- P1
    await pin('P1 --at picks the nearest snapshot at or before the timestamp', async () => {
        const dir = useDir('p1');
        writeSnapshot(dir, { ts: T0 });
        writeSnapshot(dir, { ts: T1 });
        writeSnapshot(dir, { ts: T2 });
        const calls = [];
        sched.restore = async (p) => { calls.push(p); return { verdict: 'complete' }; };
        const out = await sched.restoreAt(T1 + 1);
        assert.strictEqual(out.snapshot.timestamp, T1, 'chose ' + new Date(out.snapshot.timestamp).toISOString());
        assert.strictEqual(calls.length, 1, 'restore was not called exactly once');
        assert.strictEqual(path.resolve(calls[0]), path.resolve(path.join(dir, `backup-daily-${T1}.json`)));
        assert.strictEqual(out.discarded.length, 1, 'the newer snapshot was not named');
        assert.strictEqual(out.discarded[0].timestamp, T2);
    });

    // ---------------------------------------------------------------- P2
    await pin('P2 a delta package is never chosen as the snapshot', async () => {
        const dir = useDir('p2');
        writeSnapshot(dir, { ts: T0 });
        writeSnapshot(dir, { ts: T1, kind: 'delta' });
        const out = await sched.restoreAt(T0 + 1, { dryRun: true });
        assert.strictEqual(out.snapshot.timestamp, T0, 'a delta was chosen as the snapshot');
        assert.strictEqual(path.extname(out.snapshot.path), '.json');
        assert.strictEqual(out.discarded.length, 1);
        assert.strictEqual(out.discarded[0].type, 'incremental');
    });

    // ---------------------------------------------------------------- P3
    await pin('P3 --dry-run reports the discard list and restores nothing', async () => {
        const dir = useDir('p3');
        writeSnapshot(dir, { ts: T0 });
        writeSnapshot(dir, { ts: T1 });
        writeSnapshot(dir, { ts: T2 });
        let calls = 0;
        sched.restore = async () => { calls++; return { verdict: 'complete' }; };
        const out = await sched.restoreAt(T0 + 1, { dryRun: true });
        assert.strictEqual(calls, 0, 'dry run called restore');
        assert.strictEqual(out.dryRun, true);
        assert.strictEqual(out.verdict, null);
        assert.strictEqual(out.snapshot.timestamp, T0);
        assert.deepStrictEqual(out.discarded.map((d) => d.timestamp), [T2, T1]);
    });

    // ---------------------------------------------------------------- P4
    await pin('P4 a moment with no snapshot refuses with E_BACKUP_NO_SNAPSHOT', async () => {
        const dir = useDir('p4');
        writeSnapshot(dir, { ts: T1 });
        let code = null;
        try { await sched.restoreAt(T0); } catch (e) { code = e.code; }
        assert.strictEqual(code, 'E_BACKUP_NO_SNAPSHOT');
    });

    // ---------------------------------------------------------------- P5
    await pin('P5 an unparseable --at refuses with E_BACKUP_AT_INVALID', async () => {
        useDir('p5');
        let code = null;
        try { await sched.restoreAt('not-a-date'); } catch (e) { code = e.code; }
        assert.strictEqual(code, 'E_BACKUP_AT_INVALID');
    });

    // ---------------------------------------------------------------- P6
    await pin('P6 pruning keeps the last known-good snapshot past the window', async () => {
        const dir = useDir('p6', { retention: 1, maxBackups: 10 });
        writeSnapshot(dir, { ts: T0 });
        writeSnapshot(dir, { ts: T1 });
        writeSnapshot(dir, { ts: T2, kind: 'delta' });
        const out = await sched._applyRetention('daily');
        const left = names(sched.list());
        assert.ok(left.includes(`backup-daily-${T1}.json`), 'the last known-good snapshot was pruned: ' + left.join(', '));
        assert.ok(!left.includes(`backup-daily-${T0}.json`), 'an old snapshot survived the retention window: ' + left.join(', '));
        assert.strictEqual(out.protected.timestamp, T1, 'the protected row was not named');
    });

    // ---------------------------------------------------------------- P7
    await pin('P7 maxBackups never deletes the protected row', async () => {
        const dir = useDir('p7', { retention: 7, maxBackups: 1 });
        writeSnapshot(dir, { ts: T0 });
        writeSnapshot(dir, { ts: T1, kind: 'delta' });
        const out = await sched._applyRetention('daily');
        const left = names(sched.list());
        assert.ok(left.includes(`backup-daily-${T0}.json`), 'the total cap deleted the last known-good snapshot: ' + left.join(', '));
        assert.strictEqual(out.protected.timestamp, T0);
    });

    // ---------------------------------------------------------------- P8
    await pin('P8 every row carries a sha256 content address', async () => {
        const dir = useDir('p8');
        const a = path.join(dir, `backup-daily-${T0}.json`);
        const b = path.join(dir, `backup-json-${T1}.json`);
        const c = path.join(dir, `backup-daily-${T2}.json`);
        fs.writeFileSync(a, '{"same":true}');
        fs.writeFileSync(b, '{"same":true}');
        fs.writeFileSync(c, '{"same":false}');
        const rows = sched.list();
        const byName = (n) => rows.find((r) => path.basename(r.filepath) === n);
        const da = byName(path.basename(a)).digest;
        const db = byName(path.basename(b)).digest;
        const dc = byName(path.basename(c)).digest;
        assert.ok(/^[0-9a-f]{64}$/.test(da || ''), 'digest is not 64 hex: ' + da);
        assert.strictEqual(da, db, 'identical bytes got different addresses');
        assert.notStrictEqual(da, dc, 'different bytes got the same address');
        assert.strictEqual(byName(path.basename(c)).verified, false, 'an unparseable json was marked verified');
    });

    // ---------------------------------------------------------------- P9
    await pin('P9 the retention rule and --at semantics are documented', async () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs', 'operations', 'backups.md'), 'utf8');
        for (const needle of ['--at', 'maxBackups', 'retention', 'last known-good']) {
            assert.ok(doc.includes(needle), 'the page does not mention ' + needle);
        }
    });

    // --------------------------------------------------------------- P10
    await pin('P10 the CLI exposes --at and refuses an empty timeline', async () => {
        const dir = useDir('p10');
        const empty = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'backup.js'), 'restore', '--at', '2020-01-01T00:00:00Z'], {
            cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...process.env }
        });
        assert.notStrictEqual(empty.status, 0, 'an empty timeline exited 0');
        assert(/No restorable snapshot/.test(String(empty.stdout) + String(empty.stderr)), 'the refusal was not named');
        const help = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'backup.js'), '--help'], {
            cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...process.env }
        });
        assert(/--at <ts>/.test(String(help.stdout)), 'help does not name --at');
    });

    fs.rmSync(root, { recursive: true, force: true });
    console.log('\n  ' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    console.error('backup-pitr pins crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
