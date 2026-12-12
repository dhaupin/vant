#!/usr/bin/env node
/**
 * Brain growth policy (vant#626).
 *
 * THE DEFECT, measured on the tree before this change:
 *
 *   a scratch brain accepted 40 writes of 100 KB = 4,000,000 bytes with no
 *   warning and no refusal, `brain.size` did not exist, and `lib/brain-quota`
 *   did not exist. Nothing could answer "how big is this brain, and what is
 *   the ceiling?" - so the context window fills with stale memory and the disk
 *   fills, both silently.
 *
 * THE FIX: lib/brain-quota.js measures a root (bytes, files, per-file line
 * counts), holds a soft/hard policy (VANT_BRAIN_SOFT_BYTES 8 MiB default,
 * VANT_BRAIN_HARD_BYTES 64 MiB default), and answers `checkWrite()` before a
 * write lands. lib/brain.js asks it on both write doors: over the hard ceiling
 * the write REFUSES with E_BRAIN_QUOTA and nothing is written; the first soft
 * crossing emits `brain:quota:soft` and one audit warning. `plan()` is a DRY
 * RUN compaction report - it mutates nothing.
 *
 * DISCRIMINATION, stated honestly: every pin below fails pre-fix by ABSENCE
 * (the module did not exist, so the suite stops at require). The behavioural
 * proof is the measured pre-fix number above (4,000,000 bytes accepted) and
 * P4/P4b, which show the same growth now refused and the file NOT written.
 * P2b/P9 are the controls: a small brain stays `ok`, and a dry run leaves the
 * tree byte-identical.
 *
 * NAMED GAPS (not closed here): the reversible digest+archive compaction is
 * not implemented - `plan()` is its input report; `vant brain size` and the
 * `vant health` row live in bin/brain.js / lib/health-report.js, which this
 * pass does not own.
 *
 * Run: node tests/brain-quota.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('rb-brain-quota');

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = require(path.join(ROOT, 'lib', 'brain'));
const Q = require(path.join(ROOT, 'lib', 'brain-quota'));
const config = require(path.join(ROOT, 'lib', 'config'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); }
};

const BRAIN_PATH = BRAIN.getBrainPath();
const setCaps = (soft, hard) => {
    if (soft === null) delete process.env.VANT_BRAIN_SOFT_BYTES; else process.env.VANT_BRAIN_SOFT_BYTES = String(soft);
    if (hard === null) delete process.env.VANT_BRAIN_HARD_BYTES; else process.env.VANT_BRAIN_HARD_BYTES = String(hard);
    Q.resetCache();
};

(async () => {
    console.log('\n\ud83e\udde0 BRAIN GROWTH QUOTA (#626)\n');

    // ---------------------------------------------------------------- P1 ---
    // The measurement the tree never had.
    setCaps(null, null);
    await BRAIN.write('quotanotes', 'a', 'alpha\nbeta\ngamma\n');
    await BRAIN.write('quotanotes', 'b', 'delta\n');
    await BRAIN.write('projects', 'deep', 'x'.repeat(1200));
    const m = Q.measure(BRAIN_PATH, { lines: true });
    ok('P1 measure() reports bytes, files and per-file line counts',
        m.exists === true && m.files >= 3 && m.bytes >= 1223 && m.lines >= 4
        && m.byFile.some((f) => f.rel === 'quotanotes/a.md' && f.lines === 3)
        && m.byFile[0].bytes >= m.byFile[m.byFile.length - 1].bytes,
        JSON.stringify({ files: m.files, bytes: m.bytes, lines: m.lines, top: m.byFile[0] }));

    // ---------------------------------------------------------------- P2 ---
    // A small brain is `ok` with the shipped defaults: no false alarm.
    const st = Q.status(BRAIN_PATH);
    ok('P2a status() reports an ok brain against the default ceilings',
        st.level === 'ok' && st.softBytes === Q.DEFAULTS.softBytes && st.hardBytes === Q.DEFAULTS.hardBytes
        && st.policySource === 'default' && st.bytes === Q.measure(BRAIN_PATH).bytes,
        JSON.stringify(st));
    ok('P2b control: the write gate allows a small brain without a warning',
        Q.checkWrite({ root: BRAIN_PATH, incomingBytes: 10 }).ok === true
        && Q.checkWrite({ root: BRAIN_PATH, incomingBytes: 10 }).warn === false);

    // ---------------------------------------------------------------- P3 ---
    // The SOFT ceiling warns (once per root) and keeps accepting writes.
    const live = Q.measure(BRAIN_PATH).bytes;
    setCaps(live + 100, live + 10 * 1024 * 1024);
    const soft = Q.checkWrite({ root: BRAIN_PATH, incomingBytes: 500 });
    ok('P3a the soft ceiling returns warn:true, not a refusal',
        soft.ok === true && soft.warn === true && soft.level === 'soft' && /compaction/.test(soft.message),
        JSON.stringify(soft));
    ok('P3b the warning is emitted once per root, not once per write',
        Q.checkWrite({ root: BRAIN_PATH, incomingBytes: 500 }).warn === false);
    let softWriteErr = null;
    try { await BRAIN.write('quotanotes', 'soft', 'y'.repeat(500)); } catch (e) { softWriteErr = e; }
    ok('P3c a write over the soft ceiling still lands (warn is never a silent refusal)',
        !softWriteErr && (await BRAIN.load('quotanotes/soft')) !== null,
        softWriteErr ? softWriteErr.code + ': ' + softWriteErr.message : 'write ok');

    // ---------------------------------------------------------------- P4 ---
    // The HARD ceiling refuses the GROWTH, and the file is not written.
    const before = Q.measure(BRAIN_PATH).bytes;
    setCaps(100, before + 1000);
    const hardPath = path.join(BRAIN_PATH, 'quota-hard', 'big.md');
    let hardErr = null;
    try { await BRAIN.write('quota-hard', 'big', 'z'.repeat(5000)); } catch (e) { hardErr = e; }
    ok('P4a growth over the hard ceiling refuses with E_BRAIN_QUOTA',
        !!hardErr && hardErr.code === 'E_BRAIN_QUOTA' && hardErr.retryable === false,
        hardErr ? hardErr.code + ': ' + hardErr.message : 'no throw');
    ok('P4b the refused write left NOTHING behind', !fs.existsSync(hardPath));
    ok('P4c the refusal names the bytes, the ceiling and the knob an operator can turn',
        !!hardErr && /5000/.test(hardErr.message) && /over the \d+-byte ceiling/.test(hardErr.message)
        && /VANT_BRAIN_HARD_BYTES/.test(hardErr.message), hardErr && hardErr.message);
    ok('P4d the brain did not grow on a refusal', Q.measure(BRAIN_PATH).bytes === before);

    // ---------------------------------------------------------------- P5 ---
    // A write to ANOTHER brain is gated too, and refuses before it creates the
    // directory (the options.brain half of the write door).
    setCaps(1, 1);
    const otherDir = path.join(path.dirname(BRAIN_PATH), 'quota-other-brain');
    let otherErr = null;
    try { await BRAIN.write('notes', 'x', 'hello', { brain: 'quota-other-brain' }); } catch (e) { otherErr = e; }
    ok('P5 the options.brain write door asks the same quota (and creates no directory)',
        !!otherErr && otherErr.code === 'E_BRAIN_QUOTA' && !fs.existsSync(otherDir),
        otherErr ? otherErr.code : 'no throw');

    // ---------------------------------------------------------------- P6 ---
    // An inverted policy is ordered, never obeyed as written.
    setCaps(4096, 1024);
    const inv = Q.policy();
    ok('P6 an inverted soft/hard pair is ordered and named as adjusted',
        inv.softBytes === 1024 && inv.hardBytes === 4096 && inv.adjusted === true, JSON.stringify(inv));
    setCaps(null, null);

    // ---------------------------------------------------------------- P7 ---
    // An absent root is not a crash, and an unmeasurable root never blocks.
    Q.resetCache();
    const missing = Q.measure(path.join(BRAIN_PATH, 'no-such-dir'), { lines: true });
    ok('P7a an absent root reports exists:false and zero bytes instead of throwing',
        missing.exists === false && missing.files === 0 && missing.bytes === 0 && missing.unmeasured === null);
    const gone = Q.status(path.join(BRAIN_PATH, 'no-such-dir'));
    ok('P7b status() on an absent root is `ok` with a measured zero, not an error', gone.level === 'ok' && gone.bytes === 0);

    // ---------------------------------------------------------------- P8 ---
    // The cache the write path uses: a landed write counts immediately.
    Q.resetCache();
    Q.noteWrite(BRAIN_PATH, 2 * 1024 * 1024);
    const cached = Q.checkWrite({ root: BRAIN_PATH, incomingBytes: 0 });
    ok('P8 noteWrite() feeds the next check (no full walk needed per save)',
        cached.details.bytes >= 2 * 1024 * 1024, JSON.stringify(cached.details));
    Q.resetCache();

    // ---------------------------------------------------------------- P9 ---
    // Compaction is a DRY RUN: candidates named, tree byte-identical.
    await BRAIN.write('quotanotes', 'big', 'w'.repeat(Q.DIGEST_FILE_BYTES + 4000));
    const beforePlan = Q.measure(BRAIN_PATH).bytes;
    const plan = Q.plan(BRAIN_PATH);
    const big = plan.candidates.find((c) => c.rel === 'quotanotes/big.md');
    ok('P9a plan() names the large file as a digest candidate',
        plan.dryRun === true && !!big && big.bytes > Q.DIGEST_FILE_BYTES
        && plan.reclaimableBytes >= big.bytes, JSON.stringify({ candidates: plan.candidates.length, bytes: plan.reclaimableBytes }));
    ok('P9b control: the dry run mutates nothing (same bytes, the file still exists)',
        Q.measure(BRAIN_PATH).bytes === beforePlan && fs.existsSync(path.join(BRAIN_PATH, 'quotanotes', 'big.md'))
        && /not implemented/.test(plan.note));

    // ---------------------------------------------------------------- P10 ---
    // The knobs are registered, so setting one is not a "typo" to health.
    const reg = config.envRegistry();
    ok('P10a both knobs are in the env registry',
        ['VANT_BRAIN_SOFT_BYTES', 'VANT_BRAIN_HARD_BYTES'].every((env) => reg.some((e) => e.env === env
            && e.key.startsWith('brain.') && e.type === 'number' && e.secret === false)));
    process.env.VANT_BRAIN_SOFT_BYTES = '1234';
    ok('P10b the getters honor an env override', config.brainSoftBytes() === 1234);
    process.env.VANT_BRAIN_SOFT_BYTES = 'nope';
    ok('P10c a junk value falls back to the shipped default, not a zero-byte brain',
        config.brainSoftBytes() === 8388608);
    ok('P10d the registry knows the value is set and does not call it unknown',
        !config.unknownEnvVars().some((u) => u.env === 'VANT_BRAIN_SOFT_BYTES'));

    setCaps(null, null);
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
