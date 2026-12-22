#!/usr/bin/env node
/**
 * A destructive CLI that ignores a flag it does not know (T1062).
 *
 * `vant clean --ls` (a typo of `--list`, or the flag other tools use) was not
 * recognised and not refused: the flag set was read with `args.includes(...)`
 * only, so an unknown token fell through to the DEFAULT target - `all` - and the
 * run DELETED caches, logs and tmp. Measured on the real tree: four deletes
 * (`.cache.json`, `cache.json`, `.search-index.json`, ...) from a call the
 * operator meant as a listing.
 *
 * Round 25 fixed the same shape for unknown VERBS (exit 2); this is the other
 * axis. `vant erase` already refuses unknown flags (`E_ERASE_FLAG`), so the
 * precedent and the vocabulary existed - `clean` was the one that skipped it.
 *
 * C1/C2 discriminate (they count FileStorage deletes/writes through the real
 * CLI: pre-fix 4, post-fix 0). C3 is the control that every real flag still
 * works, C4 that the refusal names the flag on stderr.
 */
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.agent_tmp', 'clean-flag-pins');

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

const COUNTER = path.join(TMP, 'count-clean.cjs');
function prepare() {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(COUNTER, `'use strict';
const proto = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'file.js'))}).FileStorage.prototype;
let n = 0;
for (const m of ['write', 'delete']) {
    const orig = proto[m];
    proto[m] = function (...a) { n++; return orig.apply(this, a); };
}
process.on('exit', () => process.stdout.write('\\n[counted] mutations=' + n + '\\n'));
`);
}

function runClean(argv, preload) {
    const args = [path.join(ROOT, 'bin', 'clean.js'), ...argv];
    if (preload) args.unshift('-r', preload);
    const r = spawnSync(process.execPath, args, {
        cwd: ROOT,
        timeout: 90000,
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: 'vant', VANT_GATE_QUIET: '1' }
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function mutations(out) {
    const m = /\[counted\] mutations=(\d+)/.exec(out);
    return m ? Number(m[1]) : null;
}

function main() {
    prepare();

    // ---------------------------------------------------------------- C1 ---
    // The measured defect: `--ls` is not a flag this CLI has, so it must refuse
    // instead of cleaning everything. Nothing may be written or deleted.
    const ls = runClean(['--ls'], COUNTER);
    const lsMutations = mutations(ls.stdout);
    ok('C1 clean --ls refuses with exit 2 and mutates nothing',
        ls.status === 2 && lsMutations === 0,
        JSON.stringify({ status: ls.status, mutations: lsMutations, stderr: ls.stderr.slice(0, 80) }));

    // ---------------------------------------------------------------- C2 ---
    // A typo of a real flag is the same mistake, and must be treated the same:
    // `--dryrun` (missing hyphen) used to run a REAL clean.
    const typo = runClean(['--dryrun'], COUNTER);
    const typoMutations = mutations(typo.stdout);
    ok('C2 clean --dryrun (a typo of --dry-run) refuses and mutates nothing',
        typo.status === 2 && typoMutations === 0,
        JSON.stringify({ status: typo.status, mutations: typoMutations }));

    // ---------------------------------------------------------------- C3 ---
    // Control: every documented flag still works. A refusal that also refused
    // the real flags would be a worse bug than the one it fixed.
    const listing = runClean(['--list']);
    const preview = runClean(['--dry-run']);
    const help = runClean(['--help']);
    ok('C3 the real flags still work (--list, --dry-run, --help all exit 0)',
        listing.status === 0 && preview.status === 0 && help.status === 0
        && /Auto-Clean Cron Jobs|None configured/.test(listing.stdout)
        && /DRY RUN|No changes|nothing/i.test(preview.stdout),
        JSON.stringify({ list: listing.status, dry: preview.status, help: help.status }));

    // ---------------------------------------------------------------- C4 ---
    // The refusal names the token it refused, so a typo is fixable from the
    // message alone (the round-25 law: a refusal must say which word).
    ok('C4 the refusal names the offending flag',
        /unknown flag: --ls/.test(ls.stderr) && /unknown flag: --dryrun/.test(typo.stderr),
        JSON.stringify({ a: ls.stderr.slice(0, 60), b: typo.stderr.slice(0, 60) }));

    console.log('\n=== clean unknown-flag pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
}

main();
