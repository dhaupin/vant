#!/usr/bin/env node
/**
 * Audit round 54 — CLI exit truth, and an unknown island is not an empty one.
 *
 * Findings (truth-sweep bench):
 *   C1  `vant market get` printed {error:'Listing not found'} and exited 0.
 *   C2  `vant islands load <unknown>` printed "Loaded <name>: empty" and
 *       exited 0: load() answers null for BOTH "does not exist" and "known
 *       with no data yet", so a missing island read as a successful empty one.
 *   C3  governance / metrics / update / watch answered a bogus argument with
 *       rc 0 (help, the default summary, a silent check, or a running watcher).
 *
 * Every pin is discriminating: with HEAD's bins (and lib/islands.js) swapped
 * back in, the finding-shaped pins fail.
 *
 * Run: node tests/audit-round54-clis.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r54clis' + Date.now().toString(36)
);

const { spawnCollect } = require('./_child');

const ENV = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: SCRATCH_BRAIN };

let passed = 0;
let failed = 0;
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

/**
 * Run a bin and answer its verdict even when it exits non-zero (the helper's
 * spawnCollect rejects on a non-zero code, carrying code/stdout/stderr).
 */
async function run(argv, timeoutMs = 60000) {
    try {
        const r = await spawnCollect(process.execPath, argv, {
            cwd: ROOT, env: ENV, timeoutMs, label: argv.filter(a => a.endsWith('.js')).join(' ')
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '', timedOut: e.timedOut };
    }
}

(async () => {
    console.log('\n\u2696\ufe0f  AUDIT ROUND 54 (CLI VERDICTS)\n');

    // ---------------------------------------------------------------- market

    await check('M1: an unknown listing makes `vant market get` exit 1 and still prints the JSON', async () => {
        const r = await run([path.join(ROOT, 'bin', 'market.js'), 'get', 'no-such-listing-r54']);
        assert(r.code === 1, 'get of an unknown listing exited ' + r.code + ' (expected 1)');
        assert(/Market refused: Listing not found/.test(r.stderr), 'the refusal was not named on stderr: ' + r.stderr.slice(0, 160));
        assert(/"error"/.test(r.stdout), 'the JSON answer was dropped (stdout contract): ' + r.stdout.slice(-200));
    });

    await check('M2 CONTROL: a real market answer still exits 0', async () => {
        const r = await run([path.join(ROOT, 'bin', 'market.js'), 'stats']);
        assert(r.code === 0, 'market stats exited ' + r.code + ': ' + r.stderr.slice(0, 200));
        assert(r.stdout.trim().length > 0, 'market stats printed nothing');
    });

    // ---------------------------------------------------------------- islands

    await check('I1: an unknown island exits 1 and says not found', async () => {
        const r = await run([path.join(ROOT, 'bin', 'islands.js'), 'load', 'no-such-island-r54']);
        assert(r.code === 1, 'loading an unknown island exited ' + r.code + ' (expected 1)');
        assert(/Island not found: no-such-island-r54/.test(r.stderr), 'the refusal was not named: ' + r.stderr.slice(0, 200));
        assert(!/Loaded no-such-island-r54/.test(r.stdout), 'it still printed a successful load');
    });

    await check('I2 CONTROL: a known island with no data yet loads (rc 0) and says so honestly', async () => {
        const r = await run([path.join(ROOT, 'bin', 'islands.js'), 'load', 'github']);
        assert(r.code === 0, 'a known empty island exited ' + r.code + ': ' + r.stderr.slice(0, 200));
        assert(/empty \(known island, no data yet\)/.test(r.stdout), 'the empty load was not distinguished: ' + r.stdout.slice(-160));
    });

    await check('I3 CONTROL: a corpus island still loads its content', async () => {
        const r = await run([path.join(ROOT, 'bin', 'islands.js'), 'load', 'identity']);
        assert(r.code === 0, 'identity exited ' + r.code + ': ' + r.stderr.slice(0, 200));
        assert(/Loaded identity: \S/.test(r.stdout), 'identity loaded empty: ' + r.stdout.slice(-160));
    });

    await check('I4: islands.loadVerdict separates not_found from empty (no child)', async () => {
        const islands = require(path.join(ROOT, 'lib', 'islands'));
        const missing = await islands.loadVerdict('no-such-island-r54');
        assert(missing.found === false && missing.reason === 'not_found' && missing.code === 'E_ISLAND_NOT_FOUND',
            'unknown island verdict: ' + JSON.stringify(missing));
        const empty = await islands.loadVerdict('github');
        assert(empty.found === true && empty.reason === 'empty', 'known-empty island verdict: ' + JSON.stringify({ found: empty.found, reason: empty.reason }));
        assert(empty.populated === false, 'a known-empty island claimed to be populated');
    });

    // ------------------------------------------------------------- usage law

    await check('U1: an unknown governance subcommand is usage 2; help is 0', async () => {
        const bin = path.join(ROOT, 'bin', 'governance.js');
        const bad = await run([bin, 'bogus-subcommand']);
        assert(bad.code === 2, 'bogus governance exited ' + bad.code + ' (expected 2)');
        const help = await run([bin, '--help']);
        assert(help.code === 0, 'governance --help exited ' + help.code + ' (expected 0)');
    });

    await check('U2: an unknown metrics subcommand is usage 2; summary is 0', async () => {
        const bin = path.join(ROOT, 'bin', 'metrics.js');
        const bad = await run([bin, 'bogus-subcommand']);
        assert(bad.code === 2, 'bogus metrics exited ' + bad.code + ' (expected 2)');
        assert(/unknown subcommand/.test(bad.stderr), 'the refusal was not named: ' + bad.stderr.slice(0, 160));
        const ok = await run([bin, 'summary']);
        assert(ok.code === 0, 'metrics summary exited ' + ok.code);
    });

    await check('U3: an argument to update is usage 2; --help is 0', async () => {
        const bin = path.join(ROOT, 'bin', 'update.js');
        const bad = await run([bin, 'bogus']);
        assert(bad.code === 2, 'update bogus exited ' + bad.code + ' (expected 2)');
        assert(/Unknown argument/.test(bad.stderr), 'the refusal was not named: ' + bad.stderr.slice(0, 160));
        const help = await run([bin, '--help']);
        assert(help.code === 0, 'update --help exited ' + help.code);
    });

    await check('U4: watch rejects an unknown flag and a valueless --interval before watching', async () => {
        const bin = path.join(ROOT, 'bin', 'watch.js');
        const bad = await run([bin, '--bogus'], 20000);
        assert(bad.code === 2, 'watch --bogus exited ' + bad.code + (bad.timedOut ? ' (it started watching)' : '') + ' (expected 2)');
        const missing = await run([bin, '--interval'], 20000);
        assert(missing.code === 2, 'watch --interval (no value) exited ' + missing.code + ' (expected 2)');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('suite crashed:', e && e.stack ? e.stack : e);
    process.exit(1);
});
