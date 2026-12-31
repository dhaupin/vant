'use strict';

/**
 * Stone drift (vant#792 requirement 3).
 *
 * A stone is point-in-time, so "current" must be provable and "drifted" must
 * say WHICH claim broke. These pins mint a real stone, then move the recorded
 * state under it and grade the verdict: commit behind, version bump, no state
 * recorded, and a stone describing another repo. The `unclaimed` pin is the one
 * that keeps the gate honest - a stone minted before the state existed must
 * never read as a pass.
 */

require('./scratch-brain').scratchBrain('rb-stone-drift');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const os = require('os');
const drift = require('../lib/stone-drift');
const transform = require('../lib/transform');

const results = [];
async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, error: e && e.message });
    }
}

const ROOT = path.resolve(__dirname, '..');
const OUT = '.rb-drift-stone.json';

function run(args, env = {}) {
    return childProcess.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'horcrux.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: 'rb-stone-drift', VANT_BRAIN_PASSWORD: 'pw' }, env)
    });
}

function wrapperOf() {
    const verify = require('../lib/horcrux-verify');
    const read = verify.readStone(OUT, { password: 'pw' });
    assert.ok(read.ok, 'stone did not decode: ' + (read.error || ''));
    return read.wrapper;
}

function patchStone(mutate) {
    const wrapper = wrapperOf();
    mutate(wrapper);
    fs.writeFileSync(OUT, require('../lib/horcrux-verify').sealJsonStone(wrapper, 'pw'));
}

