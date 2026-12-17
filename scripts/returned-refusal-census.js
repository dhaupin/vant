#!/usr/bin/env node
/**
 * (round 122) RETURNED-REFUSAL CENSUS: the ratchet behind the code carry.
 *
 * Rounds 118-121 closed the code-less returned refusals by hand: a tool or
 * helper returned `{ error: '...' }` with no `code`, so a client could not map
 * the refusal through the status table. Round 120 triaged the 371 candidates
 * in `lib/` (degraded successes, probes, helper validity answers and real
 * refusals) and coding the real ones left 200 candidates. Nothing stopped the
 * next code-less return from being added. This census is that ratchet:
 * `labs/returned-refusal-baseline.json` records the exact per-file counts, and
 * `tests/returned-refusal-census.test.js` R1 fails when the census differs.
 *
 * WHAT IT READS
 *   Every `.js` file under `lib/` (recursive; `lib/vendor` is third-party and
 *   skipped). It masks comments, strings, template literals and regex
 *   literals first, so a `return { error ... }` inside a comment or a string
 *   is NOT counted, and braces inside them do not break the depth match.
 *   It then finds `return { ... }` object literals and reads their TOP-LEVEL
 *   property keys:
 *     - an `error` key is required (`error: ...` or shorthand `error`);
 *     - a `code` key of any form (`code: ...`, shorthand `code`, `code }`)
 *       means the refusal is CODED and is NOT counted;
 *     - a nested object's `error` or `code` does not decide the outer object,
 *       and the scan skips past a matched literal so a nested object is
 *       counted once (with its outer return).
 *
 * WHAT IT DOES NOT READ (limits, stated rather than implied)
 *   - `bin/` and `scripts/` are not scanned: this is the `lib/` ratchet.
 *   - quoted keys (`'error':`, `'code':`) and computed keys are not read.
 *   - a `code` entry hidden in a spread (`...{ code: 'X' }`) is not read.
 *   - the census is a candidate list, not a verdict: degraded results
 *     (`{ data, error }`), probes, validity answers (`{ valid: false, error }`)
 *     and pass-throughs (`error: result.error`) are counted. They stay
 *     code-less on purpose (see labs/returned-refusal-triage.md); the
 *     baseline records them so a NEW one must carry a code or be named.
 *
 * USAGE
 *   node scripts/returned-refusal-census.js            summary to stdout
 *   node scripts/returned-refusal-census.js --json     machine-readable summary + rows
 *   node scripts/returned-refusal-census.js --write    rewrite baseline + labs/returned-refusal-census.md
 *
 * Exports: extractFromSource(src), census(), summarize(rows), baselinePath, docPath.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'lib');
const baselinePath = path.join(ROOT, 'labs', 'returned-refusal-baseline.json');
const docPath = path.join(ROOT, 'labs', 'returned-refusal-census.md');

const MAX_LITERAL_CHARS = 60000;

function _maskChar(ch) {
    return (ch === '\n' || ch === '\r') ? ch : ' ';
}

// Regex literals can follow these words (or any of these punctuation chars).
const REGEX_AFTER = new Set(['return', 'typeof', 'case', 'throw', 'in', 'of', 'yield', 'await', 'void', 'delete']);
const REGEX_PUNCT = '([{:;,=!&|?+-*%^~<>';

/**
 * Replace comments, string literals, template literals and regex literals with
 * spaces (newlines are kept), so the walk sees only code structure.
 * @param {string} src
 * @returns {string} same length as src
 */
