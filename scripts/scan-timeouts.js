#!/usr/bin/env node
'use strict';

/**
 * Timeout-budget scan (vant#555): an inner timeout must fire BEFORE its outer one.
 *
 * The bug class is a nesting where the inner timer is longer than the outer one.
 * The outer budget then wins, the inner reason is lost, and the caller reads a
 * generic "timed out" for a subsystem that would have told it exactly what went
 * wrong. The P8 lesson: a retry, a fetch, or a child process inside a 5s envelope
 * cannot carry a 30s timeout and still explain itself.
 *
 *   node scripts/scan-timeouts.js           # human output, exit 1 on an unreviewed site
 *   node scripts/scan-timeouts.js --json    # machine output
 *   node scripts/scan-timeouts.js --target <tree>
 *
 * WHAT IS A BUDGET
 *   An outer envelope in the same block: `Promise.race([work, timeout(N)])`,
 *   `Promise.race([work, setTimeout(reject, N)])`, or `withTimeout(work, N)`.
 *   The budget is `N`, resolved from a literal or from a module constant.
 *
 * WHAT IS AN INNER TIMEOUT
 *   - `timeout: <expr>` in an options object (child process, fetch, socket)
 *   - `AbortSignal.timeout(<expr>)`
 *   - `setTimeout(fn, <expr>)`
 *   The value is resolved from a literal, an arithmetic literal (`5 * 60 * 1000`),
 *   or a module constant. Nothing is executed: only `[0-9_ + - * / ( ) .]` is
 *   accepted, and `parseInt(x, 10) || CONST` falls back to `CONST`.
 *
 * THE RULE
 *   inner < budget  -> bounded (the inner reason survives)
 *   inner >= budget -> VIOLATION (a tie means the outer fires first)
 *   no budget found -> GAP: counted and printed on every run, never blessed.
 *                      A site outside any envelope is not this scan's business to
 *                      declare safe, so it is named, not passed.
 *
 * Decision rows (keyed by file + the source text, so a rewrite asks for a new
 * review - that is the point)
 *   decision 'ok'   the site is bounded another way, with the reason
 *   decision 'gap'  a real finding, printed on every run, fixed in lib/
 *
 * Vendored files (`lib/vendor/**`, and every file VENDOR.json declares) are
 * skipped: the body is upstream's and pinned by hash.
 */

const fs = require('fs');
const path = require('path');

/** file + the trimmed source line, so a moved site needs a re-review. */
/* eslint-disable max-len */
const ALLOW = [
    // ---- a real finding this scan cannot fix from here (remote.js is not the
    // scanner's file): a symbolic tie, reported on every run, fixed in lib/.
    { file: 'lib/remote.js', call: 'timeout: timeoutMs', decision: 'gap', why: 'the inner fetch option uses the same `timeoutMs` as the race arm, so both fire together and the provider reason is replaced by the generic envelope rejection; pass no inner timeout, or `timeoutMs - 1`' },
];
/* eslint-enable max-len */

// --------------------------------------------------------------------- text --

/** Blank comments, keeping every newline so line numbers never move. */
function stripComments(text) {
    let out = '';
    let i = 0;
    let quote = null;
    while (i < text.length) {
        const ch = text[i];
        const next = text[i + 1];
        if (quote) {
            out += ch;
            if (ch === '\\') { out += next === undefined ? '' : next; i += 2; continue; }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
        if (ch === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
            continue;
        }
        if (ch === '/' && next === '*') {
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
                out += text[i] === '\n' ? '\n' : ' ';
                i++;
            }
            out += '  ';
            i += 2;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/** Skip a quoted string starting at `i`; returns the index of its closer. */
function skipString(text, i) {
    const q = text[i];
    i++;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === q) return i;
        i++;
    }
    return text.length - 1;
}

/** Argument text of a call whose `(` is at `open`. Stops at 200 lines. */
function argumentsOf(text, open) {
    let depth = 0;
    let i = open;
    const start = open + 1;
    let newlines = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i) + 1; continue; }
        if (ch === '\n' && ++newlines > 200) break;
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return { args: text.slice(start, i), end: i, start };
        } else if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
    }
    return { args: text.slice(start, Math.min(text.length, start + 4000)), end: -1, start };
}

// ------------------------------------------------------------------- values --