(async () => {
    const live = drift.gitState(ROOT);
    const haveGit = Boolean(live.commit);
    if (!haveGit) {
        console.log('  (skip: this tree is not a git work tree, so drift has nothing to compare)');
        process.exit(0);
    }

    fs.mkdirSync(path.join('models', 'private', 'rb-stone-drift'), { recursive: true });
    fs.writeFileSync(path.join('models', 'private', 'rb-stone-drift', 'notes.md'), 'a memory\n');
    await transform.toHorcrux(OUT, { password: 'pw', brains: ['rb-stone-drift'], trustedOutputPath: true });

    await test('D1 the wrapper records the state the stone describes', () => {
        const wrapper = wrapperOf();
        assert.ok(wrapper.state, 'state present');
        assert.strictEqual(wrapper.state.commit, live.commit);
        assert.strictEqual(wrapper.state.version, live.version);
        assert.ok(wrapper.state.repo, 'repo recorded');
        assert.ok(!/@/.test(wrapper.state.repo), 'a credential in the remote URL must not enter the stone');
    });

    await test('D2 a freshly minted stone is current (exit 0)', () => {
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'current', JSON.stringify(d.reasons));
        assert.strictEqual(d.behind, 0);
        const r = run(['drift', OUT]);
        assert.strictEqual(r.status, 0, (r.stdout || '') + (r.stderr || ''));
    });

    await test('D3 a commit behind is drift, and the count is named (exit 1)', () => {
        const parent = childProcess.execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: ROOT, encoding: 'utf8' }).trim();
        patchStone((w) => { w.state.commit = parent; });
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'drifted');
        assert.ok(d.behind >= 1, 'behind >= 1, got ' + d.behind);
        assert.ok(d.reasons.some((r) => /commit\(s\) behind/.test(r)), JSON.stringify(d.reasons));
        assert.strictEqual(run(['drift', OUT]).status, 1);
        patchStone((w) => { w.state.commit = live.commit; });
    });

    await test('D4 --max-behind tolerates a stale stone the operator has accepted', () => {
        const parent = childProcess.execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: ROOT, encoding: 'utf8' }).trim();
        patchStone((w) => { w.state.commit = parent; });
        // On a merge commit HEAD~1 can be more than one commit behind: every
        // commit brought in by the merge is also in HEAD's history. Measure the
        // real gap so the pin tests the tolerance boundary, not a linear history.
        const behind = Number(childProcess.execFileSync('git', ['rev-list', '--count', parent + '..HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim());
        assert.ok(behind >= 1, 'HEAD~1 is at least one commit behind, got ' + behind);
        const tight = drift.driftStone(OUT, { password: 'pw', root: ROOT, maxBehind: behind - 1 });
        assert.strictEqual(tight.status, 'drifted', JSON.stringify(tight.reasons));
        assert.strictEqual(run(['drift', OUT, '--max-behind', String(behind - 1)]).status, 1);
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT, maxBehind: behind });
        assert.strictEqual(d.status, 'current', JSON.stringify(d.reasons));
        assert.strictEqual(run(['drift', OUT, '--max-behind', String(behind)]).status, 0);
        patchStone((w) => { w.state.commit = live.commit; });
    });

    await test('D5 a version bump without a re-seal is drift, even at HEAD', () => {
        patchStone((w) => { w.state.version = '0.0.1'; });
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'drifted');
        assert.ok(d.reasons.some((r) => /without a re-seal/.test(r)), JSON.stringify(d.reasons));
        assert.strictEqual(run(['drift', OUT]).status, 1);
        patchStone((w) => { w.state.version = live.version; });
    });

    await test('D6 no recorded state is unclaimed, never a pass (exit 2)', () => {
        patchStone((w) => { delete w.state; });
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'unclaimed');
        assert.ok(/nothing to compare/.test(d.reasons[0]));
        assert.strictEqual(run(['drift', OUT]).status, 2);
    });

    await test('D7 a stone describing another repo is foreign, not drifted (exit 2)', () => {
        patchStone((w) => {
            w.state = { repo: 'https://github.com/other/thing.git', commit: live.commit, version: live.version };
        });
        const d = drift.driftStone(OUT, { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'foreign');
        assert.strictEqual(run(['drift', OUT]).status, 2);
    });

    await test('D8 a missing stone is unreadable, never current', () => {
        const d = drift.driftStone('.rb-no-such-stone.json', { password: 'pw', root: ROOT });
        assert.strictEqual(d.status, 'unreadable');
        assert.strictEqual(run(['drift', '.rb-no-such-stone.json']).status, 2);
    });

    await test('D9 normaliseRepo treats ssh and https forms of one remote as the same repo', () => {
        const a = drift.normaliseRepo('git@github.com:dhaupin/vant.git');
        const b = drift.normaliseRepo('https://github.com/dhaupin/vant');
        assert.strictEqual(a, b);
    });

    await test('D9b an EMPTY userinfo is stripped too, and is the same repo', () => {
        // `https://@host/owner/repo` is what a scrubbed remote looks like (and
        // what an unset token leaves behind). The strip was `+`, so the `@`
        // survived into the stone, and the form did not normalise to the ssh
        // form of the same repo.
        assert.strictEqual(drift.normaliseRepo('https://@github.com/o/r.git'), drift.normaliseRepo('git@github.com:o/r.git'));
        assert.strictEqual(drift.normaliseRepo('https://tok@github.com/o/r'), drift.normaliseRepo('git@github.com:o/r.git'));
        assert.ok(!/@/.test(drift.normaliseRepo('https://@github.com/o/r.git')));
    });

    await test('D10 --json is machine-readable for a host CI', () => {
        const r = run(['drift', OUT, '--json']);
        const parsed = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
        assert.ok(parsed.status, 'status field');
        assert.ok(parsed.live && parsed.recorded, 'both sides reported');
    });

    await test('D11 a tree with no readable git state answers unknown, never current', () => {
        // The crashtest pack caught this: run outside a checkout, `gitState`
        // finds nothing, so a foreign stone compared against nothing and read
        // `current`. Nothing to compare is never a pass.
        const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-drift-bare-'));
        try {
            const d = drift.driftStone(path.join(bare, 'no-stone.json'), {
                root: bare,
                state: { repo: 'https://github.com/other/thing.git', commit: 'deadbeef' }
            });
            assert.strictEqual(d.status, 'unknown');
            assert.strictEqual(d.code, 'HORCRUX_DRIFT_UNKNOWN');
            assert.ok(d.reasons[0].includes('cannot be compared'), d.reasons[0]);
        } finally {
            fs.rmSync(bare, { recursive: true, force: true });
        }
    });

    await test('D12 the CLI maps unknown to exit 2', () => {
        const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-drift-cli-'));
        try {
            const r = childProcess.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'horcrux.js'), 'drift', path.join(bare, 'no-stone.json')], {
                cwd: bare, encoding: 'utf8', timeout: 30000
            });
            assert.strictEqual(r.status, 2, 'exit 2 for an unreadable/unknown stone: ' + (r.stdout || '') + (r.stderr || ''));
        } finally {
            fs.rmSync(bare, { recursive: true, force: true });
        }
    });

    for (const f of [OUT, path.join('models', 'private', 'rb-stone-drift', 'notes.md')]) {
        try { fs.unlinkSync(f); } catch (_e) { /* already gone */ }
    }

    const failed = results.filter((r) => !r.ok);
    for (const r of results) console.log((r.ok ? '  \u2713 ' : '  \u2717 ') + r.name + (r.ok ? '' : ' \u2014 ' + r.error));
    console.log('\n=== stone drift pins: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed ===');
    process.exit(failed.length ? 1 : 0);
})();