function maskSource(src) {
    const out = [];
    const n = src.length;
    let i = 0;

    const regexStart = () => {
        let j = out.length - 1;
        while (j >= 0 && /\s/.test(out[j])) j--;
        if (j < 0) return true;
        const ch = out[j];
        if (REGEX_PUNCT.includes(ch)) return true;
        let k = j;
        while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k])) k--;
        return REGEX_AFTER.has(out.slice(k + 1, j + 1).join(''));
    };

    while (i < n) {
        const c = src[i];
        const d = src[i + 1];

        // Line comment.
        if (c === '/' && d === '/') {
            while (i < n && src[i] !== '\n') { out.push(' '); i++; }
            continue;
        }
        // Block comment.
        if (c === '/' && d === '*') {
            out.push(' ', ' '); i += 2;
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                out.push(_maskChar(src[i])); i++;
            }
            if (i < n) { out.push(' ', ' '); i += 2; }
            continue;
        }
        // Single / double quoted string.
        if (c === '"' || c === "'") {
            const quote = c;
            out.push(' '); i++;
            while (i < n) {
                const ch = src[i];
                if (ch === '\\') {
                    out.push(' ');
                    if (i + 1 < n) { out.push(_maskChar(src[i + 1])); i += 2; } else { i++; }
                    continue;
                }
                if (ch === quote) { out.push(' '); i++; break; }
                out.push(_maskChar(ch)); i++;
            }
            continue;
        }
        // Template literal: mask the whole literal (interpolations are not code
        // here; a `return {` inside ${} is not a returned literal).
        if (c === '`') {
            out.push(' '); i++;
            while (i < n) {
                const ch = src[i];
                if (ch === '\\') {
                    out.push(' ');
                    if (i + 1 < n) { out.push(_maskChar(src[i + 1])); i += 2; } else { i++; }
                    continue;
                }
                if (ch === '`') { out.push(' '); i++; break; }
                out.push(_maskChar(ch)); i++;
            }
            continue;
        }
        // Regex literal (heuristic start; only if it closes on the same line).
        if (c === '/' && regexStart()) {
            let j = i + 1;
            let inClass = false;
            let ok = false;
            const buf = [' '];
            while (j < n) {
                const ch = src[j];
                if (ch === '\n') break;
                buf.push(' ');
                if (ch === '\\') {
                    if (j + 1 < n) { buf.push(' '); j += 2; continue; }
                    break;
                }
                if (ch === '[') inClass = true;
                else if (ch === ']') inClass = false;
                else if (ch === '/' && !inClass) { ok = true; j++; break; }
                j++;
            }
            if (ok) {
                for (const b of buf) out.push(b);
                i = j;
                while (i < n && /[A-Za-z]/.test(src[i])) { out.push(' '); i++; }
                continue;
            }
            // Not a valid one-line regex: fall through as division.
        }

        out.push(c);
        i++;
    }
    return out.join('');
}

/** Top-level property keys of a masked object literal (including its braces). */
function _topLevelKeys(maskedLiteral) {
    const keys = new Set();
    const end = maskedLiteral.length - 1;
    let start = 1;
    let curly = 0, square = 0, paren = 0;
    const segments = [];
    for (let i = 1; i < end; i++) {
        const ch = maskedLiteral[i];
        if (ch === '{') curly++;
        else if (ch === '}') curly--;
        else if (ch === '[') square++;
        else if (ch === ']') square--;
        else if (ch === '(') paren++;
        else if (ch === ')') paren--;
        else if (ch === ',' && curly === 0 && square === 0 && paren === 0) {
            segments.push(maskedLiteral.slice(start, i));
            start = i + 1;
        }
    }
    segments.push(maskedLiteral.slice(start, end));

    for (const raw of segments) {
        const seg = raw.trim();
        if (!seg || seg.startsWith('...')) continue;
        const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|$|\()/.exec(seg);
        if (m) keys.add(m[1]);
    }
    return keys;
}

/**
 * Find returned object literals in one source string: top-level `error` key
 * and no `code` key. Returns `{ line, snippet }` rows (1-based line).
 * @param {string} src
 * @returns {Array<{line: number, snippet: string}>}
 */
