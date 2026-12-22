#!/usr/bin/env node
/**
 * Parser fuzz sweep (vant#574)
 *
 * The parsers that face hostile input are fed seeded mutations of a small valid
 * corpus, and each run is graded on one question: when the input is bad, does
 * the parser answer with a TYPED refusal, or does it do something worse?
 *
 * The outcomes that matter, in the order they matter:
 *
 *   untyped   a throw with no `code` (a raw TypeError is not a refusal)
 *   silent    no throw, but a value the parser should never return (NaN face,
 *             a negative cell) - the caller cannot tell success from garbage
 *   slow      a single case over the per-case bound
 *   typed     a throw with a string `code` - the contract, counted, not flagged
 *
 * A failure prints the seed, the parser and the input hash, so a run is
 * reproducible without the input text: `--seed N --parser P --case I`.
 *
 * Known findings live in KNOWN with a reason. `--check` fails on a finding that
 * is not in that list, so the sweep can run in CI on day one without hiding a
 * new one, and so a recorded finding is visible rather than forgotten.
 *
 * This is a fixed budget, not continuous fuzzing. See docs/security/fuzzing.md.
 *
 * Usage:
 *   node scripts/fuzz-parsers.js                 # 200 cases/parser, seed 0x5eed1e55
 *   node scripts/fuzz-parsers.js --check         # same budget, KNOWN-only findings
 *   node scripts/fuzz-parsers.js --parser barcode --cases 50 --seed 7 --json
 *   node scripts/fuzz-parsers.js --list
 *
 * Exit: 0 clean (or only known findings under --check), 1 new finding, 2 usage.
 */

'use strict';

const { sha256 } = require('../lib/hash');

const DEFAULT_SEED = 0x5eed1e55;
const DEFAULT_CASES = 200;
const SLOW_MS = 50;
const MAX_INPUT = 4096;

// ── the corpus ────────────────────────────────────────────────────────────────
// One entry per hostile-input parser that takes a value from outside the trust
// boundary. `sane(result)` answers "is this a value a caller can act on?" for
// the parsers that return data instead of a decision; a parser with no sane()
// is only graded on how it throws.

