'use strict';

/**
 * Round 52 - the two scheduled jobs that could never fail.
 *
 * Round 51 made `add()`, `run()` and the timer path honest. The same
 * swallowed-error class was still open one layer up, in the handlers
 * `scheduleCompute()` and `scheduleEmbed()` build:
 *
 * C1 (measured pre-fix): `scheduleCompute` called `compute.eval`, which does
 *     not exist (the module exports evaluate/invoke/run), so EVERY scheduled
 *     compute job threw `compute.eval is not a function` - and its catch
 *     returned `{error}`, which the settle path recorded as a clean run:
 *     `{runs:1, failures:0, lastOutcome:'ok'}` with the failure in the payload.
 * C2 (measured pre-fix): a compute refusal (unknown language) took the same
 *     path: `{runs:1, failures:0, lastOutcome:'ok'}` instead of a failure.
 * C4 (measured pre-fix): an embedding provider that throws mid-pass produced
 *     `{runs:1, failures:0, lastOutcome:'ok'}` with `{error:'provider down'}`,
 *     and no `task:failed`.
 * C5 (measured pre-fix): the timer path inherited the same lie.
 *
 * Pins run in a CHILD whose cwd is a throwaway models/ tree (lib/brain anchors
 * models/ at its cwd), and the embed/storage modules are replaced through
 * require.cache inside that child so no provider or network is needed. Every
 * child stops cron and carries a numeric timeout.
 *
 * Run: node tests/audit-round52-cron.test.js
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r52-cron-'));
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
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60000
    });
}

function lastJson(stdout) {
    const lines = String(stdout || '').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (e) { /* keep walking */ }
    }
    return null;
}

// ---------------------------------------------------------- compute + embed

{
    const root = makeRoot('r52a');
    const r = runRoot(root, `
        const path = require('path');
        const REPO = ${JSON.stringify(REPO)};
        const cron = require(${JSON.stringify(CRON)});

        // No provider, no network: the embed/storage seams are replaced before
        // the lazily-required module is loaded by the handler.
        function stub(spec, exports) {
            const file = require.resolve(spec);
            require.cache[file] = { id: file, filename: file, loaded: true, exports };
            return file;
        }

        (async () => {
            const out = {};

            // C1: a compute job that CAN succeed must report its answer.
            const ok = cron.scheduleCompute('calc', '1+1', { interval: 60000, lang: 'node' });
            out.okRun = await cron.run(ok.id);
            out.okStatus = cron.status(ok.id);
            cron.cancel(ok.id);

            // C2: a compute refusal is a failure, not a clean run.
            const bad = cron.scheduleCompute('badlang', '1+1', { interval: 60000, lang: 'cobol' });
            out.badRun = await cron.run(bad.id);
            out.badStatus = cron.status(bad.id);
            cron.cancel(bad.id);

            // C3/C4: embedding pass - one control, one failure.
            stub(path.join(REPO, 'lib', 'storage'), {
                recent: async () => [{ id: 'i1', content: 'hello' }]
            });
            stub(path.join(REPO, 'lib', 'embed'), { generate: async () => [0.1, 0.2] });
            const embOk = cron.scheduleEmbed('emb-ok', { interval: 60000 });
            out.embOkRun = await cron.run(embOk.id);
            out.embOkStatus = cron.status(embOk.id);
            cron.cancel(embOk.id);

            stub(path.join(REPO, 'lib', 'embed'), {
                generate: async () => { throw new Error('provider down'); }
            });
            const events = [];
            cron.on('task:failed', (e) => events.push(e));
            const emb = cron.scheduleEmbed('emb-bad', { interval: 60000 });
            out.embRun = await cron.run(emb.id);
            out.embStatus = cron.status(emb.id);
            out.embFailedEvents = events.filter((e) => e && e.id === 'emb-bad').length;
            cron.cancel(emb.id);

            // C5: the TIMER path inherits the same verdict. schedule() refuses
            // an interval under 1000ms (measured), so one real tick is the
            // shortest honest way to grade the timer body.
            const timer = cron.scheduleEmbed('emb-timer', { interval: 1000 });
            await new Promise((resolve) => setTimeout(resolve, 1400));
            out.timerStatus = cron.status(timer.id);
            cron.cancel(timer.id);

            cron.stop();
            process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
        })().catch((e) => {
            process.stdout.write('ERR ' + e.message + '\\n', () => process.exit(1));
        });
    `);
    const d = lastJson(r.stdout);
    if (!d) {
        // No verdict at all is a pin failure worth diagnosing, not a silent
        // `null` in every assertion message.
        console.log('child stdout:\n' + String(r.stdout || '').trim());
        console.log('child stderr:\n' + String(r.stderr || '').trim());
    }

    check('C1: a scheduled compute job reports the answer it computed',
        !!d && d.okRun && d.okRun.result && d.okRun.result.error === undefined
            && String(d.okRun.result.stdout).trim() === '2'
            && d.okStatus && d.okStatus.runs === 1 && d.okStatus.failures === 0,
        JSON.stringify(d && { run: d.okRun, status: d.okStatus }));

    check('C2: a compute refusal is a failure, not a clean run',
        !!d && d.badStatus && d.badStatus.failures === 1 && d.badStatus.lastOutcome === 'error'
            && d.badStatus.runs === 0
            && /No connector for language/i.test(String(d.badStatus.lastError))
            && !!(d.badRun && d.badRun.error),
        JSON.stringify(d && { run: d.badRun, status: d.badStatus }));

    check('C3: a vectorize pass that works still reports its count (control)',
        !!d && d.embOkRun && d.embOkRun.result && d.embOkRun.result.vectorized === 1
            && d.embOkRun.result.error === undefined
            && d.embOkStatus && d.embOkStatus.runs === 1 && d.embOkStatus.failures === 0,
        JSON.stringify(d && { run: d.embOkRun, status: d.embOkStatus }));

    check('C4: a provider failure is a failed fire, with task:failed and the item named',
        !!d && d.embStatus && d.embStatus.failures === 1 && d.embStatus.lastOutcome === 'error'
            && d.embStatus.runs === 0
            && /provider down/.test(String(d.embStatus.lastError))
            && /after 0 of 1 item\(s\)/.test(String(d.embStatus.lastError))
            && d.embFailedEvents === 1,
        JSON.stringify(d && { run: d.embRun, status: d.embStatus, events: d.embFailedEvents }));

    check('C5: the timer path records the same failure instead of a clean tick',
        !!d && d.timerStatus && d.timerStatus.failures >= 1
            && d.timerStatus.lastOutcome === 'error'
            && d.timerStatus.runs === 0,
        JSON.stringify(d && d.timerStatus));
}

console.log('');
console.log(failures === 0 ? '=== round 52 cron: all pins passed ===' : `=== round 52 cron: ${failures} FAILED ===`);
process.exit(failures === 0 ? 0 : 1);
