'use strict';
// Hermetic: every stack pin runs in a sandbox child whose cwd is a throwaway
// models/ tree (lib/brain anchors models/ at the cwd it is required from), so
// the repo's own stack is never read or written.

/**
 * Round 41 — two things round 39 handed over.
 *
 *   1. `bin/search.js --help` advertised `BM25+Vector RRF`, while hybrid() is
 *      keyword-only (no embedding call, `_rrf()` never invoked). The CLI is the
 *      only place a user reads that claim.
 *   2. `stackSearch()` still used `_pushStackBrain`. pushBrain is a NO-OP for
 *      a name ALREADY on the stack — and every stack brain already is — so the
 *      active brain never changed: each "per-brain" pass searched, and
 *      MISLABELED, the first brain's corpus. (The same hollow-stack shape
 *      round 39 fixed for getStackSearchStats, in its fifth copy.)
 *
 * Pins: R41-1 help honesty (discriminating), R41-2 per-brain results
 * (discriminating: pre-fix "banana" answers nothing because only the first
 * brain's corpus is searched), R41-3 per-brain cap, R41-4 single-brain control
 * (stackSearch agrees with queryBrain), R41-5 round 39's hybrid honesty keys
 * survive.
 *
 * Run: node tests/audit-round41-searchstack.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function makeStackRoot(brains) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r41-search-'));
    for (const brain of brains) {
        fs.mkdirSync(path.join(root, 'models', 'private', brain.name), { recursive: true });
        for (const [file, content] of Object.entries(brain.docs)) {
            fs.writeFileSync(path.join(root, 'models', 'private', brain.name, file), content);
        }
    }
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
        stack: brains.map((b) => b.name),
        currentBrain: brains[0].name,
        currentBrainType: 'private'
    }));
    return root;
}

function runRoot(root, body) {
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 90000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
}

function lastJson(out) {
    const lines = String(out || '').split('\n').filter((l) => l.startsWith('{'));
    try { return JSON.parse(lines[lines.length - 1]); } catch (e) { return null; }
}

const TWO = [
    {
        name: 'alpha',
        docs: {
            'orchard.md': 'apple orchard notes kept by alpha',
            'cider.md': 'apple cider pressing schedule'
        }
    },
    {
        name: 'beta',
        docs: {
            'plantation.md': 'banana plantation notes kept by beta',
            'ripening.md': 'banana ripening chart'
        }
    }
];

// ---------------------------------------------------------------- R41-1 ---
// The help text may not claim a fusion the code does not perform.
{
    const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'search.js'), '--help'], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 60000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    const out = String(r.stdout || '');
    const claimsFusion = /RRF|Vector fusion is live|BM25\+Vector/i.test(out);
    const saysKeyword = /BM25/i.test(out) && /keyword/i.test(out);
    check('R41-1 search --help claims no fusion the code does not perform',
        r.status === 0 && !claimsFusion && saysKeyword,
        JSON.stringify({ status: r.status, claimsFusion, saysKeyword, help: out.slice(0, 400) }));
}

// ---------------------------------------------------------------- R41-2 ---
// Each brain's own documents come back, labeled with that brain.
{
    const root = makeStackRoot(TWO);
    const r = runRoot(root, `
        const search = require(${JSON.stringify(path.join(REPO, 'lib', 'search.js'))});
        const brain = require(${JSON.stringify(path.join(REPO, 'lib', 'brain.js'))});
        (async () => {
            const apple = await search.stackSearch('apple');
            const banana = await search.stackSearch('banana');
            const capped = await search.stackSearch('notes', { limit: 1 });
            console.log(JSON.stringify({
                stack: brain.getStack(),
                apple: apple.map((h) => ({ id: h.id, brain: h.brain, title: h.title })),
                banana: banana.map((h) => ({ id: h.id, brain: h.brain, title: h.title })),
                capped: capped.map((h) => ({ brain: h.brain }))
            }));
        })().catch((e) => { console.log(JSON.stringify({ error: e.message, code: e.code })); });
    `);
    const out = lastJson(r.stdout);
    const apple = (out && out.apple) || [];
    const banana = (out && out.banana) || [];

    check('R41-2a "apple" hits come from alpha',
        apple.length > 0 && apple.every((h) => h.brain === 'alpha'),
        JSON.stringify({ out, stderr: String(r.stderr || '').slice(-300) }));
    check('R41-2b "banana" hits come from beta (not the first brain\'s corpus)',
        banana.length > 0 && banana.every((h) => h.brain === 'beta')
            && banana.every((h) => /\|beta$/.test(String(h.id))),
        JSON.stringify({ apple, banana }));
    check('R41-2c a hit carries the document it belongs to',
        apple.some((h) => h.title === 'orchard') && banana.some((h) => h.title === 'plantation'),
        JSON.stringify({ apple, banana }));

    // ------------------------------------------------------------ R41-3 ---
    // The per-brain cap still holds when the merged stack corpus is scanned.
    const capped = (out && out.capped) || [];
    const perBrain = capped.reduce((acc, h) => {
        acc[h.brain] = (acc[h.brain] || 0) + 1;
        return acc;
    }, {});
    check('R41-3 { limit: 1 } caps each brain at one hit',
        capped.length === 2 && perBrain.alpha === 1 && perBrain.beta === 1,
        JSON.stringify({ capped, perBrain }));

    fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- R41-4 ---
// CONTROL: a single brain's stack answer agrees with queryBrain (ids + order).
{
    const root = makeStackRoot([TWO[0]]);
    const r = runRoot(root, `
        const search = require(${JSON.stringify(path.join(REPO, 'lib', 'search.js'))});
        (async () => {
            const perBrain = await search.queryBrain('apple');
            const stack = await search.stackSearch('apple');
            const hybrid = await search.hybrid('apple');
            console.log(JSON.stringify({
                perBrain: (perBrain.results || []).map((h) => h.title || h.id),
                stack: stack.map((h) => h.title || h.id),
                mode: hybrid.mode,
                fusion: hybrid.fusion
            }));
        })().catch((e) => { console.log(JSON.stringify({ error: e.message, code: e.code })); });
    `);
    const out = lastJson(r.stdout);
    check('R41-4 single-brain stackSearch keeps queryBrain\'s hits and order',
        out && out.stack.length > 0 && JSON.stringify(out.stack) === JSON.stringify(out.perBrain),
        JSON.stringify({ out, stderr: String(r.stderr || '').slice(-300) }));
    check('R41-5 round 39\'s hybrid honesty keys survive',
        out && out.mode === 'bm25' && out.fusion === 'none',
        JSON.stringify(out));

    fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
    console.log(`\n${failures} failure(s)`);
    process.exit(1);
}
console.log('\nAll round-41 search pins passed');