function makeParsers() {
    const format = require('../lib/format');
    const regexSafety = require('../lib/regex-safety');
    const projection = require('../lib/geometry/projection');
    const fold = require('../lib/geometry/fold');
    const canonical = require('../lib/state/canonical');
    const nodeSupport = require('../lib/node-support');
    const stego = require('../lib/stego');
    const carriers = require('../lib/carriers');
    const traveler = require('../lib/traveler');
    const webhooks = require('../lib/webhooks');
    const hash = require('../lib/hash');

    // (vant#574, second sweep) the parsers the issue names that this registry
    // did not reach: the image, the SVG stone, the stone envelope, the traveler
    // packet on the wire, the webhook signature and the config file.
    const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPgEpH7DwABpAE8k4sOtwAAAABJRU5ErkJggg==', 'base64');
    const latin1 = (buf) => buf.toString('latin1');
    // A packet the tree itself mints: the stone grammar requires a real content
    // address, so a hand-written stub corpus would be refused at every door and
    // F9 ("a parser accepts at least one valid case") could never hold.
    const stoneBody = JSON.stringify(traveler.mint({ from: 'fuzz-station', slots: { title: 'seed' }, now: 1765000000000 }));
    const stoneCtext = Buffer.from(stoneBody, 'utf8').toString('base64');
    const stoneFrame = 'VSTN:1:' + hash.sha256('stone|' + stoneCtext, 'utf8') + ':' + stoneCtext;
    const svgStone = '<svg xmlns:brn="http://steganography.dev/brn" xmlns="http://www.w3.org/2000/svg"><metadata><brn:secret>QlJOOg==</brn:secret></metadata></svg>';
    const packetJson = JSON.stringify({ tr: 'tr/1', id: 'seed', seq: 1, steps: [] });
    const asJson = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; } };

    const notNaN = (r) => {
        if (r === null || typeof r !== 'object') return true;
        return Object.values(r).every((v) => typeof v !== 'number' || Number.isFinite(v));
    };

    return [
        {
            name: 'yaml-parse',
            about: 'format.parse(text, {format:"yaml"}) - brain files, config, skills',
            run: (s) => format.parse(s, { format: 'yaml' }),
            corpus: ['a: 1\n', 'name: vant\nlist:\n  - one\n  - two\n', '---\nx: [1, 2]\n'],
        },
        {
            name: 'json-parse',
            about: 'format.parse(text, {format:"json"}) - state, manifests',
            run: (s) => format.parse(s, { format: 'json' }),
            corpus: ['{"a":1}', '{"nested":{"b":[1,2,3]}}', '[]'],
            // format.parse answers {data, error, chain}; error is null on success
            // and a string or object on a parse/validation failure.
            sane: (r) => !!r && typeof r === 'object' && 'data' in r &&
                (r.error === null || typeof r.error === 'string' || typeof r.error === 'object'),
        },
        {
            name: 'detect',
            about: 'format.detect(text) - the format guess before any parse',
            run: (s) => format.detect(s),
            corpus: ['a: 1\n', '{"a":1}', '---\ntitle: x\n---\nbody\n'],
        },
        {
            name: 'regex-pattern',
            about: 'regex-safety.compilePattern(source) - webhook filters, rule patterns',
            run: (s) => regexSafety.compilePattern(s, 'g'),
            corpus: ['^a.*b$', '(foo|bar)+', 'a{1,3}'],
        },
        {
            name: 'filter-expr',
            about: 'regex-safety.validateFilterExpression(expr) - inbound event filters',
            run: (s) => regexSafety.validateFilterExpression(s),
            corpus: ["glob(repository.full_name, 'org/*')", "icontains(action, 'opened')"],
        },
        {
            name: 'glob',
            about: 'regex-safety.globToRegExp(glob) - path and event globs',
            run: (s) => regexSafety.globToRegExp(s),
            corpus: ['src/*.js', '**/*.md', 'a?b'],
        },
        {
            name: 'barcode',
            about: 'geometry/projection.parseBarcode(code) - a code from a printed label',
            run: (s) => projection.parseBarcode(s),
            corpus: ['1-31814-04200-8', '1-00001-00001-0'],
            sane: (r) => notNaN(r) && r.facility >= 0 && r.sequence >= 0,
        },
        {
            name: 'canonical',
            about: 'state/canonical.decode(buf) - a signed payload from a peer',
            run: (s) => canonical.decode(Buffer.from(s, 'utf8')),
            corpus: [
                canonical.encode({ a: 1 }).toString('latin1'),
                canonical.encode([1, 'two', null]).toString('latin1'),
                canonical.encode('x').toString('latin1'),
            ],
            // the wire value is bytes; the mutation works on the latin1 view
            prepare: (s) => Buffer.from(s, 'latin1'),
        },
        {
            name: 'semver',
            about: 'node-support.parse(version) - ENGINE field, engines.node, a peer claim',
            run: (s) => nodeSupport.parse(s),
            corpus: ['24.22.1', 'v22.0.0-rc.1', '20.19.0'],
        },
        {
            name: 'fold-address',
            about: 'geometry/fold.unpackAddress(packed) - a cell index read from a packet',
            run: (s) => fold.unpackAddress(s),
            corpus: [0, 1, 1000],
            sane: notNaN,
        },
        {
            name: 'stego-png',
            about: 'stego._pngScan(buf) - the PNG decode() reads, from a stranger',
            run: (s) => stego._pngScan(Buffer.from(s, 'latin1')),
            corpus: [latin1(png), latin1(png.subarray(0, 16)), latin1(png.subarray(0, 30)),
                latin1(Buffer.concat([PNG_SIG, Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])]))],
            sane: (r) => !!r && Number.isFinite(r.width) && Number.isFinite(r.height),
        },
        {
            name: 'stego-svg',
            about: 'stego.decodeSvg(text) - an SVG stone document',
            run: (s) => stego.decodeSvg(s, 'fuzz-password'),
            corpus: [svgStone, '<svg></svg>', '<svg xmlns:brn="urn:vant"></svg>'],
        },
        {
            name: 'stone-frame',
            about: "carriers.decode('stone') - the boot stone envelope, verbatim",
            run: (s) => carriers.decode('stone', s),
            corpus: [stoneFrame, 'VSTN:1::', stoneFrame.replace('VSTN:1:', 'VSTN:2:')],
        },
        {
            // The seal is not a secret: an attacker recomputes it over any body.
            // Without this parser the lane only ever refuses at the seal, and the
            // packet grammar behind it is never reached.
            name: 'stone-resealed',
            about: "carriers.decode('stone') with a CORRECT seal over a hostile body",
            run: (s) => {
                const ctext = Buffer.from(s, 'utf8').toString('base64');
                return carriers.decode('stone', 'VSTN:1:' + hash.sha256('stone|' + ctext, 'utf8') + ':' + ctext);
            },
            corpus: [stoneBody, JSON.stringify({ tr: 'tr/1', id: 123 }), 'null', '[]'],
            // the first entry is legal on purpose: a lane that refused
            // everything would score perfectly typed and prove nothing
        },
        {
            name: 'traveler-packet',
            about: 'traveler verify + schemaRize - a packet decoded from the wire',
            run: (o) => {
                const verdict = traveler.verify(o);
                if (verdict.ok === true) return verdict;
                traveler.schemaRize(o);
                return verdict;
            },
            corpus: [packetJson, JSON.stringify({ tr: 'tr/2', av: 2, id: 'seed', seq: 1 }), '{}'],
            prepare: asJson,
            sane: (r) => !!r && (r.ok === true || typeof r.code === 'string'),
        },
        {
            name: 'webhook-signature',
            about: 'webhooks.verifySignature - a sender-controlled signature header',
            run: (s) => webhooks.verifySignature(s, 'a'.repeat(64), 'seed-secret'),
            corpus: ['{"a":1}', '', 'x'],
        },
    ];
}

