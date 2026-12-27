#!/usr/bin/env node
/**
 * Adversarial row gate (vant#693) - the merge-time rule, pinned.
 *
 * THE GAP, measured on the tree before this file existed:
 *
 *   `node scripts/adversarial-row-gate.js` -> MODULE_NOT_FOUND (no gate);
 *   `package.json` had no `adversarial:gate` script; and nothing tied a lib
 *   module to a pack row, so a new sensitive module could land with no attack
 *   row and every gate stayed green.
 *
 * THE RULE: scripts/adversarial-row-gate.js reads its classification from
 * scripts/adversarial-row-map.json (data, not a heuristic). A changed lib
 * module the map does not name is UNCLASSIFIED. A sensitive one must cite a
 * shipped pack + an attack the pack declares (and the pack must name the
 * module), or carry an audited `noRow` annotation (reviewedBy + date + why), or
 * be a named `gap`. Gaps print on every run; `--strict` fails them, and a
 * CHANGE to a gap module fails without `--strict`.
 *
 * HOW THE PINS GRADE IT: every case below runs the REAL gate as a child (exit
 * code + stdout), against a throwaway fixture tree and a throwaway pack, so the
 * pins are behavioural, not a re-block of the rules. T1 is the real-tree census
 * control; T2/T12/T13 are the pass controls; T3/T4/T5/T6/T7/T8/T9/T11 are the
 * refusals. If the matching branch is removed from the gate, its pin fails
 * (verified by hand against a patched copy - see the report; the file is new,
 * so there is no pre-fix tree to revert to).
 *
 * Run: node tests/adversarial-row-gate.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'adversarial-row-gate.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-row-gate-'));
const FIX_ROOT = path.join(TMP, 'tree');
const FIX_PACKS = path.join(TMP, 'packs');
const FIX_MAP = path.join(TMP, 'map.json');
const clean = () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ } };
process.once('exit', clean);

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

const FIXTURE_MODULES = ['good', 'new-gateway', 'norow', 'gap', 'linked', 'safe', 'unmapped-existing'];

function writeMap(modules, opts = {}) {
    const full = Object.assign({}, modules);
    if (opts.fill !== false) {
        for (const name of FIXTURE_MODULES) {
            const key = 'lib/' + name + '.js';
            if (key in full) continue;
            full[key] = { class: 'not-sensitive', why: 'fixture background module, no authority or caller input' };
        }
    }
    write(FIX_MAP, JSON.stringify({ version: 1, modules: full }, null, 2));
}

async function gate(args) {
    try {
        const r = await spawnCollect(process.execPath, [GATE, ...args], {
            cwd: ROOT, timeoutMs: 20000, label: 'row-gate'
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

async function gateJson(args) {
    const r = await gate([...args, '--json']);
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { /* reported by the caller */ }
    return { code: r.code, json, stdout: r.stdout, stderr: r.stderr };
}

const baseArgs = () => ['--root', FIX_ROOT, '--map', FIX_MAP, '--packs', FIX_PACKS];

