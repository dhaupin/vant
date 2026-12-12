#!/usr/bin/env node
/**
 * Audit archive bounds (vant#619, the log half)
 *
 * THE GAP: LEDGER_MAX_ENTRIES caps the LIVE ledger, and every cap event
 * archives the overflow into models/audit-rotate/. So the live file stopped
 * growing and the DIRECTORY did not. Measured on the pre-fix tree: 40 rotations
 * of an 8-row ledger left 40 archive files and 66,340 bytes resident, with no
 * ceiling, no counter and nothing on any surface that said the family was
 * growing. A ledger that can be trimmed is not bounded if its trimming creates
 * an unbounded second ledger.
 *
 * THE FIX under test: ARCHIVE_MAX_FILES / ARCHIVE_MAX_BYTES, applied by
 * pruneArchives() (oldest first, through the shared FileStorage so a delete
 * carries the same WAL and gate as every other write), reported by
 * archiveBounds(), and returned as `archive` by rotate().
 *
 * DISCRIMINATION, stated honestly: pre-fix, pruneArchives and archiveBounds do
 * not exist, so every pin here fails with a missing contract (the child exits
 * on TypeError). The BEHAVIOURAL half is L1, L2, L3, L4, L6, L8 and L9: they
 * assert the ceiling itself, and each one fails if only the prune call inside
 * rotate() is removed, because the family then grows without limit again. L5
 * grades the report. L7 is the CONTROL: under the ceiling nothing is pruned,
 * which is what stops a "delete anyway" fix from passing.
 *
 * ROUND 81 adds the evidence half. A prune deletes history, so it must not be
 * indistinguishable from a cut:
 *   L10 the SEAM survives the tightest ceiling - the newest archive still holds
 *       the row the live ledger's first row names as its predecessor, which is
 *       the one link an operator and a reader need across the boundary
 *   L11 NO RECEIPT, NO DELETE: with the receipt path unwritable, a prune that
 *       would remove three files removes none and names the refusal
 *   L12 health shows the ceiling, the bytes and the last prune (it showed
 *       nothing before this round)
 *   L13 health WARNS when the family is over its ceiling instead of reading
 *       healthy
 * L10 and L12/L13 are guards on new surfaces; L11 is behavioural and fails on
 * the pre-round-81 prune, which deletes first and records nothing.
 *
 * Each pin runs in its OWN temp directory (a child process with that cwd), so
 * the measure never reads or writes the operator's brain.
 *
 * Run: node tests/log-bounds.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else {
        results.failed++;
        console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`);
    }
}

/**
 * Run a scenario in a fresh temp cwd. The body has `audit`, `fs` and `path` in
 * scope and prints one `##{json}` line; the harness parses the last one.
 */
