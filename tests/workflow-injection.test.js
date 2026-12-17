#!/usr/bin/env node
/**
 * Workflow injection pins (vant#673)
 *
 * THE GAP: a `${{ ... }}` inside a `run:` block is substituted into the SCRIPT
 * TEXT before the shell parses it, so a PR-controlled value becomes shell
 * syntax on a runner that holds a token. The classic line reads like a debug
 * echo: `run: echo "${{ github.event.pull_request.title }}"`.
 *
 * THE FIX under test: `scripts/workflow-injection-audit.js` extracts every
 * `run:` region (inline, folded `>` and literal `|`, with real line numbers)
 * and classifies each expression as untrusted (fails the scan), review
 * (printed, not a failure) or safe.
 *
 * DISCRIMINATION, stated honestly: pre-fix the script does not exist, so every
 * pin fails with MODULE_NOT_FOUND. That is a missing contract, not a flip. The
 * behavioural half is W2, W3, W4, W6, W8 and W9: each one fails when only the
 * untrusted branch of `classify()` is disabled (measured by running this suite
 * against a copy whose `untrusted()` helper returns `safe`). W5, W7, W10 and
 * W11 are the controls: they pass in both directions, because a scanner that
 * flags everything (or nothing) fails the same set.
 *
 * Run: node tests/workflow-injection.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'workflow-injection-audit.js');
const audit = require(SCRIPT);

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

const tmpRoots = [];
function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wf-inject-'));
    tmpRoots.push(root);
    const dir = path.join(root, '.github', 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    const written = {};
    for (const [name, text] of Object.entries(files)) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text);
        written[name] = { file, text };
    }
    return { root, dir, written };
}

/** The 1-based line of a needle, so a pin asserts the scanner's real line. */
function lineOf(text, needle) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1;
    throw new Error('fixture does not contain ' + JSON.stringify(needle));
}

function runScript(args, cwd) {
    const r = cp.spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: cwd || ROOT,
        encoding: 'utf8',
        timeout: 60000,
    });
    return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

console.log('\n🧪 WORKFLOW INJECTION PINS (vant#673)\n');

// ------------------------------------------------------------------- W1 ---
// The real tree is clean. A finding here is a real injection, so the pin names
// the count it measured instead of trusting a green line.
test('W1 the current workflows carry no untrusted interpolation', () => {
    const r = audit.scan(ROOT);
    // 7, up from 6: dependabot-automerge.yml (vant#696) is scanned too.
    assert(r.workflows === 7, 'expected 7 workflows, scanned ' + r.workflows);
    assert(r.runBlocks > 50, 'expected the run-block census to see the tree, got ' + r.runBlocks);
    assert(r.violations.length === 0,
        'untrusted interpolation(s): ' + JSON.stringify(r.violations.map((v) => v.file + ':' + v.line)));
});

// ------------------------------------------------------------------- W2 ---
// The classic pattern, inline. Pre-fix: no scanner at all. Behavioural: it
// fails the moment the untrusted branch is disabled.
test('W2 the classic PR-title injection is flagged with file and line', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: echo the title',
        '        run: echo "${{ github.event.pull_request.title }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    const want = lineOf(text, 'run: echo');
    assert(r.violations.length === 1, 'expected 1 violation, got ' + r.violations.length);
    const v = r.violations[0];
    assert(v.line === want, 'line ' + v.line + ' is not ' + want);
    assert(v.file === path.join('.github', 'workflows', 'probe.yml'), 'wrong file: ' + v.file);
    assert(/PR-writable text/.test(v.why), 'the reason does not name the class: ' + v.why);
});

// ------------------------------------------------------------------- W3 ---
// A literal block scalar: the expression sits on the second line of the block,
// so a scanner that reports the `run:` line fails this pin.
test('W3 a multi-line | block reports the line the expression is on', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: echo',
        '        run: |',
        '          set -e',
        '          echo "${{ github.head_ref }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 1, 'expected 1 violation, got ' + r.violations.length);
    assert(r.violations[0].line === lineOf(text, 'echo "${{ github.head_ref }}"'),
        'the finding must name the expression line, got ' + r.violations[0].line);
    assert(/head_ref/.test(r.violations[0].why), 'the reason does not name head_ref');
});

