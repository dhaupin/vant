#!/usr/bin/env node
/**
 * Wave v23 hunt pins (T1252-VANT-KW0FJ).
 *
 * H1  evidence-bundle build accepted a symlink file or directory inside the
 *     tree and copied bytes from outside the tree into the bundle.
 * H2  evidence-bundle verify accepted a symlinked artefact copy that pointed
 *     outside the bundle and read it as evidence.
 * H3  evidence-bundle option parsing consumed a flag as the value of --name /
 *     --tree / --nc-store; verify ignored extra positional arguments.
 * H4  scripts/verify-backup.js consumed --json as the value of --password or
 *     --dir, and --latest followed a symlinked artefact in the backup dir.
 * H5  scripts/history-paths.js consumed --json as the value of --repo/--from/
 *     --allow and accepted non-string allow entries.
 * H6  scripts/cve-clock.js silently ignored unknown flags and accepted a
 *     missing value for --ledger/--targets-from/--now as the default.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v23-hunt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v23-hunt-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function run(script, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
        cwd: opts.cwd || ROOT,
        env: Object.assign({}, process.env, { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }, opts.env || {}),
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function subdir(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

console.log('\nT1252-VANT-KW0FJ wave v23 hunt pins\n');

check('H1 evidence-bundle build refuses symlink file and directory inputs', () => {
    const tree = subdir('h1-tree');
    const outsideFile = path.join(TMP, 'h1-outside.txt');
    fs.writeFileSync(outsideFile, 'outside secret\n');
    fs.symlinkSync(outsideFile, path.join(tree, 'link.txt'));

    const fileBuild = run('scripts/evidence-bundle.js',
        ['build', path.join(TMP, 'h1-bundle-file'), '--name', 'h1', '--tree', tree, 'link.txt']);
    assert.strictEqual(fileBuild.code, 1, 'symlink file build exited ' + fileBuild.code + ': ' + fileBuild.out);
    assert.match(fileBuild.stderr, /symbolic link/, 'symlink file refusal did not name the link: ' + fileBuild.stderr);
    assert.ok(!fs.existsSync(path.join(TMP, 'h1-bundle-file', 'artefacts', 'link.txt')),
        'the bundle copied bytes through the symlink');

    const outsideDir = subdir('h1-outside-dir');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside directory secret\n');
    fs.symlinkSync(outsideDir, path.join(tree, 'linkdir'));
    const dirBuild = run('scripts/evidence-bundle.js',
        ['build', path.join(TMP, 'h1-bundle-dir'), '--name', 'h1dir', '--tree', tree, 'linkdir']);
    assert.strictEqual(dirBuild.code, 1, 'symlink directory build exited ' + dirBuild.code + ': ' + dirBuild.out);
    assert.match(dirBuild.stderr, /symbolic link/, 'symlink directory refusal did not name the link: ' + dirBuild.stderr);
    assert.ok(!fs.existsSync(path.join(TMP, 'h1-bundle-dir', 'artefacts', 'linkdir', 'secret.txt')),
        'the bundle copied bytes through the symlinked directory');
});

check('H2 evidence-bundle verify refuses a symlinked artefact copy', () => {
    const tree = subdir('h2-tree');
    fs.writeFileSync(path.join(tree, 'a.txt'), 'alpha\n');
    const bundle = path.join(TMP, 'h2-bundle');
    const build = run('scripts/evidence-bundle.js',
        ['build', bundle, '--name', 'h2', '--tree', tree, 'a.txt', '--json']);
    assert.strictEqual(build.code, 0, 'control build failed: ' + build.out);

    const outside = path.join(TMP, 'h2-outside.txt');
    fs.writeFileSync(outside, 'alpha\n');
    const copy = path.join(bundle, 'artefacts', 'a.txt');
    fs.unlinkSync(copy);
    fs.symlinkSync(outside, copy);

    const verify = run('scripts/evidence-bundle.js', ['verify', bundle, '--json']);
    assert.strictEqual(verify.code, 1, 'symlink verify exited ' + verify.code + ': ' + verify.out);
    let body = null;
    try { body = JSON.parse(verify.stdout.trim().split('\n').pop()); } catch (e) { body = null; }
    assert.ok(body && Array.isArray(body.findings), 'verify did not print a JSON findings body: ' + verify.out);
    assert.ok(body.findings.some((f) => /symbolic link/i.test(f)),
        'verify did not name the symlink: ' + JSON.stringify(body.findings));
});

check('H3 evidence-bundle refuses flag-as-value options and verify extras', () => {
    const tree = subdir('h3-tree');
    fs.writeFileSync(path.join(tree, 'a.txt'), 'alpha\n');
    const badName = run('scripts/evidence-bundle.js',
        ['build', path.join(TMP, 'h3-bundle'), '--name', '--json', '--tree', tree, 'a.txt']);
    assert.strictEqual(badName.code, 2, '--name --json exited ' + badName.code + ': ' + badName.out);
    assert.match(badName.stderr, /--name needs an id/, 'bad --name message: ' + badName.stderr);

    const badTree = run('scripts/evidence-bundle.js',
        ['build', path.join(TMP, 'h3-bundle2'), '--name', 'h3', '--tree', '--json', 'a.txt']);
    assert.strictEqual(badTree.code, 2, '--tree --json exited ' + badTree.code + ': ' + badTree.out);
    assert.match(badTree.stderr, /--tree needs a directory/, 'bad --tree message: ' + badTree.stderr);

    const verifyExtra = run('scripts/evidence-bundle.js',
        ['verify', path.join(TMP, 'no-such-bundle'), 'extra']);
    assert.strictEqual(verifyExtra.code, 2, 'verify extra positional exited ' + verifyExtra.code + ': ' + verifyExtra.out);
    assert.match(verifyExtra.stderr, /unexpected extra/, 'verify extra message: ' + verifyExtra.stderr);
});

check('H4 verify-backup refuses missing option values and skips symlink latest artefacts', () => {
    const badPw = run('scripts/verify-backup.js', ['dummy.json', '--password', '--json']);
    assert.strictEqual(badPw.code, 2, '--password --json exited ' + badPw.code + ': ' + badPw.out);
    assert.match(badPw.out, /--password needs a value/, 'missing password value was not named: ' + badPw.out);

    const badDir = run('scripts/verify-backup.js', ['--latest', '--dir', '--json']);
    assert.strictEqual(badDir.code, 2, '--dir --json exited ' + badDir.code + ': ' + badDir.out);
    assert.match(badDir.out, /--dir needs a value/, 'missing dir value was not named: ' + badDir.out);

    const dir = subdir('h4-dir');
    const outside = path.join(TMP, 'h4-outside.json');
    fs.writeFileSync(outside, JSON.stringify({ not: 'a backup' }));
    fs.symlinkSync(outside, path.join(dir, 'newest.json'));
    const latest = run('scripts/verify-backup.js', ['--latest', '--dir', dir]);
    assert.strictEqual(latest.code, 1, 'symlink --latest exited ' + latest.code + ': ' + latest.out);
    assert.match(latest.out, /no \.svg or \.json artifact/, 'symlink latest was treated as a real artefact: ' + latest.out);
});

check('H5 history-paths refuses missing option values and non-string allow entries', () => {
    const badRepo = run('scripts/history-paths.js', ['--repo', '--json']);
    assert.strictEqual(badRepo.code, 2, '--repo --json exited ' + badRepo.code + ': ' + badRepo.out);
    assert.match(badRepo.out, /--repo needs a directory/, 'bad --repo message: ' + badRepo.out);

    const badFrom = run('scripts/history-paths.js', ['--from', '--json']);
    assert.strictEqual(badFrom.code, 2, '--from --json exited ' + badFrom.code + ': ' + badFrom.out);
    assert.match(badFrom.out, /--from needs a file/, 'bad --from message: ' + badFrom.out);

    const badAllow = run('scripts/history-paths.js', ['--allow', '--json']);
    assert.strictEqual(badAllow.code, 2, '--allow --json exited ' + badAllow.code + ': ' + badAllow.out);
    assert.match(badAllow.out, /--allow needs a JSON file/, 'bad --allow message: ' + badAllow.out);

    const allowFile = path.join(TMP, 'h5-allow.json');
    fs.writeFileSync(allowFile, JSON.stringify(['models/private/ok.md', 42]));
    const nonString = run('scripts/history-paths.js', ['--allow', allowFile, '--from', path.join(TMP, 'h5-none.txt')]);
    assert.strictEqual(nonString.code, 2, 'non-string allow entry exited ' + nonString.code + ': ' + nonString.out);
    assert.match(nonString.out, /array of path strings/, 'non-string allow entry was not named: ' + nonString.out);
});

check('H6 cve-clock refuses unknown flags and missing option values', () => {
    const missingLedger = run('scripts/cve-clock.js', ['--ledger']);
    assert.strictEqual(missingLedger.code, 2, '--ledger at end exited ' + missingLedger.code + ': ' + missingLedger.out);
    assert.match(missingLedger.out, /--ledger needs a value/, 'missing ledger value was not named: ' + missingLedger.out);

    const flagValue = run('scripts/cve-clock.js', ['--now', '--json']);
    assert.strictEqual(flagValue.code, 2, '--now --json exited ' + flagValue.code + ': ' + flagValue.out);
    assert.match(flagValue.out, /--now needs a value/, 'flag-as-value now was not named: ' + flagValue.out);

    const unknown = run('scripts/cve-clock.js', ['--bogus']);
    assert.strictEqual(unknown.code, 2, 'unknown flag exited ' + unknown.code + ': ' + unknown.out);
    assert.match(unknown.out, /unknown argument --bogus/, 'unknown flag was not named: ' + unknown.out);
});

console.log('\n=== T1252-VANT-KW0FJ wave v23 hunt: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