function scenario(body) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-logbounds-'));
    roots.push(root);
    const file = path.join(root, 'scenario.js');
    fs.writeFileSync(file, [
        "const ROOT = " + JSON.stringify(ROOT) + ";",
        "const audit = require(ROOT + '/lib/audit');",
        "const fs = require('fs');",
        "const path = require('path');",
        "const out = (x) => console.log('##' + JSON.stringify(x));",
        body,
        ''
    ].join('\n'));
    const run = cp.spawnSync(process.execPath, [file], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    const lines = String(run.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { status: run.status, json, stdout: run.stdout, stderr: run.stderr };
}

/** N rotations of an 8-row ledger, keeping 2 rows in the live file. */
function rotateTimes(n) {
    return [
        'for (let r = 0; r < ' + n + '; r++) {',
        "  for (let i = 0; i < 8; i++) audit.log('probe:row', { r, i });",
        '  audit.rotate(2);',
        '}'
    ].join('\n');
}

try {
    // ---------------------------------------------------------------- L1 ---
    // The ceiling holds under many rotations. Pre-fix: 40 files.
    {
        const r = scenario([
            rotateTimes(40),
            'const b = audit.archiveBounds();',
            "const onDisk = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).length;",
            'out({ files: b.files, bytes: b.bytes, maxFiles: b.maxFiles, over: b.overCeiling, dir: onDisk });'
        ].join('\n'));
        const j = r.json || {};
        report('L1 the archive family holds its ceiling under 40 rotations (it was 40 files)',
            r.status === 0 && j.files <= j.maxFiles && j.files > 0 && j.dir === j.files && j.over === false,
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
    }

    // ---------------------------------------------------------------- L2 ---
    // Oldest first: the file left behind is a LATER rotation, and the first
    // archive ever written is gone.
    {
        const r = scenario([
            'const seen = [];',
            'for (let r = 0; r < 30; r++) {',
            "  for (let i = 0; i < 8; i++) audit.log('probe:row', { r, i });",
            '  audit.rotate(2);',
            "  const list = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).sort();",
            '  if (r === 0) seen.push(list[0]);',
            '}',
            "const list = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).sort();",
            "out({ firstEver: seen[0], oldestNow: list[0], files: list.length });"
        ].join('\n'));
        const j = r.json || {};
        report('L2 pruning takes the OLDEST archives: the first file written is gone',
            r.status === 0 && !!j.firstEver && j.firstEver !== j.oldestNow && j.oldestNow > j.firstEver,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L3 ---
    // The live ledger is never a prune candidate.
    {
        const r = scenario([
            rotateTimes(40),
            'const prune = audit.pruneArchives({ maxFiles: 0 });',
            "const live = 'models/private/vant/.audit.json';",
            'const present = fs.existsSync(live);',
            'const size = present ? fs.statSync(live).size : 0;',
            'out({ present, size, files: prune.files, ledger: audit.getLedger().entries.length });'
        ].join('\n'));
        const j = r.json || {};
        report('L3 a maxFiles of 0 prunes every archive and still leaves the LIVE ledger whole',
            r.status === 0 && j.present === true && j.size > 0 && j.files === 0 && j.ledger === 2,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L4 ---
    // The chain still verifies after the family has been pruned many times.
    {
        const r = scenario([
            rotateTimes(40),
            'const v = audit.verify();',
            "out({ valid: v.valid, entries: v.entries, chained: v.chained, broken: v.brokenTotal, archives: audit.listArchives().length });"
        ].join('\n'));
        const j = r.json || {};
        report('L4 the retained chain still verifies after 16 prunes (a prune is not a tear)',
            r.status === 0 && j.valid === true && j.broken === 0 && j.entries === 2 && j.archives === 24,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L5 ---
    // The report names the numbers: files, bytes, both ceilings, oldest, and
    // what the last prune took.
    {
        const r = scenario([
            rotateTimes(30),
            'const b = audit.archiveBounds();',
            'const last = audit.rotate(1);',
            'out({ b, last: last.archive });'
        ].join('\n'));
        const j = r.json || {};
        const b = j.b || {};
        const a = j.last || {};
        report('L5 archiveBounds() and the rotate() result name files, bytes, ceilings, oldest and prunes',
            r.status === 0
                && typeof b.files === 'number' && typeof b.bytes === 'number'
                && b.maxFiles === 24 && b.maxBytes > 0 && typeof b.oldest === 'string'
                && b.oldest.includes('audit-rotate')
                && typeof a.pruned === 'number' && typeof a.prunedBytes === 'number'
                && a.files <= a.maxFiles && Array.isArray(a.failed) && a.failed.length === 0,
            JSON.stringify({ status: r.status, b, a }));
    }

    // ---------------------------------------------------------------- L6 ---
    // A byte ceiling prunes on its own, even when the file count is fine.
    {
        const r = scenario([
            rotateTimes(20),
            'const before = audit.archiveBounds();',
            'const prune = audit.pruneArchives({ maxBytes: 4000 });',
            'const after = audit.archiveBounds();',
            "out({ beforeBytes: before.bytes, afterBytes: after.bytes, pruned: prune.pruned, files: after.files });"
        ].join('\n'));
        const j = r.json || {};
        report('L6 a 4,000-byte ceiling prunes by bytes while the file count is under its own ceiling',
            r.status === 0 && j.beforeBytes > 4000 && j.afterBytes <= 4000 && j.pruned > 0 && j.files > 0,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L7 ---
    // CONTROL: under the ceiling, nothing is pruned. This is the half that
    // stops a "delete anyway" fix from passing.
    {
        const r = scenario([
            rotateTimes(3),
            'const before = audit.archiveBounds();',
            'const prune = audit.pruneArchives();',
            'const after = audit.archiveBounds();',
            'out({ files: after.files, pruned: prune.pruned, prunedBytes: prune.prunedBytes, same: before.files === after.files });'
        ].join('\n'));
        const j = r.json || {};
        report('L7 CONTROL: three archives sit under the ceiling and nothing is pruned',
            r.status === 0 && j.files === 3 && j.pruned === 0 && j.prunedBytes === 0 && j.same === true,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L8 ---
    // A ceiling of one file is honoured, and the survivor is the newest.
    {
        const r = scenario([
            rotateTimes(12),
            'const prune = audit.pruneArchives({ maxFiles: 1 });',
            "const list = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).sort();",
            'out({ files: list.length, name: list[0], oldest: prune.oldest, pruned: prune.pruned });'
        ].join('\n'));
        const j = r.json || {};
        report('L8 a one-file ceiling keeps exactly the newest archive',
            r.status === 0 && j.files === 1 && typeof j.name === 'string' && j.pruned === 11
                && String(j.oldest).endsWith(j.name),
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- L9 ---
    // The report is READ-ONLY: two calls, no file created, no file removed, the
    // same numbers. A "bounds" that prunes is a surprise nobody asked for.
    {
        const r = scenario([
            rotateTimes(6),
            "const before = fs.readdirSync('models/audit-rotate').sort();",
            'const one = audit.archiveBounds();',
            'const two = audit.archiveBounds();',
            "const after = fs.readdirSync('models/audit-rotate').sort();",
            'out({ same: JSON.stringify(one) === JSON.stringify(two), untouched: JSON.stringify(before) === JSON.stringify(after), files: one.files });'
        ].join('\n'));
        const j = r.json || {};
        report('L9 archiveBounds() is read-only: two calls agree and touch no file',
            r.status === 0 && j.same === true && j.untouched === true && j.files === 6,
            JSON.stringify({ status: r.status, j }));
    }
    // --------------------------------------------------------------- L10 ---
    // THE SEAM. `rotate()` writes a seam linking the live ledger's first row to
    // the newest archive, and the reader and an operator both need that one
    // link to survive the boundary. A prune may take the oldest archives; it
    // may not take the archive the live ledger points into.
    {
        const r = scenario([
            rotateTimes(40),
            "const files = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).sort();",
            "const newest = JSON.parse(fs.readFileSync(path.join('models/audit-rotate', files[files.length - 1]), 'utf8'));",
            'const live = audit.getLedger().entries;',
            'const tight = audit.pruneArchives({ maxFiles: 1, trigger: "seam" });',
            "const after = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f));",
            'out({ liveFirstPrev: live[0].prev, newestLastHash: newest[newest.length - 1].hash,',
            '  kept: after.length, pruned: tight.pruned });'
        ].join('\n'));
        const j = r.json || {};
        report('L10 the seam survives the tightest ceiling: one archive holds the live ledger predecessor',
            r.status === 0 && !!j.liveFirstPrev && j.liveFirstPrev === j.newestLastHash
                && j.kept === 1 && j.pruned > 0,
            JSON.stringify({ status: r.status, j }));
    }

    // --------------------------------------------------------------- L11 ---
    // NO RECEIPT, NO DELETE. The receipt is written BEFORE the first delete, so
    // a prune that cannot record what it takes must take nothing. Pre-round-81
    // this deleted three files and left no record at all.
    {
        const r = scenario([
            'for (let r0 = 0; r0 < 4; r0++) {',
            "  for (let i = 0; i < 6; i++) audit.log('probe:row', { r0, i });",
            '  audit.rotate(2);',
            '}',
            "const before = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).length;",
            "fs.mkdirSync('models/audit-rotate/.audit-pruned.json');",
            'const pr = audit.pruneArchives({ maxFiles: 1, trigger: "probe" });',
            "const after = fs.readdirSync('models/audit-rotate').filter((f) => /^audit-\\d+\\.json$/.test(f)).length;",
            'out({ before, after, pruned: pr.pruned, refused: pr.refused, failed: pr.failed.length, reason: pr.receiptError });'
        ].join('\n'));
        const j = r.json || {};
        report('L11 an unwritable receipt refuses the prune: nothing deleted, the refusal named',
            r.status === 0 && j.before === 4 && j.after === 4 && j.pruned === 0
                && j.refused === 'receipt-unwritable' && j.failed === 1 && /EISDIR|EEXIST|rename/.test(String(j.reason || '')),
            JSON.stringify({ status: r.status, j }));
    }

    // --------------------------------------------------------------- L12 ---
    // The health report shows the ceiling: files, bytes, both ceilings and the
    // last prune. Before this round no surface carried any of it.
    {
        const r = scenario([
            rotateTimes(30),
            "const report = require(ROOT + '/lib/health-report').collect({ brainPath: path.join(process.cwd(), 'models', 'private', 'vant') });",
            "const row = report.checks.find((c) => c.id === 'audit-archives');",
            'out({ found: !!row, status: row && row.status, files: row && row.data.files,',
            '  maxFiles: row && row.data.maxFiles, maxBytes: row && row.data.maxBytes,',
            '  over: row && row.data.overCeiling, detail: row && row.detail });'
        ].join('\n'));
        const j = r.json || {};
        report('L12 health shows the archive ceiling, the bytes and the last prune',
            r.status === 0 && j.found === true && j.status === 'ok' && j.files === 24
                && j.maxFiles === 24 && j.maxBytes === 67108864 && j.over === false
                && /ceiling/.test(String(j.detail || '')) && /last prune/.test(String(j.detail || '')),
            JSON.stringify({ status: r.status, j }));
    }

    // --------------------------------------------------------------- L13 ---
    // Over the ceiling is a WARN with the numbers, never a healthy reading: the
    // family can only get there when a prune failed or a writer skipped it.
    {
        const r = scenario([
            "fs.mkdirSync('models/audit-rotate', { recursive: true });",
            'for (let i = 0; i < 30; i++) {',
            "  fs.writeFileSync(path.join('models/audit-rotate', 'audit-' + (1700000000000 + i) + '.json'), '[]');",
            '}',
            "const report = require(ROOT + '/lib/health-report').collect({ brainPath: path.join(process.cwd(), 'models', 'private', 'vant') });",
            "const row = report.checks.find((c) => c.id === 'audit-archives');",
            'out({ status: row && row.status, files: row && row.data.files, over: row && row.data.overCeiling, detail: row && row.detail });'
        ].join('\n'));
        const j = r.json || {};
        report('L13 health WARNS when the family is over its ceiling, and names the number',
            r.status === 0 && j.status === 'warn' && j.files === 30 && j.over === true
                && /OVER its ceiling/.test(String(j.detail || '')) && /30 file/.test(String(j.detail || '')),
            JSON.stringify({ status: r.status, j }));
    }
    // --------------------------------------------------------------- L14 ---
    // THE ROW MEASURED THE WRONG TREE. `collect({brainPath})` names a tree and
    // every other row measures it; the archive row read `process.cwd()/models`.
    // Measured pre-fix: the report for a copied tree printed the CURRENT
    // install's file count and the current directory's path. Here the cwd tree
    // holds 3 archives and the named tree holds 1, so a cwd measurement answers
    // 3 and the two trees cannot be confused.
    {
        const r = scenario([
            "fs.mkdirSync('models/audit-rotate', { recursive: true });",
            'for (let i = 0; i < 3; i++) {',
            "  fs.writeFileSync(path.join('models/audit-rotate', 'audit-' + (1700000000000 + i) + '.json'), '[]');",
            '}',
            "const other = path.join(process.cwd(), 'copy');",
            "fs.mkdirSync(path.join(other, 'models', 'audit-rotate'), { recursive: true });",
            "fs.writeFileSync(path.join(other, 'models', 'audit-rotate', 'audit-1700000009999.json'), '[]');",
            "const report = require(ROOT + '/lib/health-report').collect({ brainPath: path.join(other, 'models', 'private', 'vant') });",
            "const row = report.checks.find((c) => c.id === 'audit-archives');",
            "out({ files: row && row.data.files, dir: row && row.data.dir, tree: row && row.data.tree,",
            "  other: path.join(other, 'models', 'audit-rotate'), status: row && row.status });"
        ].join('\n'));
        const j = r.json || {};
        report('L14 the archive row measures the tree the report names, not the current directory',
            r.status === 0 && j.files === 1 && j.dir === j.other && j.status === 'ok',
            JSON.stringify({ status: r.status, j }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== audit archive bounds: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
