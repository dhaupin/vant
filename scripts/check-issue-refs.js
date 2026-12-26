#!/usr/bin/env node
/**
 * (round 345, T1067-VANT-K3PFY) ISSUE REFERENCES MUST RESOLVE.
 *
 * A code comment citing `vant#NNN` is a pointer to the decision record behind a
 * change. Fifteen of them (#816-#830) named issues that were never created - a
 * guessed number, which is the "allocate, never guess" law broken in the place
 * nobody reads. Worse, one of them (#815) was free at the time and later taken
 * by an unrelated issue, so the pointer resolved to the WRONG record.
 *
 * Two modes, because the tree has to be gradeable offline:
 *
 *   node scripts/check-issue-refs.js
 *       OFFLINE. Compares every `vant#NNN` in the tree against the committed
 *       baseline (labs/issue-refs.json). A ref the baseline does not hold is a
 *       finding: it was never verified to exist. Also fails a STALE baseline
 *       entry (a number nothing references any more), so the list cannot rot.
 *
 *   node scripts/check-issue-refs.js --update
 *       NETWORK. Reads every issue and PR number from the GitHub API (needs
 *       GITHUB_TOKEN or GH_TOKEN), writes the baseline from what the tree
 *       references, and reports any ref the API does not know.
 *
 * Exit 0 clean, 1 findings. Nothing here reads the brain or writes outside
 * labs/issue-refs.json.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(ROOT, 'labs', 'issue-refs.json');
// Living code and docs across every shipped tree, including the web apps,
// the packs and the CI workflows. The dated history (CHANGELOG.md, AGENTS.md)
// and its generated mirror (web/home/src/generated/changelog.json) stay out
// of scope: an era entry keeps its era wording, and a ref there describes a
// decision as it was recorded, not a live pointer.
const SCAN_DIRS = ['lib', 'bin', 'tests', 'scripts', 'docs', 'web', 'packs', '.github'];
const ROOT_HISTORY = new Set(['CHANGELOG.md', 'AGENTS.md']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);
const SKIP_PATHS = new Set(['web/home/src/generated']);
const REF_RE = /vant#(\d+)/g;

function walk(dir, out = []) {
    let entries;
    try { entries = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }); } catch (e) { return out; }
    for (const ent of entries) {
        const rel = path.join(dir, ent.name);
        const relPosix = rel.split(path.sep).join('/');
        if (ent.isDirectory()) {
            if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.') || SKIP_PATHS.has(relPosix)) continue;
            walk(rel, out);
        } else if (/\.(js|cjs|mjs|ts|tsx|md|json|yml|yaml|ini)$/.test(ent.name)) {
            out.push(rel);
        }
    }
    return out;
}

/** Root-level living docs (not the dated CHANGELOG/AGENTS history). */
function rootDocs() {
    try {
        return fs.readdirSync(ROOT, { withFileTypes: true })
            .filter((ent) => ent.isFile() && /\.md$/.test(ent.name) && !ROOT_HISTORY.has(ent.name))
            .map((ent) => ent.name);
    } catch (e) {
        return [];
    }
}

/** Every `vant#NNN` in the tree, with the files that cite it. */
function collectRefs() {
    const refs = new Map();
    for (const rel of SCAN_DIRS.flatMap((d) => walk(d)).concat(rootDocs())) {
        if (rel === path.join('labs', 'issue-refs.json')) continue;
        let src;
        try { src = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { continue; }
        let m;
        REF_RE.lastIndex = 0;
        while ((m = REF_RE.exec(src)) !== null) {
            const n = Number(m[1]);
            if (!refs.has(n)) refs.set(n, new Set());
            refs.get(n).add(rel);
        }
    }
    return refs;
}

function loadBaseline() {
    try {
        const raw = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
        return Array.isArray(raw.refs) ? raw : { refs: [] };
    } catch (e) {
        return { refs: [] };
    }
}

function apiGet(apiPath, token) {
    return new Promise((resolve, reject) => {
        https.get({
            hostname: 'api.github.com',
            path: apiPath,
            headers: {
                Authorization: 'Bearer ' + token,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'vant-agent'
            },
            timeout: 30000
        }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

async function update() {
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!token) {
        console.error('--update needs GITHUB_TOKEN or GH_TOKEN (the API is the only authority on which numbers exist)');
        process.exitCode = 2;
        return;
    }
    const existing = new Set();
    for (let page = 1; page <= 20; page++) {
        const r = await apiGet(`/repos/dhaupin/vant/issues?state=all&per_page=100&page=${page}&direction=asc`, token);
        if (r.status !== 200) {
            console.error(`the API answered ${r.status} on page ${page}: ${String(r.body).slice(0, 200)}`);
            process.exitCode = 2;
            return;
        }
        const rows = JSON.parse(r.body);
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const row of rows) existing.add(row.number);
    }
    const refs = collectRefs();
    const known = [...refs.keys()].filter((n) => existing.has(n)).sort((a, b) => a - b);
    const dangling = [...refs.keys()].filter((n) => !existing.has(n)).sort((a, b) => a - b);
    fs.writeFileSync(BASELINE, JSON.stringify({
        about: 'Every vant#NNN referenced in the tree, verified to exist. Refresh with `node scripts/check-issue-refs.js --update`.',
        checkedAt: new Date().toISOString().slice(0, 10),
        refs: known
    }, null, 2) + '\n');
    console.log(`issue refs: ${known.length} verified against ${existing.size} issues/PRs, baseline written`);
    if (dangling.length) {
        console.log('DANGLING (no such issue - name the task key instead):');
        for (const n of dangling) console.log(`  vant#${n}  ${[...refs.get(n)].join(', ')}`);
        process.exitCode = 1;
        return;
    }
    console.log('no dangling references');
}

function check() {
    const refs = collectRefs();
    const baseline = loadBaseline();
    const known = new Set(baseline.refs || []);
    const unknown = [...refs.keys()].filter((n) => !known.has(n)).sort((a, b) => a - b);
    const stale = [...known].filter((n) => !refs.has(n)).sort((a, b) => a - b);
    if (unknown.length) {
        console.log('UNVERIFIED issue reference(s) - no baseline entry says this number exists:');
        for (const n of unknown) console.log(`  vant#${n}  ${[...refs.get(n)].join(', ')}`);
        console.log('  fix: name the task key (T####) in the comment, or create the issue and run --update');
    }
    if (stale.length) {
        console.log('STALE baseline entry (nothing references it any more): ' + stale.map((n) => 'vant#' + n).join(', '));
        console.log('  fix: run `node scripts/check-issue-refs.js --update`');
    }
    if (unknown.length || stale.length) {
        process.exitCode = 1;
        return;
    }
    console.log(`ISSUE REFS: PASS (${refs.size} reference(s), all in the baseline, ${known.size} known)`);
}

if (require.main === module) {
    if (process.argv.includes('--update')) update().catch((e) => { console.error(e && e.message || e); process.exitCode = 2; });
    else check();
}

module.exports = { collectRefs, check, update };
