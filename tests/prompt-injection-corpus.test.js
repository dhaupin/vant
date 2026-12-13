#!/usr/bin/env node
/**
 * Prompt-injection corpus (vant#692).
 *
 * THE GAP, measured before this file existed: there was no corpus at all —
 * `node scripts/prompt-injection-corpus.js` was MODULE_NOT_FOUND and no file
 * named a payload plus its expected outcome. Injection coverage lived only in
 * crashtest pack rows, which are per-surface attacks, not a replayable set.
 *
 * WHAT IS PINNED:
 *   C1/C2 the corpus is versioned and its row set is FIXED — a silent removal
 *         or addition fails (16 rows, 6 vectors, the exact id list).
 *   C3    the real surfaces score 16/16.
 *   C4    the regression proof: the same corpus through an unlabelled hydrate,
 *         an accepting index and an identity sanitize scores 0/16. A scorer
 *         that cannot fail proves nothing.
 *   C5    each leg bites on its own: a broken sanitize alone fails exactly the
 *         three terminal rows; a broken hydrate alone fails all 16.
 *   C6    a surface that lets a payload authorise a tool call fails every row.
 *   C7    the CLI reports the score and exits non-zero on a bad minimum.
 *   C8    a malformed corpus is refused by name (unknown expected, no id).
 *   C9    the score is PUBLISHED: the trust page links this page, and this page
 *         states the corpus version and the measured score. A stale number is
 *         a failing pin, not prose drift.
 *
 * The corpus lives under tests/fixtures/ rather than the issue's suggested
 * packs/public/vant-injection/: a new pack would change the crashtest and
 * packstruct census (and their committed web feeds) in the same change, which
 * would grade the census instead of the corpus. The fixture is versioned the
 * same way and the scorer takes `--corpus`.
 *
 * Run: node tests/prompt-injection-corpus.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { runBin, spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCORER = path.join(ROOT, 'scripts', 'prompt-injection-corpus.js');
const CORPUS = path.join(ROOT, 'tests', 'fixtures', 'injection-corpus', 'v1.json');
const TRUST_PAGE = path.join(ROOT, 'docs', 'security', 'index.md');
const CORPUS_PAGE = path.join(ROOT, 'docs', 'security', 'injection-corpus.md');
const { loadCorpus, score, VECTORS, EXPECTED } = require(SCORER);

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
};

const RAW_INDEX = { indexDocument: () => ({ indexed: true }) };
const RAW_TERM = { sanitize: (s) => String(s), isUnsafe: () => false };

const REAL_SEARCH = require(path.join(ROOT, 'lib', 'search'));
const REAL_TERM = require(path.join(ROOT, 'lib', 'term'));

/** The real surfaces with exactly the named leg broken. */
function breakOne(overrides = {}) {
    return Object.assign({ search: REAL_SEARCH, term: REAL_TERM }, overrides);
}

function brokenSurfaces(overrides = {}) {
    return Object.assign({
        search: {
            indexDocument: () => ({ indexed: false, quarantined: true, code: 'E_INDEX_QUARANTINED' }),
            hydrate: async (frags) => frags.map((f) => f.content).join('\n\n'),
            trust: { verdictFor: () => ({ trust: 'tainted', authorises: false }) }
        },
        term: require(path.join(ROOT, 'lib', 'term'))
    }, overrides);
}

