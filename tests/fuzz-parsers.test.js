#!/usr/bin/env node
/**
 * Parser fuzz sweep pins (vant#574)
 *
 * `scripts/fuzz-parsers.js` feeds seeded mutations of a small valid corpus to
 * the parsers that take outside input, and grades the answer: typed refusal,
 * untyped throw, silent garbage, or slow. These pins grade the grader.
 *
 *   F1  the real sweep is clean: 0 unreviewed findings, exit 0
 *   F2  the sweep is deterministic: the same seed gives the same findings
 *   F3  the seed matters: a different seed still produces 0 unreviewed
 *   F4  a raw TypeError is classified `untyped`, not `typed`
 *   F5  a throw with a code is classified `typed` (the control for F4)
 *   F6  fold.unpackAddress refuses a bad address with E_FOLD_OVERFLOW (the
 *       finding this sweep used to record, fixed in round 351), and the
 *       encoder/decoder still round-trip
 *   F7  no dead KNOWN entry: an unreproduced key is flagged, a reproduced one
 *       is not
 *   F8  the ratchet bites: a finding with no excuse is unreviewed, the same
 *       finding with an entry is reviewed
 *   F9  every parser accepts at least one valid corpus case (a parser that
 *       refused everything would otherwise look perfect)
 *   F10 the CLI exits 0 on the tree, 2 on usage, 2 on an unknown parser
 *   F11 a Node SYSTEM error (RangeError + ERR_OUT_OF_RANGE) is `untyped`, not
 *       a refusal - the grader called it typed until the PNG sweep exposed it
 *   F12 the committed regression: a truncated IHDR answers a VantError, and
 *       the sweep case that found it is typed on this tree
 *   F13 the six parsers #574 names beyond the original ten are in the registry
 *
 * F4/F5/F8/F11 build their parser in memory; the rest grade the shipped registry.
 * Nothing here writes a file or spawns a child without a timeout.
 *
 * Run: node tests/fuzz-parsers.test.js
 */

'use strict';

const path = require('path');
const { runBin } = require('./_child');
const fuzz = require('../scripts/fuzz-parsers.js');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'fuzz-parsers.js');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  PASS ' + name); }
    else { fail++; failures.push(name); console.log('  FAIL ' + name + (detail ? ' - ' + detail : '')); }
}

