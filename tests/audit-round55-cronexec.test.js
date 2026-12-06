'use strict';

/**
 * Round 55 — a scheduled shell command must not own the event loop, and a
 * command that never returns must settle instead of holding the job forever.
 *
 * E1 (measured pre-fix): `add()` ran its command through `execFileSync`, so a
 *     fire blocked the whole process for the command's runtime (60s cap): a
 *     50ms heartbeat pinned at ~600ms max gap while a 600ms command ran - no
 *     other timer, lease renewal or lock release could happen meanwhile.
 *     After the fix the same run keeps the loop breathing (gap ~50ms) while
 *     still taking the command's full duration.
 * E2 (measured pre-fix): no command deadline was observable. A command child
 *     that outlives its bound must settle as a TIMEOUT (`failures`, `timeouts`,
 *     `lastTimedOut`, `code:'E_CRON_COMMAND_TIMEOUT'`), release the in-flight
 *     guard, and let the next tick fire - not be skipped as an overlap forever.
 * E3 (control, holds both ways): a command that succeeds still reports its
 *     output, a non-existent binary still fails with ENOENT and is not counted
 *     as a run, and quoted argv still arrives as one argument.
 *
 * Every pin runs in a CHILD rooted at a throwaway models/ tree (lib/brain
 * anchors models/ at the cwd it is loaded from), so the repo's brains and
 * stack are never touched. Each spawn carries a numeric timeout.
 *
 * Run: node tests/audit-round55-cronexec.test.js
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r55-cron-'));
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

function runRoot(root, body, timeoutMs) {
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: timeoutMs || 30000
    });
}

function lastJson(stdout) {
    const lines = String(stdout || '').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (e) { /* keep walking */ }
    }
    return null;
}

// ------------------------------------------------- E1: the loop stays alive

{
    const root = makeRoot('r55a');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            const out = {};
            const job = cron.add('60s', 'sleep 0.6');
            out.id = job.id;
            out.scheduled = job.scheduled;

            const gaps = [];
            let last = Date.now();
            const hb = setInterval(() => { const n = Date.now(); gaps.push(n - last); last = n; }, 50);

            const t0 = Date.now();
            out.result = await cron.run(job.id);
            out.elapsed = Date.now() - t0;
            clearInterval(hb);
            out.maxGap = gaps.length ? Math.max.apply(null, gaps) : -1;
            out.ticks = gaps.length;
            out.status = cron.status(job.id);
            cron.cancel(job.id);
            cron.stop();
            process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `);
    const out = lastJson(r.stdout);
    check('E1 the pinned command really ran (control)',
        !!out && out.status && out.status.runs === 1 && out.status.lastOutcome === 'ok',
        out ? JSON.stringify(out.status) : 'child output: ' + String(r.stdout || r.stderr).slice(-200));
    check('E1 a 50ms heartbeat kept firing during a 600ms command',
        !!out && out.ticks >= 5 && out.maxGap >= 0 && out.maxGap < 250,
        out ? 'ticks=' + out.ticks + ' maxGap=' + out.maxGap + 'ms elapsed=' + out.elapsed + 'ms' : 'no verdict');
    check('E1 the run still took the command duration (it is not skipped)',
        !!out && out.elapsed >= 500,
        out ? 'elapsed=' + out.elapsed + 'ms' : 'no verdict');
}

// ------------------------------------------- E2: a hung command settles

{
    const root = makeRoot('r55b');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            const out = {};
            // The timer path: 1s interval, a command bounded to 200ms.
            const job = cron.add('1s', 'sleep 5', { timeoutMs: 200 });
            out.id = job.id;
            await new Promise((resolve) => setTimeout(resolve, 2500));
            out.status = cron.status(job.id);
            const failedEvents = [];
            cron.on('task:failed', (e) => failedEvents.push(e && e.code));
            // A second bound-check through the manual path, on a fresh id.
            const manual = cron.add('60s', 'sleep 5', { timeoutMs: 150 });
            const t0 = Date.now();
            out.manual = await cron.run(manual.id);
            out.manualElapsed = Date.now() - t0;
            out.manualStatus = cron.status(manual.id);
            cron.cancel(manual.id);
            cron.cancel(job.id);
            cron.stop();
            process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `, 20000);
    const out = lastJson(r.stdout);
    const st = out && out.status;
    check('E2 a hung command settles as a timeout, not a success',
        !!st && st.runs === 0 && (st.failures || 0) >= 1 && (st.timeouts || 0) >= 1
        && st.lastOutcome === 'error' && st.lastTimedOut > 0,
        st ? JSON.stringify(st) : 'no status');
    check('E2 the timeout is named, not a generic failure',
        !!st && /timed out/i.test(String(st.lastError)) && st.inFlight === false,
        st ? 'lastError=' + st.lastError + ' inFlight=' + st.inFlight : 'no status');
    check('E2 a later tick fires again instead of being skipped as overlap forever',
        !!st && st.overlaps === 0 && (st.failures || 0) >= 2,
        st ? 'overlaps=' + st.overlaps + ' failures=' + st.failures : 'no status');
    check('E2 the manual path settles the same timeout verdict',
        !!out && out.manual && out.manual.code === 'E_CRON_COMMAND_TIMEOUT'
        && out.manualElapsed >= 120 && out.manualElapsed < 3000
        && out.manualStatus && out.manualStatus.timeouts === 1,
        out ? JSON.stringify({ result: out.manual, elapsed: out.manualElapsed, status: out.manualStatus }) : 'no verdict');
}

// --------------------------------------------------- E3: the old contract holds

{
    const root = makeRoot('r55c');
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            const out = {};
            const ok = cron.add('60s', "printf 'a b'");
            out.okRun = await cron.run(ok.id);
            out.okStatus = cron.status(ok.id);
            cron.cancel(ok.id);

            const bad = cron.add('60s', 'definitely-not-a-command-r55-xyz');
            out.badRun = await cron.run(bad.id);
            out.badStatus = cron.status(bad.id);
            cron.cancel(bad.id);

            const noWord = (() => { try { cron.add('60s', '   '); return 'scheduled'; } catch (e) { return e.message; } })();
            out.noWord = noWord;
            try { cron.add('60s', 'echo "unclosed'); out.unterminated = 'scheduled'; }
            catch (e) { out.unterminated = e.message; }

            cron.stop();
            process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
        })().catch((e) => { process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1)); });
    `);
    const out = lastJson(r.stdout);
    check('E3 a successful command reports its output',
        !!out && out.okRun && out.okRun.result && String(out.okRun.result.out) === 'a b'
        && out.okStatus.runs === 1,
        out ? JSON.stringify({ run: out.okRun, status: out.okStatus }) : 'no verdict');
    check('E3 a missing binary is a failure, not a run, and names ENOENT',
        !!out && out.badStatus && out.badStatus.runs === 0 && (out.badStatus.failures || 0) === 1
        && /ENOENT/.test(String(out.badStatus.lastError)),
        out ? JSON.stringify(out.badStatus) : 'no verdict');
    check('E3 an empty command and an unterminated quote are still refused',
        !!out && out.noWord !== 'scheduled' && out.unterminated !== 'scheduled',
        out ? JSON.stringify({ noWord: out.noWord, unterminated: out.unterminated }) : 'no verdict');
}

console.log('\n' + (failures ? failures + ' FAILED' : 'all pins passed'));
process.exit(failures ? 1 : 0);