// ------------------------------------------------------------------- W4 ---
// A folded scalar (`>`) is the same script; a scanner that only reads `run: |`
// misses it.
test('W4 a folded > block is scanned like a literal one', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: >',
        '          echo "issue: ${{ github.event.issue.body }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 1, 'expected 1 violation, got ' + r.violations.length);
    assert(r.violations[0].line === lineOf(text, 'echo "issue:'), 'folded block line is wrong');
});

// ------------------------------------------------------------------- W5 ---
// CONTROL: the safe pattern. The value crosses into the shell as a variable, so
// the script text holds no input. A scanner that flags every expression fails.
test('W5 CONTROL: env plus a shell variable is clean', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: echo',
        '        env:',
        '          PR_TITLE: ${{ github.event.pull_request.title }}',
        '        run: printf \'%s\\n\' "$PR_TITLE"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 0, 'the safe pattern must be clean: ' + JSON.stringify(r.violations));
});

// ------------------------------------------------------------------- W6 ---
// `env.NAME` read as an expression is still substitution, so it is untrusted.
test('W6 an env expression inside run is still substitution', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    env:',
        '      PR_TITLE: ${{ github.event.pull_request.title }}',
        '    steps:',
        '      - run: echo "${{ env.PR_TITLE }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 1, 'expected 1 violation, got ' + r.violations.length);
    assert(/env expression/.test(r.violations[0].why), 'the reason does not name the class');
});

