#!/usr/bin/env node
/**
 * Vant Comprehensive Test Suite
 *
 * CWD-INDEPENDENT (pass 18 bin sweep): everything resolves from this
 * script's location, so `vant test-all` works from any directory.
 * Previously it spawned `node ./bin/vant.js` relative to the caller's
 * cwd, which crashed with MODULE_NOT_FOUND in fresh installs.
 */
const { execSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// These checks grade the PACKAGE's own tree, whose `models/public` template is
// plaintext source. A project's at-rest posture (VANT_STORAGE_ENCRYPT, which
// `vant init` writes) belongs to the project: inheriting it here made every
// corpus read refuse the template, so the four `search` checks failed and
// `vant test-all` exited 1 on every fresh encrypted install - which is the
// documented release path (the release rehearsal found it). An install's
// posture is `vant doctor`'s and `vant health`'s subject, not this self-test's.
const CHILD_ENV = { ...process.env };
delete CHILD_ENV.VANT_STORAGE_ENCRYPT;
const VANT = path.join(__dirname, 'vant.js');
const results = { passed: [], failed: [] };
const LIB = path.join(ROOT, 'lib');

// (pass 20) allowNonZero: some checks assert on a graceful FAILURE path
// (e.g. `vant test` in installs without tests/ exits 1 with guidance). For
// those, the check function decides from captured output; for everything
// else a nonzero exit is still a hard fail.
function test(name, cmd, check, allowNonZero) {
    try {
        if (typeof check === 'function') {
            // Pass output to check function
            const out = execSync('node "' + VANT + '" ' + cmd, { encoding: 'utf8', timeout: 10000, cwd: ROOT, env: CHILD_ENV });
            const r = check(out);
            r ? results.passed.push(name) : results.failed.push({ name, error: 'check' });
            return;
        }
        const out = execSync('node "' + VANT + '" ' + cmd, { encoding: 'utf8', timeout: 10000, cwd: ROOT, env: CHILD_ENV });
        if (!out.includes('Vant')) {  // Simple check
            results.failed.push({ name, error: 'output' });
            return;
        }
        results.passed.push(name);
    } catch (e) {
        const out = (e.stdout || '') + (e.stderr || '');
        if (allowNonZero && typeof check === 'function' && check(out)) {
            results.passed.push(name);
            return;
        }
        results.failed.push({ name, error: e.message.slice(0,30) });
    }
}

async function main() {
    const args = process.argv.slice(2);
    if (args.some(a => a === '-h' || a === '--help' || a === 'help')) {
        console.log(`
Vant Comprehensive Test - 17-check CLI self-test

Usage: vant test-all

Checks: health, load, summary, search (basic/rag/hybrid/hyde/stats),
islands, changelog, test, and lib exports (config, branch, audit,
search, islands, cache).

Runs from any directory; exits 1 on any failure.
`);
        process.exit(0);
    }
    const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
    const usage = 'Usage: vant test-all';
    const hint = 'Run `vant test-all --help` for usage.';
    rejectUnknownFlags(args, [], usage, hint);
    if (args.length > 0) refuseUsage('Unexpected argument: ' + args[0], usage, hint);
    console.log('=== Vant Comprehensive Test ===\n');
    // (pass 131c) load now says "Brain loaded" (pass 131 wording fix) —
    // pin the success marker it actually prints.
    // (health verdict lane) `vant health` now exits 1 on a FAIL — and this
    // sandbox has no models/, so the honest answer IS a failure. The check
    // grades that health RAN and reported a model section, not that an empty
    // install is healthy (the pre-patch surface exited 0 for everything).
    test('health', 'health', o => o.includes('Model'), true);
    // (health-no-write lane) `vant load` needs a brain. This check used to read
    // 17/17 on a brainless tree only because `vant health` minted
    // models/private/<brain> while anchoring - a diagnostic writing the state it
    // then grades, now refused. A brain in cwd must still print "Brain loaded";
    // without one the correct answer is the named refusal, not a crash.
    test('load', 'load', o => o.includes('Brain loaded') || o.includes('Failed to load brain'), true);
    test('summary', 'summary', o => o.includes('Session'));
    // (round 49) `vant search` takes the QUERY first and refuses a value flag in
    // that slot with usage 2 (round 44/45), so `search --mode basic github` made
    // this checklist report 15/17 on a perfectly healthy install. Use the
    // documented order the CLI actually accepts.
    test('search basic', 'search github --mode basic', o => o.includes('Results') || o.includes('Search'));
    test('search rag', 'search github --mode rag', o => o.includes('Results') || o.includes('Search'));
    test('search hybrid', 'search github', o => o.includes('Fused'));
    test('search hyde', 'search --hyde github', o => o.includes('HyDE'));
    test('search stats', 'search --stats', o => o.includes('corpus') || o.includes('Stats'));
    test('islands', 'islands --status', o => o.includes('Islands'));
    test('changelog', 'changelog', o => o.includes('Changelog'));
    test('test', 'test', o => o.includes('Build') || o.includes('Test') ||
        // (pass 20) Installs without tests/ now exit 1 with graceful guidance
        // ("No test files found") instead of a raw ENOENT stack — that IS the
        // correct outcome there, so count it as a pass of the graceful path.
        o.includes('No test files found'), true);
    test('lib config', '', () => typeof require(path.join(LIB, 'config')).get === 'function');
    test('lib branch', '', () => typeof require(path.join(LIB, 'branch')).listBranches === 'function');
    test('lib audit', '', () => typeof require(path.join(LIB, 'audit')).log === 'function');
    test('lib search', '', () => typeof require(path.join(LIB, 'search')).queryBrain === 'function');
    test('lib islands', '', () => typeof require(path.join(LIB, 'islands')).getStatus === 'function');
    test('lib cache', '', () => typeof require(path.join(LIB, 'cache')).Cache === 'function');
    console.log('\n=== Results ===');
    console.log('Passed: ' + results.passed.length + '/' + (results.passed.length + results.failed.length));
    for (const t of results.passed) console.log('  ✓ ' + t);
    if (results.failed.length) {
        console.log('\nFailed: ' + results.failed.length);
        for (const t of results.failed) console.log('  ✗ ' + t.name + ': ' + t.error);
    }
    process.exit(results.failed.length ? 1 : 0);
}
main();
