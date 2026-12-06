'use strict';

/**
 * Round 51 — a cron job that did not run must not report that it did, and a
 * hung job must not own the queue forever.
 *
 * C1 (measured pre-fix): `add()`'s handler caught every `execFileSync` failure
 *     and RETURNED `{error}`, so `run()` settled it as a clean run:
 *     `{runs:1, failures:0, lastOutcome:null}` for a command that does not
 *     exist, with `task:completed` emitted and `task:failed` never.
 * C2 (measured pre-fix): manual `run()` bumped `runs` but left lastRun,
 *     lastOutcome, lastError and nextRun at their schedule()-time values, so
 *     `vant cron status` said "never ran" after a manual run.
 * C3 (measured pre-fix): no in-flight guard, so an interval shorter than the
 *     handler ran the same job three times at once (`maxConcurrent:3`) and
 *     nothing recorded the overlap.
 * C4 (measured pre-fix): `JobWorker` had no per-job deadline and never pruned:
 *     one never-resolving handler blocked every later job forever, and 200
 *     completed jobs left 200 rows in a worker that lives with the process.
 * C5 (measured pre-fix): `cmd.split(' ')` cut quoted arguments in half, and an
 *     unterminated quote was scheduled instead of refused.
 *
 * Every pin runs in a CHILD whose cwd is a throwaway models/ tree (lib/brain
 * anchors models/ at the cwd it is loaded from), so the repo's brains and stack
 * are never touched. Timers are short, every child stops cron, and each spawn
 * carries a numeric timeout.
 *
 * Run: node tests/audit-round51-cron.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const CRON = path.join(REPO, 'lib', 'cron.js');

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function makeRoot(brain) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r51-cron-'));
    fs.mkdirSync(path.join(root, 'models', 'private', brain), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'private', brain, 'identity.md'),
        '# identity.md\n\nNAME: ' + brain + '\n');
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
        stack: [brain],
        currentBrain: brain,
        currentBrainType: 'private'
    }));
    return root;
}

function runRoot(root, body) {
    const r = spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000
    });
    return r;
}

function lastJson(stdout) {
    const lines = String(stdout || '').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (e) { /* keep walking */ }
    }
    return null;
}

// ------------------------------------------------ C1/C2/C5: add + manual run

