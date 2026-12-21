#!/usr/bin/env node
/**
 * (vant#827) The smoke battery graded "printed something" as a usage screen.
 *
 * `tests/ci.js` classified a NON-ZERO self-exit with:
 *
 *     if (result.out.trim() && !err.includes('Error') && !err.includes('failed')) pass();
 *
 * So any bin that failed and explained itself on stdout read as a passing USAGE
 * SCREEN. Measured on the seed batch: `boot` (amnesia banner, exit 1 - a fresh
 * tree has no boot source) and `qc` (the battery reporting the sandbox's own
 * gaps, exit 1) both passed that way, and neither could ever have failed. The
 * verdict was invisible in the tally, which is the same defect class as an
 * unobservable timeout.
 *
 * The rule is now content-based (a usage screen says "usage" or mentions
 * `--help`), and the two posture bins are named in POSTURE_NONZERO so they show
 * as SKIPS with a reason instead of a silent pass.
 *
 * DISCRIMINATION: V1 (an explained non-zero exit is a failure) and V4 (a posture
 * bin is a skip, not a pass) fail against the pre-fix classifier - which is
 * exactly the silent pass. V2/V3/V5/V6 are the controls that keep the tightening
 * from over-reaching: a real usage screen still passes, an environment denial and
 * a sandbox refusal still skip, and a coded refusal still fails with its text.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const ci = require(path.join(__dirname, 'ci.js'));
const classify = ci.classifySmokeExit;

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

const R = (code, out, err) => ({ code, out: out || '', err: err || '' });

pin('V1 an explained non-zero exit is a FAILURE, not a usage screen', () => {
    const v = classify('some-bin', R(1, 'Compressed 3 files\n', 'the input path does not exist'));
    assert.strictEqual(v.verdict, 'fail', 'an explained non-zero exit passed: ' + JSON.stringify(v));
    assert.ok(/does not exist/.test(v.detail), 'the failure detail lost the reason: ' + v.detail);
});

pin('V2 control: a real usage screen still passes', () => {
    assert.strictEqual(classify('x', R(1, 'Usage: vant x <verb> [--json]')).verdict, 'pass');
    assert.strictEqual(classify('x', R(2, 'Try `vant x --help` for the options.')).verdict, 'pass');
});

pin('V3 control: an environment denial still skips', () => {
    // the list is what decides - EADDRINUSE is not on it (a busy port is a real
    // defect, not a permission posture); EPERM is
    const v = classify('x', R(1, '', 'Error: EPERM: operation not permitted'));
    assert.strictEqual(v.verdict, 'skip', JSON.stringify(v));
    assert.ok(/environment cannot run/.test(v.detail), v.detail);
});

pin('V4 a posture bin is a SKIP with its reason, never a silent pass', () => {
    for (const name of Object.keys(ci.POSTURE_NONZERO)) {
        const v = classify(name, R(1, 'a banner on stdout', 'a banner on stderr'));
        assert.strictEqual(v.verdict, 'skip', name + ' was graded ' + v.verdict);
        assert.ok(/by posture/.test(v.detail) && v.detail.length > 40, name + ' skip reason is too thin: ' + v.detail);
    }
});

pin('V5 a posture bin that prints a usage screen still passes (the screen wins)', () => {
    const name = Object.keys(ci.POSTURE_NONZERO)[0];
    assert.strictEqual(classify(name, R(1, 'Usage: vant ' + name)).verdict, 'pass');
});

// (vant#830 follow-up) #827 identified a usage screen by the literal word
// "usage", so `compute`/`format`/`canvas` - which print `Available: run, eval,
// list, status` and exit 1 for a bare no-arg - were graded FAILURES, and `ci`
// plus `ceiling` were red on the tip. The screen is content, not vocabulary.
pin('V7 a verb-list usage screen passes (the words a usage line uses)', () => {
    for (const out of ['Available: run, eval, list, status', '\nAvailable: spiral, svg, markdown, share\n']) {
        const v = classify('compute', R(1, out, ''));
        assert.strictEqual(v.verdict, 'pass', out + ' graded ' + v.verdict);
    }
    // "Use -h for help." is a usage refusal, and it arrives on STDERR
    const v = classify('rerank', R(1, '', '[Rerank] Missing query. Use -h for help.'));
    assert.strictEqual(v.verdict, 'pass', 'stderr usage refusal graded ' + v.verdict);
});

pin('V8 a real failure is still a failure (the widening did not swallow errors)', () => {
    const v = classify('x', R(1, 'Available: nothing', 'Error: ENOENT: no such file or directory, open /nope'));
    assert.strictEqual(v.verdict, 'fail', 'a throw with a verb list on stdout passed');
});

pin('V9 every posture row names a precondition, not a verdict', () => {
    for (const [name, why] of Object.entries(ci.POSTURE_NONZERO)) {
        assert.ok(why.length >= 20, name + ' reason too thin: ' + why);
        assert.ok(/needs|by design|posture|reports|has nothing|cannot/.test(why), name + ' reason names no precondition: ' + why);
    }
});

pin('V6 a silent non-zero exit fails with the exit code', () => {
    const v = classify('x', R(7, '', ''));
    assert.strictEqual(v.verdict, 'fail');
    assert.strictEqual(v.detail, 'exit 7');
});

console.log('\n=== ci smoke verdict: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 && passed > 0 ? 0 : 1);
