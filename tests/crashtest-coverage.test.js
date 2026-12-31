#!/usr/bin/env node
/**
 * Crashtest coverage map (vant#557) - `node tests/crashtest-coverage.test.js`
 *
 * THE GAP, measured before this suite existed: no artefact answered "which lib
 * modules does an attacker reach?". The honest pre-fix number is "0 of 245 lib
 * modules mapped", not "green". The map is now derived by
 * `scripts/crashtest-coverage.js` and the gap it records is 175 modules.
 *
 * DISCRIMINATION, stated honestly. The script is new, so a pin that calls it
 * cannot fail against a pre-fix tree: there is nothing to fail against. What
 * the CLI pins (D5-D8) prove instead is that each verdict can FLIP in a real
 * tree: a fixture copy of the script runs against a fixture lib/ and packs/, a
 * clean fixture passes, an added module with no row fails, and a baseline entry
 * that gains a row fails as stale. A constant refusal and a constant pass are
 * both excluded by those four runs.
 *
 * The pure pins (D1-D4) grade the derivation the CLI delegates to: names come
 * out of pack text, vendor references do not count, and reachability follows a
 * require chain.
 *
 * Run: node tests/crashtest-coverage.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');
const coverage = require('../scripts/crashtest-coverage');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'crashtest-coverage.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

// spawnCollect rejects on a non-zero exit (a child with no deadline is a harness
// kill), so the expected failures D7/D8 arrive as errors with .code and .stdout.
async function run(args, cwd) {
    try {
        const r = await spawnCollect(process.execPath, args, { cwd: cwd || ROOT, timeoutMs: 60000, label: 'coverage' });
        return { status: r.code, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { status: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout || '', stderr: e.stderr || String(e.message) };
    }
}

// A fixture tree shaped like the repo: scripts/<the real script>, lib/, packs/.
// The script resolves ROOT from its own location, so a copy grades the fixture.
function fixture(opts) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-coverage-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'crashtest-coverage.js'));
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'packs', 'public', 'fx'), { recursive: true });
    // The baseline is tree-specific: a fixture that copies the script inherits it,
    // so the modules it names must exist or every entry reads as stale. That is
    // itself the stale rule working (D8 pins it deliberately).
    const modules = opts.withBaseline
        ? [...new Set([...coverage.BASELINE_UNREACHED, ...coverage.BASELINE_TRANSITIVE, ...opts.modules])]
        : opts.modules;
    for (const mod of modules) {
        fs.mkdirSync(path.dirname(path.join(dir, mod)), { recursive: true });
        fs.writeFileSync(path.join(dir, mod), 'module.exports = {};\n');
    }
    fs.writeFileSync(path.join(dir, 'packs', 'public', 'fx', 'index.mjs'),
        `export default { name: 'fx', attacks: [\n${(opts.named || []).map((m) => `  { name: 'r', async run() { await import('${m}'); } },`).join('\n')}\n] };\n`);
    return dir;
}

async function main() {
    console.log('Crashtest coverage map (vant#557)\n');

    // D1 - a name in pack text becomes a direct reference.
    const refs = coverage.directRefs([{ pack: 'p', file: 'p/index.mjs', text: "await import('lib/state/tree.js'); loadLib('lib/audit.js')" }]);
    ok('D1 pack text yields both lib names', refs.has('lib/state/tree.js') && refs.has('lib/audit.js'), [...refs.keys()].join(','));

    // D2 - a vendored path is not a reference to grade.
    const vend = coverage.directRefs([{ pack: 'p', file: 'p/index.mjs', text: "import('lib/vendor/thing.js')" }]);
    ok('D2 vendor paths are not counted', ![...vend.keys()].some((k) => k.includes('vendor/')), [...vend.keys()].join(','));

    // D3 - a module with no name in any text is not a reference.
    const none = coverage.directRefs([{ pack: 'p', file: 'p/index.mjs', text: 'no modules here' }]);
    ok('D3 text without a lib name yields nothing', none.size === 0, String(none.size));

    // D4 - reachability follows a require chain, and stops outside the set.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-reach-'));
    const a = path.join(tmp, 'a.js'), b = path.join(tmp, 'b.js'), c = path.join(tmp, 'c.js');
    fs.writeFileSync(a, "require('./b');\n");
    fs.writeFileSync(b, "require('./c');\n");
    fs.writeFileSync(c, 'module.exports = 1;\n');
    const set = new Set([a, b, c]);
    const seen = coverage.reachable([a], set);
    ok('D4 reach follows require ./b -> ./c', seen.has(b) && seen.has(c), [...seen].map((p) => path.basename(p)).join(','));

    // D5 - the real tree is clean: the baseline matches the modules on disk.
    const real = await run([SCRIPT, '--check']);
    ok('D5 real tree --check exits 0', real.status === 0, real.stdout + real.stderr);
    // 83, up from 81 (T1006/T1007, 2026-12-02): lib/agents/separation.js and
    // lib/lane-receipt.js each landed with a vant-spine attack row in the same
    // pass, so both left the unreviewed set.
    // 85, up from 83 (T1010, vant#789): the provider-deferral row attacks
    // lib/remote.js and lib/remote-transport.js, and both left the baseline.
    // 89, up from 88 (T1018, vant#792 req 1): the rehearsal row attacks
    // lib/horcrux-drill.js (its NO_BRAIN refusal) as well as the restore lane.
    // 115, up from 111 (T1180-VANT-JM19A): vant-lib-rows adds direct rows for
    // lib/adapters/langchain.js, lib/adapters/synmergia-leisure.js,
    // lib/bus-durable.js and lib/telegram.js, removing them from the baseline.
    // 116, up from 115: the vant-bridges pack attacks the new lane door
    // (lib/bridges.js), so it arrives with a row rather than with a baseline gap.
    // 119 attacked: 117 from the base (vant-bridges lane door) plus two from this
    // branch (#902 door-auth-posture-shapes, T1275 tenant-trace-never-carries-a-credential).
    ok('D5b real tree reports the attacked count', /119 attacked/.test(real.stdout), real.stdout);

    // D6 - a clean fixture passes: everything it has is named by a row.
    const clean = fixture({ modules: ['lib/one.js', 'lib/two.js'], named: ['lib/one.js', 'lib/two.js'], withBaseline: true });
    const r6 = await run([path.join(clean, 'scripts', 'crashtest-coverage.js'), '--check']);
    ok('D6 fully attacked fixture exits 0', r6.status === 0, r6.stdout + r6.stderr);

    // D7 - one module with no row fails, and the output names it.
    const gap = fixture({ modules: ['lib/one.js', 'lib/two.js', 'lib/three.js'], named: ['lib/one.js', 'lib/two.js'], withBaseline: true });
    const r7 = await run([path.join(gap, 'scripts', 'crashtest-coverage.js'), '--check']);
    ok('D7 an unnamed module exits 1', r7.status === 1, r7.stdout + r7.stderr);
    ok('D7b the unnamed module is named in the output', /lib\/three\.js/.test(r7.stdout), r7.stdout);

    // D8 - a baseline entry that gains a row is stale, so the ledger cannot rot.
    const stale = fixture({ modules: ['lib/term.js'], named: ['lib/term.js'] });
    const r8 = await run([path.join(stale, 'scripts', 'crashtest-coverage.js'), '--check']);
    ok('D8 a baseline module that gains a row exits 1', r8.status === 1, r8.stdout + r8.stderr);
    ok('D8b the stale entry is named', /STALE/.test(r8.stdout) && /lib\/term\.js/.test(r8.stdout), r8.stdout);

    // D9 - the map is derived, not a hand table: the direct count is a function
    // of the packs on disk, so it must be smaller than the module count.
    const json = await run([SCRIPT, '--json']);
    let parsed = null;
    try { parsed = JSON.parse(json.stdout); } catch (_) { parsed = null; }
    ok('D9 --json parses', parsed !== null, json.stdout.slice(0, 200));
    ok('D9b direct < modules (the gap is real, not a full-cover claim)',
        parsed && parsed.direct < parsed.modules, parsed && `${parsed.direct}/${parsed.modules}`);
    ok('D9c uncovered === transitive_only + not_reached',
        parsed && parsed.transitive_only + parsed.not_reached === parsed.uncovered.length,
        parsed && `${parsed.transitive_only}+${parsed.not_reached} vs ${parsed.uncovered.length}`);
    // D9d - the printed percentages are FUNCTIONS of the counts, not constants.
    // They are recomputed from the JSON counts in this pin, so a drift in either
    // the counts or the arithmetic fails here.
    const wantDirect = parsed ? coverage.pct(parsed.direct, parsed.modules) : null;
    const wantTotal = parsed ? coverage.pct(parsed.direct + parsed.transitive_only, parsed.modules) : null;
    ok('D9d --json coverage_direct_pct matches direct / modules',
        parsed && parsed.coverage_direct_pct === wantDirect,
        parsed && `${parsed.coverage_direct_pct} vs ${wantDirect}`);
    ok('D9e --json coverage_total_pct matches (direct + transitive) / modules',
        parsed && parsed.coverage_total_pct === wantTotal,
        parsed && `${parsed.coverage_total_pct} vs ${wantTotal}`);
    const human = await run([SCRIPT]);
    ok('D9f human output prints the direct coverage percentage',
        parsed && human.stdout.includes(`${wantDirect}%`) && /coverage \(direct\)/.test(human.stdout),
        human.stdout);
    ok('D9g human output prints the total coverage percentage',
        parsed && human.stdout.includes(`${wantTotal}%`) && /coverage \(total\)/.test(human.stdout),
        human.stdout);

    for (const d of [tmp, clean, gap, stale]) fs.rmSync(d, { recursive: true, force: true });

    console.log(`\n  Passed:  ${pass}`);
    console.log(`  Failed:  ${fail}`);
    process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
