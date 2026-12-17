#!/usr/bin/env node
/**
 * Action pin audit pins (vant#672)
 *
 * THE CONTRACT: `scripts/action-pin-audit.js` scans every workflow `uses:` and
 * answers a verdict per reference - a 40-hex commit SHA is pinned, a local
 * `./path` is pinned (nothing remote can move), a docker image pinned by
 * `@sha256:` digest is pinned, and everything else (a tag, a branch, a bare
 * action name, a docker image by tag) is FLOATING and refused by file:line.
 *
 * DISCRIMINATION, stated honestly: before this change the script does not
 * exist, so every pin here fails pre-fix with an empty stdout (the child exits
 * on MODULE_NOT_FOUND). That is a missing contract, not a behavioural flip.
 * The BEHAVIOURAL half is the fixture pairs, which grade the classifier itself:
 *
 *   P2/P3  the same fixture passes as `@<40-hex>` and is refused as `@v4`
 *   P4     a `./` local step passes
 *   P5     a docker digest passes, a docker tag is refused
 *   P6     a `# uses:` comment is not counted, a bare `uses:` is refused
 *
 * Loosen SHA_RE to accept any ref and P2/P5/P6 flip; that is the property the
 * fixtures exist to hold.
 *
 * The real tree is graded as a CENSUS (P1). It currently has 51 refs across 6
 * workflows, all SHA-pinned, so P1 cannot flip on this tree - it is the guard
 * that the count and the "no floating ref" answer stay true. (39 -> 45 when
 * the #671/#694 batch added the crashtest-base and nightly jobs: each job
 * repeats a pinned checkout and setup-node, and the audit counts refs.
 * 45 -> 49 when #539 added the cosign, attest and artifact steps; 49 -> 51
 * when the docker lane gained its own cosign install and the image verify
 * step, which the first count missed.)
 *
 * Run: node tests/action-pin-audit.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'action-pin-audit.js');

const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else {
        results.failed++;
        console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`);
    }
}

/** A fixture workflows dir holding `files` ({ name: body }). */
function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-actionpins-'));
    roots.push(root);
    const dir = path.join(root, 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
}

/** A minimal workflow whose single step is `uses: <ref>` on line 7. */
function workflow(ref, extra = '') {
    return [
        'name: fixture',
        'on: push',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: ' + ref,
        extra,
        ''
    ].filter((l) => l !== null).join('\n');
}