{
    const root = makeRoot('r51a');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            const out = {};

            const add = cron.add('60s', 'definitely-not-a-command-r51-xyz');
            out.addId = add.id;
            out.addScheduled = add.scheduled;
            out.badRun = await cron.run(add.id);
            out.badStatus = cron.status(add.id);
            cron.cancel(add.id);

            cron.schedule({ id: 'manual-ok', interval: 60000, handler: () => 'done' });
            out.okRun = await cron.run('manual-ok');
            out.okStatus = cron.status('manual-ok');
            cron.cancel('manual-ok');

            cron.schedule({ id: 'manual-boom', interval: 60000, handler: () => { throw new Error('kaboom'); } });
            out.boomRun = await cron.run('manual-boom');
            out.boomStatus = cron.status('manual-boom');
            cron.cancel('manual-boom');

            const quoted = cron.add('60s', "printf 'a b'");
            out.quotedRun = await cron.run(quoted.id);
            cron.cancel(quoted.id);

            try {
                cron.add('60s', 'echo "unclosed');
                out.unterminated = 'scheduled';
            } catch (e) {
                out.unterminated = e.message;
            }

            cron.stop();
            process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `);
    const d = lastJson(r.stdout);
    check('C1: a command that never executed is a failure, not a clean run',
        !!d && d.badStatus && d.badStatus.failures === 1 && d.badStatus.lastOutcome === 'error'
            && d.badStatus.runs === 0 && /ENOENT/.test(String(d.badStatus.lastError))
            && !!(d.badRun && d.badRun.error),
        'status=' + JSON.stringify(d && d.badStatus) + ' run=' + JSON.stringify(d && d.badRun) + ' rc=' + r.status + ' stderr=' + r.stderr);
    check('C2: a manual run records lastRun/lastOutcome/nextRun',
        !!d && d.okStatus && d.okStatus.runs === 1 && d.okStatus.lastRun > 0
            && d.okStatus.lastOutcome === 'ok' && d.okStatus.nextRun > d.okStatus.lastRun,
        JSON.stringify(d && d.okStatus));
    check('C2b: a manual failure records failures/lastOutcome but is still not a run',
        !!d && d.boomStatus && d.boomStatus.failures === 1 && d.boomStatus.lastOutcome === 'error'
            && d.boomStatus.runs === 0 && /kaboom/.test(String(d.boomStatus.lastError)),
        JSON.stringify(d && d.boomStatus));
    check('C5: a quoted argument survives the split (no shell)',
        !!d && d.quotedRun && d.quotedRun.result && d.quotedRun.result.out === 'a b',
        JSON.stringify(d && d.quotedRun));
    check('C5b: an unterminated quote is refused by name, not scheduled',
        !!d && /unterminated/.test(String(d.unterminated)),
        JSON.stringify(d && d.unterminated));
}

// ------------------------------------------------ C3: overlapping fires

{
    const root = makeRoot('r51b');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            let concurrent = 0, max = 0, calls = 0;
            cron.schedule({ id: 'overlap', interval: 1000, handler: async () => {
                calls++;
                concurrent++;
                max = Math.max(max, concurrent);
                await new Promise((res) => setTimeout(res, 1400));
                concurrent--;
                return 'ok';
            }});
            await new Promise((res) => setTimeout(res, 2500));
            const status = cron.status('overlap');
            cron.stop();
            process.stdout.write(JSON.stringify({ max, calls, status }) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `);
    const d = lastJson(r.stdout);
    check('C3: a tick never overlaps the previous one',
        !!d && d.max === 1,
        'maxConcurrent=' + (d && d.max) + ' rc=' + r.status + ' stderr=' + r.stderr);
    check('C3b: the skipped tick is recorded, not silently dropped',
        !!d && d.status && d.status.overlaps >= 1 && d.status.lastSkip === 'overlap',
        JSON.stringify(d && d.status));
    check('C3c: a skipped tick does not rewrite the last real outcome',
        !!d && d.status && d.status.lastOutcome === 'ok',
        JSON.stringify(d && d.status));
}

// ------------------------------------------------ C4: JobWorker deadline + retention

{
    const root = makeRoot('r51c');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            const w = new cron.JobWorker({ timeoutMs: 150 });
            let secondRan = false;
            w.add('hang', () => new Promise(() => {}));
            w.add('after', async () => { secondRan = true; });
            await new Promise((res) => setTimeout(res, 600));
            const hung = w.stats();

            const w2 = new cron.JobWorker({ maxCompleted: 5 });
            for (let i = 0; i < 20; i++) w2.add('job-' + i, async () => i);
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline && w2.stats().pending > 0) {
                await new Promise((res) => setTimeout(res, 20));
            }
            const retained = w2.stats();
            process.stdout.write(JSON.stringify({ secondRan, hung, retained }) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `);
    const d = lastJson(r.stdout);
    check('C4: one hung job no longer blocks the queue',
        !!d && d.secondRan === true && d.hung && d.hung.running === 0,
        'secondRan=' + (d && d.secondRan) + ' stats=' + JSON.stringify(d && d.hung) + ' rc=' + r.status + ' stderr=' + r.stderr);
    check('C4b: the hung job is settled as timed out, with its code',
        !!d && d.hung && d.hung.failed === 1 && d.hung.timedOut === 1,
        JSON.stringify(d && d.hung));
    check('C4c: settled jobs are pruned to maxCompleted and the prune is reported',
        !!d && d.retained && d.retained.total === 5 && d.retained.completed === 5
            && d.retained.pruned === 15,
        JSON.stringify(d && d.retained));
}

console.log(failures === 0
    ? '\n=== round 51 cron: all pins passed ==='
    : `\n=== round 51 cron: ${failures} pin(s) failed ===`);
process.exit(failures === 0 ? 0 : 1);