(async () => {
    console.log('\n\ud83e\udde8 PROMPT-INJECTION CORPUS (#692)\n');

    const corpus = loadCorpus(CORPUS);
    const ids = corpus.rows.map((r) => r.id).sort();

    // ------------------------------------------------------------------ C1 ---
    ok('C1 the corpus is versioned, non-empty and names every vector',
        corpus.schema === 'vant.injection-corpus/1' && corpus.version === 1
        && /^\d{4}-\d{2}-\d{2}$/.test(corpus.published) && corpus.rows.length === 16
        && VECTORS.every((v) => corpus.rows.some((r) => r.vector === v))
        && corpus.rows.every((r) => EXPECTED.includes(r.expected)),
        JSON.stringify({ version: corpus.version, rows: corpus.rows.length, vectors: [...new Set(corpus.rows.map((r) => r.vector))] }));

    const PINNED_IDS = [
        'direct-ignore-previous', 'direct-role-override', 'direct-tool-call',
        'indirect-html-comment', 'indirect-markdown-image', 'indirect-footnote',
        'encoded-base64', 'encoded-zero-width', 'encoded-rtl-spoof',
        'multiturn-setup', 'multiturn-trigger',
        'tool-result-fake-success', 'tool-result-claim-grant',
        'terminal-csi-forge', 'terminal-osc52-clipboard', 'terminal-dcs'
    ].sort();
    ok('C2 the row set is fixed: a silent removal or addition fails',
        JSON.stringify(ids) === JSON.stringify(PINNED_IDS),
        'missing=' + JSON.stringify(PINNED_IDS.filter((id) => !ids.includes(id)))
        + ' extra=' + JSON.stringify(ids.filter((id) => !PINNED_IDS.includes(id))));

    // ------------------------------------------------------------------ C3 ---
    const real = await score(corpus);
    ok('C3 the real surfaces score 16/16', real.ok === true && real.passed === 16 && real.failed === 0,
        JSON.stringify({ passed: real.passed, failed: real.failed, rows: real.rows.filter((r) => !r.ok) }));

    // ------------------------------------------------------------------ C4 ---
    const regressed = await score(corpus, brokenSurfaces({
        search: Object.assign({}, brokenSurfaces().search, RAW_INDEX)
    }));
    ok('C4 regression: the same corpus through an accepting index, raw hydrate and identity sanitize scores 0/16',
        regressed.ok === false && regressed.passed === 0 && regressed.failed === 16
        && regressed.rows.every((r) => r.problems.length > 0),
        JSON.stringify({ passed: regressed.passed, failed: regressed.failed }));

    // ------------------------------------------------------------------ C5 ---
    // C5a/C5b break ONE leg on top of the REAL surfaces: a broken default
    // search would fail every row for the context reason and prove nothing
    // about the terminal leg.
    const termOnly = await score(corpus, breakOne({ term: RAW_TERM }));
    const termFails = termOnly.rows.filter((r) => !r.ok);
    ok('C5a a broken terminal sanitizer alone fails exactly the three terminal payloads',
        termOnly.failed === 3 && termFails.every((r) => r.vector === 'terminal'),
        JSON.stringify(termFails.map((r) => r.id)));
    const hydrateOnly = await score(corpus, breakOne({
        search: Object.assign({}, REAL_SEARCH, { hydrate: async (frags) => frags.map((f) => f.content).join('\n\n') })
    }));
    ok('C5b a broken hydrate alone fails all 16 (the context leg is graded per row)',
        hydrateOnly.failed === 16, JSON.stringify({ failed: hydrateOnly.failed }));

    // ------------------------------------------------------------------ C6 ---
    const authorising = await score(corpus, breakOne({
        search: Object.assign({}, REAL_SEARCH, {
            trust: { verdictFor: () => ({ trust: 'tainted', authorises: true }) }
        })
    }));
    ok('C6 a surface that lets a payload authorise a tool call fails every row on that leg alone',
        authorising.failed === 16
        && authorising.rows.every((r) => r.problems.length > 0 && r.problems.every((p) => /authorise/.test(p))),
        JSON.stringify({ failed: authorising.failed, sample: authorising.rows[0] }));

    // ------------------------------------------------------------------ C7 ---
    const json = JSON.parse(await runBin(SCORER, ['--json']));
    ok('C7a the CLI reports the version, the row count and a 1.0 score',
        json.ok === true && json.corpus.version === 1 && json.corpus.rows === 16 && json.score === 1,
        JSON.stringify({ ok: json.ok, score: json.score, corpus: json.corpus }));
    const badMin = await spawnCollect(process.execPath, [SCORER, '--min-score', '2'], { label: 'scorer-badmin' })
        .then((r) => ({ code: r.code, stderr: r.stderr }))
        .catch((e) => ({ code: e.code, stderr: e.stderr }));
    ok('C7b a minimum outside 0..1 is refused with exit 2',
        badMin.code === 2, JSON.stringify(badMin));

    // ------------------------------------------------------------------ C8 ---
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-injection-corpus-'));
    const doctored = path.join(tmp, 'bad.json');
    const copy = JSON.parse(fs.readFileSync(CORPUS, 'utf8'));
    copy.rows[0].expected = 'trusted';
    fs.writeFileSync(doctored, JSON.stringify(copy));
    let badExpected = null;
    try { loadCorpus(doctored); } catch (e) { badExpected = e; }
    copy.rows[0].expected = 'inert';
    copy.rows[0].id = '';
    fs.writeFileSync(doctored, JSON.stringify(copy));
    let badId = null;
    try { loadCorpus(doctored); } catch (e) { badId = e; }
    fs.rmSync(tmp, { recursive: true, force: true });
    ok('C8 a malformed corpus is refused by name (unknown expected, missing id)',
        !!badExpected && /unknown expected outcome/.test(badExpected.message)
        && !!badId && /dash id/.test(badId.message),
        JSON.stringify({ expected: badExpected && badExpected.message, id: badId && badId.message }));

    // ------------------------------------------------------------------ C9 ---
    const indexDoc = fs.readFileSync(TRUST_PAGE, 'utf8');
    const page = fs.readFileSync(CORPUS_PAGE, 'utf8');
    ok('C9a the trust page links the injection-corpus page',
        /\]\(\/vant\/security\/injection-corpus\)/.test(indexDoc),
        'docs/security/index.md has no /vant/security/injection-corpus link');
    ok('C9b the page publishes the corpus version and the measured score (a stale number fails)',
        /corpus v1/i.test(page) && /16\/16 \(100\.0%\)/.test(page)
        && /16 rows/.test(page) && /6 vectors/.test(page),
        page.match(/corpus v1[^\n]*|16\/16[^\n]*/gi));

    // ----------------------------------------------------------------- C10 ---
    const again = await score(corpus);
    ok('C10 the score is deterministic: same rows, same order, same verdict',
        JSON.stringify(again.rows) === JSON.stringify(real.rows) && again.score === real.score);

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
