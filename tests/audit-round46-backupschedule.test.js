#!/usr/bin/env node
/**
 * Audit round 46 pins — the backup scheduler never armed a single job.
 *
 * `_setupCronSchedules()` called `_cron.schedule(cronExpr, handler, {id})`, but
 * lib/cron.js's `schedule(options)` takes ONE object and parses INTERVAL specs
 * only (cron expressions are explicitly unsupported — docs/operations/cron.md).
 * So schedule() read `{ id: '0 2 * * *' }` as its options and threw "task id is
 * required": the shipped daily/weekly defaults never armed, while start() still
 * printed `[BACKUP] Scheduler started`. `stop()` was broken the same way — it
 * called `job.cancel()`, but schedule()'s envelope is `{id, scheduled}`, so a
 * "stopped" scheduler kept firing.
 *
 *   R46-1  the shipped defaults actually arm in the cron registry — DISCRIMINATING
 *   R46-2  an unarmable schedule is NAMED and start() is not a clean "started"
 *          (returned verdict + stderr), 0 armed = not started — DISCRIMINATING
 *   R46-3  stop() really cancels: a job that fired before stop no longer fires
 *          after it — DISCRIMINATING
 *   R46-4  CONTROL: start() twice is idempotent (no duplicate task)
 *   R46-5  CONTROL: a real backup run still writes its artifact
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const savedCwd = process.cwd();
let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + '\n      ' + (e && e.message ? e.message : e));
    }
}

async function checkAsync(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + '\n      ' + (e && e.message ? e.message : e));
    }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function captureConsole() {
    const stdout = [];
    const stderr = [];
    const realLog = console.log;
    const realErr = console.error;
    console.log = (...a) => { stdout.push(a.join(' ')); };
    console.error = (...a) => { stderr.push(a.join(' ')); };
    return {
        stdout,
        stderr,
        restore() { console.log = realLog; console.error = realErr; }
    };
}

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r46-backup-'));
    process.chdir(tmp);
    // This suite owns its world: it runs in a temp cwd, so the brain roots are
    // <tmp>/models and no ambient brain can resolve. Under the sweep runner
    // VANT_BRAIN pins a scratch brain, `cron.schedule` binds the job to it, and
    // the first fire is refused E_CRON_BRAIN_MISSING - a false RED about the
    // harness, not about the scheduler. Drop the pin.
    delete process.env.VANT_BRAIN;
    // A throwaway artifact needs a password; nothing here is a real secret.
    if (!process.env.VANT_BRAIN_PASSWORD) process.env.VANT_BRAIN_PASSWORD = 'round46-test-only';

    const cron = require(path.join(REPO, 'lib/cron'));
    const backup = require(path.join(REPO, 'lib/backup.js'));
    const BackupScheduler = backup.BackupScheduler || (backup.getInstance().constructor);

    const makeScheduler = (options = {}) => new BackupScheduler({
        activeBrainWatchdog: false,
        backupPath: path.join(tmp, 'backups'),
        ...options
    });

    // R46-1 — the shipped schedules arm in the real cron registry.
    check('R46-1 the shipped daily/weekly defaults actually arm — DISCRIMINATING', () => {
        const s = makeScheduler();
        const cap = captureConsole();
        let verdict;
        try { verdict = s.start(); } finally { cap.restore(); }

        const ids = cron.list().map(t => t.id).sort();
        try {
            assert.ok(ids.includes('backup-daily'), 'backup-daily is not in the cron registry: ' + JSON.stringify(ids));
            assert.ok(ids.includes('backup-weekly'), 'backup-weekly is not in the cron registry: ' + JSON.stringify(ids));
            assert.ok(verdict && verdict.started === true, 'start() did not answer started:true — ' + JSON.stringify(verdict));
            assert.deepStrictEqual((verdict.armed || []).slice().sort(), ['daily', 'weekly']);
            assert.deepStrictEqual(verdict.failed, []);
            assert.ok(cap.stdout.some(l => l.includes('[BACKUP] Scheduler started')), 'no started line: ' + cap.stdout.join(' | '));
        } finally {
            s.stop();
        }
    });

    // R46-2 — an expression the module cannot honour is named, never a clean start.
    check('R46-2 an unarmable schedule is named and is not a clean "started" — DISCRIMINATING', () => {
        const s = makeScheduler({ schedules: [{ id: 'weird', cron: '*/5 * * * *', retention: 2 }] });
        const cap = captureConsole();
        let verdict;
        try { verdict = s.start(); } finally { cap.restore(); }

        try {
            assert.ok(verdict && verdict.started === false, 'start() claimed started over 0 armed schedules — ' + JSON.stringify(verdict));
            assert.strictEqual(verdict.degraded, true);
            assert.strictEqual(verdict.failed.length, 1);
            assert.strictEqual(verdict.failed[0].id, 'weird');
            assert.match(verdict.failed[0].error, /does not parse expressions/);
            assert.ok(!cap.stdout.some(l => l.trim() === '[BACKUP] Scheduler started'),
                'a clean "Scheduler started" line was printed anyway: ' + cap.stdout.join(' | '));
            assert.ok(cap.stderr.some(l => l.includes('NOT started') && l.includes('weird')),
                'the refusal did not name the schedule: ' + cap.stderr.join(' | '));
            assert.ok(!cron.list().some(t => t.id === 'backup-weird'), 'the unarmable task was registered anyway');
        } finally {
            s.stop();
        }
    });

    // R46-3 — stop() cancels for real (the old job.cancel() never existed).
    await checkAsync('R46-3 stop() actually cancels: no fire after stop — DISCRIMINATING', async () => {
        // Force the real cron timer down to 1s so a fire is observable; the
        // scheduler's own call shape is untouched.
        const realSchedule = cron.schedule;
        cron.schedule = (options) => realSchedule({ ...options, interval: 1000 });
        let fires = 0;
        const s = makeScheduler({ schedules: [{ id: 'probe', cron: '0 2 * * *', retention: 2 }] });
        s._runBackup = async () => { fires++; };
        const cap = captureConsole();
        let verdict;
        try {
            verdict = s.start();
        } finally {
            cron.schedule = realSchedule;
            cap.restore();
        }
        try {
            assert.ok(verdict.started === true, 'probe did not arm: ' + JSON.stringify(verdict));
            // Poll for the first fire instead of sleeping a fixed 1300ms: under
            // the parallel runner a starved event loop delivered the 1s tick
            // late and the pin reported 'nothing to stop', which is a false RED.
            const deadline = Date.now() + 6000;
            while (fires < 1 && Date.now() < deadline) await sleep(50);
            assert.ok(fires >= 1, 'the armed job never fired within 6s (' + fires + ') — nothing to stop');
            const stopped = s.stop();
            const afterStop = fires;
            assert.ok(stopped.cancelled.includes('backup-probe'),
                'stop() did not report a cancellation: ' + JSON.stringify(stopped));
            assert.ok(!cron.list().some(t => t.id === 'backup-probe'), 'stop() left backup-probe in the cron registry');
            await sleep(2200);   // two full intervals: a live job would fire twice
            assert.strictEqual(fires, afterStop, 'the job kept firing after stop() (' + fires + ' vs ' + afterStop + ')');
        } finally {
            cron.schedule = realSchedule;
            try { s.stop(); } catch (_) { /* already stopped */ }
        }
    });

    // R46-4 — idempotent start.
    check('R46-4 CONTROL: start() twice is idempotent', () => {
        const s = makeScheduler();
        const cap = captureConsole();
        let first;
        let second;
        try {
            first = s.start();
            second = s.start();
        } finally { cap.restore(); }
        try {
            assert.strictEqual(first.started, true);
            assert.deepStrictEqual(second, { started: true, alreadyRunning: true, armed: ['daily', 'weekly'], failed: [] });
            const ours = cron.list().filter(t => t.id === 'backup-daily');
            assert.strictEqual(ours.length, 1, 'duplicate backup-daily tasks: ' + ours.length);
        } finally { s.stop(); }
    });

    // R46-5 — a normal run still writes its artifact.
    await checkAsync('R46-5 CONTROL: a real backup run still writes its artifact', async () => {
        const s = makeScheduler();
        const cap = captureConsole();
        try { s.start(); } finally { cap.restore(); }
        try {
            await s._runBackup('manual');
            const dir = path.join(tmp, 'backups');
            const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('backup-manual-')) : [];
            assert.ok(files.length >= 1, 'no artifact written (dir contents: '
                + (fs.existsSync(dir) ? fs.readdirSync(dir).join(',') : '(missing)') + ')');
            assert.ok(fs.statSync(path.join(dir, files[0])).size > 0, 'the artifact is empty');
        } finally { s.stop(); }
    });

    process.chdir(savedCwd);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best effort */ }

    console.log(`\n  ${passed} passed, ${failed} failed (round 46 backup scheduler)`);
    process.exit(failed ? 1 : 0);
}

main().catch(e => {
    console.log('  \u2717 suite crashed: ' + (e && e.stack ? e.stack : e));
    process.chdir(savedCwd);
    process.exit(1);
});
