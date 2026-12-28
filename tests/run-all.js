#!/usr/bin/env node
/**
 * Vant Full-Suite Sweep Runner (pass 32, v1.0.0 release gate #1)
 *
 * Runs EVERY tests/*.test.js suite in its own process with a per-suite
 * timeout, then prints a categorized summary. This is the "nothing hides"
 * runner: build-test + test-all only cover ~32 suites; the repo ships 115.
 *
 * Usage:
 *   node tests/run-all.js                 # run all, print summary
 *   node tests/run-all.js --only=market   # comma-separated substrings
 *   node tests/run-all.js --skip=telegram # skip suites matching substrings
 *   node tests/run-all.js --shard=2/4     # round-robin shard 2 of 4 (CI fan-out)
 *   node tests/run-all.js --json          # machine-readable output
 *   node tests/run-all.js --list          # list suites, run nothing
 *
 * Exit codes: 0 = all green, 1 = failures, 2 = timeouts (some may be
 * environmental — check FAIL/TIMEOUT list before panicking).
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
// (pass 292) The order-independence seam: suites leak into the surfaces the
// whole sweep shares — models/state.json (the active-brain pointer) and the
// active brain's private/public trees. Suite N became suite N+1's
// environment (guests tripped agents.maxAgents on a roster the prior run
// left; teams-refresh ENOENTed on a state.json a pilot left pointing at
// another brain). restoreSlate before EVERY suite pins every suite to the
// same baseline whatever the order; the final restore leaves the workspace
// exactly as the sweep found it.
const slate = require('./slate');
const nodeParity = require('./node-parity');

const ROOT = path.resolve(__dirname, '..');

// Say out loud when this node is not the one CI runs (see tests/node-parity.js).
const parity = nodeParity.preflight({ root: ROOT });
if (parity.message) console.error(parity.message);
if (parity.fatal) process.exit(2);
const TEST_DIR = path.join(__dirname);
// The per-suite guard is derived from the cost table below (tests/_suite-timeout.js):
// a suite that takes GUARD_MULTIPLE x its measured cost is stuck, not slow. A flat
// 120s reported a healthy, fsync-bound suite as TIMEOUT and turned `sweep (2)` red.
const { timeoutFor } = require('./_suite-timeout');

const args = process.argv.slice(2);
const getOpt = (name) => {
    const hit = args.find((a) => a.startsWith('--' + name + '='));
    return hit ? hit.split('=').slice(1).join('=') : null;
};
const only = getOpt('only') ? getOpt('only').split(',') : null;
const skip = getOpt('skip') ? getOpt('skip').split(',') : [];
// (pass 293) Alphabetical range chunking: --from/--to bounds on the SORTED
// suite list (lexicographic on filenames, inclusive both ends). The
// substring --only filter classification is coarse for full-sweep runs
// (one-letter chunks fan out to almost every suite), and host command
// budgets need the 217-suite wall split; ranges keep every suite still
// running through the SAME harness (baseline restore before and after).
const fromOpt = getOpt('from');
const toOpt = getOpt('to');
// (pass 363, rebalanced pass 366) --shard=N/T: split the SORTED suite list
// across T workers for CI fan-out (test.yml runs the wall as parallel sweep
// matrix jobs); each shard runs on its own runner with its own checkout, so
// the order-independence seam (tests/slate.js) never has two suites racing one
// workspace. Round-robin was the pass-363 answer to cost clustering along the
// alphabet (the 20 slowest suites = 73% of the wall, clustered by family name),
// but it still balances by COUNT: measured 2026-12-03, 6 round-robin shards
// ran 30-86s against a 66s ideal. The split is now LPT over a measured cost
// table (longest first, onto the least-loaded shard): the heavy suites are
// listed, everything else takes the default, so a new suite still lands
// somewhere and a growing one is re-listed after a sweep. It composes with
// --only/--skip/--from/--to: those filter first, the shard then balances what
// is left of the sorted remainder.
const shardOpt = getOpt('shard');
let shardNo = 0;
let shardCount = 0;
if (shardOpt) {
    const shardMatch = shardOpt.match(/^([1-9]\d*)\/([1-9]\d*)$/);
    if (!shardMatch) {
        console.error(`--shard expects N/T with 1 <= N <= T (got "${shardOpt}")`);
        process.exit(2);
    }
    shardNo = parseInt(shardMatch[1], 10);
    shardCount = parseInt(shardMatch[2], 10);
    if (shardNo > shardCount) {
        console.error(`--shard out of range: ${shardOpt}`);
        process.exit(2);
    }
}
// Measured suite costs (2026-12-03, 4-vCPU, the full 396s wall). Only the
// suites at or above the default are listed - a short table that stays honest:
// refresh it when a sweep shows a suite has grown (the LPT balance below is
// what the CI shards ride).
const SUITE_COST_DEFAULT_MS = 2000;
const SUITE_COST_MS = {
    'livefire-stress.test.js': 35200,
    // Re-measured 2026-12-04: fsync-bound, 196s on a disk answering fsync in ~150ms
    // (12/12 pins green) against 28s on the 2026-12-03 4-vCPU baseline. The guard
    // derives from this row, so it must stay the measured cost, not a hopeful one.
    'forum-decisions-persistence.test.js': 170000,
    'livefire-lease.test.js': 20600, 'livefire-kill9.test.js': 17600,
    'traveler-mesh.test.js': 14900, 'agora-topic-auto.test.js': 13900,
    'livefire-lease2.test.js': 13100, 'crashtest-packs.test.js': 12600,
    'agora-tenancy.test.js': 10800, 'habitat-token.test.js': 10800,
    'release-verify.test.js': 10600, 'teams-crossprocess.test.js': 9700,
    'cli-smoke.test.js': 9500, 'agora-distributed.test.js': 8400,
    'cli-census.test.js': 4000,
    'scenario-manifest.test.js': 8400, 'genesis-ceremony.test.js': 8300, 'tempo.test.js': 8100,
    'agent-keys-rotation.test.js': 7500, 'genesis-mesh-identity.test.js': 7400,
    'brain-lock.test.js': 7000, 'genesis-ring.test.js': 6700, 'concurrent-agents.test.js': 6600,
    'live-fire-regressions.test.js': 5100, 'audit-lib-net.test.js': 4200, 'tap.test.js': 4000,
    'msg-sync.test.js': 3900, 'market-crossprocess.test.js': 3700,
    'fresh-dir-routing.test.js': 3300, 'epipe-guard.test.js': 3100,
    'nervous-system.test.js': 3100, 'state-store-crossprocess.test.js': 3100,
    'cli-tooling-audit.test.js': 2800, 'lock.test.js': 2600, 'sudo-health.test.js': 2600,
    'audit-round4.test.js': 2500, 'migrate-onboard-journey.test.js': 2100,
};
function suiteCost(file) {
    return SUITE_COST_MS[file] || SUITE_COST_DEFAULT_MS;
}
/** LPT: longest first, each onto the least-loaded shard. Deterministic. */
function shardOf(list, count, index) {
    const bins = Array.from({ length: count }, () => ({ load: 0, items: [] }));
    const ordered = [...list].sort((a, b) => suiteCost(b) - suiteCost(a) || a.localeCompare(b));
    for (const file of ordered) {
        const bin = bins.reduce((best, b) => (b.load < best.load ? b : best), bins[0]);
        bin.load += suiteCost(file);
        bin.items.push(file);
    }
    return bins[index - 1].items.sort();
}

