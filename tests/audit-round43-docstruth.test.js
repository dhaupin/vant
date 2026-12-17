'use strict';
// Pure text/document pins: no brain tree is touched and nothing is spawned.

/**
 * Round 43 — the docs still sold a fusion the code does not run.
 *
 * Rounds 39/41 made `hybrid()` honest: it performs KEYWORD BM25 only (0 embed
 * calls), `_rrf()` is never invoked, and the answer carries `mode: 'bm25'` /
 * `fusion: 'none'`; `bin/search.js --help` was corrected to "keyword BM25
 * (vector fusion not wired)". The docs kept claiming "hybrid (BM25 + vector,
 * fused)", "BM25+vector+RRF search", "result.fused is the BM25-ranked..." with
 * the fusion implied live, and "# Default: hybrid" — the only place a reader
 * learns what the default actually does.
 *
 * Pins: R43-1 no page claims a live fusion (discriminating, 16 HEAD hits -> 0),
 * R43-2 the real
 * semantic path is still documented (control against deleting a capability),
 * R43-3 the `vant hybrid` SYNC page still describes sync, not search (the
 * same word, a different feature), R43-4 docs agree with the code's own reported labels, R43-5 the
 * surrounding factual content survives (no fix-by-deletion).
 *
 * Run: node tests/audit-round43-docstruth.test.js
 */

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const DOCS = path.join(REPO, 'docs');

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith('.md')) out.push(full);
    }
    return out;
}

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// Pages edited by this round (the search docs), plus the sync page that must
// stay out of it — "hybrid" names two unrelated features in this tree.
const SEARCH_PAGES = [
    'docs/memory/search.md',
    'docs/memory/rag.md',
    'docs/runtime/mcp.md',
    'docs/reference/cli.md',
    'docs/advanced/search-architecture.md',
    'docs/advanced/rerank.md',
    'docs/getting-started/vibe-coders.md',
    'docs/essential/onboard.md',
    'docs/operations/storage.md'
];
const SYNC_PAGE = 'docs/integrations/hybrid.md';

// Claims that the vector/RRF half of "hybrid" is live.
const FUSION_CLAIMS = [
    { re: /BM25\s*\+\s*Vector/i, what: 'BM25 + Vector' },
    { re: /\bRRF\b/, what: 'RRF' },
    { re: /vector,\s*fused/i, what: 'vector, fused' },
    { re: /BM25\s*\+\s*vector\s+fusion/i, what: 'BM25 + vector fusion' },
    { re: /Default:\s*hybrid/i, what: 'Default: hybrid' },
    // A `fused` comment with no disclaimer reads as "two rankings were merged".
    { re: /result\.fused is the BM25-ranked result list\s*$/m, what: 'unqualified fused comment' }
];

// ---- R43-1: no page claims a live fusion --------------------------------
{
    const offenders = [];
    for (const rel of SEARCH_PAGES) {
        const text = read(rel);
        text.split('\n').forEach((line, i) => {
            for (const { re, what } of FUSION_CLAIMS) {
                if (re.test(line)) offenders.push(`${rel}:${i + 1} [${what}] ${line.trim()}`);
            }
        });
    }
    check('R43-1 search docs claim no live BM25+vector/RRF fusion (discriminating)',
        offenders.length === 0, `\n    ${offenders.join('\n    ')}`);
}

// The whole docs tree, not just the edited pages: a stale claim elsewhere is
// the same lie. `vant hybrid` (sync) and the whitepaper's CLI transcript are
// the only exclusions, and neither may mention BM25.
{
    const offenders = [];
    for (const full of walk(DOCS)) {
        const rel = path.relative(REPO, full);
        if (rel === SYNC_PAGE || rel.startsWith('docs/whitepaper/')) continue;
        const text = fs.readFileSync(full, 'utf8');
        text.split('\n').forEach((line, i) => {
            if (/BM25\s*\+\s*Vector/i.test(line) || /\bRRF\b/.test(line)) {
                offenders.push(`${rel}:${i + 1} ${line.trim()}`);
            }
        });
    }
    check('R43-1b no other doc page still advertises BM25+Vector or RRF',
        offenders.length === 0, `\n    ${offenders.join('\n    ')}`);
}

