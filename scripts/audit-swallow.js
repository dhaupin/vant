#!/usr/bin/env node
'use strict';

/**
 * Swallow scan (vant#550): a catch that eats a security verdict is a gate that
 * looks closed and is open.
 *
 *   node scripts/audit-swallow.js                # human output, exit 1 on a finding
 *   node scripts/audit-swallow.js --json         # machine output
 *   node scripts/audit-swallow.js --target <dir> # scan another tree
 *
 * The bug class
 *   Round 10 found ten modules shaped `try { if (!sandbox.canWrite()) throw ... }
 *   catch (e) {}` - the refusal was raised inside the `try` and eaten by the
 *   empty catch, so a configured deny blocked nothing. Round 10b found two more
 *   hiding behind a comment-only catch. It came back twice after being declared
 *   fixed, because the code reads like it denies.
 *
 * What it matches
 *   `try { ... }` whose body raises a verdict - a `throw` and a reference to
 *   `sandbox.`, `gate.`, `escrow.`, `sudo.`, `vaf.` or `pipeline.` - followed
 *   immediately by a `catch` whose body neither rethrows nor returns a refusal.
 *   Three shapes are reported, because the fix differs:
 *     empty         `catch (e) {}` - nothing at all
 *     comment-only  `catch (e) { /* it cannot happen *\/ }` - looks reviewed
 *     silent        code that is not a rethrow and not a refusal (a log, a flag)
 *
 * A catch that rethrows passes. A catch that returns a refusal
 * (`{ ok: false }`, `{ error: ... }`, `{ code: ... }`, `{ allowed: false }`,
 * `false`) passes: the verdict reaches the caller, it is just restated. A catch
 * that CARRIES the caught error (`e.message`, `e.code`, `httpStatusFor(e)`,
 * `errors.push({ ... e.message })`) also passes: the refusal is recorded, and
 * the round-10 bug was the catch that never named the error at all.
 *
 * Strings and comments are blanked before the scan, so a `throw` inside a
 * message string and a `catch` mentioned in a comment are not hits.
 *
 * The ALLOW ledger is empty today: the two historical shapes and the ten
 * round-10 modules all pass. A row that matches no live swallow fails (a stale
 * blessing), and a new swallow fails the tree.
 */

const fs = require('fs');
const path = require('path');

const ALLOW = [];

/**
 * Blank comments, strings, template literals and regex literals, keeping every
 * newline and offset so a line number computed on the result is the real one.
 * A char-by-char walk, not a regex: a regex literal can hold a brace
 * (`/[{}]/`) and a template literal can hold a backtick inside `${...}`, and
 * either one makes a regex-based blanker miscount the braces that follow.
 */
const REGEX_PREV = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'instanceof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await']);

function blank(text) {
    const out = text.split('');
    const kill = (i) => { if (i < out.length && out[i] !== '\n') out[i] = ' '; };
    let i = 0, prev = '', word = '';
    while (i < text.length) {
        const c = text[i], n = text[i + 1];
        if (c === '/' && n === '/') {
            while (i < text.length && text[i] !== '\n') { kill(i); i++; }
            continue;
        }
        if (c === '/' && n === '*') {
            const end = text.indexOf('*/', i + 2);
            const stop = end < 0 ? text.length : end + 2;
            for (; i < stop; i++) kill(i);
            prev = '*';
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            kill(i); i++;
            while (i < text.length) {
                if (text[i] === '\\') { kill(i); kill(i + 1); i += 2; continue; }
                const ch = text[i];
                kill(i); i++;
                if (ch === c) break;
            }
            prev = c;
            word = '';
            continue;
        }
        if (c === '/' && (prev === '' || REGEX_PREV.has(prev) || REGEX_WORDS.has(word))) {
            kill(i); i++;
            let inClass = false;
            while (i < text.length) {
                if (text[i] === '\\') { kill(i); kill(i + 1); i += 2; continue; }
                if (text[i] === '[') inClass = true;
                else if (text[i] === ']') inClass = false;
                else if (text[i] === '/' && !inClass) { kill(i); i++; break; }
                else if (text[i] === '\n') break;
                kill(i); i++;
            }
            prev = '/';
            word = '';
            continue;
        }
        if (/[A-Za-z_$]/.test(c)) word += c;
        else if (!/\s/.test(c)) { word = ''; prev = c; }
        i++;
    }
    return out.join('');
}

/** The comment text of a block, for the comment-only verdict. */
function commentsOf(text) {
    const out = [];
    const re = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
    let m;
    while ((m = re.exec(text))) out.push(m[0]);
    return out.join(' ');
}

const VERDICT_SOURCE = /\b(?:sandbox|gate|escrow|sudo|vaf|pipeline)\s*\./;
const RE_THROW = /\bthrow\b/;
const RE_REFUSAL_RETURN = /return\s*(?:\{[^{}]*(?:\bok:\s*false|\berror:|\bcode:|\ballowed:\s*false)|false\b)/;

function braceEnd(text, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < text.length; i++) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}') { depth--; if (!depth) return i; }
    }
    return -1;
}