const asJson = args.includes('--json');
const listOnly = args.includes('--list');

const suites = fs.readdirSync(TEST_DIR)
    .filter((f) => f.endsWith('.test.js'))
    .filter((f) => !only || only.some((s) => f.includes(s)))
    .filter((f) => !skip.some((s) => f.includes(s)))
    .filter((f) => (!fromOpt || f >= fromOpt) && (!toOpt || f <= toOpt))
    .sort();
const sharded = shardCount ? shardOf(suites, shardCount, shardNo) : suites;

if (listOnly) {
    console.log(sharded.join('\n'));
    console.error(`\n${sharded.length} suites`);
    if (shardCount) console.error(`shard ${shardNo}/${shardCount}`);
    process.exit(0);
}

const results = [];
console.log(`\n🧪 VANT FULL-SUITE SWEEP — ${sharded.length} suites${shardCount ? ` (shard ${shardNo}/${shardCount})` : ''} · node ${parity.got}${parity.ok ? '' : ` (pinned ${parity.want})`}\n`);

// Pristine baseline BEFORE the first suite runs — never inside the loop, so
// a suite's own pre-loop mutations are captured, not discarded.
let sweepSlate = null;
try { sweepSlate = slate.captureSlate(ROOT); } catch (e) {
    console.error(`⚠  slate capture failed (${e.message}) — sweeping UNGUARDED (order may matter)`);
}
function _guardRestore(via) {
    if (!sweepSlate) return;
    try { slate.restoreSlate(null, sweepSlate); } catch (e) {
        console.error(`⚠  slate restore (${via}) failed: ${e.message}`);
    }
}

