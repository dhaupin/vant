#!/usr/bin/env node
/**
 * Data-flow map census (vant#688, lane surface)
 *
 * THE GAP: every outbound request in this tree is one of a few primitives
 * (`network.fetch`, `network.fetchJson`, a bare `fetch`, `http.request`), and
 * nothing enumerated them. "What leaves this machine?" needed a code read.
 * `docs/security/data-flow.md` is the map, and this suite is its census: a call
 * site the page does not list, or a page row with no call site behind it, is a
 * red pin.
 *
 * THE SCANNER. Counting `fetch(` in raw text answers the wrong question: this
 * tree mentions `fetch()` in comments (`lib/sandbox.js`, `lib/mcp.js`), in a
 * help template (`bin/relay.js`), and defines its own (`lib/network.js`,
 * `lib/connectors/entropy.js`). So the scan runs on source with comments,
 * strings, template literals and regex literals blanked out, and the
 * declaration lines dropped. `stripSource` is the lexer that does it, and F1-F6
 * grade the lexer itself: a mention inside a comment, a string, a template, a
 * regex or a declaration is NOT a call site, and a real call IS one.
 *
 * Measured on this tree (2026-12-12): 27 call sites, 18 files.
 *
 * Run: node tests/data-flow-map.test.js
 *      node tests/data-flow-map.test.js --list   (print the measured sites)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MAP = path.join(ROOT, 'docs', 'security', 'data-flow.md');
const TRUST_PAGE = path.join(ROOT, 'docs', 'security', 'index.md');

const PRIMITIVES = ['network.fetch', 'network.fetchJson', 'fetch', 'http.request'];
const DATA_CLASSES = ['brain', 'prompt', 'metadata', 'secret', 'vector', 'payload', 'none'];
const SKIP_DIRS = new Set(['node_modules', 'rust-srv', '.git']);

// ---------------------------------------------------------------------------
// The lexer: blank comments, strings, template literals and regex literals,
// keep newlines so line numbers stay true.
// ---------------------------------------------------------------------------

const REGEX_PREV = new Set(['', '(', ',', '=', ':', ';', '[', '!', '&', '|', '?', '{', '}', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'new']);

function stripSource(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    const stack = [];           // { kind: 'tmpl' } | { kind: 'expr', depth }
    let prevChar = '';
    let prevWord = '';
    const emit = (s) => { out += s; };
    const code = (c) => {
        out += c;
        if (!/\s/.test(c)) { prevChar = c; prevWord = /[A-Za-z_$]/.test(c) ? prevWord + c : ''; }
    };
    while (i < n) {
        const c = src[i];
        const d = src[i + 1];
        const top = stack.length ? stack[stack.length - 1] : null;

        if (top && top.kind === 'tmpl') {
            if (c === '\\') { i += 2; continue; }
            if (c === '`') { stack.pop(); i++; emit(' '); prevChar = '`'; prevWord = ''; continue; }
            if (c === '$' && d === '{') { stack.push({ kind: 'expr', depth: 0 }); i += 2; emit(' {'); prevChar = '{'; prevWord = ''; continue; }
            if (c === '\n') out += '\n';
            i++;
            continue;
        }
        // line comment
        if (c === '/' && d === '/') {
            while (i < n && src[i] !== '\n') i++;
            continue;
        }
        // block comment
        if (c === '/' && d === '*') {
            i += 2;
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
            emit(' ');
            continue;
        }
        // quoted string
        if (c === '"' || c === "'") {
            i++;
            while (i < n && src[i] !== c) {
                if (src[i] === '\\') i++;
                if (src[i] === '\n') break;
                i++;
            }
            i++;
            emit(' ');
            prevChar = 's';
            prevWord = '';
            continue;
        }
        // template literal
        if (c === '`') { stack.push({ kind: 'tmpl' }); i++; emit(' '); prevChar = 's'; prevWord = ''; continue; }
        // regex literal vs division
        if (c === '/') {
            const word = prevWord;
            const startsRegex = REGEX_PREV.has(prevChar) || REGEX_WORDS.has(word);
            if (startsRegex) {
                let j = i + 1;
                let inClass = false;
                let closed = false;
                while (j < n) {
                    const x = src[j];
                    if (x === '\n') break;
                    if (x === '\\') { j += 2; continue; }
                    if (x === '[') inClass = true;
                    else if (x === ']') inClass = false;
                    else if (x === '/' && !inClass) { closed = true; j++; break; }
                    j++;
                }
                if (closed) {
                    i = j;
                    emit(' ');
                    prevChar = 's';
                    prevWord = '';
                    continue;
                }
            }
            code('/');
            i++;
            continue;
        }
        if (c === '{') {
            if (top && top.kind === 'expr') top.depth += 1;
            code(c); i++; continue;
        }
        if (c === '}') {
            if (top && top.kind === 'expr') {
                if (top.depth === 0) { stack.pop(); i++; emit(' '); prevChar = 's'; prevWord = ''; continue; }
                top.depth -= 1;
            }
            code(c); i++; continue;
        }
        code(c);
        i++;
    }
    return out;
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

function jsFiles(root) {
    const out = [];
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.isDirectory()) {
                if (SKIP_DIRS.has(ent.name)) continue;
                walk(path.join(dir, ent.name));
            } else if (ent.name.endsWith('.js')) {
                out.push(path.join(dir, ent.name));
            }
        }
    };
    walk(root);
    return out;
}

/** @returns {Array<{file: string, line: number, primitive: string}>} */
function scanTree(root) {
    const sites = [];
    const files = jsFiles(root)
        .map((f) => path.relative(root, f).split(path.sep).join('/'))
        .filter((f) => /^(lib|bin)\//.test(f));
    for (const rel of files) {
        const code = stripSource(fs.readFileSync(path.join(root, rel), 'utf8'));
        code.split('\n').forEach((line, i) => {
            if (/(^|[^\w.])https?\.request\s*\(/.test(line)) {
                sites.push({ file: rel, line: i + 1, primitive: line.includes('https.request') ? 'https.request' : 'http.request' });
            }
            if (/network\.fetchJson\s*\(/.test(line)) sites.push({ file: rel, line: i + 1, primitive: 'network.fetchJson' });
            else if (/network\.fetch\s*\(/.test(line)) sites.push({ file: rel, line: i + 1, primitive: 'network.fetch' });
            if (
                /(^|[^\w.$])fetch\s*\(/.test(line)
                // A declaration is not a call: `function fetch(...)` and the
                // method shape `async fetch({ ... }) {`.
                && !/function\s+fetch\s*\(/.test(line)
                && !/(^|[^\w.$])(async\s+)?fetch\s*\([^)]*\)\s*\{/.test(line)
            ) {
                sites.push({ file: rel, line: i + 1, primitive: 'fetch' });
            }
        });
    }
    return sites;
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

function parseMap(md) {
    const rows = [];
    for (const raw of String(md).split('\n')) {
        const line = raw.trim();
        if (!line.startsWith('|')) continue;
        if (/^\|\s*-+/.test(line)) continue;
        const cells = line.split('|').slice(1, -1).map((c) => c.trim().replace(/`/g, ''));
        if (cells.length < 5) continue;
        if (!/^(lib|bin)\//.test(cells[0])) continue; // header row
        rows.push({ site: cells[0], primitive: cells[1], destination: cells[2], dataClass: cells[3], optOut: cells[4] });
    }
    return rows;
}

function tally(list, keyFn) {
    const map = new Map();
    for (const item of list) {
        const k = keyFn(item);
        map.set(k, (map.get(k) || 0) + 1);
    }
    return map;
}

/**
 * Compare the measured call sites with the page rows.
 * @returns {Array<{kind: string, detail: string}>} findings, empty when they agree
 */
function census(sites, rows) {
    const findings = [];
    const measured = tally(sites, (s) => s.file + ' ' + s.primitive);
    const listed = tally(rows, (r) => r.site + ' ' + r.primitive);
    for (const [key, n] of measured) {
        const have = listed.get(key) || 0;
        if (have === 0) findings.push({ kind: 'unlisted', detail: key + ' has ' + n + ' call site(s), the map has none' });
        else if (have < n) findings.push({ kind: 'unlisted', detail: key + ' has ' + n + ' call site(s), the map lists ' + have });
        else if (have > n) findings.push({ kind: 'stale', detail: key + ' has ' + n + ' call site(s), the map lists ' + have });
    }
    for (const [key, n] of listed) {
        if (!measured.has(key)) findings.push({ kind: 'stale', detail: key + ' is listed ' + n + ' time(s) with no call site' });
    }
    return findings;
}

function rowProblems(rows) {
    const problems = [];
    for (const r of rows) {
        const where = r.site + ' ' + r.primitive;
        if (!PRIMITIVES.includes(r.primitive)) problems.push(where + ': unknown primitive');
        if (!r.destination) problems.push(where + ': no destination');
        const classes = String(r.dataClass).split(',').map((c) => c.trim()).filter(Boolean);
        if (classes.length === 0) problems.push(where + ': no data class');
        for (const c of classes) {
            if (!DATA_CLASSES.includes(c)) problems.push(where + ': unknown data class "' + c + '"');
        }
        if (!r.optOut) problems.push(where + ': no opt-out');
    }
    return problems;
}

// ---------------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        const result = fn();
        if (result && result.error) throw new Error(result.error);
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n🗺️  DATA-FLOW MAP CENSUS (#688)\n');

if (process.argv.includes('--list')) {
    for (const s of scanTree(ROOT)) console.log(s.file + '\t' + s.line + '\t' + s.primitive);
    process.exit(0);
}

const sites = scanTree(ROOT);
const rows = parseMap(fs.readFileSync(MAP, 'utf8'));

// ---- F: the lexer itself ---------------------------------------------------
function scanText(text) {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vant-flow-'));
    try {
        fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib', 'probe.js'), text);
        return scanTree(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

pin('F1 a real call is a site', () => {
    const s = scanText("const network = require('./network');\nasync function go() { await network.fetch('https://a.example/x'); }\n");
    if (s.length !== 1 || s[0].primitive !== 'network.fetch' || s[0].line !== 2) return { error: JSON.stringify(s) };
});

pin('F2 a mention in a line comment is not a site', () => {
    const s = scanText("// fetch('https://a.example/x') was removed\nconst x = 1;\n");
    if (s.length !== 0) return { error: JSON.stringify(s) };
});

pin('F3 a mention in a block comment is not a site', () => {
    const s = scanText("/**\n * The old code called fetch(url) here.\n */\nconst x = 1;\n");
    if (s.length !== 0) return { error: JSON.stringify(s) };
});

pin('F4 a mention in a string or template is not a site', () => {
    const s = scanText("const a = \"fetch(url)\";\nconst b = `forwards via network.fetch (see docs), ${'x'}`;\n");
    if (s.length !== 0) return { error: JSON.stringify(s) };
});

pin('F5 a mention in a regex literal is not a site', () => {
    const s = scanText("const re = /fetch\\(|http\\.request\\(/;\nconst half = total / count;\n");
    if (s.length !== 0) return { error: JSON.stringify(s) };
});

pin('F6 a declaration is not a site', () => {
    const s = scanText("async function fetch(url, options = {}) { return url; }\nclass C { async fetch({ refresh = false } = {}) { return refresh; } }\n");
    if (s.length !== 0) return { error: JSON.stringify(s) };
});

pin('F7 the live tree yields sites (the scanner is not silently blind)', () => {
    if (sites.length < 20) return { error: 'measured only ' + sites.length + ' call sites' };
});

// ---- M: the census and the page -------------------------------------------
pin('M1 every call site in lib/ and bin/ appears in the map, and no row is stale', () => {
    const findings = census(sites, rows);
    if (findings.length) return { error: findings.map((f) => f.detail).join(' | ') };
});

pin('M2 every row names a destination, a data class and an opt-out', () => {
    const problems = rowProblems(rows);
    if (problems.length) return { error: problems.join(' | ') };
});

pin('M3 the map is not empty and covers more than one feature file', () => {
    const files = new Set(rows.map((r) => r.site));
    if (rows.length === 0 || files.size < 10) return { error: rows.length + ' rows over ' + files.size + ' files' };
});

pin('M4 CONTROL: an empty map over an empty tree agrees', () => {
    const findings = census([], []);
    if (findings.length) return { error: JSON.stringify(findings) };
});

pin('M5 a tree with an unlisted call site FAILS, naming the file and the primitive', () => {
    const tmpSites = [{ file: 'lib/probe.js', line: 1, primitive: 'fetch' }];
    const findings = census(tmpSites, []);
    if (!findings.length || findings[0].kind !== 'unlisted' || !/lib\/probe\.js fetch/.test(findings[0].detail)) {
        return { error: JSON.stringify(findings) };
    }
});

pin('M6 a page row with no call site FAILS as stale', () => {
    const findings = census([], [{ site: 'lib/ghost.js', primitive: 'fetch', destination: 'x', dataClass: 'none', optOut: 'x' }]);
    if (!findings.length || findings[0].kind !== 'stale') return { error: JSON.stringify(findings) };
});

pin('M7 a row with no data class FAILS the vocabulary check', () => {
    const problems = rowProblems([{ site: 'lib/probe.js', primitive: 'fetch', destination: 'x', dataClass: '', optOut: 'x' }]);
    if (!problems.length) return { error: 'an empty data class passed' };
    const unknown = rowProblems([{ site: 'lib/probe.js', primitive: 'fetch', destination: 'x', dataClass: 'vibes', optOut: 'x' }]);
    if (!unknown.length) return { error: 'an unknown data class passed' };
});

pin('M8 the trust page links the map', () => {
    const trust = fs.readFileSync(TRUST_PAGE, 'utf8');
    if (!/\]\(\/vant\/security\/data-flow\)/.test(trust)) {
        return { error: 'docs/security/index.md has no /vant/security/data-flow link (the parent adds the row)' };
    }
});

console.log('\n=== data-flow map: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed > 0 ? 1 : 0);