function extractFromSource(src) {
    const masked = maskSource(src);
    const lines = String(src).split('\n');
    const rows = [];
    const re = /\breturn\s*\{/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
        const braceStart = masked.indexOf('{', m.index);
        if (braceStart === -1) continue;
        let depth = 0;
        let close = -1;
        const limit = Math.min(masked.length, braceStart + MAX_LITERAL_CHARS);
        for (let j = braceStart; j < limit; j++) {
            const ch = masked[j];
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) { close = j; break; }
            }
        }
        if (close === -1) continue;
        const keys = _topLevelKeys(masked.slice(braceStart, close + 1));
        if (keys.has('error') && !keys.has('code')) {
            const line = masked.slice(0, m.index).split('\n').length;
            rows.push({ line, snippet: String(lines[line - 1] || '').trim().slice(0, 160) });
        }
        // Skip past the literal: a nested object is counted once with its
        // outer return, and a `return {` in a nested arrow body is not read.
        re.lastIndex = close + 1;
    }
    return rows;
}

/** List `.js` files under a directory (recursive, sorted), skipping `vendor`. */
function _jsFiles(dir, out = []) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name === 'vendor') continue;
            _jsFiles(p, out);
        } else if (ent.isFile() && ent.name.endsWith('.js')) {
            out.push(p);
        }
    }
    return out;
}

/**
 * Walk lib/ and return every candidate row `{ file, line, snippet }` where
 * `file` is relative to the repo root (e.g. `lib/transform.js`).
 * @returns {Array<{file: string, line: number, snippet: string}>}
 */
function census() {
    const rows = [];
    for (const abs of _jsFiles(LIB)) {
        let src;
        try { src = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        for (const hit of extractFromSource(src)) {
            rows.push({ file: rel, line: hit.line, snippet: hit.snippet });
        }
    }
    return rows;
}

/**
 * @param {Array<{file: string, line: number, snippet: string}>} rows
 * @returns {{ total: number, files: Record<string, number>, rows: Array }}
 */
function summarize(rows) {
    const counts = {};
    for (const row of rows) counts[row.file] = (counts[row.file] || 0) + 1;
    const files = {};
    for (const f of Object.keys(counts).sort()) {
        if (counts[f] > 0) files[f] = counts[f];
    }
    return { total: rows.length, files, rows: rows.slice().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line) };
}

/** Baseline object `{ total, files }` with sorted file keys. */
function baselineOf(summary) {
    const files = {};
    for (const f of Object.keys(summary.files).sort()) files[f] = summary.files[f];
    return { total: summary.total, files };
}