// A finding that is measured on the tree today and is NOT in this change's
// power to fix (lib/ is not this script's file set). Recorded, not hidden.
//
// Empty since round 351 (T1073): the one entry here was `fold-address`, and
// `unpackAddress` now refuses a non-integer or out-of-range address with
// E_FOLD_OVERFLOW. An entry that no longer reproduces is a dead excuse, so
// `staleKnown()` fails `--check` rather than letting the table rot.
const KNOWN = {};

// ── seeded mutation ───────────────────────────────────────────────────────────

function makeRng(seed) {
    let s = seed >>> 0 || 1;
    return function next() {
        s ^= s << 13; s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5; s >>>= 0;
        return s / 4294967296;
    };
}

const PRINTABLE = 'abcdefghij0123456789{}[]()<>,.:;"\'`\\/|*?+-= \t\n\u0000\u00e9\u2028\ufeff';
const WRAPPERS = ['(', ')', '[', ']', '{', '}', '"', "'", '`', '<', '>', ':'];
const MUTATORS = [
    function flip(s, rng) {
        if (!s.length) return 'x';
        const i = Math.floor(rng() * s.length);
        return s.slice(0, i) + PRINTABLE[Math.floor(rng() * PRINTABLE.length)] + s.slice(i + 1);
    },
    function truncate(s, rng) {
        return s.slice(0, Math.floor(rng() * s.length));
    },
    function insert(s, rng) {
        const i = Math.floor(rng() * (s.length + 1));
        return s.slice(0, i) + PRINTABLE[Math.floor(rng() * PRINTABLE.length)] + s.slice(i);
    },
    function remove(s, rng) {
        if (!s.length) return s;
        const i = Math.floor(rng() * s.length);
        return s.slice(0, i) + s.slice(i + 1);
    },
    function wrap(s, rng) {
        const w = WRAPPERS[Math.floor(rng() * WRAPPERS.length)];
        return rng() < 0.5 ? w + s + w : '/' + s + '/g';
    },
    function deepen(s, rng) {
        const n = 1 + Math.floor(rng() * 40);
        return '['.repeat(n) + s + ']'.repeat(n);
    },
    function repeat(s, rng) {
        const n = 1 + Math.floor(rng() * 8);
        return s.repeat(n).slice(0, MAX_INPUT);
    },
    function duplicate(s, rng) {
        if (!s.length) return s;
        const i = Math.floor(rng() * s.length);
        return (s.slice(0, i) + s.slice(i) + s.slice(i)).slice(0, MAX_INPUT);
    },
];

/**
 * Build one case deterministically from (parser, index, seed).
 * Returns { input, hash } so a failure is reproducible and reportable.
 */
