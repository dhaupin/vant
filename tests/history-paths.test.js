#!/usr/bin/env node
/**
 * History private-path ratchet pins (vant#543)
 *
 * `scripts/history-paths.js` grades git history against a frozen baseline of
 * the 49 private brain paths a clone can already fetch. These pins grade the
 * grader: the baseline must describe the real tree, and every way the class
 * could grow or the list could rot must fail.
 *
 *   H1  the baseline is empty by design (the 49 paths were rewritten out)
 *   H2  the real tree carries no private paths: 0 private, 0 added, 0 stale
 *   H3  a fixture with one new models/private path FAILS, and names it
 *   H4  a fixture with secrets/, state/ and .env paths FAILS for each class
 *   H5  public paths (models/public, src/, docs/) are not private
 *   H6  a baseline entry missing from history FAILS (E_BASELINE_STALE)
 *   H7  an empty baseline still catches a leak (E_HISTORY_GROWTH)
 *   H8  the CLI exits 1 on growth, 0 on the real list, 2 on usage or a non-repo
 *   H9  a path deleted from HEAD is still seen (the scan does not filter by HEAD)
 *
 * H3-H9 are the trigger rows: without them a check that silently stopped
 * reading would still report PASS. No git write happens in this suite; every
 * fixture is a text file in a temp dir, fed through `--from`.
 *
 * Run: node tests/history-paths.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runBin } = require('./_child');
const { BASELINE, classify, scan } = require('../scripts/history-paths.js');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'history-paths.js');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
    if (cond) { pass += 1; console.log(`  ok   ${name}`); }
    else { fail += 1; failures.push(name); console.log(`  FAIL ${name}${detail ? ' - ' + detail : ''}`); }
}

function hasFailure(result, prefix) {
    return (result.failures || []).some((f) => f.startsWith(prefix));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-history-paths-'));

function fixture(name, lines) {
    const file = path.join(TMP, name);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
}

function cliCode(argv) {
    return runBin(SCRIPT, argv).then(() => 0).catch((e) => e.code);
}

async function main() {
    console.log('H1: the baseline is empty by design');
    ok('H1.1 0 entries (history was rewritten, so anything found is new)', BASELINE.length === 0, String(BASELINE.length));
    ok('H1.2 sorted', BASELINE.every((p, i) => i === 0 || BASELINE[i - 1] <= p));
    ok('H1.3 unique', new Set(BASELINE).size === BASELINE.length);
    ok('H1.4 every entry is a private path', BASELINE.every((p) => classify(p) !== null),
        BASELINE.filter((p) => classify(p) === null).join(', '));

    console.log('H2: the real tree carries exactly the baseline');
    const real = scan();
    ok('H2.1 ok', real.ok, real.failures.join('; '));
    ok('H2.2 0 private paths', real.stats.privatePaths === 0, String(real.stats.privatePaths));
    ok('H2.3 0 added', real.added.length === 0, real.added.join(', '));
    ok('H2.4 0 stale', real.stale.length === 0, real.stale.join(', '));
    ok('H2.5 no class appears today', Object.keys(real.stats.byClass).length === 0, JSON.stringify(real.stats.byClass));

    console.log('H3: a new private path fails and is named');
    const h3 = scan({ from: fixture('growth.txt', ['lib/state.js', 'models/private/identity.md', 'models/private/leak-2026.md']) });
    ok('H3.1 not ok', h3.ok === false);
    ok('H3.2 E_HISTORY_GROWTH', hasFailure(h3, 'E_HISTORY_GROWTH'), h3.failures.join('; '));
    ok('H3.3 the new path is named', h3.added.includes('models/private/leak-2026.md'), h3.added.join(', '));
    ok('H3.4 a formerly-baselined path is reported too (the list is empty now)',
        h3.added.includes('models/private/identity.md'), h3.added.join(', '));

    console.log('H4: the other gated classes are caught');
    const h4 = scan({ from: fixture('classes.txt', ['secrets/ring.txt', 'state/graph.json', '.env', 'build/out.js']) });
    ok('H4.1 not ok', h4.ok === false);
    ok('H4.2 all three named', ['secrets/ring.txt', 'state/graph.json', '.env'].every((p) => h4.added.includes(p)), h4.added.join(', '));
    ok('H4.3 build/out.js is not private', !h4.added.includes('build/out.js'));
    ok('H4.4 by class counts', h4.stats.byClass.secrets === 1 && h4.stats.byClass.state === 1 && h4.stats.byClass.env === 1,
        JSON.stringify(h4.stats.byClass));

    console.log('H5: public paths are not private');
    ok('H5.1 models/public is public', classify('models/public/vant/identity.md') === null);
    ok('H5.2 a similar prefix is not private', classify('models/privateer/x.md') === null);
    ok('H5.3 docs are public', classify('docs/security/history-paths.md') === null);
    const h5 = scan({ from: fixture('public.txt', ['models/public/vant/identity.md', 'lib/brain.js', 'docs/about/trust.md']) });
    ok('H5.4 an all-public fixture adds nothing', h5.added.length === 0 && h5.stats.privatePaths === 0,
        'added: ' + h5.added.join(', '));

    console.log('H6: a baseline entry the source does not contain fails');
    const h6 = scan({
        from: fixture('short.txt', ['models/private/identity.md']),
        allow: ['models/private/identity.md', 'models/private/never-committed.md'],
    });
    ok('H6.1 not ok', h6.ok === false);
    ok('H6.2 E_BASELINE_STALE', hasFailure(h6, 'E_BASELINE_STALE'), h6.failures.join('; '));
    ok('H6.3 the stale entry is named', h6.stale.includes('models/private/never-committed.md'), h6.stale.join(', '));

    console.log('H7: an empty baseline is strict, not toothless');
    const h7clean = scan({ from: fixture('any-clean.txt', ['lib/app.js']), allow: [] });
    ok('H7.1 a clean source passes with an empty baseline', h7clean.ok === true, h7clean.failures.join('; '));
    const h7 = scan({ from: fixture('any-leak.txt', ['models/private/leak.md']), allow: [] });
    ok('H7.2 a leak fails against an empty baseline', h7.ok === false);
    ok('H7.3 E_HISTORY_GROWTH (not a "gutted list" excuse)',
        hasFailure(h7, 'E_HISTORY_GROWTH'), h7.failures.join('; '));

    console.log('H8: the CLI exits on the verdict');
    ok('H8.1 growth exits 1', await cliCode(['--check', '--from', fixture('cli-growth.txt', ['models/private/cli-leak.md'])]) === 1);
    ok('H8.2 the real list exits 0', await cliCode(['--check']) === 0);
    ok('H8.3 an empty captured list exits 0',
        await cliCode(['--check', '--from', fixture('cli-known.txt', BASELINE)]) === 0);
    ok('H8.4 unknown argument exits 2', await cliCode(['--nope']) === 2);
    ok('H8.5 a non-repo exits 2', await cliCode(['--repo', TMP]) === 2);

    console.log('H9: history is read across refs, not just HEAD');
    const realRaw = real.source.includes('git log --all');
    ok('H9.1 the real scan reads all refs', realRaw, real.source);
    ok('H9.2 a deleted-from-HEAD path in the stream is still private',
        scan({ from: fixture('deleted.txt', ['models/private/lessons.md']) }).stats.privatePaths === 1);

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* temp dir */ }

    console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        console.error('failed: ' + failures.join(', '));
        process.exit(1);
    }
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
