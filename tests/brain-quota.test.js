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
 * RUN compaction report - it mutates nothing. `compact()` archives each large
 * text file's ORIGINAL bytes and replaces the file with a dated digest that
 * names its sha256; `restore()` verifies that sha256 and puts the exact bytes
 * back. `vant brain size` reports the numbers and the health report carries
 * the same measurement as the `brain-size` row.
 *
 * DISCRIMINATION, stated honestly: every pin below fails pre-fix by ABSENCE
 * (the module did not exist, so the suite stops at require). The behavioural
 * proof is the measured pre-fix number above (4,000,000 bytes accepted) and
 * P4/P4b, which show the same growth now refused and the file NOT written.
 * P2b/P9 are the controls: a small brain stays `ok`, and a dry run leaves the
 * tree byte-identical.
 *
 * P11-P14 pin the reversible compaction: a dry run writes nothing, the real
 * pass archives the exact bytes and measures smaller, and restore returns the
 * file byte-for-byte. P12b/P12c are the fail-closed halves: a file edited
 * after compaction is not overwritten, and a tampered archive is refused.
 * P15 pins the CLI surface (`vant brain size`, `vant brain compact --dry-run`)
 * and P16 the `brain-size` row in `vant health` (ok / warn / fail).
 *
 * Run: node tests/brain-quota.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('rb-brain-quota');

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = require(path.join(ROOT, 'lib', 'brain'));
const Q = require(path.join(ROOT, 'lib', 'brain-quota'));
const config = require(path.join(ROOT, 'lib', 'config'));
const hash = require(path.join(ROOT, 'lib', 'hash'));
const { runBin } = require('./_child');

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
    // P9b used to assert the named GAP (`/not implemented/`). The gap is
    // closed, so the pin now asserts the other half - the dry run mutates
    // nothing - plus the note that points at the step which does write.
    ok('P9b control: the dry run mutates nothing and names the command that performs it',
        Q.measure(BRAIN_PATH).bytes === beforePlan && fs.existsSync(path.join(BRAIN_PATH, 'quotanotes', 'big.md'))
        && /vant brain compact/.test(plan.note));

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

    // --------------------------------------------------------------- P11 ---
    // Compaction is REVERSIBLE: a dry run writes nothing, the real pass
    // archives the original bytes and leaves a digest that names them.
    const archiveA = path.join(os.tmpdir(), 'vant-brain-archive-a-' + process.pid);
    const archiveB = path.join(os.tmpdir(), 'vant-brain-archive-b-' + process.pid);
    const archiveC = path.join(os.tmpdir(), 'vant-brain-archive-c-' + process.pid);
    const cleanupArchives = () => {
        for (const dir of [archiveA, archiveB, archiveC]) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        }
    };
    cleanupArchives();
    process.once('exit', cleanupArchives);

    await BRAIN.write('quotanotes', 'big', 'B'.repeat(Q.DIGEST_FILE_BYTES + 4000));
    const bigFile = path.join(BRAIN_PATH, 'quotanotes', 'big.md');
    const originalBig = fs.readFileSync(bigFile);
    const originalHash = hash.sha256(originalBig);
    const bytesBefore = Q.measure(BRAIN_PATH).bytes;

    const dry = Q.compact(BRAIN_PATH, { minBytes: 1000, archiveDir: archiveA, dryRun: true });
    ok('P11a a dry run names the digest candidates and writes nothing',
        dry.ok === true && dry.dryRun === true && dry.entries.some((e) => e.rel === 'quotanotes/big.md')
        && fs.readFileSync(bigFile).equals(originalBig) && !fs.existsSync(archiveA) && /nothing was written/.test(dry.message),
        JSON.stringify({ entries: dry.entries.map((e) => e.rel), message: dry.message }));

    const cmp = Q.compact(BRAIN_PATH, { minBytes: 1000, archiveDir: archiveA });
    const digestText = fs.readFileSync(bigFile, 'utf8');
    ok('P11b compact() archives the original, digests it, and the brain measures smaller',
        cmp.ok === true && cmp.entries.some((e) => e.rel === 'quotanotes/big.md')
        && digestText.startsWith(Q.DIGEST_MARKER) && cmp.bytesAfter < bytesBefore
        && fs.existsSync(cmp.archive),
        JSON.stringify({ bytesBefore, bytesAfter: cmp.bytesAfter, entries: cmp.entries.map((e) => e.rel) }));
    ok('P11c the digest names the original sha256 and the restore command',
        digestText.includes(originalHash) && /vant brain restore/.test(digestText)
        && /original size: \d+ bytes/.test(digestText),
        digestText.slice(0, 400));
    const manifest = JSON.parse(fs.readFileSync(path.join(cmp.archive, 'manifest.json'), 'utf8'));
    const row = manifest.rows.find((r) => r.rel === 'quotanotes/big.md');
    const archivedBytes = row ? fs.readFileSync(path.join(cmp.archive, row.archived)) : Buffer.alloc(0);
    ok('P11d the manifest records the sha256 and the archive copy is the exact original',
        !!row && row.sha256 === originalHash && archivedBytes.equals(originalBig),
        row ? JSON.stringify(row) : 'no row');

    // --------------------------------------------------------------- P12 ---
    // The reverse step: byte-for-byte, verified, and fail-closed.
    const back = Q.restore(BRAIN_PATH, { archiveDir: archiveA });
    ok('P12a restore() puts the recorded original back byte-for-byte',
        back.ok === true && back.restored.some((r) => r.rel === 'quotanotes/big.md')
        && fs.readFileSync(bigFile).equals(originalBig) && hash.sha256(fs.readFileSync(bigFile)) === originalHash,
        JSON.stringify({ restored: back.restored.map((r) => r.rel), message: back.message }));

    Q.compact(BRAIN_PATH, { minBytes: 1000, archiveDir: archiveB });
    fs.writeFileSync(bigFile, '# an agent wrote new content after the compaction\n');
    const conflict = Q.restore(BRAIN_PATH, { archiveDir: archiveB });
    const conflictRow = conflict.failed.find((f) => f.rel === 'quotanotes/big.md');
    ok('P12b restore() refuses to overwrite a file edited after compaction',
        conflict.ok === false && !!conflictRow && conflictRow.code === 'E_BRAIN_COMPACT_CONFLICT'
        && fs.readFileSync(bigFile, 'utf8').startsWith('# an agent wrote new content'),
        JSON.stringify(conflictRow || conflict.message));

    await BRAIN.write('quotanotes', 'tamper', 'T'.repeat(5000));
    const tamperFile = path.join(BRAIN_PATH, 'quotanotes', 'tamper.md');
    const tcmp = Q.compact(BRAIN_PATH, { minBytes: 1000, archiveDir: archiveC });
    const tman = JSON.parse(fs.readFileSync(path.join(tcmp.archive, 'manifest.json'), 'utf8'));
    const trow = tman.rows.find((r) => r.rel === 'quotanotes/tamper.md');
    fs.writeFileSync(path.join(tcmp.archive, trow.archived), 'tampered bytes');
    const tampered = Q.restore(BRAIN_PATH, { archiveDir: archiveC, file: 'quotanotes/tamper.md' });
    const tFail = tampered.failed.find((f) => f.rel === 'quotanotes/tamper.md');
    ok('P12c restore() refuses an archive copy that does not match its sha256',
        tampered.ok === false && !!tFail && tFail.code === 'E_BRAIN_ARCHIVE_MISMATCH'
        && fs.readFileSync(tamperFile, 'utf8').startsWith(Q.DIGEST_MARKER),
        JSON.stringify(tFail || tampered.message));

    // --------------------------------------------------------------- P13 ---
    // The operator's answer, through the real CLI.
    const sizeJson = JSON.parse(await runBin(path.join(ROOT, 'bin', 'vant.js'), ['brain', 'size', '--json'], { cwd: ROOT }));
    const listedBytes = Q.measure(BRAIN_PATH).bytes;
    ok('P13 `vant brain size --json` reports the measured bytes and both ceilings',
        sizeJson.root === path.resolve(BRAIN_PATH) && sizeJson.bytes === listedBytes
        && sizeJson.files === Q.measure(BRAIN_PATH).files
        && sizeJson.softBytes === Q.DEFAULTS.softBytes && sizeJson.hardBytes === Q.DEFAULTS.hardBytes
        && ['ok', 'soft', 'hard'].includes(sizeJson.level) && Array.isArray(sizeJson.byFile),
        JSON.stringify({ root: sizeJson.root, bytes: sizeJson.bytes, level: sizeJson.level }));

    const cliDry = JSON.parse(await runBin(path.join(ROOT, 'bin', 'vant.js'), ['brain', 'compact', '--dry-run', '--json'], { cwd: ROOT }));
    ok('P14 `vant brain compact --dry-run` is wired and writes nothing',
        cliDry.dryRun === true && cliDry.ok === true && Q.measure(BRAIN_PATH).bytes === listedBytes,
        JSON.stringify({ dryRun: cliDry.dryRun, message: cliDry.message }));

    // --------------------------------------------------------------- P15 ---
    // Size is reported by `vant health`, and the row follows the policy level.
    const health = require(path.join(ROOT, 'lib', 'health-report'));
    const human = require(path.join(ROOT, 'lib', 'health-human'));
    setCaps(null, null);
    const hOk = health.collect({ brainPath: BRAIN_PATH });
    const okRow = hOk.checks.find((c) => c.id === 'brain-size');
    ok('P15a a brain under the soft ceiling draws an ok brain-size row',
        !!okRow && okRow.status === 'ok' && okRow.data.bytes === Q.measure(BRAIN_PATH).bytes
        && okRow.data.hardBytes === Q.DEFAULTS.hardBytes, JSON.stringify(okRow));
    ok('P15b the human surface draws the row under its own label',
        /Brain size:/.test(human.render(hOk).text) && /brain size /.test(okRow.detail));

    const liveBytes = Q.measure(BRAIN_PATH).bytes;
    setCaps(Math.max(1, liveBytes - 1), liveBytes + 10 * 1024 * 1024);
    const hSoft = health.collect({ brainPath: BRAIN_PATH });
    const softRow = hSoft.checks.find((c) => c.id === 'brain-size');
    ok('P15c over the soft ceiling the row warns and names the compaction command',
        !!softRow && softRow.status === 'warn' && /vant brain compact/.test(softRow.detail), JSON.stringify(softRow));

    setCaps(1, 1);
    const hHard = health.collect({ brainPath: BRAIN_PATH });
    const hardRow = hHard.checks.find((c) => c.id === 'brain-size');
    ok('P15d over the hard ceiling the row FAILS (writes refuse) and names E_BRAIN_QUOTA',
        !!hardRow && hardRow.status === 'fail' && /E_BRAIN_QUOTA/.test(hardRow.detail), JSON.stringify(hardRow));

    setCaps(null, null);
    cleanupArchives();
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