// ---- R43-2: the real semantic path is still documented (control) --------
{
    const search = read('docs/memory/search.md');
    check('R43-2 semantic search is still documented (capability not deleted)',
        /vant_search_semantic/.test(search) && /search\.semantic\(/.test(search),
        'search.md no longer names the semantic tool/function');
    check('R43-2b RAG mode is still documented',
        /--mode rag/.test(search),
        'search.md no longer documents --mode rag');
    // `--mode rag` calls queryBrain (LTC text match + rehydrate), NOT
    // search.semantic - the CLI help itself said "Semantic LTC". Docs must not
    // resell the embeddings under another name.
    check('R43-2d RAG mode is not described as embedding search',
        /--mode rag[^\n]*LTC text match/.test(search) &&
        /--mode rag[^\n]*LTC text match/.test(read('docs/reference/cli.md')) &&
        !/--mode rag[^\n]*[Ss]emantic LTC/.test(search + read('docs/reference/cli.md')),
        'a page still calls --mode rag semantic');
    check('R43-2c the honest labels are documented',
        /mode: 'bm25'/.test(search) && /fusion: 'none'/.test(search),
        'search.md does not report the mode/fusion labels the code returns');
}

// ---- R43-3: the `vant hybrid` SYNC page still describes sync (control) ---
{
    // Later docs passes may improve this page, but this control still grades
    // the whole sync contract: split rule, API, CLI flags, failure behavior and
    // links. It must not pass if key semantics are deleted.
    const now = read(SYNC_PAGE);
    const required = [
        ['provider-level split', /This is a provider-level split, not a per-file split/],
        ['sync module import', /const hybrid = require\('\.\/lib\/sync'\)/],
        ['setPrivacy example', /hybrid\.setPrivacy\('github', 'private'\)/],
        ['public push API', /await hybrid\.pushPublic\(\)/],
        ['private push API', /await hybrid\.pushPrivate\(\)/],
        ['push-all API', /await hybrid\.pushAll\(\)/],
        ['summary shape', /publicRepos: \['gitlab'\], privateRepos: \['github'\]/],
        ['provider matching rule', /matched against a configured provider's `getType\(\)` name/],
        ['CLI public flag', /vant hybrid --public/],
        ['CLI private flag', /vant hybrid --private/],
        ['CLI classify flag', /vant hybrid --set github private/],
        ['CLI failure contract', /fail with a config error when no provider is classified/],
        ['sync link', /\[Sync\]\(\/vant\/operations\/sync\)/],
        ['API section', /^## API$/m],
        ['CLI section', /^## CLI$/m],
        ['use-cases table', /\| `gitea` \| private \|/]
    ];
    const missing = required.filter(([, re]) => !re.test(now)).map(([label]) => label);
    check('R43-3 the public/private Hybrid Sync page keeps its sync contract',
        missing.length === 0, `${SYNC_PAGE} lost: ${missing.join(', ')}`);
    check('R43-3b the sync page still describes sync, not search',
        /Hybrid Sync/.test(now) && !/BM25|\bRRF\b|vant_search_hybrid/.test(now),
        'the sync page drifted into search claims');

    // Two pages linked to that sync page with a SEARCH label (`- Hybrid
    // search`), so a reader looking for search modes landed on public/private
    // push docs. The label is what this round fixes; the target is right.
    const onboard = read('docs/essential/onboard.md');
    const storage = read('docs/operations/storage.md');
    check('R43-3c pages linking the sync page label it as sync',
        /\[Hybrid Sync\]\(\/vant\/integrations\/hybrid\)/.test(onboard) &&
        !/\[Hybrid Search\]\(\/vant\/integrations\/hybrid\)/.test(onboard),
        'onboard.md still labels the sync page as a search page');
    check('R43-3d storage.md no longer calls the search page "Hybrid search"',
        /keyword and semantic search/.test(storage),
        'storage.md still labels search as simply hybrid');
}

// ---- R43-4: docs agree with the code's own labels ----------------------
{
    const lib = fs.readFileSync(path.join(REPO, 'lib', 'search.js'), 'utf8');
    const cli = fs.readFileSync(path.join(REPO, 'bin', 'search.js'), 'utf8');
    const cliDoc = read('docs/reference/cli.md');
    const searchDoc = read('docs/memory/search.md');

    check('R43-4 the code reports keyword-BM25 labels (mode/fusion)',
        /mode: 'bm25'/.test(lib) && /fusion: 'none'/.test(lib),
        'lib/search.js no longer carries the honest labels');
    // (round 72, vant#712) The fusion is WIRED now: `search.hybrid` asks the
    // resolved lane for a ranking and fuses it. This pin used to assert the
    // opposite - a pin can assert a defect, and this one did. It now asserts
    // the wiring AND that the default path still reports the honest labels.
    check('R43-4b the fusion is wired for a lane, and the default stays keyword-only',
        /\(vant#712\) WIRED/.test(lib) &&
            /_rrf\(\[bm25List, vectorList\]\)/.test(lib) &&
            /fusionLabel = 'rrf'/.test(lib),
        'the source no longer wires the lane ranking into hybrid');
    // Both surfaces must name keyword BM25 as the default. The CLI half allows
    // any wording after "keyword ... BM25" (round 44 appended "same engine as
    // --hybrid"), but a help that called the default hybrid still fails here.
    check('R43-4c CLI help and the CLI reference agree on the default',
        /Default: keyword[^\n]*BM25/.test(cli) && /# Default: keyword \(BM25\)/.test(cliDoc),
        'bin/search.js help and docs/reference/cli.md disagree');
    // Same rewrite as R43-4b: the docs must say WHEN fusion runs, and that a
    // lane which cannot answer degrades with a label instead of pretending.
    check('R43-4d the docs state when the fusion runs, in the same words as the code',
        /reciprocal rank/.test(cliDoc + searchDoc) &&
            /fusion: 'rrf'/.test(cliDoc + searchDoc) &&
            /vector\.mode/.test(cliDoc + searchDoc),
        'no page names the reciprocal-rank fusion or its mode key');
}

// ---- R43-5: the factual content survives (no fix-by-deletion) -----------
{
    const search = read('docs/memory/search.md');
    check('R43-5 search.md keeps its RAG/rehydration, embeddings and citations sections',
        /## RAG mode and rehydration/.test(search) &&
        /REHYDRATE_MAX_SIZE/.test(search) &&
        /## Citations/.test(search) &&
        /@xenova\/transformers/.test(search),
        'a factual section was deleted while fixing the claims');

    const rag = read('docs/memory/rag.md');
    check('R43-5b rag.md keeps its worked steps',
        /## Step 1: Query Brain/.test(rag) && /## Step 4: Put It Together/.test(rag),
        'rag.md lost a step');

    const mcp = read('docs/runtime/mcp.md');
    check('R43-5c mcp.md still documents the hybrid tool call',
        /vant_search_hybrid/.test(mcp) && /## Search Brain/.test(mcp),
        'the MCP search section was removed instead of corrected');
}

console.log(failures === 0 ? '\nAll round-43 doc pins passed.' : `\n${failures} pin(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
