#!/usr/bin/env node
/**
 * Repo gate hardening pins (T1085-VANT gates sweep).
 *
 * Pins the four repo-gate fixes:
 *   T1  CI web-relay runs the relay vitest suite after typecheck and before build
 *   T2  crashtest-base overlays the PR web/ tree onto the trusted base tree
 *   T3  issue-refs gate scans web/, packs/, .github/ and living root docs,
 *       while keeping dated history and its generated mirror out of scope
 *   T4  claims-tests skips every nested node_modules tree, not only the root one
 *
 * Run: node tests/repo-gates-hardening.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'test.yml');
const ISSUE_SCRIPT = path.join(ROOT, 'scripts', 'check-issue-refs.js');
const ISSUE = require(ISSUE_SCRIPT);
const CLAIMS = require(path.join(ROOT, 'scripts', 'check-claims-tests.js'));

const PHANTOM = String(900000 + (process.pid % 997));
const REAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs', 'issue-refs.json'), 'utf8')).refs[0];

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, extra) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        const msg = name + (extra ? ' :: ' + extra : '');
        failures.push(msg);
        console.log('  \u2717 ' + msg);
    }
}

function issueFixture(files, baselineRefs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-issue-scope-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'labs'), { recursive: true });
    fs.copyFileSync(ISSUE_SCRIPT, path.join(dir, 'scripts', 'check-issue-refs.js'));
    for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    }
    fs.writeFileSync(path.join(dir, 'labs', 'issue-refs.json'), JSON.stringify({ refs: baselineRefs }, null, 2));
    return dir;
}

function runIssueGate(dir) {
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'check-issue-refs.js')], {
        cwd: dir, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL'
    });
    return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

console.log('\n=== repo gate hardening pins ===\n');

// ------------------------------------------------------------------- T1 ---
{
    const wf = YAML.parse(fs.readFileSync(WORKFLOW, 'utf8'));
    const job = wf.jobs && wf.jobs['web-relay'];
    const steps = (job && job.steps) || [];
    const runs = steps.map((s) => String(s.run || ''));
    const idx = (re) => runs.findIndex((r) => re.test(r));
    const install = idx(/npm ci --prefix web\/relay/);
    const typecheck = idx(/npm --prefix web\/relay run typecheck/);
    const pins = idx(/npm --prefix web\/relay run test/);
    const build = idx(/npm --prefix web\/relay run build/);
    ok('T1a web-relay runs pins after install and typecheck, before build',
        install >= 0 && typecheck > install && pins > typecheck && build > pins,
        JSON.stringify({ install, typecheck, pins, build }));
    const raw = fs.readFileSync(WORKFLOW, 'utf8');
    ok('T1b the stale "web/relay has no test script" comment is gone',
        !/web\/relay has no test script|No pins step yet/.test(raw));
}

// ------------------------------------------------------------------- T2 ---
{
    const wf = YAML.parse(fs.readFileSync(WORKFLOW, 'utf8'));
    const job = wf.jobs && wf.jobs['crashtest-base'];
    const steps = (job && job.steps) || [];
    const overlay = steps.find((s) => /git archive/.test(String(s.run || '')));
    const run = String((overlay && overlay.run) || '');
    ok('T2a crashtest-base replaces base lib/bin/web with the PR code',
        /rm -rf [^\n]*\/lib/.test(run) && /rm -rf [^\n]*\/bin/.test(run) && /rm -rf [^\n]*\/web/.test(run)
        && /cp -R lib [^\n]*\/lib/.test(run) && /cp -R bin [^\n]*\/bin/.test(run)
        && /cp -R web [^\n]*\/web/.test(run),
        run.slice(-320));
    const gateIdx = steps.findIndex((s) => /tests\/ci-crashtest-gate\.js/.test(String(s.run || '')));
    const overlayIdx = steps.indexOf(overlay);
    ok('T2b the overlay step runs before the base-side crashtest gate',
        overlayIdx >= 0 && gateIdx > overlayIdx, JSON.stringify({ overlayIdx, gateIdx }));
}

// ------------------------------------------------------------------- T3 ---
{
    const r = spawnSync(process.execPath, [ISSUE_SCRIPT], { cwd: ROOT, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
    const out = String(r.stdout || '') + String(r.stderr || '');
    ok('T3a the live issue-refs gate passes offline', r.status === 0 && /ISSUE REFS: PASS/.test(out), out.slice(-300));

    const refs = ISSUE.collectRefs();
    const citedFiles = [...refs.values()].flatMap((s) => [...s]).map((f) => f.split(path.sep).join('/'));
    const has = (re) => citedFiles.some((f) => re.test(f));
    ok('T3b live scan covers web/, packs/ and .github/',
        has(/^web\//) && has(/^packs\//) && has(/^\.github\//),
        'sample: ' + citedFiles.slice(0, 8).join(', '));
    const leaked = citedFiles.filter((f) => /(^|\/)(node_modules|dist|coverage)\//.test(f)
        || /(^|\/)\.(git|wrangler|astro)\//.test(f)
        || f === 'web/home/src/generated/changelog.json'
        || f === 'CHANGELOG.md' || f === 'AGENTS.md');
    ok('T3b2 live scan excludes dependency, build, hidden and dated-history paths',
        leaked.length === 0, leaked.slice(0, 5).join(', '));

    const dir = issueFixture({
        'lib/ok.js': '// (vant#' + REAL + ') real\n',
        'web/home/live.js': '// (vant#' + PHANTOM + ') guessed\n',
        'packs/public/p/index.mjs': '// (vant#' + PHANTOM + ') guessed\n',
        '.github/workflows/ci.yml': '# (vant#' + PHANTOM + ') guessed\n',
        'README.md': 'See vant#' + PHANTOM + '.\n'
    }, [REAL]);
    try {
        const bad = runIssueGate(dir);
        ok('T3c a phantom reference in web/, packs/, .github/ or a root doc fails',
            bad.status === 1
            && bad.out.includes('web/home/live.js')
            && bad.out.includes('packs/public/p/index.mjs')
            && bad.out.includes('.github/workflows/ci.yml')
            && bad.out.includes('README.md'),
            bad.out.slice(-500));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const hist = issueFixture({
        'lib/ok.js': '// (vant#' + REAL + ') real\n',
        'web/home/src/generated/changelog.json': JSON.stringify({ text: 'vant#' + PHANTOM }),
        'CHANGELOG.md': 'history vant#' + PHANTOM + '\n',
        'AGENTS.md': 'history vant#' + PHANTOM + '\n',
        'web/dashboard/node_modules/pkg/README.md': 'dependency vant#' + PHANTOM + '\n',
        'web/dashboard/dist/bundle.js': '// build vant#' + PHANTOM + '\n',
        'web/dashboard/coverage/report.js': '// coverage vant#' + PHANTOM + '\n',
        'web/.wrangler/cache.js': '// hidden vant#' + PHANTOM + '\n',
        'web/.cache/notes.js': '// hidden vant#' + PHANTOM + '\n'
    }, [REAL]);
    try {
        const clean = runIssueGate(hist);
        ok('T3d dated history, generated mirror, dependency/build trees and hidden dirs stay out of scope',
            clean.status === 0 && /ISSUE REFS: PASS/.test(clean.out), clean.out.slice(-300));
    } finally {
        fs.rmSync(hist, { recursive: true, force: true });
    }
}

// ------------------------------------------------------------------- T4 ---
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-claims-nm-'));
    try {
        const files = {
            'docs/page.md': 'Clean prose with no test claim.\n',
            'web/dashboard/node_modules/pkg/README.md': 'See `tests/nope.test.js` (P1).\n',
            'web/relay/node_modules/pkg/README.md': 'See `tests/nope.test.js` (P1).\n',
            'web/home/node_modules/pkg/README.md': 'See `tests/nope.test.js` (P1).\n',
            'packs/node_modules/pkg/README.md': 'See `tests/nope.test.js` (P1).\n'
        };
        for (const [rel, body] of Object.entries(files)) {
            const abs = path.join(dir, rel);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, body);
        }
        const r = CLAIMS.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
        ok('T4a nested node_modules markdown is skipped by claims-tests',
            r.files === 1 && r.findings.length === 0,
            JSON.stringify({ files: r.files, findings: r.findings }));
        ok('T4b scanned() skips nested node_modules with POSIX and Windows separators',
            CLAIMS.scanned('web/dashboard/node_modules/pkg/README.md') === false
            && CLAIMS.scanned(String.raw`web\dashboard\node_modules\pkg\README.md`) === false
            && CLAIMS.scanned(String.raw`node_modules\pkg\README.md`) === false
            && CLAIMS.scanned('tests/tmp/notes.md') === false
            && CLAIMS.scanned('.git/README.md') === false
            && CLAIMS.scanned('labs/notes.md') === false
            && CLAIMS.scanned('web/home/src/generated/changelog.json') === false
            && CLAIMS.scanned('.github/SECURITY.md') === true
            && CLAIMS.scanned('docs/page.md') === true,
            'separator handling drifted');
        const live = CLAIMS.scan(ROOT);
        const walked = CLAIMS.walk(ROOT, []);
        const depPaths = walked.filter((f) => /(^|\/)node_modules\//.test(f));
        ok('T4c the live claims scan matches the walked tree and excludes dependency markdown',
            walked.length === live.files && walked.length > 0 && depPaths.length === 0
            && live.findings.length === 0 && live.stale.length === 0,
            JSON.stringify({ walked: walked.length, files: live.files, depPaths: depPaths.slice(0, 3), findings: live.findings.length, stale: live.stale.length }));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exitCode = failed ? 1 : 0;
