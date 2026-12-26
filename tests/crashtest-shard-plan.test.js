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
 *   P9 base-side grade (vant#671) - a pull request is graded by the MERGE
 *                       BASE's packs and gate, with only lib/ and bin/ taken
 *                       from the PR head (DISCRIMINATING: pre-change there is
 *                       no such job, and that is the whole finding)
 *   P10 required names (vant#694) - the PR crashtest jobs keep the exact ids
 *                       branch protection keys on, and nothing gates them away
 *                       from pull_request (CONTROL: holds on both trees; it
 *                       exists so a rename cannot silently un-require them)
 *   P11 nightly fleet (vant#694) - the FULL fleet runs nightly on its own
 *                       cron, every shard of phase B plus the whole contract
 *                       table, and NO other job joins that nightly run (a job
 *                       without a guard would turn a weekly drift check into
 *                       a daily bill). Each job's ceiling stays outside the
 *                       gate's own bound (DISCRIMINATING: the pre-change tree
 *                       has one cron and no nightly jobs)
 *   P12 deleted-row fixture (vant#671 acceptance 1) - a fixture PR that
 *                       DELETES a pack row still finds that row in the merge
 *                       base's copy, which is what the base-side job grades
 *                       (MECHANISM pin: it holds on both trees by design - it
 *                       proves the extraction semantics P9 wires, not the
 *                       wiring itself)
 *
 * Run: node tests/crashtest-shard-plan.test.js
 */

const os = require('os');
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
        // A check-profile pack is imported and validated in the contract suite, but it
        // is not a scenario pack, so the plan names it apart (`checkPacks`) instead of
        // sharding it. Both lists together still cover every pack dir - the discovery
        // pin this test exists for.
        const checkPacks = whole.checkPacks || [];
        assert(whole.packs.length + checkPacks.length === packDirs.length,
            `planned ${whole.packs.length} scenario + ${checkPacks.length} check pack(s), tree has ${packDirs.length}`);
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

    await test('P9 the base-side crashtest job grades a PR with the MERGE BASE\'s packs and gate', async () => {
        const YAML = require('yaml');
        const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));
        const job = wf.jobs['crashtest-base'];
        assert(job, 'no crashtest-base job: a PR still grades itself with its own packs');
        assert(/pull_request/.test(String(job.if || '')),
            'crashtest-base is not gated to pull_request (if: ' + job.if + ')');
        const steps = job.steps || [];
        const runs = steps.map((s) => String(s.run || '')).join('\n');
        assert(/git merge-base/.test(runs), 'crashtest-base does not compute a merge base');
        assert(/git archive/.test(runs), 'crashtest-base does not materialise the base tree');
        assert(/rm -rf [^\n]*\/lib/.test(runs) && /rm -rf [^\n]*\/bin/.test(runs),
            'the base tree lib/bin are not replaced by the PR implementation');
        assert(/cp -R lib/.test(runs) && /cp -R bin/.test(runs),
            'the PR implementation is not overlaid onto the base tree');
        assert(/rm -rf [^\n]*\/web/.test(runs) && /cp -R web [^\n]*\/web/.test(runs),
            'the PR web/ tree is not overlaid onto the base tree');
        const checkout = steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
        assert(checkout && checkout.with && Number(checkout.with['fetch-depth']) === 0,
            'the base job checks out shallow: merge-base needs the shared history');
        const gateStep = steps.find((s) => /tests\/ci-crashtest-gate\.js/.test(String(s.run || '')));
        assert(gateStep, 'crashtest-base never runs the gate');
        assert(String(gateStep['working-directory'] || '').includes('base'),
            'the gate runs from the PR head, not the base tree: ' + gateStep['working-directory']);
        assert(/--phase=a/.test(String(gateStep.run)), 'the base-side run is not the contract table');
        assert(steps.some((s) => /GITHUB_STEP_SUMMARY/.test(String(s.run || ''))),
            'the PR pack diff is not printed in the job summary');
    });

    await test('P10 the PR crashtest jobs keep the ids branch protection requires', async () => {
        const YAML = require('yaml');
        const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));
        // yaml v2 parses YAML 1.2, where `on` stays a string; older parsers
        // answer boolean true. Read both so the pin does not grade a quirk.
        const triggers = wf.on || wf[true];
        assert(triggers && triggers.pull_request, 'the workflow has no pull_request trigger');
        const pr = triggers.pull_request;
        if (pr.branches) {
            assert(Array.isArray(pr.branches) && pr.branches.includes('axolotl'),
                'PR CI does not cover axolotl (the dev branch work PRs target): ' + JSON.stringify(pr.branches));
        }
        // A PR must still reach the job. An empty `if:` does; so does the
        // nightly-cron guard (a pull_request is not a schedule); so does a
        // condition that names pull_request. What must not happen is a
        // condition that only admits a push or another event.
        const reachableOnPr = (cond) => {
            if (!cond) return true;
            if (/github\.event_name\s*!=\s*'schedule'/.test(cond)) return true;
            if (/github\.event_name\s*!=\s*'pull_request'/.test(cond)) return false;
            return /pull_request/.test(cond);
        };
        for (const id of ['crashtest', 'crashtest-contract']) {
            const job = wf.jobs[id];
            assert(job, 'the required check `' + id + '` is gone - branch protection keys on this exact id');
            const only = String(job.if || '');
            assert(reachableOnPr(only),
                '`' + id + '` can be excluded from pull_request by `if: ' + only + '`');
        }
    });

    await test('P11 the FULL fleet runs nightly on its own cron, and no other job joins it', async () => {
        const YAML = require('yaml');
        const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));
        const triggers = wf.on || wf[true];
        const crons = (triggers.schedule || []).map((s) => String(s.cron).trim());
        const daily = crons.filter((c) => {
            const f = c.split(/\s+/);
            return f.length === 5 && f[2] === '*' && f[3] === '*' && f[4] === '*';
        });
        assert(daily.length === 1,
            'no daily cron for the fleet (crons: ' + JSON.stringify(crons) + ') - the full run only happens when a PR opens');
        const NIGHTLY = daily[0];
        const WEEKLY = crons.find((c) => c !== NIGHTLY);
        assert(WEEKLY, 'the weekly drift cron is gone: the nightly job must coexist with it');

        const contract = wf.jobs['crashtest-nightly-contract'];
        const fleet = wf.jobs['crashtest-nightly'];
        assert(contract, 'no crashtest-nightly-contract job');
        assert(fleet, 'no crashtest-nightly job');
        assert(String(contract.if || '').includes(NIGHTLY), 'the nightly contract job does not name the nightly cron');
        assert(String(fleet.if || '').includes(NIGHTLY), 'the nightly fleet job does not name the nightly cron');
        assert(contract.steps.some((s) => /--phase=a/.test(String(s.run || ''))),
            'the nightly lane does not run the whole contract table');
        const shards = fleet.strategy && fleet.strategy.matrix && fleet.strategy.matrix.shard;
        assert(Array.isArray(shards) && shards.length === 4, 'the nightly fleet is not the 4-shard matrix');
        const run = fleet.steps.map((s) => String(s.run || '')).join('\n');
        assert(/--phase=b/.test(run), 'the nightly fleet does not run the real harness');
        assert(/--shard=\$\{\{ matrix\.shard \}\}\/4/.test(run), 'the nightly fleet does not shard the harness');

        // A scheduled event wakes EVERY job with no `if:`. Each other job must
        // exclude the nightly cron (by naming the weekly one) or be PR-only.
        const nightly = new Set(['crashtest-nightly-contract', 'crashtest-nightly']);
        for (const [id, job] of Object.entries(wf.jobs)) {
            if (nightly.has(id)) continue;
            const cond = String(job.if || '');
            assert(cond.length > 0, 'job `' + id + '` has no `if:`, so it joins the nightly crashtest run');
            assert(!cond.includes(NIGHTLY), 'job `' + id + '` runs on the nightly crashtest cron');
            const excluded = cond.includes(WEEKLY) || /github\.event_name\s*==\s*'pull_request'/.test(cond);
            assert(excluded, 'job `' + id + '` does not exclude the nightly cron (if: ' + cond + ')');
        }

        // The gate's own bound must stay strictly inside every nightly ceiling,
        // or a hang is killed by the job with no verdict (P8's law, #694).
        const gate = fs.readFileSync(path.join(ROOT, 'tests', 'ci-crashtest-gate.js'), 'utf8');
        const m = gate.match(/const RUNROOT_TIMEOUT_MS = (\d+) \* 60 \* 1000;/);
        assert(m, 'RUNROOT_TIMEOUT_MS is not a readable whole-minute constant');
        const gateMs = Number(m[1]) * 60 * 1000;
        for (const id of nightly) {
            const t = Number(wf.jobs[id]['timeout-minutes']);
            assert(Number.isFinite(t), 'nightly job `' + id + '` has no timeout-minutes');
            assert(t * 60000 > gateMs + 60000,
                'nightly job `' + id + '` ceiling (' + t + 'm) leaves no room past the gate bound (' + (gateMs / 60000) + 'm)');
        }
    });

    await test('P12 a PR that deletes a pack row is still graded by the merge base copy (fixture PR)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-base-671-'));
        const git = (argv) => {
            const r = spawnSync('git', argv, { cwd: dir, encoding: 'utf8', timeout: 30000 });
            assert(r.status === 0, 'git ' + argv.join(' ') + ' failed: ' + String(r.stderr || '').trim());
            return String(r.stdout || '').trim();
        };
        try {
            git(['init', '-q']);
            git(['config', 'user.email', 'pin@example.invalid']);
            git(['config', 'user.name', 'pin']);
            const pack = path.join(dir, 'packs', 'public', 'p', 'index.mjs');
            fs.mkdirSync(path.dirname(pack), { recursive: true });
            fs.writeFileSync(pack, 'export default { rows: [{ id: "row-A" }] };\n');
            git(['add', '-A']);
            git(['commit', '-qm', 'base: the row exists']);
            const base = git(['rev-parse', 'HEAD']);
            git(['checkout', '-q', '-b', 'fixture-pr']);
            fs.writeFileSync(pack, 'export default { rows: [] };\n');
            git(['add', '-A']);
            git(['commit', '-qm', 'the PR deletes row-A']);
            const head = git(['rev-parse', 'HEAD']);
            assert(git(['merge-base', base, head]) === base,
                'the fixture merge base is not the base commit');
            // The EXACT selection the crashtest-base job performs.
            const extract = path.join(dir, 'extract');
            fs.mkdirSync(extract);
            const arch = spawnSync('bash', ['-c', 'git archive "$0" | tar -x -C "$1"', base, extract],
                { cwd: dir, encoding: 'utf8', timeout: 30000 });
            assert(arch.status === 0, 'the base extraction failed: ' + String(arch.stderr || '').trim());
            const graded = fs.readFileSync(path.join(extract, 'packs', 'public', 'p', 'index.mjs'), 'utf8');
            const prHead = fs.readFileSync(pack, 'utf8');
            assert(/row-A/.test(graded),
                'the base copy lost the row the PR deleted - the base-side grade would grade nothing');
            assert(!/row-A/.test(prHead), 'the fixture PR did not delete the row');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