// Runner-level brain isolation: every suite runs against its OWN scratch brain
// unless it declares one (scratchBrain() overrides this) or is a suite that
// grades the real models tree by design (REAL_TREE_SUITES). Without this, a new
// suite that never pins writes into whatever brain the operator has active and
// inherits state from previous runs.
const REAL_TREE_SUITES = new Set(['slate.test.js']); // capture/restore grades the live tree

for (const suite of sharded) {
    const started = Date.now();
    let status = 'PASS';
    let detail = '';
    const runBrain = REAL_TREE_SUITES.has(suite) ? null : ('sw' + process.pid + '-' + results.length);
    if (runBrain) {
        try { fs.mkdirSync(path.join(ROOT, 'models', 'private', runBrain), { recursive: true }); } catch (_e) { /* best effort */ }
    }
    try {
        const out = execFileSync('node', [path.join(TEST_DIR, suite)], {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: timeoutFor(suiteCost(suite)),
            stdio: ['ignore', 'pipe', 'pipe'],
            // (T1205-VANT-Z1KKV) Suites keep their legacy standalone-sandbox
            // fixtures unless they explicitly override VANT_GATE_STRICT; the
            // default-deny receipt suites delete/override it in fresh children.
            env: runBrain
                ? { ...process.env, VANT_SWEEP: '1', VANT_BRAIN: runBrain, VANT_GATE_STRICT: process.env.VANT_GATE_STRICT ?? '0' }
                : { ...process.env, VANT_SWEEP: '1', VANT_GATE_STRICT: process.env.VANT_GATE_STRICT ?? '0' }
        });
        // Suites self-report totals in their output. The backstop exists for a
        // suite that FAILS A PIN AND STILL EXITS 0, so it has to read the
        // summary shape the repo actually writes: `N passed, N failed` is the
        // dominant form (300 of 316 suites), and the old parser only knew
        // `Failed: N` (1 suite) - it was blind to almost every suite it was
        // built to guard. An empty suite (a run that reports zero tests and
        // exits 0) is now a FAIL too: zero pins is not a pass.
        const grade = require('./_suite-grade').parseSelfReport(out);
        if (grade.failed > 0) {
            status = 'FAIL';
            detail = `self-reported ${grade.failed} failed (exit 0)`;
        } else if (grade.empty) {
            status = 'FAIL';
            detail = 'self-reported zero tests (exit 0) - an empty pin is not a pass';
        }
    } catch (e) {
        if (e.killed || e.signal === 'SIGTERM') {
            status = 'TIMEOUT';
            detail = `${timeoutFor(suiteCost(suite)) / 1000}s limit hit`;
        } else {
            status = 'FAIL';
            const out = ((e.stdout || '') + '\n' + (e.stderr || ''));
            const graded = require('./_suite-grade').parseSelfReport(out);
            const failed = graded.failed > 0 ? graded.failed : '?';
            detail = `exit ${e.status} (${failed} failed)`;
            // Keep the first REAL failure line for the summary. A pin NAME can
            // contain 'Error:' (e.g. "... (was ReferenceError: x)"), so match
            // the ✗ marker first - the old /✗|FAIL|Error:/i find() reported a
            // passing pin as the failure and hid the actual one.
            const lines = out.split('\n');
            const badIdx = lines.findIndex((l) => /^\s*✗/.test(l));
            if (badIdx >= 0) {
                // The suite may put the error on the same line; take the whole
                // line (a pin name is often longer than 100 chars on its own).
                detail += ' — ' + lines[badIdx].trim().slice(0, 300);
            } else {
                const firstBad = lines.find((l) => /FAIL/.test(l));
                if (firstBad) detail += ' — ' + firstBad.trim().slice(0, 100);
            }
        }
    }
    const ms = Date.now() - started;
    results.push({ suite, status, ms, detail });
    if (runBrain) {
        for (const side of ['private', 'public']) {
            try { fs.rmSync(path.join(ROOT, 'models', side, runBrain), { recursive: true, force: true }); } catch (_e) { /* census will name it */ }
        }
    }
    const icon = status === 'PASS' ? '✓' : status === 'TIMEOUT' ? '⏱' : '✗';
    console.log(`  ${icon} ${suite.padEnd(36)} ${(ms / 1000).toFixed(1)}s${detail ? '  ' + detail : ''}`);
    // NEXT SUITE STARTS FROM THE BASELINE — the suite's leak (especially a
    // failed/timeouted one) can never become the next suite's environment.
    _guardRestore(suite);
}

