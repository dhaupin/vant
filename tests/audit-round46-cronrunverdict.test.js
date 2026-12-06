#!/usr/bin/env node
/**
 * Audit round 46 pins - `vant cron run` must report the run it actually had.
 *
 * Measured pre-fix: `bin/cron.js` called `cron.run(id)` WITHOUT awaiting it, so
 * an async handler's promise was never observed and the process left on the
 * old 150 ms timer:
 *   - an async handler that threw after 100 ms printed `Ran job: boom`, rc 0,
 *     and the error was never printed;
 *   - `cron run does-not-exist` printed `Run failed:` and ALSO exited 0, so a
 *     supervisor chaining on the command saw success either way.
 *
 * The CLI's cron module is replaced through a preload hook (`Module._load`), so
 * the real dispatch is measured without arming a timer or shelling out.
 *
 *   R46-C1  async handler throws  -> exit 1, error named, never "Ran job"
 *   R46-C2  unknown id            -> exit 1, "Run failed"
 *   R46-C3  no-handler refusal    -> exit 1 (code named)
 *   R46-C4  slow successful run   -> exit 0 and "Ran job" (CONTROL, and the
 *                                    process waited past the old 150 ms timer)
 *   R46-C5  --help                -> exit 0
 *   R46-C6  failed add (bad spec) -> exit 1 (already honest pre-fix, CONTROL)
 *   R46-C7  unknown subcommand    -> exit 2
 *   R46-C8  remove of a job in another process -> exit 0, informational
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CRON = path.join(ROOT, 'bin', 'cron.js');
const TIMEOUT = 30000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r46cron-'));
process.once('exit', () => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

// The fake cron module the CLI sees. CRON_FAKE_MODE picks the handler shape.
const PRELOAD = path.join(tmp, 'fake-cron.js');
fs.writeFileSync(PRELOAD, `'use strict';
const Module = require('module');
const mode = process.env.CRON_FAKE_MODE || 'sync-ok';

const fake = {
    run(id) {
        if (id === 'missing') return { error: 'Task not found or disabled' };
        if (id === 'handlerless') {
            return { id, error: 'Task "' + id + '" has no handler in this process', code: 'E_CRON_NO_HANDLER' };
        }
        if (mode === 'async-throw') {
            // Settles AFTER the old 150 ms exit timer would have fired.
            return new Promise((_, reject) => setTimeout(() => reject(new Error('boom: async handler exploded')), 300));
        }
        if (mode === 'slow-ok') {
            return new Promise((resolve) => setTimeout(() => resolve({ id, result: 'ok', runs: 7 }), 300));
        }
        return { id, result: 'ok', runs: 1 };
    },
    add(spec) {
        if (spec !== '30s') throw new Error('cron spec must be an interval: "30s"');
        return { id: 'cli.fake.1', scheduled: true };
    },
    list: () => [],
    getStatus: () => ({ enabled: true, tasks: 0 }),
    remove: () => false,
};

const load = Module._load;
Module._load = function (request) {
    if (request === '../lib/cron' || /[\\\\/]lib[\\\\/]cron(\\.js)?$/.test(request)) return fake;
    return load.apply(this, arguments);
};
`);

function run(args, mode) {
    const started = Date.now();
    const r = spawnSync(process.execPath, ['-r', PRELOAD, CRON, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: TIMEOUT,
        env: { ...process.env, CRON_FAKE_MODE: mode || 'sync-ok' },
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: r.stdout || '',
        stderr: r.stderr || '',
        elapsed: Date.now() - started,
        timedOut: r.error && r.error.code === 'ETIMEDOUT',
    };
}

const checks = [];
function check(name, fn) {
    try {
        fn();
        checks.push({ name, ok: true });
        console.log('  ✓ ' + name);
    } catch (e) {
        checks.push({ name, ok: false });
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

// R46-C1 — an async handler that throws is a FAILED run, and the process waits
// long enough to see it.
const thrown = run(['run', 'boom'], 'async-throw');
check('R46-C1 async handler that throws exits 1, names the error, never says "Ran job"', () => {
    assert(!thrown.timedOut, 'child timed out after ' + thrown.elapsed + 'ms (signal ' + thrown.signal + ')');
    assert.strictEqual(thrown.code, 1, 'exit ' + thrown.code + ' for a throwing async handler; stdout=' + JSON.stringify(thrown.stdout));
    assert(/boom: async handler exploded/.test(thrown.stderr), 'the handler error was not printed; stderr=' + JSON.stringify(thrown.stderr));
    assert(!/Ran job/.test(thrown.stdout), 'printed "Ran job" for a failing run; stdout=' + JSON.stringify(thrown.stdout));
});

// R46-C2 — an id the scheduler does not hold is a refusal, not a success.
const unknown = run(['run', 'missing']);
check('R46-C2 an unknown id exits 1 and prints "Run failed"', () => {
    assert.strictEqual(unknown.code, 1, 'exit ' + unknown.code + ' for an unknown id; stdout=' + JSON.stringify(unknown.stdout));
    assert(/Run failed/.test(unknown.stderr), 'no "Run failed" line; stderr=' + JSON.stringify(unknown.stderr));
});

// R46-C3 — a restored (handler-less) task's typed refusal is a failure too.
const handlerless = run(['run', 'handlerless']);
check('R46-C3 a handler-less task exits 1 and names its code', () => {
    assert.strictEqual(handlerless.code, 1, 'exit ' + handlerless.code + '; stdout=' + JSON.stringify(handlerless.stdout));
    assert(/E_CRON_NO_HANDLER/.test(handlerless.stderr), 'the refusal code was not shown; stderr=' + JSON.stringify(handlerless.stderr));
});

// R46-C4 — CONTROL: a successful async run (settling after the old timer) is 0.
const ok = run(['run', 'slow'], 'slow-ok');
check('R46-C4 a slow successful run exits 0 after settling and prints "Ran job"', () => {
    assert.strictEqual(ok.code, 0, 'exit ' + ok.code + ' for a successful run; stderr=' + JSON.stringify(ok.stderr));
    assert(/Ran job: slow/.test(ok.stdout), 'no success line; stdout=' + JSON.stringify(ok.stdout));
    assert(ok.elapsed >= 250, 'the process left before the handler settled (' + ok.elapsed + 'ms)');
});

// R46-C5 — help is usage, not a run.
const help = run(['--help']);
check('R46-C5 --help exits 0 and does not run anything', () => {
    assert.strictEqual(help.code, 0, 'exit ' + help.code);
    assert(/Vant Cron CLI/.test(help.stdout), 'no usage text');
});

// R46-C6 — CONTROL: a bad spec already refused (exit 1) before this round.
const badAdd = run(['add', 'every-5-minutes', 'echo hi']);
check('R46-C6 a failed add exits non-zero', () => {
    assert.notStrictEqual(badAdd.code, 0, 'exit 0 for a rejected spec');
    assert(/interval/.test(badAdd.stderr + badAdd.stdout), 'the refusal reason was not shown; out=' + JSON.stringify(badAdd.stderr || badAdd.stdout));
});

// R46-C7 — an unknown verb is usage 2, not a silent list.
const bogus = run(['frobnicate']);
check('R46-C7 an unknown subcommand exits 2', () => {
    assert.strictEqual(bogus.code, 2, 'exit ' + bogus.code + ' for an unknown subcommand');
});

// R46-C8 — remove of an id that lives in another process is informational.
const removed = run(['remove', 'cli.fake.1']);
check('R46-C8 remove of an absent job is informational (exit 0)', () => {
    assert.strictEqual(removed.code, 0, 'exit ' + removed.code + '; stderr=' + JSON.stringify(removed.stderr));
    assert(/No scheduled job/.test(removed.stderr + removed.stdout), 'nothing said the job was absent');
});

const failed = checks.filter(c => !c.ok);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' round-46 cron-verdict pins passed.');
process.exit(failed.length ? 1 : 0);