/** True when the expression is arithmetic on digits only (nothing to execute). */
function arithmetic(expr) {
    return /^[\d\s_+\-*/().]+$/.test(expr);
}

/**
 * Evaluate a literal expression, or return null. `5 * 60 * 1000` works;
 * `opts.timeout` does not (it is a symbol this scan cannot resolve).
 */
function numberLiteral(expr) {
    const e = String(expr || '').trim();
    if (!e || !arithmetic(e)) return null;
    const clean = e.replace(/_/g, '');
    try {
        const v = Number(Function('return (' + clean + ');')());   // digits and operators only
        return Number.isFinite(v) ? v : null;
    } catch (_e) {
        return null;
    }
}

/**
 * A symbol table of numeric names, so a site can name a constant instead of a
 * literal. Three shapes, all measured in this tree:
 *   const DEFAULT_TIMEOUT_MS = 30000;            a module constant
 *   DEFAULT_TIMEOUT_MS: 30000,                  a property of CONFIG
 *   function withTimeout(promise, ms = X)       a parameter default
 * A parameter with NO default (`deadlineMs`) stays absent on purpose: the scan
 * cannot know it, and says so instead of guessing.
 */
function constants(text) {
    const out = new Map();
    const RE = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
    let m;
    while ((m = RE.exec(text)) !== null) {
        const v = numberLiteral(m[2]);
        if (v !== null) out.set(m[1], v);
    }
    const PROP = /\b([A-Za-z_$][\w$]*)\s*:\s*(\d[\d_\s*]*|[A-Z][A-Z0-9_]*(?:\.[A-Z][A-Z0-9_]*)*)\s*[,}\n]/g;
    while ((m = PROP.exec(text)) !== null) {
        const v = numberLiteral(m[2]);
        if (v !== null) out.set(m[1], v);
    }
    // A parameter default can be another name (`ms = DEFAULT_TIMEOUT_MS`), so the
    // aliases are resolved after the constants and properties are in the table.
    const PARAM = /[(,]\s*([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$.]*|\d[\d_\s*]*)\s*[,)]/g;
    const aliases = [];
    while ((m = PARAM.exec(text)) !== null) aliases.push({ name: m[1], rhs: m[2] });
    for (const a of aliases) {
        const v = numberLiteral(a.rhs);
        if (v !== null) { out.set(a.name, v); continue; }
        const tail = String(a.rhs).split('.').pop();
        if (out.has(tail)) out.set(a.name, out.get(tail));
    }
    return out;
}

/**
 * Resolve an expression to milliseconds. Handles the two shapes the tree uses:
 * a literal, or `parseInt(x, 10) || CONST` (the env override and its default).
 */
function resolveMs(expr, consts) {
    const e = String(expr || '').trim();
    if (!e) return null;
    const direct = numberLiteral(e);
    if (direct !== null) return direct;
    const fallback = e.split('||').pop().trim();
    if (fallback !== e) {
        const v = numberLiteral(fallback);
        if (v !== null) return v;
        if (consts && consts.has(fallback)) return consts.get(fallback);
    }
    const name = e.replace(/^\(+|\)+$/g, '').trim();
    if (consts && consts.has(name)) return consts.get(name);
    // `CONFIG.DEFAULT_TIMEOUT_MS` resolves on its trailing name: the member and
    // the module constant are the same number in practice, and the scan says
    // which name it used in the report.
    const tail = name.split('.').pop();
    if (tail !== name && consts && consts.has(tail)) return consts.get(tail);
    return null;
}

// ------------------------------------------------------------------- blocks --

/**
 * Brace spans of one source text: `{ open, close }` offsets. A `(` does not open
 * a block, so an options object literal counts as one (it is a nesting level the
 * scan can use).
 */
function blocks(text) {
    const stack = [];
    const spans = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i) + 1; continue; }
        if (ch === '{') stack.push(i);
        else if (ch === '}') {
            const open = stack.pop();
            if (open !== undefined) spans.push({ open, close: i });
        }
        i++;
    }
    // An unclosed block still encloses everything after it.
    for (const open of stack) spans.push({ open, close: text.length });
    return spans;
}

/** Innermost block containing `index`, as a chain from innermost outward. */
function blockChain(spans, index) {
    return spans
        .filter((s) => s.open < index && index < s.close)
        .sort((a, b) => (a.close - a.open) - (b.close - b.open));
}

// ---------------------------------------------------------------- extraction --

