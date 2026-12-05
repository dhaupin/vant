#!/usr/bin/env node
// Hermetic: this suite only reads the pack manifests, the crashtest library
// module names and the workflow file - it boots no sandbox and no brain.
delete process.env.VANT_BRAIN;

/**
 * Crashtest shard-plan pins (CI speed pass, 2026-12-03)
 *
 * The crashtest gate used to be the PR wall's pole: one job ran the contract
 * table plus the whole real-harness run root (224s measured on a 4-vCPU
 * runner). The run root now shards (--shard=N/4), and the partition is the
 * part that can silently rot - a pack dropped from every shard, or two shards
 * handed the same one, would still print a green gate while grading less.
 *
 * These pins grade the PLAN (`--plan`, which prints the assignment and exits
 * without running anything), so they are cheap and exact:
 *
 *   P1 unsharded      - every pack and every library module is planned
 *   P2 packs          - 4 shards partition the pack list (union = all, disjoint)
 *   P3 library        - non-sweep modules partition once; SWEEP modules ride
 *                       every shard (they narrow themselves to 1/N routes)
 *   P4 balance        - LPT keeps the heaviest shard near the mean (round-robin
 *                       put the two outliers - proto-hygiene 129s and volume
 *                       43s - on ONE shard, which is the shape this forbids)
 *   P5 CI wiring      - the workflow actually passes --shard to both the
 *                       crashtest gate and the floor wall
 *
 * Run: node tests/crashtest-shard-plan.test.js
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SWEEP_MODULES = new Set(['proto-hygiene', 'auth']);

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const ok = await fn();
        if (ok === false) throw new Error('assertion failed');
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

// One job's YAML block: from its own `\n  <name>:` line to the next job.
function jobBlock(wf, name) {
    const at = wf.indexOf(`\n  ${name}:`);
    assert(at >= 0, `no ${name} job in the workflow`);
    const rest = wf.slice(at + 1);
    const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\s*\n/);
    return next >= 0 ? rest.slice(0, next) : rest;
}

function plan(shard) {
    const args = ['scripts/crashtest-run.js', '--plan'];
    if (shard) args.push(`--shard=${shard}`);
    const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert(r.status === 0, `--plan ${shard || '(whole)'} exited ${r.status}: ${(r.stderr || '').slice(-300)}`);
    const line = String(r.stdout).split('\n').reverse().find((l) => l.trim().startsWith('{'));
    assert(line, '--plan printed no JSON plan');
    return JSON.parse(line);
}

async function main() {
    console.log('\n\ud83d\udee1\ufe0f  CRASHTEST SHARD-PLAN PINS\n');

    const whole = plan(null);
    const shards = [1, 2, 3, 4].map((i) => plan(`${i}/4`));

    await test('P1 unsharded plan carries every pack and every library module', async () => {
        const packDirs = fs.readdirSync(path.join(ROOT, 'packs', 'public'));
        assert(whole.packs.length === packDirs.length,
            `planned ${whole.packs.length} packs, tree has ${packDirs.length}`);
        assert(whole.library.length >= 10, `planned only ${whole.library.length} library modules`);
        assert(!whole.shard, 'an unsharded plan must not claim a shard');
    });

    await test('P2 four shards partition the pack list exactly once each', async () => {
        const seen = new Map();
        for (const s of shards) for (const p of s.packs) seen.set(p, (seen.get(p) || 0) + 1);
        const dupes = [...seen].filter(([, n]) => n > 1).map(([p]) => p);
        const missing = whole.packs.filter((p) => !seen.has(p));
        assert(dupes.length === 0, `packs on more than one shard: ${dupes.join(', ')}`);
        assert(missing.length === 0, `packs on no shard: ${missing.join(', ')}`);
        assert(seen.size === whole.packs.length, `shards cover ${seen.size}/${whole.packs.length} packs`);
    });

    await test('P3 library modules partition once, sweep modules ride every shard', async () => {
        const counts = new Map();
        for (const s of shards) for (const m of s.library) counts.set(m, (counts.get(m) || 0) + 1);
        const missing = whole.library.filter((m) => !counts.has(m));
        assert(missing.length === 0, `library modules on no shard: ${missing.join(', ')}`);
        for (const [m, n] of counts) {
            if (SWEEP_MODULES.has(m)) {
                assert(n === shards.length, `sweep module ${m} rides ${n}/${shards.length} shards`);
            } else {
                assert(n === 1, `fixed module ${m} planned on ${n} shards (must be exactly 1)`);
            }
        }
    });

    await test('P4 LPT keeps the heaviest shard within 1.6x the mean', async () => {
        const loads = shards.map((s) => s.loadMs.packs + s.loadMs.library + s.loadMs.sweep);
        const total = loads.reduce((a, b) => a + b, 0);
        const mean = total / loads.length;
        const max = Math.max(...loads);
        assert(loads.every((l) => l > 0), `an empty shard: ${loads.join(', ')}`);
        assert(max <= mean * 1.6,
            `heaviest shard ${Math.round(max)}ms is ${(max / mean).toFixed(2)}x the mean ${Math.round(mean)}ms (loads: ${loads.join(', ')})`);
    });

    await test('P6 every sharded CI job runs --shard with the matrix denominator', async () => {
        const YAML = require('yaml');
        const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));
        const sharded = ['sweep', 'floor', 'crashtest'];
        for (const job of sharded) {
            const j = wf.jobs[job];
            const shards = j && j.strategy && j.strategy.matrix && j.strategy.matrix.shard;
            assert(Array.isArray(shards) && shards.length > 1, `${job} is not a shard matrix`);
            const run = j.steps.map((s) => s.run || '').join('\n');
            const m = /--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/.exec(run);
            assert(m, `${job} does not pass --shard=\${{ matrix.shard }}/N`);
            assert(Number(m[1]) === shards.length,
                `${job} runs --shard=N/${m[1]} but the matrix has ${shards.length} shards`);
        }
    });

    await test('P5 the workflow shards the crashtest gate and the floor wall', async () => {
        const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
        assert(/node tests\/ci-crashtest-gate\.js --phase=b --shard=\$\{\{ matrix\.shard \}\}\/4/.test(wf),
            'crashtest job does not pass --shard to the gate');
        // The floor's shard count is a MEASUREMENT, not a constant: it was 4,
        // it is 6 now that the sweep's six shards run 74-103s. What must hold
        // is the wiring - the wall gets --shard with the SAME denominator as
        // the job's own matrix - so the pin reads the matrix instead of
        // freezing today's number.
        const wallShardWired = (name) => {
            const block = jobBlock(wf, name);
            const m = block.match(/shard:\s*\[([0-9,\s]+)\]/);
            assert(m, `${name} has no shard matrix`);
            const taken = m[1].split(',').map((x) => parseInt(x, 10)).filter((n) => !Number.isNaN(n));
            const run = block.match(/node tests\/run-all\.js --shard=\$\{\{ matrix\.shard \}\}\/(\d+)\b/);
            if (!run) return false;
            const denominator = parseInt(run[1], 10);
            return denominator >= taken.length && taken.every((n) => n >= 1 && n <= denominator);
        };
        assert(wallShardWired('floor'), 'floor job does not pass --shard to the wall');
        assert(wallShardWired('ceiling-wall'), 'ceiling-wall job does not pass --shard to the wall');
        assert(/crashtest-contract:/.test(wf), 'the contract table has no job of its own');
    });

    await test('P7 the suite wall partitions every suite across its 6 shards', async () => {
        const list = (shard) => {
            const r = spawnSync(process.execPath, ['tests/run-all.js', '--list', `--shard=${shard}`],
                { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
            assert(r.status === 0, `--list --shard=${shard} exited ${r.status}`);
            return String(r.stdout).split('\n').filter(Boolean);
        };
        const all = spawnSync(process.execPath, ['tests/run-all.js', '--list'], { cwd: ROOT, encoding: 'utf8' })
            .stdout.split('\n').filter(Boolean);
        const seen = new Map();
        for (let i = 1; i <= 6; i++) for (const s of list(`${i}/6`)) seen.set(s, (seen.get(s) || 0) + 1);
        const dupes = [...seen].filter(([, n]) => n > 1).map(([s]) => s);
        const missing = all.filter((s) => !seen.has(s));
        assert(dupes.length === 0, `suites on more than one shard: ${dupes.slice(0, 5).join(', ')}`);
        assert(missing.length === 0, `suites on no shard: ${missing.slice(0, 5).join(', ')}`);
    });

    await test('P8 the gate can report a hung run root before the job budget ends', async () => {
        // A run root that never exits is the one failure it cannot describe:
        // it prints no finding and exits nothing. The gate's own bound is the
        // only receipt, so it MUST sit strictly inside the job's budget - at
        // 15m/15m the job died first and the PR got a 15-minute red with no
        // verdict and no row list (measured: shards 2 and 4, 2026-12-05).
        const gate = fs.readFileSync(path.join(ROOT, 'tests', 'ci-crashtest-gate.js'), 'utf8');
        const m = gate.match(/const RUNROOT_TIMEOUT_MS = (\d+) \* 60 \* 1000;/);
        assert(m, 'RUNROOT_TIMEOUT_MS is not a whole-minute constant the pin can read');
        const gateMs = Number(m[1]) * 60 * 1000;
        const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
        const t = jobBlock(wf, 'crashtest').match(/timeout-minutes:\s*(\d+)/);
        assert(t, 'the crashtest job has no timeout-minutes');
        const jobMs = Number(t[1]) * 60 * 1000;
        assert(gateMs < jobMs,
            `the gate's run-root bound (${gateMs / 60000}m) is not inside the job budget (${jobMs / 60000}m) — a hang would kill the job before the gate can report`);
        assert(jobMs - gateMs >= 60 * 1000,
            `the gate's run-root bound leaves under a minute inside the job budget to print its verdict`);
        // And the timeout must be REPORTED as one (with the tail of what ran),
        // not swallowed into a bare spawn error.
        assert(/timed out after/.test(gate), 'the gate does not name a run-root timeout');
        assert(/output: tail\(/.test(gate), 'the gate does not surface the rows a timeout reached');
    });

    console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