// ------------------------------------------------------------------- W7 ---
// CONTROL: an enumerated server field is not author text.
test('W7 CONTROL: github.event_name is not a finding', () => {
    const text = [
        'name: probe',
        'on: [push, pull_request]',
        'jobs:',
        '  echo:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo "${{ github.event_name }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 0, 'an enum must not fail the scan: ' + JSON.stringify(r.violations));
});

// ------------------------------------------------------------------- W8 ---
// A literal matrix is workflow source; a matrix built from data is not.
test('W8 a literal matrix is trusted, a computed matrix is not', () => {
    const literal = [
        'name: probe',
        'on: push',
        'jobs:',
        '  shard:',
        '    runs-on: ubuntu-latest',
        '    strategy:',
        '      matrix:',
        '        shard: [1, 2]',
        '    steps:',
        '      - run: node tests/run-all.js --shard=${{ matrix.shard }}/2',
        '',
    ].join('\n');
    const computed = [
        'name: probe',
        'on: push',
        'jobs:',
        '  shard:',
        '    runs-on: ubuntu-latest',
        '    strategy:',
        '      matrix:',
        '        shard: ${{ fromJSON(needs.plan.outputs.shards) }}',
        '    steps:',
        '      - run: node tests/run-all.js --shard=${{ matrix.shard }}/2',
        '',
    ].join('\n');
    const a = audit.scan(fixture({ 'probe.yml': literal }).root);
    assert(a.violations.length === 0, 'a literal matrix must be clean: ' + JSON.stringify(a.violations));
    const b = audit.scan(fixture({ 'probe.yml': computed }).root);
    assert(b.violations.length === 1, 'a computed matrix must be flagged, got ' + b.violations.length);
    assert(/matrix is built from data/.test(b.violations[0].why), 'the reason does not name the matrix');
});

// ------------------------------------------------------------------- W9 ---
// A step output is whatever an earlier step wrote. A step that echoed the PR
// title makes the output attacker text, and a matrix cannot tell the two apart.
test('W9 a step or job output inside run is untrusted', () => {
    const text = [
        'name: probe',
        'on: pull_request',
        'jobs:',
        '  one:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - id: gate',
        '        run: echo "tag=v1" >> "$GITHUB_OUTPUT"',
        '      - run: git tag "${{ steps.gate.outputs.tag }}"',
        '  two:',
        '    needs: one',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: git push origin "${{ needs.one.outputs.tag }}"',
        '',
    ].join('\n');
    const f = fixture({ 'probe.yml': text });
    const r = audit.scan(f.root);
    assert(r.violations.length === 2, 'expected 2 violations, got ' + r.violations.length);
    assert(r.violations.every((v) => /earlier step wrote this output/.test(v.why)), 'the reason is wrong');
});

// ------------------------------------------------------------------ W10 ---
// REVIEW is not FAIL: a repository-set value is printed every run and never
// fails the scan. The real tree has one, and the pin names it.
test('W10 REVIEW: a repository-set value is a note, not a failure', () => {
    const r = audit.scan(ROOT);
    const note = r.review.find((n) => n.expr === '${{ github.base_ref }}');
    assert(!!note, 'the base_ref note is missing: ' + JSON.stringify(r.review));
    assert(note.file === path.join('.github', 'workflows', 'test.yml'), 'the note is on the wrong file: ' + note.file);
    assert(note.level === 'review', 'base_ref must be review level, got ' + note.level);
    const f = fixture({
        'probe.yml': [
            'name: probe',
            'on: pull_request',
            'jobs:',
            '  echo:',
            '    runs-on: ubuntu-latest',
            '    steps:',
            '      - run: git fetch --depth=1 origin "${{ github.base_ref }}"',
            '',
        ].join('\n'),
    });
    const a = audit.scan(f.root);
    assert(a.violations.length === 0, 'a review-level value must not fail: ' + JSON.stringify(a.violations));
    assert(a.review.length === 1, 'a review-level value must be reported');
});

// ------------------------------------------------------------------ W11 ---
// The CLI contract: --json is machine readable, --target scans another tree,
// and the exit code is the verdict with the finding on stdout.
test('W11 the CLI exits 1 with file:line on a hit, 0 on a clean tree, and --json names the row', () => {
    const clean = fixture({
        'probe.yml': ['name: probe', 'on: push', 'jobs:', '  a:', '    runs-on: ubuntu-latest', '    steps:', '      - run: node --version', ''].join('\n'),
    });
    const hit = fixture({
        'probe.yml': ['name: probe', 'on: pull_request', 'jobs:', '  a:', '    runs-on: ubuntu-latest', '    steps:', '      - run: echo "${{ github.event.pull_request.body }}"', ''].join('\n'),
    });
    const ok = runScript(['--target', clean.root]);
    assert(ok.status === 0, 'a clean tree must exit 0, got ' + ok.status + ': ' + ok.stdout);
    const bad = runScript(['--target', hit.root]);
    assert(bad.status === 1, 'a hit must exit 1, got ' + bad.status);
    assert(/FAIL .*probe\.yml:\d+: \$\{\{ github\.event\.pull_request\.body \}\}/.test(bad.stdout),
        'the hit must print file:line and the expression: ' + bad.stdout);
    const json = runScript(['--target', hit.root, '--json']);
    const parsed = JSON.parse(json.stdout);
    assert(parsed.ok === false && parsed.violations.length === 1, 'the json shape is wrong: ' + json.stdout);
    assert(parsed.violations[0].line > 0 && parsed.violations[0].file.endsWith('probe.yml'), 'the json row is incomplete');
    const real = runScript([], ROOT);
    assert(real.status === 0, 'the real tree must exit 0, got ' + real.status + ': ' + real.stdout);
});

try {
    // ------------------------------------------------------------------ W12 ---
    // The census the doc quotes: every workflow file is read, and the run-block
    // count is the scanner's own number, so a workflow added without a scan is
    // visible here.
    test('W12 the census reads every workflow file and counts run blocks by the same rule', () => {
        const r = audit.scan(ROOT);
        const names = fs.readdirSync(path.join(ROOT, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f));
        assert(r.workflows === names.length, 'expected ' + names.length + ' workflows, got ' + r.workflows);
        let count = 0;
        for (const name of names) {
            const text = fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8');
            count += audit._runBlocks(text.split('\n')).length;
            assert(text.includes('jobs:'), name + ' does not look like a workflow');
        }
        assert(r.runBlocks === count, 'run block counts disagree: ' + r.runBlocks + ' vs ' + count);
    });
} finally {
    for (const root of tmpRoots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log('\n=== workflow injection pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed > 0 ? 1 : 0);