function makeCase(parser, index, seed) {
    const rng = makeRng((seed ^ (index * 2654435761)) >>> 0);
    const base = parser.corpus[index % parser.corpus.length];
    let s = typeof base === 'string' ? base : String(base);
    // Every 5th case is the valid corpus entry itself. Without it a parser that
    // refused EVERYTHING would score as perfectly typed, and the sweep would
    // not notice that it also refuses good input.
    if (index % 5 === 0) {
        const input0 = typeof parser.prepare === 'function' ? parser.prepare(s) : (typeof base === 'number' ? base : s);
        return { input: input0, hash: sha256(String(s)).slice(0, 16) };
    }
    const rounds = 1 + Math.floor(rng() * 3);
    for (let n = 0; n < rounds; n++) {
        const m = MUTATORS[Math.floor(rng() * MUTATORS.length)];
        s = m(s, rng);
    }
    s = s.slice(0, MAX_INPUT);
    let input;
    if (typeof parser.prepare === 'function') input = parser.prepare(s);
    else if (typeof base === 'number' && /^-?\d+$/.test(s)) input = Number(s);
    else input = s;
    return { input, hash: sha256(String(s)).slice(0, 16) };
}

// ── grading ───────────────────────────────────────────────────────────────────

function classify(parser, input) {
    const started = process.hrtime.bigint();
    let result;
    let threw = null;
    try {
        result = parser.run(input);
    } catch (e) {
        threw = e;
    }
    const ms = Number(process.hrtime.bigint() - started) / 1e6;

    if (threw) {
        // (vant#574) A Node SYSTEM code is not a product refusal: RangeError
        // carries ERR_OUT_OF_RANGE and a truncated PNG threw it out of the
        // decoder, but this check called that `typed` and the sweep stayed
        // green over a raw crash. The contract is a code this tree chose.
        const typed = threw && typeof threw.code === 'string' && threw.code.length > 0 && !/^ERR_/.test(threw.code);
        if (!typed) {
            const msg = String((threw && threw.message) || threw).split('\n')[0].slice(0, 80);
            return { cls: 'untyped', detail: msg || 'non-Error throw', ms };
        }
        return { cls: 'typed', code: threw.code, ms };
    }
    if (ms > SLOW_MS) return { cls: 'slow', detail: 'over ' + SLOW_MS + 'ms', ms };
    if (typeof parser.sane === 'function') {
        let ok = false;
        try { ok = !!parser.sane(result); } catch (_) { ok = false; }
        if (!ok) {
            const detail = result === null || typeof result !== 'object'
                ? 'bad-' + typeof result
                : 'non-finite-' + Object.keys(result).find((k) => !Number.isFinite(result[k])) || 'shape';
            return { cls: 'silent', detail, ms };
        }
    }
    return { cls: 'ok', ms };
}

/**
 * Run the sweep. Pure given (seed, cases): the same arguments produce the same
 * findings and the same input hashes.
 */
function sweep(opts = {}) {
    const seed = opts.seed === undefined ? DEFAULT_SEED : opts.seed;
    const cases = opts.cases === undefined ? DEFAULT_CASES : opts.cases;
    const only = opts.parser || null;
    const parsers = makeParsers().filter((p) => !only || p.name === only);
    if (only && parsers.length === 0) {
        const e = new Error('unknown parser: ' + only);
        e.code = 'E_FUZZ_PARSER_UNKNOWN';
        throw e;
    }
    const findings = new Map();
    const per = {};
    let typed = 0;
    let ok = 0;

    // A warm-up pass per parser keeps JIT time out of the per-case bound, so a
    // `slow` finding means the input was slow, not that the process was cold.
    for (const parser of parsers) {
        for (const base of parser.corpus) {
            const probe = typeof base === 'number' ? base : String(base);
            try { parser.run(typeof parser.prepare === 'function' ? parser.prepare(probe) : probe); } catch (_) { /* warm-up only */ }
        }
    }

    for (const parser of parsers) {
        const row = { cases: 0, ok: 0, typed: 0, untyped: 0, silent: 0, slow: 0 };
        for (let i = 0; i < cases; i++) {
            const c = makeCase(parser, i, seed);
            const v = classify(parser, c.input);
            row.cases++;
            if (v.cls === 'typed') { row.typed++; typed++; continue; }
            if (v.cls === 'ok') { row.ok++; ok++; continue; }
            row[v.cls]++;
            const key = parser.name + '|' + v.cls + '|' + v.detail;
            const seen = findings.get(key) || { parser: parser.name, cls: v.cls, detail: v.detail, count: 0, hash: c.hash, seed, caseIndex: i };
            seen.count++;
            findings.set(key, seen);
        }
        per[parser.name] = row;
    }
    return { seed, cases, per, typed, ok, findings: [...findings.values()].sort((a, b) => a.parser.localeCompare(b.parser) || a.detail.localeCompare(b.detail)) };
}