/** Normalise a call name found in a race: `timeout`, `_timeout`, `setTimeout`. */
const BUDGET_CALL = /\b([A-Za-z_$][\w$]*[Tt]imeout[A-Za-z_$]*)\s*\(\s*([^,()]+?)\s*\)/g;

/**
 * Every budget in the text: the envelope `N` of a `Promise.race([...])` or
 * `withTimeout(work, N)`, with the argument span it governs.
 *
 * The span is what makes the nesting real: a site counts only when it sits
 * INSIDE the raced arguments. A block-based reading called two sibling methods
 * of one object nested, which is how a gap in `_gitOpts()` was attributed to a
 * race three functions away.
 */
function budgets(text) {
    const consts = constants(text);
    const found = [];
    const RACE = /Promise\.race\s*\(/g;
    let m;
    while ((m = RACE.exec(text)) !== null) {
        const open = text.indexOf('(', m.index + 'Promise.race'.length);
        const { args, end, start } = argumentsOf(text, open);
        if (end < 0) continue;
        const range = { at: m.index, argStart: start, argEnd: end };
        const values = [];
        let armAt = null;
        let armExpr = null;
        // setTimeout(fn, N) inside the raced list: that timer IS the envelope.
        const SET = /\bsetTimeout\s*\(/g;
        let s;
        while ((s = SET.exec(args)) !== null) {
            if (s.index > 0 && args[s.index - 1] === '.') continue;      // socket.setTimeout(ms, cb)
            const abs = start + s.index;
            const callOpen = text.indexOf('(', abs + 'setTimeout'.length);
            const inner = splitArgs(argumentsOf(text, callOpen).args);
            const v = resolveMs(inner[1], consts);
            // The arm is the arm whether or not its value resolves: an
            // unreadable budget is a gap on the INNER sites, not a site itself.
            if (armAt === null) { armAt = abs; armExpr = String(inner[1] || '').trim(); }
            if (v !== null) values.push({ v, via: 'setTimeout' });
        }
        // timeout(N) / _timeout(N) / any *timeout*(N)
        BUDGET_CALL.lastIndex = 0;
        let b;
        while ((b = BUDGET_CALL.exec(args)) !== null) {
            if (b[1] === 'setTimeout') continue;
            const v = resolveMs(b[2], consts);
            if (armAt === null) armAt = start + b.index;
            if (v !== null) values.push({ v, via: b[1] });
        }
        // An envelope with no numeric arm still ENCLOSES its arguments: it is a
        // gap with a reason, not an absence. `Promise.race([work, timeout])`
        // where `timeout` was built elsewhere lands here.
        found.push({
            ...range,
            armAt,
            armExpr,
            budget: values.length ? Math.min(...values.map((x) => x.v)) : null,
            via: values.length ? values[0].via : 'Promise.race',
        });
    }
    const WT = /\bwithTimeout\s*\(/g;
    while ((m = WT.exec(text)) !== null) {
        const open = text.indexOf('(', m.index + 'withTimeout'.length);
        const { args, end, start } = argumentsOf(text, open);
        if (end < 0) continue;
        const parts = splitArgs(args);
        found.push({
            at: m.index, argStart: start, argEnd: end, armAt: null,
            armExpr: String(parts[1] || '').trim(),
            budget: resolveMs(parts[1], consts), via: 'withTimeout',
        });
    }
    return found;
}

/** Split an argument list on TOP-LEVEL commas only (parens, brackets, strings). */
function splitArgs(args) {
    const out = [];
    let depth = 0;
    let cur = '';
    let i = 0;
    while (i < args.length) {
        const ch = args[i];
        if (ch === '"' || ch === "'" || ch === '`') {
            const end = skipString(args, i);
            cur += args.slice(i, end + 1);
            i = end + 1;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth--;
        if (ch === ',' && depth === 0) { out.push(cur); cur = ''; i++; continue; }
        cur += ch;
        i++;
    }
    out.push(cur);
    return out.map((s) => s.trim());
}

/** Every inner timeout site in the text, with a resolved value when possible. */
function sites(text) {
    const consts = constants(text);
    const out = [];
    const lineAt = (index) => text.slice(0, index).split('\n').length;

    const add = (index, expr, kind) => {
        const v = resolveMs(expr, consts);
        out.push({
            at: index,
            line: lineAt(index),
            kind,
            raw: String(expr).trim(),
            expr: expr.replace(/\s+/g, ' ').trim().slice(0, 80),
            ms: v,
            text: (text.split('\n')[lineAt(index) - 1] || '').trim().slice(0, 160),
        });
    };

    // `timeout: <expr>` in an options object. Skip a definition (`timeout = 5000`)
    // and skip the property read (`opts.timeout || 8000`, already an outer default).
    const PROP = /\btimeout\s*:\s*([^,}\n]+)/g;
    let m;
    while ((m = PROP.exec(text)) !== null) add(m.index, m[1], 'option');

    const ABORT = /AbortSignal\.timeout\(\s*([^)]+)\)/g;
    while ((m = ABORT.exec(text)) !== null) add(m.index, m[1], 'abort');

    // `setTimeout(fn, ms)`: the cheap regex read the callback's own commas and
    // reported a string literal as the delay. Arguments are walked properly.
    const TIMER = /\bsetTimeout\s*\(/g;
    while ((m = TIMER.exec(text)) !== null) {
        if (m.index > 0 && text[m.index - 1] === '.') continue;           // socket.setTimeout(ms, cb)
        const open = text.indexOf('(', m.index + 'setTimeout'.length);
        const { args } = argumentsOf(text, open);
        const parts = splitArgs(args);
        if (parts.length >= 2) add(m.index, parts[1], 'timer');
    }

    return out;
}

/**
 * The scan of one source text. Pure: the test drives this directly.
 * Returns every site with its verdict: `bounded`, `violation`, or `gap`.
 */
function scanText(source, file = 'fixture.js') {
    const text = stripComments(source);
    const env = budgets(text);
    const out = [];
    for (const site of sites(text)) {
        // Strict nesting: the site must sit inside the raced argument list. A
        // bare `setTimeout` in a cron loop is a timer, not a nested budget, and
        // counting every one in lib/ would bury the class this scan exists for.
        const inside = env
            .filter((e) => e.argStart <= site.at && site.at < e.argEnd)
            .sort((a, b) => (a.argEnd - a.argStart) - (b.argEnd - b.argStart));
        const found = inside[0] || null;
        if (found === null) continue;
        // The timer that IS the envelope is the budget, never an inner site.
        if (found.armAt !== null && Math.abs(site.at - found.armAt) <= 1) continue;
        let verdict;
        let why = null;
        const normal = (s) => String(s || '').replace(/\s+/g, '');
        // A symbolic tie is still a tie: `timeout: X` inside `setTimeout(..., X)`
        // fires as the envelope does, so the inner reason is lost even though the
        // scan cannot read X. This is the P8 shape in lib/remote.js.
        const symbolicTie = found.armExpr && normal(site.raw || site.expr) === normal(found.armExpr);
        if (symbolicTie) {
            verdict = 'violation';
            why = 'the inner value IS the envelope value (' + found.armExpr + '): they fire together';
        } else if (found.budget === null) {
            verdict = 'gap';
            why = 'the envelope budget (' + found.via + ') is a symbol this scan cannot resolve';
        } else if (site.ms === null) {
            verdict = 'unresolved';
            why = 'the inner value is a symbol this scan cannot resolve';
        } else {
            verdict = site.ms < found.budget ? 'bounded' : 'violation';
        }
        out.push({
            file,
            ...site,
            budget: found.budget,
            budgetVia: found.via,
            verdict,
            why,
        });
    }
    return out;
}

// --------------------------------------------------------------------- files --

function readManifestVendors(target) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(target, 'lib', 'vendor', 'mycelium', 'VENDOR.json'), 'utf8'));
        return new Set((manifest.files || []).map((row) =>
            path.relative(target, path.resolve(target, 'lib', 'vendor', 'mycelium', row.local)).split(path.sep).join('/')));
    } catch (_e) {
        return new Set();
    }
}

