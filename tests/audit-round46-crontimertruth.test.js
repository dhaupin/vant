'use strict';

/**
 * Round 46 — a cron TIMER fire is a run, and it belongs to a brain.
 *
 * T1 (measured before the fix): `_timerBody` called the handler and recorded
 * nothing. Two ticks over 2.6 s left `status()` byte-identical to its
 * schedule()-time answer ({runs:0, nextRun: <past>}) with no task:run /
 * task:completed emitted, so `vant cron status`, the dashboard and QoS all saw
 * a job that had never run. Only manual `run()` settled.
 *
 * T2 (measured before the fix): a job had no brain identity. Scheduled on
 * leakA and switched to leakB, every fire ran against leakB
 * (fire-time brains ['leakB','leakB']); `status()` carried no `brain` key.
 * scheduleEmbed's storage.recent() and scheduleCompute's writes therefore
 * landed on whatever brain the process happened to be on.
 *
 * Every pin runs in a CHILD whose cwd is a throwaway models/ tree (lib/brain
 * anchors models/ at the cwd it is loaded from), so the repo's brains and stack
 * are never touched. Timers are short (1 s) and every child stops cron and
 * exits; nothing is left running.
 *
 * Run: node tests/audit-round46-crontimertruth.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const CRON = path.join(REPO, 'lib', 'cron.js');
const BRAIN = path.join(REPO, 'lib', 'brain.js');
const EVENT = path.join(REPO, 'lib', 'event.js');

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function makeRoot(brains) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r46-cron-'));
    for (const name of brains) {
        fs.mkdirSync(path.join(root, 'models', 'private', name), { recursive: true });
        fs.writeFileSync(path.join(root, 'models', 'private', name, 'identity.md'),
            '# identity.md\n\nNAME: ' + name + '\n');
    }
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
        stack: brains,
        currentBrain: brains[0],
        currentBrainType: 'private'
    }));
    return root;
}

function runRoot(root, body) {
    const r = spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    return r;
}

function lastJson(out) {
    const lines = String(out || '').split('\n').filter((l) => l.startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (e) { /* keep looking */ }
    }
    return null;
}

// ---------------------------------------------------------------- T1a: record

{
    const root = makeRoot(['r46a']);
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        const event = require(${JSON.stringify(EVENT)});
        let events = 0;
        if (event && typeof event.on === 'function') event.on('task:run', (d) => { if (d && d.id === 'tick') events++; });
        let calls = 0;
        cron.schedule({ id: 'tick', interval: 1000, handler: () => { calls++; return 'ok'; } });
        const before = cron.status('tick');
        setTimeout(() => {
            const st = cron.status('tick');
            console.log(JSON.stringify({
                calls, events, before,
                runs: st.runs, lastRun: st.lastRun || 0, nextRun: st.nextRun || 0,
                outcome: st.lastOutcome || null, now: Date.now()
            }));
            cron.stop();
            process.exit(0);
        }, 1300);
    `);
    const d = lastJson(r.stdout);
    check('R46-1: a timer fire is recorded (runs/lastRun/nextRun/lastOutcome)',
        !!d && d.runs >= 1 && d.lastRun > 0 && d.outcome === 'ok' && d.calls >= 1,
        JSON.stringify(d || r.stdout + r.stderr));
    check('R46-2: nextRun advances instead of staying frozen in the past',
        !!d && d.nextRun > d.now && d.nextRun > (d.before && d.before.nextRun ? d.before.nextRun : 0),
        JSON.stringify(d));
    check('R46-3: the fire emits its run event (task:run)',
        !!d && d.events >= 1,
        JSON.stringify(d));
}

// ------------------------------------------------------- T1b: failing handler

{
    const root = makeRoot(['r46b']);
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        cron.schedule({ id: 'boom', interval: 1000, handler: () => { throw new Error('kaboom'); } });
        cron.schedule({ id: 'aboom', interval: 1000, handler: async () => { throw new Error('async-kaboom'); } });
        setTimeout(() => {
            const a = cron.status('boom');
            const b = cron.status('aboom');
            console.log(JSON.stringify({
                sync: { runs: a.runs, failures: a.failures || 0, outcome: a.lastOutcome || null, error: a.lastError || null, nextRun: a.nextRun || 0 },
                async: { runs: b.runs, failures: b.failures || 0, outcome: b.lastOutcome || null, error: b.lastError || null },
                now: Date.now()
            }));
            cron.stop();
            process.exit(0);
        }, 1300);
    `);
    const d = lastJson(r.stdout);
    check('R46-4: a throwing timer handler is an ERROR outcome, not silence',
        !!d && d.sync.failures >= 1 && d.sync.outcome === 'error' && /kaboom/.test(String(d.sync.error)) && d.async.outcome === 'error',
        JSON.stringify(d || r.stdout + r.stderr));
    check('R46-5: a failed fire still advances nextRun',
        !!d && d.sync.nextRun > d.now,
        JSON.stringify(d));
}