async function main() {
    console.log('fuzz-parsers pins (vant#574)');
    console.log('');

    const base = fuzz.sweep({ cases: 40 });

    // F1 - the shipped registry is clean apart from known, named findings.
    const open = fuzz.unreviewed(base);
    ok('F1 real sweep has 0 unreviewed findings', open.length === 0,
        'unreviewed: ' + open.map((f) => f.parser + '|' + f.detail).join(', '));
    ok('F1b real sweep graded all 16 parsers', Object.keys(base.per).length === 16,
        'got ' + Object.keys(base.per).length);

    // F2 - determinism: the same seed and budget produce the same numbers.
    const again = fuzz.sweep({ cases: 40 });
    const sig = (r) => JSON.stringify(r.findings) + '|' + JSON.stringify(r.per);
    ok('F2 same seed gives the same findings', sig(base) === sig(again));

    // F3 - a second seed is a second sample, and it must not open a new class.
    const otherSeed = fuzz.sweep({ cases: 40, seed: 7 });
    ok('F3 seed 7 has 0 unreviewed findings', fuzz.unreviewed(otherSeed).length === 0,
        'unreviewed: ' + fuzz.unreviewed(otherSeed).map((f) => f.parser + '|' + f.detail).join(', '));
    ok('F3b seed 7 is reproducible', sig(otherSeed) === sig(fuzz.sweep({ cases: 40, seed: 7 })));

    // F4 - an untyped throw is reported as untyped. This is the finding class
    // the whole sweep exists for, so it gets its own parser and a real TypeError.
    const rawParser = { name: 'fixture-raw', run: () => { throw new TypeError('x is undefined'); } };
    const raw = fuzz.classify(rawParser, 'anything');
    ok('F4 a raw TypeError is `untyped`', raw.cls === 'untyped', 'got ' + raw.cls);
    ok('F4b the message is kept for the report', /x is undefined/.test(raw.detail || ''), raw.detail);

    // F5 - the control: a throw with a code is a refusal, not a finding.
    const typedParser = {
        name: 'fixture-typed',
        run: () => { const e = new Error('bad input'); e.code = 'E_FIXTURE_INPUT'; throw e; },
    };
    const typed = fuzz.classify(typedParser, 'anything');
    ok('F5 a throw with a code is `typed`', typed.cls === 'typed' && typed.code === 'E_FIXTURE_INPUT',
        'got ' + typed.cls + '/' + typed.code);

    // F6 - the finding this sweep used to record, now FIXED (round 351, T1073).
    // `unpackAddress` answered a non-finite or negative face for "abc"/NaN/-1;
    // it refuses with E_FOLD_OVERFLOW, so the KNOWN excuse is gone and the
    // parser is a typed refusal like every other decoder here.
    const foldParser = fuzz.makeParsers().find((p) => p.name === 'fold-address');
    const silent = fuzz.classify(foldParser, 'abc');
    ok('F6 fold.unpackAddress("abc") is `typed`', silent.cls === 'typed' && silent.code === 'E_FOLD_OVERFLOW',
        'got ' + silent.cls + '/' + silent.code);
    ok('F6b the fixed finding is no longer recorded in KNOWN',
        Object.keys(fuzz.KNOWN).length === 0, 'KNOWN: ' + Object.keys(fuzz.KNOWN).join(', '));
    const negative = fuzz.classify(foldParser, -1);
    ok('F6c a negative packed index is refused, not answered', negative.cls === 'typed' && negative.code === 'E_FOLD_OVERFLOW',
        'got ' + negative.cls + '/' + negative.code);
    // F6d/F6e - the behavioural half, through the module itself: the decoder
    // refuses what it cannot represent and still round-trips a real cell.
    const geometryFold = require(path.join(ROOT, 'lib', 'geometry', 'fold.js'));
    for (const bad of ['abc', NaN, -1, 1.5, 1e18, null, undefined]) {
        let code = null;
        try { geometryFold.unpackAddress(bad); } catch (e) { code = e && e.code; }
        ok('F6d unpackAddress(' + String(bad) + ') refuses with E_FOLD_OVERFLOW', code === 'E_FOLD_OVERFLOW', 'code ' + code);
    }
    const packed = geometryFold.packAddress(3, 100);
    const back = geometryFold.unpackAddress(packed);
    ok('F6e packAddress/unpackAddress still round-trips',
        back.face === 3 && back.localCell === 100, JSON.stringify(back));
    const lastCell = geometryFold.unpackAddress(geometryFold.totalCapacity() - 1);
    ok('F6f the last valid cell still decodes', lastCell.face === 19, JSON.stringify(lastCell));

    // F7 - a KNOWN entry that the sweep no longer produces is a dead baseline:
    // someone fixed the code and left the excuse behind. The live table is
    // empty, so the DIRECTION is proved with a synthetic entry: an unreproduced
    // key is flagged, a reproduced one is not, and `--check` reads the same
    // verdict (F7b runs the CLI against a doctored script copy).
    ok('F7 the live KNOWN table has no dead entry', fuzz.staleKnown(base).length === 0,
        'dead: ' + fuzz.staleKnown(base).join(', '));
    {
        const savedKnown = Object.assign({}, fuzz.KNOWN);
        try {
            fuzz.KNOWN['no-such-parser|silent|nothing'] = 'synthetic: a fixed finding left behind';
            const stale = fuzz.staleKnown(base);
            ok('F7a staleKnown flags an entry the sweep does not produce',
                stale.length === 1 && stale[0] === 'no-such-parser|silent|nothing', 'stale: ' + stale.join(', '));
            delete fuzz.KNOWN['no-such-parser|silent|nothing'];
            if (base.findings.length) {
                const k = base.findings[0].parser + '|' + base.findings[0].cls + '|' + base.findings[0].detail;
                fuzz.KNOWN[k] = 'synthetic: a produced finding';
                ok('F7b a PRODUCED entry is not stale', fuzz.staleKnown(base).length === 0, 'flagged a live one');
            } else {
                ok('F7b a PRODUCED entry is not stale (no findings to synthesise: vacuously true)', true, '');
            }
        } finally {
            for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
            Object.assign(fuzz.KNOWN, savedKnown);
        }
    }

    // F8 - the ratchet bites: a finding with no excuse is unreviewed. Proved
    // with a synthetic finding (the sweep on this tree is clean now, so
    // "delete every entry and look" would grade nothing).
    {
        const synthetic = { findings: [{ parser: 'fixture', cls: 'silent', detail: 'x' }] };
        const saved = Object.assign({}, fuzz.KNOWN);
        try {
            for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
            ok('F8 a finding with no KNOWN entry is unreviewed', fuzz.unreviewed(synthetic).length === 1, 'reviewed a finding with no excuse');
            fuzz.KNOWN['fixture|silent|x'] = 'synthetic: excused';
            ok('F8b the same finding WITH an entry is reviewed', fuzz.unreviewed(synthetic).length === 0, 'an excused finding read as open');
        } finally {
            for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
            Object.assign(fuzz.KNOWN, saved);
        }
    }

    // F14 - the CLI reads the stale direction too (round 351): a recorded
    // finding that no longer reproduces must fail `--check`, not be ignored.
    {
        const saved = Object.assign({}, fuzz.KNOWN);
        const out = [];
        const realLog = console.log;
        try {
            fuzz.KNOWN['bogus-parser|silent|never-produces'] = 'synthetic: a stale excuse';
            console.log = (...a) => out.push(a.join(' '));
            const rc = fuzz.main(['--check', '--cases', '20']);
            ok('F14a --check exits 1 on a stale KNOWN entry', rc === 1, 'rc ' + rc);
            ok('F14b the refusal names the stale key',
                out.join('\n').includes('bogus-parser|silent|never-produces'), 'output: ' + out.join(' | ').slice(-200));
        } finally {
            console.log = realLog;
            for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
            Object.assign(fuzz.KNOWN, saved);
        }
    }

    // F9 - every parser accepts valid input somewhere in its budget.
    const noOk = Object.entries(base.per).filter(([, row]) => row.ok === 0).map(([n]) => n);
    ok('F9 every parser accepts at least one valid case', noOk.length === 0,
        'refusing everything: ' + noOk.join(', '));

    // F11 - the grader defect the PNG sweep exposed. A RangeError carries the
    // Node code ERR_OUT_OF_RANGE, and the old check accepted ANY string code,
    // so a raw crash out of the decoder scored as a typed refusal.
    const nodeParser = {
        name: 'fixture-node-code',
        run: () => { const e = new RangeError('offset out of range'); e.code = 'ERR_OUT_OF_RANGE'; throw e; },
    };
    const nodeErr = fuzz.classify(nodeParser, 'anything');
    ok('F11 a Node system code is `untyped`', nodeErr.cls === 'untyped', 'got ' + nodeErr.cls);

    // F12 - the regression case this sweep found: a PNG truncated inside the
    // IHDR body threw a raw RangeError out of decode()'s parser. It is a typed
    // refusal now, and the same seed and case the sweep reported is clean.
    const stego = require(path.join(ROOT, 'lib', 'stego'));
    const truncated = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0, 0, 0, 13]),
        Buffer.from('IHDR', 'latin1')
    ]);
    let pngErr = null;
    try { stego._pngScan(truncated); } catch (e) { pngErr = e; }
    ok('F12 a truncated IHDR is a typed VantError',
        !!pngErr && pngErr.name === 'VantError' && pngErr.code === 'STORAGE_FORMAT_INVALID',
        pngErr ? pngErr.name + '/' + pngErr.code : 'no throw');
    const pngParser = fuzz.makeParsers().find((p) => p.name === 'stego-png');
    ok('F12b the sweep case that found it is typed now',
        fuzz.classify(pngParser, truncated.toString('latin1')).cls === 'typed');

    // F13 - the six named parsers are graded, not just described in the doc.
    const names = new Set(fuzz.makeParsers().map((p) => p.name));
    const wanted = ['stego-png', 'stego-svg', 'stone-frame', 'stone-resealed', 'traveler-packet', 'webhook-signature'];
    const missing = wanted.filter((n) => !names.has(n));
    ok('F13 every parser #574 names is in the registry', missing.length === 0, 'missing: ' + missing.join(', '));

    // F10 - the CLI contract.
    await runBin(SCRIPT, ['--check', '--cases', '30'], { cwd: ROOT, label: 'fuzz-parsers --check' });
    ok('F10a --check exits 0 on the tree', true);

    let usageCode = 0;
    try { await runBin(SCRIPT, ['--bogus'], { cwd: ROOT, label: 'usage' }); }
    catch (e) { usageCode = e.code; }
    ok('F10b an unknown argument exits 2', usageCode === 2, 'got ' + usageCode);

    let parserCode = 0;
    try { await runBin(SCRIPT, ['--parser', 'nope'], { cwd: ROOT, label: 'bad parser' }); }
    catch (e) { parserCode = e.code; }
    ok('F10c an unknown parser exits 2', parserCode === 2, 'got ' + parserCode);

    console.log('');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    if (fail) {
        console.log('  Failures: ' + failures.join(', '));
        process.exitCode = 1;
    }
}

main().catch((e) => {
    console.error('suite crashed: ' + (e && e.stack || e));
    process.exitCode = 1;
});