function renderDoc(summary) {
    const ranked = Object.keys(summary.files)
        .map((f) => ({ file: f, n: summary.files[f] }))
        .sort((a, b) => b.n - a.n || a.file.localeCompare(b.file));
    const lines = [];
    lines.push('# Returned-refusal census (generated)');
    lines.push('');
    lines.push('Generated by `node scripts/returned-refusal-census.js --write`. Do not edit by hand; regenerate instead.');
    lines.push('');
    lines.push('## Method and limits');
    lines.push('');
    lines.push('A returned refusal puts its refusal in the result (`{ error, ... }`) instead of throwing. It keeps HTTP 200, so a client can map it to the status table only when the result carries a `code`. This census walks every `.js` file under `lib/` (recursive; `lib/vendor` skipped) and finds returned object literals: a `return { ... }` whose top-level keys include `error` and do not include `code`.');
    lines.push('');
    lines.push('The parser is not a plain grep: comments, string literals, template literals and regex literals are masked to spaces before the walk (newlines are kept), so a `return { error ... }` in a comment or a string is not counted, and braces inside them do not break the depth match. Multiline and nested objects are read; the scan skips past a matched literal, so a nested object is counted once with its outer return. Any `code` entry counts as coded: `code: ...`, shorthand `code`, or `code }`.');
    lines.push('');
    lines.push('`bin/` and `scripts/` are not scanned: this ratchet covers the `lib/` surface. The coded real refusals from Rounds 118-121 are pinned by `tests/refusal-code-carry.test.js`, `tests/returned-refusal-carry-market.test.js`, `tests/returned-refusal-carry-agents.test.js`, `tests/returned-refusal-carry-queue.test.js`, `tests/returned-refusal-carry-social.test.js`, `tests/returned-refusal-carry-mcp.test.js`, `tests/returned-refusal-carry-helper.test.js`, `tests/returned-refusal-carry-pending.test.js` and `tests/forum-save-persist.test.js`.');
    lines.push('');
    lines.push('The census is a candidate list, not a verdict: it over-counts by design. Degraded results (`{ data, error }`), state and lock probes, connector probes, helper validity answers (`{ valid: false, error }`) and pass-throughs (`error: result.error`) are counted here and stay code-less on purpose (see `labs/returned-refusal-triage.md`). Limits: quoted keys (`\'error\':`, `\'code\':`) and computed keys are not read, a `code` entry hidden in a spread (`...{ code: \'X\' }`) is not read, and a `return {` inside a template interpolation is treated as string text.');
    lines.push('');
    lines.push('## Totals');
    lines.push('');
    lines.push('| Metric | Count |');
    lines.push('|--------|-------|');
    lines.push('| Uncoded returned refusals (candidate sites) | ' + summary.total + ' |');
    lines.push('| Files with at least one | ' + ranked.length + ' |');
    lines.push('');
    lines.push('## Per-file counts');
    lines.push('');
    lines.push('| File | Sites |');
    lines.push('|------|-------|');
    for (const r of ranked) lines.push('| `' + r.file + '` | ' + r.n + ' |');
    lines.push('');
    lines.push('## The ratchet');
    lines.push('');
    lines.push('`labs/returned-refusal-baseline.json` records the exact per-file counts and the total above. `tests/returned-refusal-census.test.js` R1 fails when the census differs from the baseline:');
    lines.push('');
    lines.push('- a new uncoded returned refusal must either carry a `code` (map it with the status table) or be added to the baseline in the same change, with a reason in the review;');
    lines.push("- when a file's count falls (a refusal got its code, or a degraded result moved), lower the baseline in the same change so the ratchet stays tight;");
    lines.push('- the baseline never lists a file with zero count;');
    lines.push('- update both files with `node scripts/returned-refusal-census.js --write`, then run `node tests/returned-refusal-census.test.js`.');
    lines.push('');
    return lines.join('\n');
}

function writeAll() {
    const summary = summarize(census());
    fs.writeFileSync(baselinePath, JSON.stringify(baselineOf(summary), null, 2) + '\n');
    fs.writeFileSync(docPath, renderDoc(summary));
    return summary;
}

function cli(argv) {
    if (argv.includes('--write')) {
        const s = writeAll();
        console.log('RETURNED-REFUSAL CENSUS: wrote ' + path.relative(ROOT, baselinePath) + ' and ' + path.relative(ROOT, docPath));
        console.log('  candidates: ' + s.total + ' across ' + Object.keys(s.files).length + ' files');
        return;
    }
    const summary = summarize(census());
    if (argv.includes('--json')) {
        process.stdout.write(JSON.stringify(summary) + '\n');
        return;
    }
    console.log('RETURNED-REFUSAL CENSUS (lib/ only; bin/ not scanned)');
    console.log('  candidates: ' + summary.total + ' across ' + Object.keys(summary.files).length + ' files');
    const ranked = Object.keys(summary.files).sort((a, b) => summary.files[b] - summary.files[a] || a.localeCompare(b));
    for (const f of ranked) console.log('  ' + String(summary.files[f]).padStart(4) + '  ' + f);
    console.log('  baseline: labs/returned-refusal-baseline.json');
}

if (require.main === module) cli(process.argv.slice(2));

module.exports = {
    extractFromSource,
    maskSource,
    census,
    summarize,
    baselineOf,
    renderDoc,
    writeAll,
    baselinePath,
    docPath
};
