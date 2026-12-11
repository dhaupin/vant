#!/usr/bin/env node
/**
 * Suite isolation pins (vant#556) - a test must never write the operator's brain.
 *
 * The wall has a runner-level answer: `tests/run-all.js` mints a throwaway
 * `VANT_BRAIN` (`sw<pid>-<n>`) for every suite and reaps it after, with ONE
 * documented exception (`REAL_TREE_SUITES`: `slate.test.js` grades the live
 * tree by design). That protects the wall. It does not protect a suite run
 * DIRECTLY (`node tests/x.test.js`), a suite that spawns a child with a
 * cleaned env, or a new suite that never pins its brain - those fall back to
 * `models/state.json`'s current brain, which is the operator's real memory.
 *
 * These pins grade that property instead of trusting it:
 *
 *   I1  the guard grades the DISK pointer, not the env it runs under
 *   I2  a suite that writes the operator brain is CAUGHT (fixture, tmp root)
 *   I3  a suite that isolates in a scratch brain is NOT flagged (the mechanism)
 *   I4  the same write is caught on the REAL tree, then cleaned exactly
 *   I5  a state.json rewrite is caught AND restored to its exact bytes
 *   I6  a sample of real suites leaves the operator tree untouched
 *   I7  the runner still pins a brain per suite, and its exception is derived
 *   I8  the guard fails CLOSED on an absent tree
 *
 * Why the rule is graded dynamically and not grepped: "this suite writes" is
 * not a string. A pin that looks for `fs.writeFileSync` flags a suite writing
 * its own temp dir and misses one calling `brain.writeTo`; a pin that looks
 * for `scratchBrain(` misses a child process. Running the suite and watching
 * the operator surface is the only shape that can tell the two apart.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const guard = require('./_isolation-guard');

const ROOT = guard.ROOT;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

/** A throwaway root with an operator-shaped models tree. */
function fakeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-guard-'));
    fs.mkdirSync(path.join(root, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({ currentBrain: 'vant', stack: ['vant'] }));
    fs.writeFileSync(path.join(root, 'models', 'private', 'vant', 'identity.md'), 'operator memory\n');
    return root;
}

/** Child that performs one write, so the guard grades a real process. */
function writeChild(target, body) {
    return ['-e', [
        "'use strict';",
        "const fs = require('fs');",
        "const path = require('path');",
        `const target = path.join(${JSON.stringify(target)});`,
        body
    ].join('\n')];
}