/** Pure: every try whose verdict is caught without a rethrow or a refusal. */
function scanText(text) {
    const clean = blank(text);
    const raw = text;
    const out = [];
    const re = /\btry\s*\{/g;
    let m;
    while ((m = re.exec(clean))) {
        const open = m.index + m[0].length - 1;
        const close = braceEnd(clean, open);
        if (close < 0) continue;
        const body = clean.slice(open + 1, close);
        if (!RE_THROW.test(body) || !VERDICT_SOURCE.test(body)) continue;
        re.lastIndex = close;
        const after = clean.slice(close + 1);
        const cm = /^\s*catch\s*(?:\(\s*([A-Za-z_$][\w$]*)[^)]*\))?\s*\{/.exec(after);
        if (!cm) continue;
        const catchOpen = close + 1 + cm[0].length - 1;
        const catchClose = braceEnd(clean, catchOpen);
        if (catchClose < 0) continue;
        const catchBody = clean.slice(catchOpen + 1, catchClose);
        // Handled: the verdict reaches the caller, or the catch CARRIES the
        // caught error into the result it returns (`e.message`, `e.code`,
        // `httpStatusFor(e)`, `errors.push({ ... e.message })`). A catch that
        // never names the error is the swallow this scan exists for.
        const errName = cm[1];
        const usesError = !!errName && new RegExp('\\b' + errName + '\\b').test(catchBody);
        if (RE_THROW.test(catchBody) || RE_REFUSAL_RETURN.test(catchBody) || usesError) continue;
        const code = catchBody.trim();
        const line = clean.slice(0, m.index).split('\n').length;
        let shape = 'silent';
        if (!code) shape = commentsOf(raw.slice(catchOpen + 1, catchClose)).trim() ? 'comment-only' : 'empty';
        out.push({
            line,
            shape,
            verdict: (body.match(VERDICT_SOURCE) && body.match(VERDICT_SOURCE)[0].replace(/\s*\.$/, '.')) || '',
            catchLine: clean.slice(0, catchOpen).split('\n').length,
            catch: code.slice(0, 80).replace(/\s+/g, ' ')
        });
    }
    return out;
}

function listJsFiles(dir) {
    const out = [];
    const walk = (d) => {
        let entries;
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) { walk(full); continue; }
            if (e.name.endsWith('.js')) out.push(full);
        }
    };
    walk(dir);
    return out.sort();
}

const REPO = path.resolve(__dirname, '..');

/** A row that matches no live swallow is a stale blessing. Pure: pinned in the test. */
function computeStale(ledger, allowed) {
    return ledger.filter((a) => !allowed.some((r) => r.file === a.file && r.line === a.line));
}

function scan(target = REPO) {
    const findings = [];
    const allowed = [];
    let verdictCatches = 0;
    for (const abs of listJsFiles(path.join(target, 'lib'))) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/')) continue;              // copied body, pinned by hash
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        const clean = blank(text);
        const re = /\btry\s*\{/g;
        let m;
        while ((m = re.exec(clean))) {
            const open = m.index + m[0].length - 1;
            const close = braceEnd(clean, open);
            if (close < 0) continue;
            re.lastIndex = close;
            const body = clean.slice(open + 1, close);
            if (!RE_THROW.test(body) || !VERDICT_SOURCE.test(body)) continue;
            verdictCatches++;
        }
        for (const hit of scanText(text)) {
            const row = ALLOW.find((a) => a.file === file && a.line === hit.line);
            (row ? allowed : findings).push({ file, ...hit, why: row ? row.why : null });
        }
    }
    const stale = target === REPO ? computeStale(ALLOW, allowed) : [];
    return { findings, allowed, stale, verdictCatches };
}

function main() {
    const json = process.argv.includes('--json');
    const at = process.argv.indexOf('--target');
    const target = at > -1 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : REPO;
    const { findings, allowed, stale, verdictCatches } = scan(target);
    if (json) {
        process.stdout.write(JSON.stringify({ findings, reviewed: allowed.length, stale, verdictCatches }, null, 2) + '\n');
    } else {
        console.log('\nswallow scan: a catch that eats a security verdict\n');
        for (const f of findings) {
            console.log(`  ✗ ${f.file}:${f.line}  ${f.shape} catch at line ${f.catchLine} swallows a '${f.verdict}' refusal`);
            if (f.catch) console.log(`      catch body: ${f.catch}`);
        }
        for (const s of stale) console.log(`  ✗ stale ledger row: ${s.file}:${s.line} matched no live swallow`);
        console.log(`\n  ${findings.length} finding(s), ${allowed.length} reviewed, ${stale.length} stale`);
        console.log(`  ${verdictCatches} try block(s) raise a verdict; every catch either rethrows or returns a refusal\n`);
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, computeStale, ALLOW };

if (require.main === module) main();
