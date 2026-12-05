#!/usr/bin/env node
/**
 * Audit round 21 pins — CLI surfaces that reported more than they did.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-bins.test.js
 *
 *   R21-B1  `vant events tail --follow` read the flag and never used it: the
 *           output was byte-identical to a plain tail and it exited 0,
 *           while the header promised "polls the sink file every 300ms".
 *   R21-B1b a plain tail still prints the snapshot and exits (CONTROL).
 *   R21-B2  `vant secret set` printed "<type>: set" rc 0 while writing only
 *           a per-process cache — the next process could not read it.
 *   R21-B2b the supported env route still reads (CONTROL).
 *   R21-B2c `vant secret clear` now names the cache instead of implying a
 *           durable wipe.
 *   R21-B3  `vant tempo end <missing>` concatenated a stray fullwidth '?'.
 *   R21-B3b an unknown tempo verb is a usage error (rc 2), not rc 1.
 *
 * Every child is bounded. Self-reporting: exit 1 on any failed pin. Uses a
 * throwaway brain (tests/scratch-brain.js) and throwaway TMPDIRs.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('ag-r21-bins-' + Date.now().toString(36));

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function tmpdir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'r21-' + tag + '-')); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* already gone */ } }

function run(bin, argv, extraEnv) {
    return spawnSync(process.execPath, [path.join(BIN, bin), ...argv], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH_BRAIN, VANT_GATE_QUIET: '1' }, extraEnv || {})
    });
}

async function waitFor(getText, needle, ms, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (getText().includes(needle)) return;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('timed out waiting for ' + label + ' (' + needle + '): ' + getText().slice(0, 200));
}

(async () => {
    console.log('\n\u2699\ufe0f  ROUND 21 — CLI honesty (events follow, secret set, tempo)\n');

    await check('R21-B1 --follow prints an event appended AFTER startup', async () => {
        const dir = tmpdir('events');
        const sinkDir = path.join(dir, 'vant-events');
        fs.mkdirSync(sinkDir, { recursive: true });
        const sink = path.join(sinkDir, 'session-1.jsonl');
        fs.writeFileSync(sink, JSON.stringify({ t: Date.now(), type: 'r21:before', data: { n: 0 } }) + '\n');

        let out = '', err = '';
        const child = spawn(process.execPath, [path.join(BIN, 'events.js'), 'tail', '--follow'], {
            cwd: dir,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: Object.assign({}, process.env, { TMPDIR: dir, VANT_BRAIN: SCRATCH_BRAIN, VANT_GATE_QUIET: '1' })
        });
        child.stdout.on('data', d => { out += d.toString('utf8'); });
        child.stderr.on('data', d => { err += d.toString('utf8'); });
        try {
            await waitFor(() => out, 'r21:before', 8000, 'the initial screen');
            fs.appendFileSync(sink, JSON.stringify({ t: Date.now(), type: 'r21:after', data: { n: 1 } }) + '\n');
            await waitFor(() => out, 'r21:after', 8000, 'the event appended after startup (--follow used to exit first)');
            const code = await new Promise((resolve) => {
                const t = setTimeout(() => resolve('no-exit'), 8000);
                child.once('exit', (c) => { clearTimeout(t); resolve(c); });
                try { child.kill('SIGINT'); } catch (e) { /* already gone */ }
            });
            assert(code === 0, 'SIGINT did not exit cleanly (rc ' + code + '): ' + err.slice(0, 200));
        } finally {
            try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
            rmrf(dir);
        }
    });

    await check('R21-B1b a plain tail still prints the snapshot and exits (CONTROL)', async () => {
        const dir = tmpdir('events1');
        const sinkDir = path.join(dir, 'vant-events');
        fs.mkdirSync(sinkDir, { recursive: true });
        fs.writeFileSync(path.join(sinkDir, 'session-2.jsonl'),
            JSON.stringify({ t: Date.now(), type: 'r21:snapshot', data: {} }) + '\n');
        try {
            const r = run('events.js', ['tail'], { TMPDIR: dir });
            assert(r.status === 0, 'plain tail exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
            assert((r.stdout || '').includes('r21:snapshot'),
                'the snapshot event was not printed: ' + (r.stdout || '').slice(0, 200));
        } finally { rmrf(dir); }
    });

    await check('R21-B2 secret set refuses a persistence it cannot make', async () => {
        const r = run('secret.js', ['set', 'github', 'ghp_r21_testvalue']);
        assert(r.status === 1, 'secret set exited ' + r.status + ' (want 1: nothing was stored)');
        assert(!/github: set/.test(r.stdout || ''),
            'it still printed the success line: ' + (r.stdout || '').slice(0, 160));
        const all = (r.stdout || '') + (r.stderr || '');
        assert(/not persist|per-process/i.test(all),
            'the refusal did not say it cannot persist: ' + all.slice(0, 240));
        assert(/GITHUB_TOKEN/.test(all),
            'the refusal did not name the env key that does work: ' + all.slice(0, 240));
    });

    await check('R21-B2b the env route still reads (CONTROL: get uses GITHUB_TOKEN)', async () => {
        const r = run('secret.js', ['get', 'github'], { GITHUB_TOKEN: 'ghp_control_token_123' });
        assert(r.status === 0, 'secret get exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
        assert(/github:/.test(r.stdout || ''), 'secret get printed no value: ' + (r.stdout || '').slice(0, 160));
    });

    await check('R21-B2c secret clear names the cache, not a durable wipe', async () => {
        const r = run('secret.js', ['clear', 'github']);
        assert(r.status === 0, 'secret clear exited ' + r.status);
        const out = (r.stdout || '').trim();
        assert(!/^github: cleared$/.test(out), 'it still claims a bare durable clear: ' + out.slice(0, 160));
        assert(/cache/i.test(out) && /durable/i.test(out),
            'the clear line does not say cache-only: ' + out.slice(0, 200));
    });

    await check('R21-B3 tempo end names the budget without a stray glyph', async () => {
        const r = run('tempo.js', ['end', 'r21-not-a-budget']);
        assert(r.status === 1, 'tempo end exited ' + r.status + ' (want 1: unknown budget refusal)');
        const all = (r.stdout || '') + (r.stderr || '');
        assert(!all.includes('\u2753'),
            'the stray fullwidth question mark is still there: ' + all.slice(0, 160));
        assert(/Unknown budget: r21-not-a-budget/.test(all),
            'the refusal did not name the id cleanly: ' + all.slice(0, 160));
    });

    await check('R21-B3b an unknown tempo verb is a usage error (rc 2)', async () => {
        const r = run('tempo.js', ['r21-definitely-not-a-verb']);
        assert(r.status === 2, 'tempo unknown verb exited ' + r.status + ' (want 2)');
        assert(/Unknown tempo verb/.test((r.stdout || '') + (r.stderr || '')),
            'no unknown-verb refusal was printed');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