/**
 * KNOWN entries the sweep no longer produces (round 351).
 *
 * The other direction of the ratchet: a recorded finding that was FIXED and
 * left in the table is an excuse that hides the next finding with the same
 * shape, so a stale entry fails `--check` instead of being silently ignored.
 */
function staleKnown(result) {
    const produced = new Set(((result && result.findings) || []).map((f) => f.parser + '|' + f.cls + '|' + f.detail));
    return Object.keys(KNOWN).filter((k) => !produced.has(k));
}

/** Findings not recorded in KNOWN. */
function unreviewed(result) {
    return result.findings.filter((f) => !KNOWN[f.parser + '|' + f.cls + '|' + f.detail]);
}

function print(result) {
    console.log('parser fuzz sweep - seed ' + result.seed + ', ' + result.cases + ' cases/parser');
    console.log('');
    for (const [name, row] of Object.entries(result.per)) {
        console.log('  ' + name.padEnd(15) + ' cases ' + String(row.cases).padStart(4) +
            '  ok ' + String(row.ok).padStart(4) +
            '  typed ' + String(row.typed).padStart(4) +
            '  untyped ' + row.untyped + '  silent ' + row.silent + '  slow ' + row.slow);
    }
    console.log('');
    if (result.findings.length === 0) {
        console.log('  0 finding(s): every bad input was answered with a typed refusal');
        return;
    }
    for (const f of result.findings) {
        const known = KNOWN[f.parser + '|' + f.cls + '|' + f.detail];
        console.log('  ' + (known ? 'KNOWN ' : 'FINDING ') + f.parser + ' ' + f.cls + ': ' + f.detail +
            ' (' + f.count + 'x, seed ' + f.seed + ', case ' + f.caseIndex + ', input ' + f.hash + ')');
        if (known) console.log('          ' + known);
    }
    const open = unreviewed(result);
    console.log('');
    console.log('  ' + result.findings.length + ' distinct finding(s), ' + open.length + ' unreviewed');
}

function main(argv) {
    const args = { json: false, check: false, list: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') args.json = true;
        else if (a === '--check') { args.check = true; }
        else if (a === '--list') args.list = true;
        else if (a === '--parser') args.parser = argv[++i];
        else if (a === '--cases') args.cases = Number(argv[++i]);
        else if (a === '--seed') args.seed = Number(argv[++i]) >>> 0;
        else {
            console.error('Unknown argument: ' + a);
            console.error('Run: node scripts/fuzz-parsers.js [--check] [--json] [--list] [--parser N] [--cases N] [--seed N]');
            return 2;
        }
    }
    if (args.list) {
        for (const p of makeParsers()) console.log(p.name.padEnd(15) + ' ' + p.about);
        return 0;
    }
    if (args.cases !== undefined && (!Number.isInteger(args.cases) || args.cases < 1 || args.cases > 5000)) {
        console.error('--cases must be an integer in [1, 5000]');
        return 2;
    }

    let result;
    try {
        result = sweep({ seed: args.seed, cases: args.cases, parser: args.parser });
    } catch (e) {
        console.error('fuzz-parsers: ' + (e.code || 'E_FUZZ') + ': ' + e.message);
        return 2;
    }

    if (args.json) {
        console.log(JSON.stringify({
            ...result,
            unreviewed: unreviewed(result).map((f) => f.parser + '|' + f.cls + '|' + f.detail),
            staleKnown: staleKnown(result)
        }, null, 2));
    } else {
        print(result);
        const stale = staleKnown(result);
        if (stale.length) {
            console.log('  STALE KNOWN entr(y/ies) - the finding no longer reproduces, so the excuse must go:');
            for (const k of stale) console.log('    ' + k);
        }
    }
    const open = unreviewed(result);
    const stale = staleKnown(result);
    return open.length > 0 || stale.length > 0 ? 1 : 0;
}

module.exports = { makeParsers, makeRng, makeCase, classify, sweep, unreviewed, staleKnown, main, KNOWN, DEFAULT_SEED, DEFAULT_CASES, SLOW_MS };

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