// Leave the workspace exactly as the sweep found it: brain pointer,
// active-brain trees reinstalled byte-exact, suite-created residue gone —
// and (pass 293) throwaway scratch brains the sweep minted swept too.
// Pre-existing brain dirs are never touched (scratch-manifest law).
_guardRestore('sweep-exit');
// (K4, 2026-10-25) The kill switch goes kernel-contracted: 'test-harness'
// registers (census of minted scratch brains + retire = autoreap), the
// census and the retire both journal through the kernel gate, and every
// retired id arrives LISTED in the census receipt (invariant 1 enforced
// structurally — the harness cannot delete what it never named). The bare
// janitor law stays one truth behind both doors (slate.listScratchMints).
let swept = { removed: [] };
try {
    const autoreap = require('./harness-autoreap');
    swept = autoreap.autoreap(sweepSlate);
} catch (e) {
    // Harness-autoreap import fault masks nothing: the janitor duty still runs.
    console.error(`⚠  kernel-contracted autoreap faulted (${e.message}) — bare janitor law runs unjournaled`);
    try { swept = slate.cleanupScratch(null, sweepSlate); } catch (e2) {
        console.error(`⚠  scratch cleanup failed: ${e2.message}`);
    }
}
slate.freeSlate(sweepSlate);
sweepSlate = null;
if (swept.removed.length > 0) {
    console.log(`\n  🧹 scratch cleanup: ${swept.removed.length} sweep-minted brain dir(s) removed:\n    ` + swept.removed.join('\n    '));
}

const passed = results.filter((r) => r.status === 'PASS');
const failed = results.filter((r) => r.status === 'FAIL');
const timeouts = results.filter((r) => r.status === 'TIMEOUT');
const totalMs = results.reduce((a, r) => a + r.ms, 0);

if (asJson) {
    console.log(JSON.stringify({
        total: results.length,
        passed: passed.length,
        failed: failed.length,
        timeouts: timeouts.length,
        totalMs,
        shard: shardCount ? `${shardNo}/${shardCount}` : undefined,
        failures: failed.concat(timeouts).map((r) => ({ suite: r.suite, status: r.status, detail: r.detail }))
    }, null, 2));
} else {
    console.log('\n=== SWEEP SUMMARY ===');
    console.log(`  Suites:  ${results.length}`);
    console.log(`  Passed:  ${passed.length}`);
    console.log(`  Failed:  ${failed.length}${failed.length ? ' → ' + failed.map((r) => r.suite).join(', ') : ''}`);
    console.log(`  Timeouts: ${timeouts.length}${timeouts.length ? ' → ' + timeouts.map((r) => r.suite).join(', ') : ''}`);
    console.log(`  Wall:    ${(totalMs / 1000).toFixed(1)}s`);
    if (failed.length + timeouts.length > 0) {
        console.log('\n  Triage: fires land in labs/archives/audits/STABILITY.md; fix cheap, track structural.');
    }
}

// A red shard in CI must name the suite where a reviewer actually looks, not
// only in a job log that needs credentials to read. Each fire becomes an
// annotation on the run (readable from the checks API and the UI), and the job
// summary gets the same table.
const fires = failed.concat(timeouts);
if (fires.length > 0) {
    const esc = (s) => String(s == null ? '' : s)
        .replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    for (const f of fires) {
        console.log(`::error title=${esc(`${f.suite} (${f.status})`)}::${esc(f.detail || f.status)}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
        const lines = ['## Sweep fires', '', '| suite | status | detail |', '| --- | --- | --- |'];
        for (const f of fires) {
            lines.push(`| \`${f.suite}\` | ${f.status} | ${String(f.detail || '').replace(/\|/g, '\\|').slice(0, 300)} |`);
        }
        try {
            require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
        } catch (e) { /* the summary is a courtesy, never a gate */ }
    }
}

process.exit(timeouts.length > 0 ? 2 : failed.length > 0 ? 1 : 0);