function run(dir, args = []) {
    const r = cp.spawnSync(
        process.execPath,
        [SCRIPT, '--workflows', dir, '--json', ...args],
        { encoding: 'utf8', timeout: 30000 }
    );
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

function codes(json) {
    return (json && json.problems || []).map((p) => p.code);
}

try {
    // ---------------------------------------------------------------- P1 ---
    // The census of the real tree. The numbers are named, so a workflow that
    // gains a step without a pin, or loses its pin, changes this pin.
    {
        const r = run(path.join(ROOT, '.github', 'workflows'));
        const c = r.json && r.json.counts;
        report('P1 the real tree has 55 refs across 7 workflows, all SHA-pinned',
            r.status === 0 && r.json && r.json.ok === true
                && r.json.workflows === 7 && r.json.refs.length === 55
                && c && c.sha === 55 && c.tag === 0 && c.local === 0 && c.docker === 0
                && c.pinned === 55 && c.floating === 0,
            JSON.stringify({ status: r.status, workflows: r.json && r.json.workflows,
                refs: r.json && r.json.refs.length, counts: c, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P2 ---
    // A tag ref is refused by file:line, with the action named.
    {
        const dir = fixture({ 'wf.yml': workflow('actions/checkout@v4 # v4') });
        const r = run(dir);
        const p = (r.json && r.json.problems || [])[0] || {};
        report('P2 a tag-pinned action is refused by file:line with the action named',
            r.status === 1 && r.json && r.json.ok === false
                && codes(r.json).includes('FLOATING_REF')
                && p.file === 'wf.yml' && p.line === 7 && p.action === 'actions/checkout'
                && /wf\.yml:7: actions\/checkout@v4/.test(String(p.message)),
            JSON.stringify({ status: r.status, problem: p, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P3 ---
    // The same fixture, SHA-pinned: clean. This is the pair with P2.
    {
        const sha = 'a'.repeat(40);
        const dir = fixture({ 'wf.yml': workflow('actions/checkout@' + sha + ' # v7.0.1') });
        const r = run(dir);
        const ref = (r.json && r.json.refs || [])[0] || {};
        report('P3 the same fixture passes when the action names a 40-hex SHA',
            r.status === 0 && r.json && r.json.ok === true
                && r.json.counts.sha === 1 && r.json.counts.floating === 0
                && ref.verdict === 'pinned' && ref.class === 'sha' && ref.line === 7,
            JSON.stringify({ status: r.status, ref, problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P4 ---
    // A local action or reusable workflow is in this repository: no remote ref
    // can move, so it passes and is counted as local.
    {
        const dir = fixture({ 'wf.yml': workflow('./.github/actions/setup') });
        const r = run(dir);
        report('P4 a ./ local step passes and is counted as local',
            r.status === 0 && r.json && r.json.ok === true
                && r.json.counts.local === 1 && r.json.counts.floating === 0,
            JSON.stringify({ status: r.status, counts: r.json && r.json.counts,
                problems: r.json && r.json.problems }));
    }

    // ---------------------------------------------------------------- P5 ---
    // Docker: a digest cannot be moved, a tag can. Both halves, one pin.
    {
        const digest = fixture({
            'wf.yml': workflow('docker://alpine@sha256:' + 'b'.repeat(64))
        });
        const tag = fixture({ 'wf.yml': workflow('docker://alpine:3.19') });
        const okRun = run(digest);
        const badRun = run(tag);
        report('P5 a docker digest passes and a docker tag is refused',
            okRun.status === 0 && okRun.json && okRun.json.counts.docker === 1
                && okRun.json.counts.floating === 0
                && badRun.status === 1 && badRun.json && codes(badRun.json).includes('FLOATING_REF')
                && badRun.json.counts.docker === 1 && badRun.json.counts.floating === 1
                && /docker image is named by tag/.test(String((badRun.json.problems[0] || {}).message)),
            JSON.stringify({ ok: okRun.status, bad: badRun.status,
                badProblems: badRun.json && badRun.json.problems }));
    }

    // ---------------------------------------------------------------- P6 ---
    // A commented-out `uses:` is dead text and must not be counted; a bare
    // `uses:` (no ref at all) resolves to a default branch and is refused.
    {
        const commented = fixture({
            'wf.yml': [
                'name: fixture',
                'on: push',
                'jobs:',
                '  build:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      # uses: actions/checkout@v4',
                '      - run: node -v',
                ''
            ].join('\n')
        });
        const bare = fixture({ 'wf.yml': workflow('actions/checkout') });
        const a = run(commented);
        const b = run(bare);
        report('P6 a commented uses is not counted, a bare action name is refused',
            a.status === 0 && a.json && a.json.refs.length === 0
                && b.status === 1 && codes(b.json).includes('FLOATING_REF')
                && /no ref/.test(String((b.json.problems[0] || {}).message)),
            JSON.stringify({ commented: { status: a.status, refs: a.json && a.json.refs.length },
                bare: { status: b.status, problems: b.json && b.json.problems } }));
    }

    // ---------------------------------------------------------------- P7 ---
    // Shape guards: --help exits 0, a bad flag exits 2, a missing directory is
    // a refusal (there is no pipeline to vouch for).
    {
        const help = cp.spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8', timeout: 30000 });
        const bad = cp.spawnSync(process.execPath, [SCRIPT, '--wat'], { encoding: 'utf8', timeout: 30000 });
        const missing = run(path.join(os.tmpdir(), 'vant-actionpins-does-not-exist'));
        report('P7 --help exits 0, a bad flag exits 2, a missing workflows dir is refused',
            help.status === 0 && /--workflows/.test(help.stdout)
                && bad.status === 2
                && missing.status === 1 && codes(missing.json).includes('WORKFLOWS_MISSING'),
            JSON.stringify({ help: help.status, bad: bad.status, missing: missing.status,
                problems: missing.json && missing.json.problems }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== action pin audit: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
