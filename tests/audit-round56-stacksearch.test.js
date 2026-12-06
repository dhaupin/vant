'use strict';
// Hermetic: every pin runs in a child whose cwd is a throwaway models/ tree
// (lib/brain anchors models/ at the cwd it is required from), so the repo's
// own stack is never read.

/**
 * Round 56 — the stack door answers a verdict.
 *
 * `stackSearch()` returned a bare array, so a caller could not tell an
 * unindexed/empty stack from a genuine zero-hit search. Rounds 51/54 gave
 * queryBrain/hybrid/hyde/semantic `corpus`/`reason:'no_corpus'`/`code`, and
 * this door was the last one where "nothing found" and "nothing to search"
 * looked identical.
 *
 * The ARRAY stays the return value (every consumer maps/lengths it), and the
 * verdict rides on it as a NON-ENUMERABLE frozen `verdict` — invisible to
 * JSON.stringify and deep-equal, so no existing caller changes.
 *
 * Pins: S1 empty stack -> no_corpus; S2 populated stack -> hits with corpus and
 * no reason; S3 populated but zero hits -> no reason (control); S4 the array
 * contract (isArray/map/length, verdict not serialized).
 *
 * Run: node tests/audit-round56-stacksearch.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '\u2713' : '\u2717'} ${name}${ok ? '' : `: ${detail}`}`);
}

function makeStackRoot(brains) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r56-stack-'));
    for (const brain of brains) {
        fs.mkdirSync(path.join(root, 'models', 'private', brain.name), { recursive: true });
        for (const [file, content] of Object.entries(brain.docs || {})) {
            fs.writeFileSync(path.join(root, 'models', 'private', brain.name, file), content);
        }
    }
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
        stack: brains.map((b) => b.name),
        currentBrain: brains.length ? brains[0].name : 'vant',
        currentBrainType: 'private'
    }));
    return root;
}

function runRoot(root, body) {
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 90000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '', VANT_GATE_QUIET: '1' })
    });
}

function lastJson(out) {
    const lines = String(out || '').split('\n').filter((l) => l.trim().startsWith('{'));
    try { return JSON.parse(lines[lines.length - 1]); } catch (e) { return null; }
}

function probe(root, query, options) {
    const q = JSON.stringify(query);
    const o = JSON.stringify(options || {});
    const r = runRoot(root, `
        const search = require(${JSON.stringify(path.join(REPO, 'lib', 'search.js'))});
        (async () => {
            const hits = await search.stackSearch(${q}, ${o});
            console.log(JSON.stringify({
                isArray: Array.isArray(hits),
                length: hits.length,
                mapped: typeof hits.map === 'function' ? hits.map((h) => h && h.brain) : null,
                keys: Object.keys(hits),
                serialized: JSON.stringify(hits),
                verdict: hits.verdict || null
            }));
        })().catch((e) => { console.log(JSON.stringify({ error: e.message, code: e.code })); });
    `);
    return lastJson(r.stdout);
}

// ---------------------------------------------------------------- S1 ---
// No brain carries a document: the answer is no_corpus, not a silent empty.
{
    const root = makeStackRoot([{ name: 'empty', docs: {} }]);
    const out = probe(root, 'apple');
    check('S1 an empty stack answers no_corpus with a code',
        out && out.verdict && out.verdict.reason === 'no_corpus' &&
        out.verdict.code === 'E_SEARCH_NO_CORPUS' && out.verdict.corpus === 0 &&
        out.verdict.total === 0,
        JSON.stringify(out));
    check('S1b the empty answer is still an array',
        out && out.isArray === true && out.length === 0,
        JSON.stringify(out));
}

// ---------------------------------------------------------------- S2 ---
// A real hit: corpus is reported, and there is no no_corpus reason.
{
    const root = makeStackRoot([
        { name: 'alpha', docs: { 'orchard.md': 'apple orchard notes kept by alpha' } },
        { name: 'beta', docs: { 'plantation.md': 'banana plantation notes kept by beta' } }
    ]);
    const out = probe(root, 'apple');
    check('S2 a populated stack reports its corpus and no reason',
        out && out.verdict && out.verdict.corpus > 0 &&
        out.verdict.total > 0 && out.verdict.reason === undefined &&
        out.verdict.code === undefined,
        JSON.stringify(out));
    check('S2b the hit is labeled with its own brain',
        out && Array.isArray(out.mapped) && out.mapped.length > 0 &&
        out.mapped.every((b) => b === 'alpha'),
        JSON.stringify(out));
}

// ---------------------------------------------------------------- S3 ---
// Control: a populated stack with a genuine zero-hit answer carries NO reason,
// so the verdict never makes "searched, found nothing" look like "no corpus".
{
    const root = makeStackRoot([
        { name: 'alpha', docs: { 'orchard.md': 'apple orchard notes kept by alpha' } }
    ]);
    const out = probe(root, 'zzzz-not-present-anywhere');
    check('S3 a zero-hit search over a real corpus is not no_corpus (control)',
        out && out.verdict && out.verdict.corpus > 0 &&
        out.verdict.total === 0 && out.verdict.reason === undefined,
        JSON.stringify(out));
}

// ---------------------------------------------------------------- S4 ---
// The array contract is untouched: the verdict is not enumerable, so JSON and
// every existing consumer (isArray/map/length) see exactly the old answer.
{
    const root = makeStackRoot([
        { name: 'alpha', docs: { 'orchard.md': 'apple orchard notes kept by alpha' } }
    ]);
    const out = probe(root, 'apple', { limit: 1 });
    check('S4 the array contract survives and the verdict is not serialized',
        out && out.isArray === true &&
        Array.isArray(out.keys) && out.keys.every((k) => /^\d+$/.test(k)) &&
        typeof out.serialized === 'string' && out.serialized.indexOf('verdict') === -1 &&
        out.verdict && out.verdict.truncated === false,
        JSON.stringify(out));
}

console.log(failures ? `\n=== round 56 stacksearch: ${failures} FAILED ===` : '\n=== round 56 stacksearch: all pins passed ===');
process.exit(failures ? 1 : 0);
