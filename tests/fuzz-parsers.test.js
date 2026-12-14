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
 *   F6  fold.unpackAddress("abc") is `silent`, and it is in KNOWN
 *   F7  every KNOWN entry is still produced by the sweep (no dead baseline)
 *   F8  removing a KNOWN entry makes the finding unreviewed (the ratchet bites)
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

    // F6 - the measured finding on this tree.
    const foldParser = fuzz.makeParsers().find((p) => p.name === 'fold-address');
    const silent = fuzz.classify(foldParser, 'abc');
    ok('F6 fold.unpackAddress("abc") is `silent`', silent.cls === 'silent', 'got ' + silent.cls);
    ok('F6b the finding is recorded in KNOWN',
        !!fuzz.KNOWN['fold-address|silent|' + silent.detail], 'detail ' + silent.detail);
    const negative = fuzz.classify(foldParser, -1);
    ok('F6c a negative packed index does not throw', negative.cls === 'silent' || negative.cls === 'ok',
        'got ' + negative.cls);

    // F7 - a KNOWN entry that the sweep no longer produces is a dead baseline:
    // someone fixed the code and left the excuse behind.
    const produced = new Set(base.findings.map((f) => f.parser + '|' + f.cls + '|' + f.detail));
    const dead = Object.keys(fuzz.KNOWN).filter((k) => !produced.has(k));
    ok('F7 every KNOWN entry is still produced', dead.length === 0, 'dead: ' + dead.join(', '));

    // F8 - the ratchet bites: with the excuse removed, the same finding is open.
    const saved = Object.assign({}, fuzz.KNOWN);
    try {
        for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
        const opened = fuzz.unreviewed(fuzz.sweep({ cases: 40 }));
        ok('F8 removing a KNOWN entry opens the finding', opened.length > 0,
            'still clean: the sweep would hide a real regression');
    } finally {
        for (const k of Object.keys(fuzz.KNOWN)) delete fuzz.KNOWN[k];
        Object.assign(fuzz.KNOWN, saved);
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
