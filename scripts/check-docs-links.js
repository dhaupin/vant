#!/usr/bin/env node
/**
 * Docs link checker (durable counterpart to scripts/_fix_docs_links.js).
 * Validates every markdown link in docs/:
 *   - /vant/<permalink> links must match a real frontmatter permalink
 *   - other absolute links must match a permalink or resolve under docs/
 *   - relative links must resolve on disk
 * Skips code fences, inline code, external URLs, and pure anchors.
 * Exit 1 on any broken link.
 *
 * `--json` (vant#558) answers the one machine shape from scripts/gate-json.js
 * (`docs-links`); without it the human output is byte-identical to before.
 */
const fs = require('fs');
const path = require('path');
const gateJson = require('./gate-json');
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const json = gateJson.wantsJson();

// normalize: leading slash, no trailing slash ('' -> '/')
const norm = (s) => {
    s = '/' + String(s).replace(/^\/+|\/+$/g, '');
    return s === '/' ? '/' : s;
};

const files = [];
(function walk(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = d + '/' + f.name;
        if (f.isDirectory() && f.name !== '_data' && f.name !== '_layouts' && f.name !== '_plugins' && f.name !== 'node_modules') walk(p);
        else if (f.name.endsWith('.md')) files.push(p);
    }
})(DOCS);

const perm = new Set();
for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    const fm = t.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const m = fm && fm[1].match(/^permalink:\s*(.+?)\s*$/m);
    if (m) perm.add(norm(m[1].replace(/^['"]|['"]$/g, '').trim()));
}

let broken = 0;
const found = [];
/** Record one broken link: the historical human line, and the JSON shape. */
function note(code, label, file, line, target) {
    broken++;
    found.push(gateJson.finding(code, path.relative(ROOT, file), line, label + ' -> ' + target));
    if (!json) console.log('BROKEN (' + label + ') in', file.replace(DOCS + '/', ''), '->', target);
}
for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    let inFence = false;
    for (let lineNo = 1; lineNo <= lines.length; lineNo++) {
        const line = lines[lineNo - 1];
        if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        const parts = line.split('`');
        for (let s = 0; s < parts.length; s += 2) { // outside inline code only
            for (const m of parts[s].matchAll(/\]\(([^)]*)\)/g)) {
                const rawDest = m[1].trim();
                if (!rawDest) continue;
                // A markdown title follows the destination after whitespace;
                // the URL is the first token. An angle-bracket destination may
                // contain spaces, so cut it at its closing bracket.
                let u;
                if (rawDest.startsWith('<')) {
                    const close = rawDest.indexOf('>');
                    if (close === -1) {
                        note('malformed-link', 'malformed markdown link', f, lineNo, m[0]);
                        continue;
                    }
                    u = rawDest.slice(1, close);
                } else {
                    u = rawDest.split(/\s+/)[0];
                }
                if (/^(https?:|mailto:)/.test(u)) continue;
                // A query or fragment is not part of the docs permalink.
                u = u.split(/[?#]/)[0];
                if (!u) continue; // pure anchor or query
                if (u.startsWith('/vant/') || u === '/vant') {
                    const key = norm(u.replace(/^\/vant\/?/, ''));
                    if (!perm.has(key)) note('broken-permalink', 'bad /vant/ permalink', f, lineNo, m[1]);
                    continue;
                }
                if (u.startsWith('/')) {
                    const key = norm(u);
                    if (!perm.has(key) && !fs.existsSync(path.join(DOCS, u))) note('broken-absolute', 'abs', f, lineNo, m[1]);
                    continue;
                }
                const p = path.resolve(path.dirname(f), u.replace(/\.md$/, ''));
                if (fs.existsSync(p + '.md') || fs.existsSync(path.join(p, 'index.md')) || fs.existsSync(p)) continue;
                note('broken-relative', 'rel', f, lineNo, m[1]);
            }
            // Catch markdown links written without the closing bracket, e.g. [Text(/vant/page)
            for (const m of parts[s].matchAll(/\[[^\]\n]*\(\/vant\/[^)\s]*\)/g)) {
                note('malformed-link', 'malformed markdown link', f, lineNo, m[0]);
            }
        }
    }
}

if (json) {
    const answer = gateJson.report('docs-links', files.length, found);
    gateJson.emit(answer);
    process.exit(gateJson.exitCode(answer));
}
console.log(broken === 0
    ? 'DOCS LINKS: PASS (' + files.length + ' files)'
    : 'DOCS LINKS: FAIL (' + broken + ' broken)');
process.exit(broken === 0 ? 0 : 1);