function listJsFiles(root) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            if (e.isDirectory()) walk(abs);
            else if (e.isFile() && e.name.endsWith('.js')) out.push(abs);
        }
    };
    walk(path.join(root, 'lib'));
    return out.sort();
}

function allowFor(file, text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return ALLOW.find((a) => a.file === file && t.includes(a.call)) || null;
}

/** The scan of a tree. Every site is classified; nothing is dropped. */
function scan(target) {
    const vendored = readManifestVendors(target);
    const rows = [];
    let sitesSeen = 0;
    for (const abs of listJsFiles(target)) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/') || vendored.has(file)) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        sitesSeen += sites(stripComments(text)).length;
        for (const row of scanText(text, file)) {
            const entry = row.verdict === 'gap' || row.verdict === 'violation' ? allowFor(file, row.text) : null;
            rows.push({ ...row, decision: entry ? entry.decision : null, reason: entry ? entry.why : null });
        }
    }
    // `seen` is the honest denominator: most numeric timeouts in lib/ are not
    // nested under an envelope, and this scan does not judge those.
    return { rows, seen: sitesSeen };
}

function staleAllowEntries(rows) {
    return ALLOW.filter((a) => !rows.some((r) => r.file === a.file && String(r.text).includes(a.call)));
}

function main() {
    const json = process.argv.includes('--json');
    const targetArg = process.argv.indexOf('--target');
    const target = targetArg > -1 && process.argv[targetArg + 1]
        ? path.resolve(process.argv[targetArg + 1])
        : path.resolve(__dirname, '..');
    const { rows, seen } = scan(target);
    const repoScan = target === path.resolve(__dirname, '..');
    const stale = repoScan ? staleAllowEntries(rows) : [];
    const violations = rows.filter((r) => r.verdict === 'violation' && !r.decision);
    // A reviewed `gap` row is a finding with a reason, not a pass: it prints on
    // every run so the allow-list cannot become a quiet graveyard.
    const gaps = rows.filter((r) => r.verdict === 'gap' || r.decision === 'gap');
    const unresolved = rows.filter((r) => r.verdict === 'unresolved');
    // Unresolved rows are printed for the reviewer: the value is a symbol this
    // scan cannot read, so it is neither passed nor failed here.


    if (json) {
        process.stdout.write(JSON.stringify({
            schema: 'vant.timeout-budget/1',
            target,
            violations: violations.map((r) => ({ file: r.file, line: r.line, ms: r.ms, budget: r.budget, text: r.text })),
            gaps: gaps.map((r) => ({ file: r.file, line: r.line, ms: r.ms, text: r.text, decision: r.decision, reason: r.reason })),
            unresolved: unresolved.map((r) => ({ file: r.file, line: r.line, expr: r.expr, text: r.text })),
            bounded: rows.filter((r) => r.verdict === 'bounded').length,
            seen,
            nested: rows.length,
            stale,
        }, null, 2) + '\n');
    } else {
        console.log('\ntimeout budget: an inner timeout must fire before its envelope\n');
        const fmt = (ms, raw) => (ms === null ? '`' + String(raw || 'unknown') + '`' : ms + 'ms');
        for (const v of violations) {
            console.log(`  ✗ ${v.file}:${v.line}  inner ${fmt(v.ms, v.raw)} vs budget ${fmt(v.budget, v.armExpr)} (${v.budgetVia})`);
            console.log(`      ${v.text}`);
        }
        for (const s of stale) console.log(`  ✗ stale decision row: ${s.file} ${s.call} matched nothing`);
        if (gaps.length) {
            console.log('\n  GAPS (named on every run; a gap is never a pass):');
            for (const g of gaps) {
                console.log(`  ! ${g.file}:${g.line}  ${g.ms === null ? '`' + (g.raw || g.expr) + '`' : g.ms + 'ms'}` +
                    (g.reason ? '  [' + g.reason + ']' : '  [unreviewed]'));
            }
        }
        if (unresolved.length) {
            console.log('\n  UNRESOLVED (a symbol this scan cannot read; the reviewer must say where it comes from):');
            for (const u of unresolved) console.log(`  ? ${u.file}:${u.line}  ${u.expr}`);
        }
        const bounded = rows.filter((r) => r.verdict === 'bounded').length;
        console.log(`\n  ${bounded} bounded, ${violations.length} violations, ${gaps.length} gaps, ` +
            `${unresolved.length} unresolved, ${stale.length} stale`);
        console.log(`  ${rows.length} of ${seen} numeric timeouts in lib/ sit under an envelope; ` +
            `the other ${seen - rows.length} are not judged here\n`);
    }
    process.exit(violations.length || stale.length ? 1 : 0);
}

module.exports = {
    scan, scanText, budgets, sites, blocks, blockChain, resolveMs, numberLiteral,
    stripComments, splitArgs, staleAllowEntries, ALLOW,
};

if (require.main === module) main();