// ---- I1: the target is the DISK pointer -----------------------------------
pin('I1 the guard grades models/state.json on disk, not VANT_BRAIN', () => {
    const root = fakeRoot();
    try {
        const before = guard.activeBrain(root);
        const old = process.env.VANT_BRAIN;
        process.env.VANT_BRAIN = 'env-only-brain';
        const during = guard.activeBrain(root);
        if (old === undefined) delete process.env.VANT_BRAIN; else process.env.VANT_BRAIN = old;
        assert.strictEqual(before, 'vant', 'fixture root resolves vant');
        assert.strictEqual(during, before, 'a VANT_BRAIN in the guard process moved the target');
        const real = guard.snapshotOperator();
        // A CLEAN CLONE (CI) has no operator brain: `models/state.json` is runtime
        // state, not a committed file. Then there is nothing to protect, and the
        // honest answer is to say so, not to fail - the fixture pins below still
        // grade the guard, and a developer tree grades the real one.
        if (fs.existsSync(path.join(ROOT, 'models', 'state.json'))) {
            assert.strictEqual(real.brain, guard.activeBrain(), 'the real snapshot and the disk pointer disagree');
            assert.ok(real.entries.has('models/state.json'), 'the real snapshot omits models/state.json');
        } else {
            console.log('    · I1 real-tree half skipped: no models/state.json in this tree (clean clone)');
            assert.strictEqual(real.brain, 'vant', 'a clean tree still resolves the default brain');
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- I2: discrimination on a fixture root ---------------------------------
pin("I2 a child that writes the operator brain is CAUGHT and named", () => {
    const root = fakeRoot();
    try {
        const leak = path.join(root, 'models', 'private', 'vant', 'leaked.md');
        const r = guard.runGuarded({ root, args: writeChild(leak, "fs.writeFileSync(target, 'poison');") });
        assert.strictEqual(r.status, 0, 'fixture exited ' + r.status);
        assert.ok(r.changed >= 1, 'the guard saw no change for a real write');
        assert.ok(r.diff.added.includes('models/private/vant/leaked.md'),
            'the guard did not name the leaked path: ' + guard.describe(r.diff));
        assert.throws(() => guard.assertClean(r, 'fixture'), /wrote the operator's brain/, 'assertClean allowed a write');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- I3: the isolation mechanism is not a leak ----------------------------
pin('I3 a scratch-brain write is NOT flagged (it is how suites isolate)', () => {
    const root = fakeRoot();
    try {
        const scratch = path.join(root, 'models', 'private', 'sw-probe-1', 'note.md');
        fs.mkdirSync(path.dirname(scratch), { recursive: true });
        const r = guard.runGuarded({ root, args: writeChild(scratch, "fs.writeFileSync(target, 'scratch');") });
        assert.strictEqual(r.status, 0, 'fixture exited ' + r.status);
        assert.strictEqual(r.changed, 0, 'a scratch write failed the guard: ' + guard.describe(r.diff));
        const outside = guard.outsideScope(root);
        assert.ok(outside.some((p) => p.startsWith('models/private/sw-probe-1')), 'the scratch dir vanished from the report');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- I4: the same shape on the REAL tree, cleaned exactly -----------------
pin('I4 the real operator tree catches the write, and the probe is cleaned', () => {
    const brainDir = path.join(ROOT, 'models', 'private', guard.activeBrain());
    const probe = path.join(brainDir, '.isolation-probe-' + process.pid);
    const createdDir = !fs.existsSync(brainDir);
    try {
        if (createdDir) fs.mkdirSync(brainDir, { recursive: true });
        const r = guard.runGuarded({
            args: writeChild(probe, "fs.writeFileSync(target, 'probe');")
        });
        const rel = path.relative(ROOT, probe).split(path.sep).join('/');
        assert.strictEqual(r.status, 0, 'fixture exited ' + r.status);
        assert.ok(r.diff.added.includes(rel), 'the guard missed the real-tree write: ' + guard.describe(r.diff));
    } finally {
        // Delete exactly the file this pin created, nothing else.
        try { fs.unlinkSync(probe); } catch (_e) { /* already gone */ }
        if (createdDir) { try { fs.rmdirSync(brainDir); } catch (_e) { /* not empty */ } }
    }
    const after = guard.snapshotOperator().entries;
    assert.ok(!after.has(path.relative(ROOT, probe).split(path.sep).join('/')), 'the probe survived its cleanup');
});

// ---- I5: state.json rewrite is caught and restored ------------------------
pin('I5 a state.json rewrite is caught and the bytes are restored', () => {
    const stateFile = path.join(ROOT, 'models', 'state.json');
    if (!fs.existsSync(stateFile)) return; // a fresh clone may have no pointer yet
    const before = fs.readFileSync(stateFile);
    try {
        const r = guard.runGuarded({
            args: writeChild(stateFile, "fs.writeFileSync(target, fs.readFileSync(target));")
        });
        assert.strictEqual(r.status, 0, 'fixture exited ' + r.status);
        assert.ok(r.diff.changed.includes('models/state.json'), 'a same-bytes rewrite went unseen (mtime is the tell)');
        assert.strictEqual(r.restored, true, 'the guard graded the write and left it behind');
    } finally {
        if (sha(fs.readFileSync(stateFile)) !== sha(before)) fs.writeFileSync(stateFile, before);
    }
    assert.strictEqual(sha(fs.readFileSync(stateFile)), sha(before), 'state.json bytes drifted across the pin');
});

// ---- I6: a sample of real suites is clean --------------------------------
pin('I6 five real suites leave the operator brain untouched', () => {
    // `teams.test.js` is the regression this round found: a direct run wrote
    // `models/private/<active>/orgchart/teams.json` with its fixed-name orgs.
    // It now mints a scratch brain, and this sample keeps it honest.
    const sample = ['hash-canon.test.js', 'codeowners.test.js', 'scan-zero-defaults.test.js', 'audit-round58-statestore.test.js', 'teams.test.js'];
    const bad = [];
    for (const suite of sample) {
        assert.ok(fs.existsSync(path.join(ROOT, 'tests', suite)), 'sampled suite is missing: ' + suite);
        const r = guard.runSuite(suite, { timeoutMs: 180000 });
        if (r.status !== 0) bad.push(suite + ' exited ' + r.status);
        else if (r.changed) bad.push(suite + ' wrote ' + guard.describe(r.diff));
    }
    assert.deepStrictEqual(bad, [], 'sampled suites are not isolated: ' + bad.join(' | '));
});

// ---- I7: the runner's promise, derived ------------------------------------
pin('I7 the runner still pins a throwaway brain, and its exception is derived', () => {
    assert.strictEqual(guard.sweepPinsBrain(), true,
        'tests/run-all.js no longer sets VANT_BRAIN per suite - the wall lost its isolation');
    // A detector that cannot see a drift is a comment. Grade it against a
    // MUTATED copy of the runner source (the real file is never edited here).
    const runnerSrc = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
    assert.strictEqual(guard.sweepPinsBrain(runnerSrc.replace(/VANT_BRAIN:\s*runBrain/, "VANT_BRAIN: 'vant'")), false,
        'the runner pin cannot see a suite running on the operator brain');
    const real = guard.realTreeSuites();
    assert.ok(real, 'REAL_TREE_SUITES could not be read from tests/run-all.js');
    // The documented exception list. A new real-tree suite must be added HERE
    // with its reason, in the same commit - an ungraded exception is how the
    // operator's brain gets written by "one special suite".
    assert.deepStrictEqual([...real].sort(), ['slate.test.js'],
        'REAL_TREE_SUITES changed: ' + [...real].join(',') + ' - update this pin with the reason');
    for (const suite of real) assert.ok(fs.existsSync(path.join(ROOT, 'tests', suite)), 'real-tree suite is missing: ' + suite);
    const widened = guard.realTreeSuites(runnerSrc.replace("new Set(['slate.test.js'])", "new Set(['slate.test.js', 'sneaky.test.js'])"));
    assert.ok(widened && widened.has('sneaky.test.js'), 'the exception parser cannot see a newly widened list');
});

// ---- I8: fail closed ------------------------------------------------------
pin('I8 the guard refuses an absent tree instead of answering clean', () => {
    assert.throws(() => guard.snapshotOperator(path.join(os.tmpdir(), 'no-models-here-' + process.pid)), /refusing to grade an absent tree/);
    assert.throws(() => guard.runGuarded({ root: path.join(os.tmpdir(), 'no-models-here-' + process.pid), args: ['-e', ''] }), /refusing to grade an absent tree/);
});

console.log('\n=== suite isolation: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 ? 0 : 1);