(async () => {
    console.log('\n\ud83d\uded1 ADVERSARIAL ROW GATE (#693)\n');

    // The fixture tree: modules named by the cases, plus one pack that names
    // lib/good.js so a valid row can be credited.
    for (const name of ['good', 'new-gateway', 'norow', 'gap', 'linked', 'safe', 'unmapped-existing']) {
        write(path.join(FIX_ROOT, 'lib', name + '.js'), '// fixture module ' + name + '\n');
    }
    write(path.join(FIX_ROOT, 'tests', 'fixture.test.js'), '// fixture pin\n');
    write(path.join(FIX_PACKS, 'fixture-pack', 'index.mjs'),
        '// fixture pack: exercises lib/good.js and lib/gap.js\n'
        + "export default { name: 'fixture-pack', attacks: [ { name: 'fixture-attack' }, { name: 'second-attack' } ] };\n");

    // ------------------------------------------------------------------ T1 ---
    // The real tree: the census runs, cites rows that exist, and names gaps.
    const real = await gateJson([]);
    ok('T1a the real-tree census exits 0 and reports a percentage',
        real.code === 0 && real.json && real.json.ok === true
        && real.json.census.sensitive >= 40
        && typeof real.json.census.percent === 'number'
        && real.json.census.withRows > 0
        && real.json.census.gaps >= 0
        && real.json.gaps.length === real.json.census.gaps,
        real.stdout.slice(0, 300));
    ok('T1b every baseline gap is named (not silently passed)',
        real.json && real.json.gaps.length === real.json.census.gaps
        && real.json.gaps.every((g) => g.module.startsWith('lib/') && g.why.length > 5),
        real.json && JSON.stringify(real.json.census));
    ok('T1c the real-tree census reports lib modules with zero unclassified modules',
        real.json && real.json.census.libModules >= real.json.census.mapped
        && real.json.census.unclassified === real.json.census.libModules - real.json.census.mapped
        && real.json.census.unclassified === real.json.unclassified.length
        && real.json.census.unclassified === 0
        && real.json.census.unclassifiedBaseline === 0
        && real.json.unclassified.length === 0,
        real.json && JSON.stringify(real.json.census));

    // ------------------------------------------------------------------ T2 ---
    // A sensitive module with a real row (pack exists, attack exists, pack
    // names the module) passes, and so does a not-sensitive change.
    writeMap({
        'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] },
        'lib/safe.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' }
    });
    const good = await gate([...baseArgs(), '--files', 'lib/good.js']);
    ok('T2 a sensitive module with a verifiable row passes the change gate', good.code === 0, good.stdout);

    // ------------------------------------------------------------------ T3 ---
    // THE MERGE RULE: an unclassified changed module fails.
    writeMap({
        'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] },
        'lib/safe.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' }
    }, { fill: false });
    const unclassified = await gate([...baseArgs(), '--files', 'lib/new-gateway.js']);
    ok('T3a a changed lib module the map does not name is UNCLASSIFIED (exit 1)',
        unclassified.code === 1 && /UNCLASSIFIED lib\/new-gateway\.js/.test(unclassified.stdout),
        unclassified.stdout);
    writeMap({
        'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] },
        'lib/safe.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' }
    });
    const venv = await gate([...baseArgs(), '--files', 'lib/vendor/thing.js,lib/good.js']);
    ok('T3b a vendored file is out of scope; the real module still gates', venv.code === 0, venv.stdout);

    // ------------------------------------------------------------------ T4 ---
    // A sensitive module with no row, no annotation, no gap fails always.
    writeMap({ 'lib/norow.js': { class: 'crypto' } });
    const norow = await gate(baseArgs());
    ok('T4 a sensitive module with no row/annotation/gap fails SENSITIVE-NO-ROW',
        norow.code === 1 && /SENSITIVE-NO-ROW lib\/norow\.js/.test(norow.stdout), norow.stdout);

    // ------------------------------------------------------------------ T5 ---
    // The annotation path is audited: a real reviewer, a dated sign-off, a why.
    writeMap({ 'lib/norow.js': { class: 'crypto', noRow: { reviewedBy: 'fixture-reviewer', at: '2026-12-13', why: 'short' } } });
    const unaudited = await gate(baseArgs());
    ok('T5a an annotation with a too-short why fails NO-ROW-UNAUDITED',
        unaudited.code === 1 && /NO-ROW-UNAUDITED lib\/norow\.js/.test(unaudited.stdout), unaudited.stdout);
    writeMap({ 'lib/norow.js': { class: 'crypto', noRow: { reviewedBy: 'fixture-reviewer', at: '13-12-2026', why: 'the value is a constant the tree owns, not caller input' } } });
    const badDate = await gate(baseArgs());
    ok('T5b an annotation with an undated/malformed sign-off fails',
        badDate.code === 1 && /NO-ROW-UNAUDITED/.test(badDate.stdout) && /YYYY-MM-DD/.test(badDate.stdout), badDate.stdout);
    writeMap({ 'lib/norow.js': { class: 'crypto', noRow: { reviewedBy: 'fixture-reviewer', at: '2026-12-13', why: 'the value is a constant the tree owns, not caller input; pinned by tests/fixture.test.js' } } });
    const audited = await gateJson(baseArgs());
    ok('T5c an audited annotation passes and is listed as an annotation, not hidden',
        audited.code === 0 && audited.json && audited.json.annotations.length === 1
        && audited.json.annotations[0].reviewedBy === 'fixture-reviewer'
        && audited.json.census.auditedNoRow === 1,
        audited.stdout.slice(0, 300));
    writeMap({ 'lib/norow.js': { class: 'crypto', noRow: { reviewedBy: 'fixture-reviewer', at: '2026-12-13', why: 'the value is a constant the tree owns, not caller input; pinned by tests/missing-pin.test.js' } } });
    const missingPin = await gate(baseArgs());
    ok('T5d a noRow why citing a nonexistent tests/*.test.js fails NO-ROW-PIN-MISSING',
        missingPin.code === 1 && /NO-ROW-PIN-MISSING lib\/norow\.js/.test(missingPin.stdout), missingPin.stdout);
    writeMap({ 'lib/norow.js': { class: 'crypto', noRow: { reviewedBy: 'fixture-reviewer', at: '2026-12-13', why: 'the value is a constant the tree owns, not caller input' } } });
    const noPin = await gate(baseArgs());
    ok('T5e a noRow why naming no tests/*.test.js pin fails NO-ROW-PIN-MISSING',
        noPin.code === 1 && /NO-ROW-PIN-MISSING lib\/norow\.js/.test(noPin.stdout), noPin.stdout);

    // ------------------------------------------------------------------ T6 ---
    // A row that cites an attack the pack does not declare is a lie.
    writeMap({ 'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'invented-attack' }] } });
    const ghostAttack = await gate(baseArgs());
    ok('T6 a row citing an attack the pack does not declare fails ROW-ATTACK-MISSING',
        ghostAttack.code === 1 && /ROW-ATTACK-MISSING lib\/good\.js/.test(ghostAttack.stdout), ghostAttack.stdout);

    // ------------------------------------------------------------------ T7 ---
    // A row cannot be credited to a pack that never names the module.
    writeMap({ 'lib/linked.js': { class: 'storage', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] } });
    const notLinked = await gate(baseArgs());
    ok('T7 a row whose pack never names lib/linked.js fails ROW-NOT-LINKED',
        notLinked.code === 1 && /ROW-NOT-LINKED lib\/linked\.js/.test(notLinked.stdout), notLinked.stdout);

    // ------------------------------------------------------------------ T8 ---
    writeMap({ 'lib/good.js': { class: 'transport', rows: [{ pack: 'no-such-pack', attack: 'fixture-attack' }] } });
    const ghostPack = await gate(baseArgs());
    ok('T8 a row citing a pack that is not shipped fails ROW-PACK-MISSING',
        ghostPack.code === 1 && /ROW-PACK-MISSING lib\/good\.js/.test(ghostPack.stdout), ghostPack.stdout);

    // ------------------------------------------------------------------ T9 ---
    // The map is a census, not an archive: a row for a deleted module fails.
    writeMap({ 'lib/gone.js': { class: 'authz', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] } });
    const stale = await gate(baseArgs());
    ok('T9 a map entry whose module is gone fails STALE-ENTRY',
        stale.code === 1 && /STALE-ENTRY lib\/gone\.js/.test(stale.stdout), stale.stdout);

    // ----------------------------------------------------------------- T10 ---
    // A gap is a named fact today, a finding under --strict, and always a
    // finding when the change set touches it.
    writeMap({ 'lib/gap.js': { class: 'parsing', gap: { why: 'fixture: no attack row yet, tracked as a gap' } } });
    const gapLoose = await gate(baseArgs());
    ok('T10a a named gap passes a census run but is printed by name',
        gapLoose.code === 0 && /lib\/gap\.js \(parsing\)/.test(gapLoose.stdout), gapLoose.stdout);
    const gapStrict = await gate([...baseArgs(), '--strict']);
    ok('T10b --strict turns a named gap into a finding (exit 1)',
        gapStrict.code === 1 && /gap\(s\)/.test(gapStrict.stdout), gapStrict.stdout);
    const gapTouched = await gate([...baseArgs(), '--files', 'lib/gap.js']);
    ok('T10c a change to a gap module fails SENSITIVE-GAP-TOUCHED without --strict',
        gapTouched.code === 1 && /SENSITIVE-GAP-TOUCHED lib\/gap\.js/.test(gapTouched.stdout), gapTouched.stdout);

    // ----------------------------------------------------------------- T11 ---
    // not-sensitive is a classification with a reason, not a silence.
    writeMap({ 'lib/safe.js': { class: 'not-sensitive' } });
    const noReason = await gate(baseArgs());
    ok('T11a a not-sensitive class with no reason fails NOT-SENSITIVE-NO-REASON',
        noReason.code === 1 && /NOT-SENSITIVE-NO-REASON lib\/safe\.js/.test(noReason.stdout), noReason.stdout);
    writeMap({
        'lib/safe.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' },
        'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] }
    });
    const safeChange = await gate([...baseArgs(), '--files', 'lib/safe.js']);
    ok('T11b a classified non-sensitive change passes and stays out of the sensitive census',
        safeChange.code === 0, safeChange.stdout);
    const safeCensus = await gateJson(baseArgs());
    ok('T11c the census counts only sensitive modules', safeCensus.json && safeCensus.json.census.sensitive === 1
        && safeCensus.json.census.withRows === 1, safeCensus.stdout.slice(0, 200));

    // ----------------------------------------------------------------- T12 ---
    // Deterministic: two runs of the same tree report the same bytes.
    const a = await gate([...baseArgs(), '--json']);
    const b = await gate([...baseArgs(), '--json']);
    ok('T12 two runs of the same inputs are byte-identical (deterministic)', a.stdout === b.stdout && a.code === b.code);

    // ----------------------------------------------------------------- T13 ---
    // Usage and IO: help exits 0, a bad argument and a missing map exit 2.
    const help = await gate(['--help']);
    ok('T13a --help exits 0 and names the change-set input', help.code === 0 && /--files-from/.test(help.stdout));
    const badArg = await gate(['--nope']);
    ok('T13b an unknown argument exits 2 with usage', badArg.code === 2 && /Usage:/.test(badArg.stderr));
    const missingMap = await gate(['--root', FIX_ROOT, '--map', path.join(TMP, 'absent.json'), '--packs', FIX_PACKS]);
    ok('T13c a missing map exits 2 (a gate that cannot read its classification does not pass)',
        missingMap.code === 2 && /cannot read/.test(missingMap.stderr), missingMap.stderr);

    // ----------------------------------------------------------------- T14 ---
    // The change-set normalizer is the one place the file list is interpreted.
    const G = require(GATE);
    const norm = G.normalizeChanged('./lib/a.js, lib/b.js\r\nlib/vendor/x.js\nbin/c.js\nlib/a.js\n');
    ok('T14 normalizeChanged keeps lib modules, drops vendor/bin/duplicates, sorts',
        JSON.stringify(norm) === JSON.stringify(['lib/a.js', 'lib/b.js']), JSON.stringify(norm));
    ok('T14b attacksOf reads top-level attack literals and factory rows, not export/roster names', (() => {
        const inline = G.attacksOf("export default { name: 'pack-name', attacks: [ { name: 'a-one' }, { name: 'b-two' } ] };");
        const factory = G.attacksOf("const attacks = [ row('row-one', 'desc', () => { const roster = [{ name: 'pipeline', path: 'x' }]; }), row('row-two', 'desc', () => {}) ]; export default { name: 'pack-name', attacks };");
        return inline.has('a-one') && inline.has('b-two') && !inline.has('pack-name')
            && factory.has('row-one') && factory.has('row-two')
            && !factory.has('pipeline') && !factory.has('pack-name');
    })());

    // ----------------------------------------------------------------- T15 ---
    // The census reports the mapped/unclassified split; an unclassified module
    // is over the zero baseline, is named in text and JSON, a changed one fails
    // UNCLASSIFIED, and a fully mapped fixture passes.
    writeMap({
        'lib/good.js': { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] },
        'lib/safe.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' },
        'lib/linked.js': { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' }
    }, { fill: false });
    const backlog = await gateJson(baseArgs());
    ok('T15a fixture census reports total/mapped/unclassified with the sorted list',
        backlog.code === 1 && backlog.json && backlog.json.census.libModules === 7
        && backlog.json.census.mapped === 3 && backlog.json.census.unclassified === 4
        && backlog.json.census.unclassifiedBaseline === 0
        && backlog.json.unclassified.includes('lib/unmapped-existing.js')
        && JSON.stringify(backlog.json.unclassified) === JSON.stringify([...backlog.json.unclassified].sort())
        && backlog.json.findings.some((f) => f.rule === 'UNCLASSIFIED-GROWTH'),
        backlog.stdout.slice(0, 300));
    const backlogText = await gate(baseArgs());
    ok('T15b human output names the unclassified count and list',
        backlogText.code === 1 && /unclassified lib modules/.test(backlogText.stdout)
        && new RegExp('4 unclassified; baseline ' + G.UNCLASSIFIED_BASELINE).test(backlogText.stdout)
        && /lib\/unmapped-existing\.js/.test(backlogText.stdout), backlogText.stdout);
    const backlogChanged = await gate([...baseArgs(), '--files', 'lib/unmapped-existing.js']);
    ok('T15c changing an unclassified existing module still fails UNCLASSIFIED',
        backlogChanged.code === 1 && /UNCLASSIFIED lib\/unmapped-existing\.js/.test(backlogChanged.stdout), backlogChanged.stdout);
    const GROWTH_ROOT = path.join(TMP, 'growth-tree');
    write(path.join(GROWTH_ROOT, 'lib', 'known.js'), '// fixture\n');
    for (let i = 0; i < 5; i++) write(path.join(GROWTH_ROOT, 'lib', 'u' + i + '.js'), '// fixture\n');
    const GROWTH_MAP = path.join(TMP, 'growth-map.json');
    write(GROWTH_MAP, JSON.stringify({
        version: 1,
        modules: { 'lib/known.js': { class: 'not-sensitive', why: 'fixture: no authority or caller input' } }
    }, null, 2));
    const growth = await gateJson(['--root', GROWTH_ROOT, '--map', GROWTH_MAP, '--packs', FIX_PACKS]);
    ok('T15d unclassified growth over the baseline fails UNCLASSIFIED-GROWTH',
        growth.code === 1 && growth.json && growth.json.census.unclassified === 5
        && /UNCLASSIFIED-GROWTH/.test(growth.stdout), growth.stdout.slice(0, 300));
    const completeMap = {};
    for (const name of FIXTURE_MODULES) {
        completeMap['lib/' + name + '.js'] = name === 'good'
            ? { class: 'transport', rows: [{ pack: 'fixture-pack', attack: 'fixture-attack' }] }
            : { class: 'not-sensitive', why: 'fixture: presentation glue, no untrusted input' };
    }
    writeMap(completeMap, { fill: false });
    const complete = await gateJson(baseArgs());
    ok('T15e a fully mapped fixture passes with zero unclassified modules',
        complete.code === 0 && complete.json && complete.json.census.libModules === 7
        && complete.json.census.mapped === 7 && complete.json.census.unclassified === 0
        && complete.json.unclassified.length === 0, complete.stdout.slice(0, 300));

    clean();
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
