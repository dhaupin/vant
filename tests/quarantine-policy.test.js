#!/usr/bin/env node
/**
 * Quarantine policy pins (vant#654)
 *
 * THE CONTRACT: a skipped test must be named in tests/quarantine.json with an
 * owner, a reason, an opened date and an expiry, and the register must not
 * outlive the skip it explains. scripts/test-quarantine.js is the gate; these
 * pins grade it against FIXTURE TREES the test builds itself, so the real
 * repository's suites are never read and never modified.
 *
 * DISCRIMINATION, stated honestly: before this change the script did not
 * exist, so every pin here fails pre-fix with an empty stdout (the child exits
 * 1 on MODULE_NOT_FOUND and there is no JSON to parse). That is a missing
 * contract, not a behavioural flip. The behavioural half lives in the pairs
 * that differ only in their fixture: Q1/Q2 (clean vs unregistered skip),
 * Q3/Q4 (in window vs expired), Q3/Q5 (live entry vs stale entry) and Q8
 * (a 40-day window refused without an extension, accepted with one). Each
 * pair flips on the checker's own rule, not on a missing file.
 *
 * THE SELF-SCAN TRAP this file avoids: the checker scans tests/*.test.js, and
 * this file lives there. A literal marker written here would flag the repo.
 * Every fixture marker is therefore built by string concatenation, with no
 * literal skip syntax anywhere in this source.
 *
 * Run: node tests/quarantine-policy.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'test-quarantine.js');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

// Built, never literal: see the self-scan trap in the header.
const SKIP_TEST = 'it' + '.skip(';
const SKIP_SUITE = 'describe' + '.skip(';
const CLEAN_BODY = [
    '#!/usr/bin/env node',
    "const assert = require('assert');",
    'assert.strictEqual(1, 1);',
    'process.exit(0);',
    ''
].join('\n');

const roots = [];

function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-quarantine-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'test-quarantine.js'));
    for (const [rel, body] of Object.entries(files)) {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    }
    return root;
}

function register(root, entries) {
    fs.writeFileSync(path.join(root, 'tests', 'quarantine.json'), JSON.stringify(entries, null, 2) + '\n');
}

function run(root, args = []) {
    const r = cp.spawnSync(
        process.execPath,
        [path.join(root, 'scripts', 'test-quarantine.js'), '--root', root, ...args],
        { encoding: 'utf8', timeout: 30000 }
    );
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, json, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function codes(json) {
    return json && Array.isArray(json.problems) ? json.problems.map((p) => p.code) : [];
}

const entry = (over = {}) => ({
    file: 'tests/skipped.test.js',
    owner: 'dhaupin',
    reason: 'the fixture proves the gate reads a lodged entry',
    opened: '2026-12-11',
    expires: '2027-01-09',
    ...over
});

const skippedFixture = () => fixture({
    'tests/skipped.test.js': [
        '#!/usr/bin/env node',
        'const pins = [];',
        '  ' + SKIP_TEST + "'a pin that answers fine without looking', () => {});",
        ''
    ].join('\n')
});

try {
    console.log('\n🧪 TEST QUARANTINE POLICY (scripts/test-quarantine.js)\n');

    // --------------------------------------------------------------- Q1 ---
    // Control: a clean tree with no register is a pass.
    {
        const root = fixture({ 'tests/clean.test.js': CLEAN_BODY });
        const r = run(root, ['--json']);
        report('Q1 a clean tree with an empty register passes',
            r.status === 0 && r.json && r.json.ok === true && r.json.markers.length === 0,
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 200) }));
    }

    // --------------------------------------------------------------- Q2 ---
    // Behavioural half of Q1: one skip, no entry, refused with the file named.
    {
        const root = skippedFixture();
        const r = run(root, ['--json']);
        const p = r.json && r.json.problems[0];
        report('Q2 an unregistered skip fails and names the file, line and shape',
            r.status === 1 && codes(r.json).includes('UNREGISTERED_SKIP')
                && p && p.file === 'tests/skipped.test.js' && p.line === 3 && p.marker === 'TEST_SKIP',
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- Q3 ---
    // The lodged form: same fixture, a valid entry, a pass.
    {
        const root = skippedFixture();
        register(root, [entry()]);
        const r = run(root, ['--json']);
        report('Q3 a skip with a lodged entry (owner, reason, dates) passes',
            r.status === 0 && r.json && r.json.ok === true && r.json.register === 1,
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- Q4 ---
    // Behavioural pair with Q3: the same entry, past its expiry, is refused.
    {
        const root = skippedFixture();
        register(root, [entry({ opened: '2026-01-01', expires: '2026-01-20' })]);
        const r = run(root, ['--json']);
        const expired = (r.json && r.json.problems || []).find((p) => p.code === 'EXPIRED');
        report('Q4 an expired entry fails, even when the skip is still lodged',
            r.status === 1 && !!expired && expired.owner === 'dhaupin',
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- Q5 ---
    // The register may not outlive its skip: an entry with no skip is stale.
    {
        const root = fixture({ 'tests/skipped.test.js': CLEAN_BODY });
        register(root, [entry()]);
        const r = run(root, ['--json']);
        report('Q5 a register entry whose suite no longer skips is stale and fails',
            r.status === 1 && codes(r.json).includes('STALE_ENTRY'),
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- Q6 ---
    // An entry with no owner is not a quarantine, it is a note.
    {
        const root = skippedFixture();
        register(root, [entry({ owner: '' })]);
        const r = run(root, ['--json']);
        report('Q6 an entry without an owner is invalid and fails',
            r.status === 1 && codes(r.json).includes('INVALID_ENTRY'),
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // --------------------------------------------------------------- Q7 ---
    // The false positive that taught this checker its word boundaries: the
    // legacy two-letter skip prefix also ends `process.exit(`, a call every
    // suite in the tree makes. A literal spelling of it would flag this file,
    // which is exactly the trap the pins below are built to avoid.
    {
        const root = fixture({ 'tests/clean.test.js': CLEAN_BODY });
        const r = run(root, ['--json']);
        report('Q7 process.exit( is NOT read as a skipped pin (word boundaries hold)',
            r.status === 0 && r.json && r.json.markers.length === 0,
            JSON.stringify({ status: r.status, markers: r.json && r.json.markers }));
    }

    // --------------------------------------------------------------- Q8 ---
    // The review clock: 40 days is refused by default and accepted with a
    // named maintainer extension. Same fixture twice, one field apart.
    {
        const plainRoot = skippedFixture();
        register(plainRoot, [entry({ opened: '2026-12-11', expires: '2027-01-20' })]);
        const plain = run(plainRoot, ['--json']);

        const extendedRoot = skippedFixture();
        register(extendedRoot, [entry({ opened: '2026-12-11', expires: '2027-01-20', extendedBy: 'dhaupin' })]);
        const extended = run(extendedRoot, ['--json']);

        report('Q8 a 40-day window is refused, and accepted only with extendedBy',
            plain.status === 1 && codes(plain.json).includes('INVALID_ENTRY')
                && extended.status === 0 && extended.json && extended.json.ok === true,
            JSON.stringify({
                plain: { status: plain.status, problems: plain.json && plain.json.problems },
                extended: { status: extended.status, problems: extended.json && extended.json.problems }
            }));
    }

    // --------------------------------------------------------------- Q9 ---
    // One lodged entry does not excuse a second, unnamed skip.
    {
        const root = fixture({
            'tests/skipped.test.js': '  ' + SKIP_TEST + "'lodged', () => {});\n",
            'tests/other.test.js': '  ' + SKIP_SUITE + "'a whole suite', () => {});\n"
        });
        register(root, [entry()]);
        const r = run(root, ['--json']);
        const unregistered = (r.json && r.json.problems || []).filter((p) => p.code === 'UNREGISTERED_SKIP');
        report('Q9 a lodged entry does not excuse a second, unnamed skip',
            r.status === 1 && unregistered.length === 1 && unregistered[0].file === 'tests/other.test.js',
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // -------------------------------------------------------------- Q10 ---
    // Shape guard: usage and unknown arguments.
    {
        const root = fixture({ 'tests/clean.test.js': CLEAN_BODY });
        const help = run(root, ['--help']);
        const bad = run(root, ['--wat']);
        report('Q10 --help exits 0 and an unknown flag exits 2',
            help.status === 0 && /quarantine\.json/.test(help.stdout) && bad.status === 2,
            JSON.stringify({ help: help.status, bad: bad.status }));
    }

    // -------------------------------------------------------------- Q11 ---
    // Shape guard: a corrupt register is refused, not read as empty (which
    // would silently un-quarantine every skip in the tree).
    {
        const root = skippedFixture();
        fs.writeFileSync(path.join(root, 'tests', 'quarantine.json'), '"not an array"\n');
        const r = run(root, ['--json']);
        report('Q11 a non-array register refuses instead of reading as empty',
            r.status === 1 && codes(r.json).includes('REGISTER_UNREADABLE'),
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }
    // -------------------------------------------------------------- Q12 ---
    // WIRING: a gate that no lane runs is documentation. The `ci` job must
    // call `npm run lint:quarantine`, and package.json must map that name to
    // this script, so an EXPIRED entry fails the wall instead of sitting in the
    // register behind a green run. Fails pre-fix: the workflow had no such
    // step and package.json no such script, which is exactly how the register
    // could age out unseen.
    {
        const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const step = /^\s*run:\s*npm run lint:quarantine\s*$/m.test(wf);
        const script = pkg.scripts && pkg.scripts['lint:quarantine'];
        report('Q12 CI runs the gate: `npm run lint:quarantine` is a step and a script',
            step && script === 'node scripts/test-quarantine.js',
            JSON.stringify({ step, script }));
    }

    // -------------------------------------------------------------- Q13 ---
    // THE SECURITY RULE, half 1: a suite the gate declares as security may not
    // be quarantined. Pre-fix the entry passed, because the gate had no such
    // rule: a security assertion could be parked behind a date.
    {
        const root = fixture({
            'tests/taint-authority.test.js': '  ' + SKIP_TEST + "'a security pin', () => {});\n"
        });
        register(root, [entry({ file: 'tests/taint-authority.test.js' })]);
        const r = run(root, ['--json']);
        const refused = (r.json && r.json.problems || []).find((p) => p.code === 'SECURITY_QUARANTINE');
        report('Q13 a declared security suite cannot be quarantined, even with a valid entry',
            r.status === 1 && !!refused && refused.declared === 'list'
                && refused.file === 'tests/taint-authority.test.js',
            JSON.stringify({ status: r.status, problems: r.json && r.json.problems }));
    }

    // -------------------------------------------------------------- Q14 ---
    // THE SECURITY RULE, half 2: an author cannot opt a suite into the rule's
    // blind side by leaving it off the list, because the entry's own word is a
    // refusal too. Same fixture twice, one field apart: the control proves the
    // flag is the difference, not the file.
    {
        const declaredRoot = skippedFixture();
        register(declaredRoot, [entry({ security: true })]);
        const declared = run(declaredRoot, ['--json']);

        const plainRoot = skippedFixture();
        register(plainRoot, [entry()]);
        const plain = run(plainRoot, ['--json']);

        const refused = (declared.json && declared.json.problems || [])
            .find((p) => p.code === 'SECURITY_QUARANTINE');
        report('Q14 `security: true` is refused too, and the control entry still passes',
            declared.status === 1 && !!refused && refused.declared === 'entry'
                && plain.status === 0 && plain.json && plain.json.ok === true,
            JSON.stringify({
                declared: { status: declared.status, problems: declared.json && declared.json.problems },
                plain: plain.status
            }));
    }

    // -------------------------------------------------------------- Q15 ---
    // The declared list is protection only while its paths are real. A renamed
    // suite would drop out of SECURITY_SUITES silently, so each path is checked
    // against the tree. This is a read of names, never a run of a suite.
    {
        const { SECURITY_SUITES } = require(SCRIPT);
        const missing = (SECURITY_SUITES || []).filter((f) => !fs.existsSync(path.join(ROOT, f)));
        report('Q15 every declared security suite exists on this tree',
            Array.isArray(SECURITY_SUITES) && SECURITY_SUITES.length >= 5 && missing.length === 0,
            JSON.stringify({ count: (SECURITY_SUITES || []).length, missing }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\nPassed: ${results.passed}`);
console.log(`Failed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