// ------------------------------------------------------- T2a: brain is pinned

{
    const root = makeRoot(['leakA', 'leakB']);
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        const brain = require(${JSON.stringify(BRAIN)});
        const fired = [];
        cron.schedule({ id: 'brainwriter', interval: 1000, handler: () => { fired.push(brain.currentBrain()); return 'ok'; } });
        const statusBrain = (cron.status('brainwriter') || {}).brain || null;
        brain.currentBrain('leakB');
        setTimeout(() => {
            console.log(JSON.stringify({
                fired,
                statusBrain,
                after: brain.currentBrain(),
                runs: (cron.status('brainwriter') || {}).runs
            }));
            cron.stop();
            process.exit(0);
        }, 1300);
    `);
    const d = lastJson(r.stdout);
    check('R46-6: a job fires against the brain it was scheduled ON',
        !!d && d.fired.length >= 1 && d.fired.every((b) => b === 'leakA'),
        JSON.stringify(d || r.stdout + r.stderr));
    check('R46-7: the switch is restored after the fire, and status carries the brain',
        !!d && d.after === 'leakB' && d.statusBrain === 'leakA',
        JSON.stringify(d));
}

// ------------------------------------------------- T2b: the brain is gone

{
    const root = makeRoot(['r46c', 'r46cur']);
    const r = runRoot(root, `
        const fs = require('fs');
        const path = require('path');
        const cron = require(${JSON.stringify(CRON)});
        const brain = require(${JSON.stringify(BRAIN)});
        let calls = 0;
        cron.schedule({ id: 'orphan', interval: 1000, handler: () => { calls++; return 'ok'; } });
        fs.rmSync(path.join('models', 'private', 'r46c'), { recursive: true, force: true });
        brain.currentBrain('r46cur');
        setTimeout(() => {
            const st = cron.status('orphan');
            console.log(JSON.stringify({
                calls,
                runs: st.runs,
                refusals: st.refusals || 0,
                outcome: st.lastOutcome || null,
                error: st.lastError || null
            }));
            cron.stop();
            process.exit(0);
        }, 1300);
    `);
    const d = lastJson(r.stdout);
    check('R46-8: a job whose brain was deleted refuses by name instead of writing elsewhere',
        !!d && d.calls === 0 && d.refusals >= 1 && d.outcome === 'refused' && /r46c/.test(String(d.error)),
        JSON.stringify(d || r.stdout + r.stderr));
}

// ------------------------------------------------ controls: manual run + table

{
    const root = makeRoot(['r46d', 'r46e']);
    const r = runRoot(root, `
        const cron = require(${JSON.stringify(CRON)});
        (async () => {
            cron.schedule({ id: 'manual', interval: 60000, handler: async () => 'done' });
            const ok = await cron.run('manual');
            cron.schedule({ id: 'manual-boom', interval: 60000, handler: async () => { throw new Error('nope'); } });
            const bad = await cron.run('manual-boom');
            const stack = cron.getStackCronJobs();
            console.log(JSON.stringify({
                ok,
                bad,
                failedRuns: cron.status('manual-boom').runs,
                shared: stack && stack.byBrain && stack.byBrain.r46d ? !!stack.byBrain.r46d.shared : null,
                note: !!(stack && stack.note)
            }));
            cron.stop();
            process.exit(0);
        })().catch((e) => { console.log('ERR ' + e.message); process.exit(1); });
    `);
    const d = lastJson(r.stdout);
    check('R46-9: manual run() semantics are unchanged (resolve counts, reject does not)',
        !!d && d.ok && d.ok.runs === 1 && d.ok.result === 'done' && d.bad && d.bad.error === 'nope' && d.failedRuns === 0,
        JSON.stringify(d || r.stdout + r.stderr));
    check('R46-10: the shared-table labelling is unchanged',
        !!d && d.shared === true && d.note === true,
        JSON.stringify(d));
}

console.log(failures === 0 ? '\nAll round-46 cron timer pins passed.' : `\n${failures} round-46 pin(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
