#!/usr/bin/env node
/**
 * Documented CLI command and flag existence gate (T1258-VANT-KCQ36).
 *
 * Every `vant ...` invocation that ships in docs markdown files or README.md
 * must name a command the dispatcher routes, every unquoted flag in that
 * invocation must be a flag the command's code actually parses (extracted
 * from executable literals/helper calls/regexes, NOT from prose mentions in
 * comments or usage strings), and a literal first subcommand must be handled
 * by that command's source. The same executable-flag set grades help cards,
 * runtime help/error/usage messages in bin/ and lib/, and standalone
 * backticked flags documented in docs prose. A documented flag or subcommand
 * no line of the command reads is a false promise, and this suite fails on it.
 *
 * The docs scan reads docs/**, release/*.md and README.md:
 *   - fenced code blocks (with `$ ` prompts, leading `VAR=value` prefixes,
 *     `node bin/vant.js` forms, backslash continuations, `$(...)` command
 *     substitutions and shell separators);
 *   - inline code spans whose whole text starts with the invocation;
 *   - standalone backticked flags (external tool/script flags are separated
 *     from CLI flags; the one documented CLI flag missing from every routed
 *     command, `--raw`, carries an explicit recorded disposition).
 * Runtime message scanning reads string literals from bin/*.js and lib/*.js;
 * a minimal JS tokenizer ignores comments and keeps prose quotes distinct from
 * code, so flags named only in error/help text cannot vouch for themselves.
 * Help card scanning checks every flag in bin/help.js against its card command.
 * Prose mentions of the word `vant` are not invocations and are skipped.
 *
 * A second check keeps the help surface complete: every routed, inline and
 * built-in command has a card in bin/help.js, every routed command has at
 * least one fenced example somewhere in docs/ or README.md, and flags named
 * in bin/help.js cards exist for the command they describe. Existing gates
 * already require a description row for each command
 * (`scripts/check-cli-coverage.js`) and a usage refusal for bad input
 * (`tests/wave-v22-bad-input.test.js`); this suite closes the example,
 * subcommand, flag-existence and help-card half.
 *
 * Self-checks at the bottom prove the parser has teeth: synthetic text with
 * a fictional command, flag or subcommand must produce findings, and a valid
 * control must produce none.
 *
 * Run: node tests/docs-cli-command-coverage.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const README = path.join(ROOT, 'README.md');
const VANT_SRC = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n').slice(0, 8).join('\n    '));
    }
}

// ---------------------------------------------------------------------------
// Truth: routed commands and their declared flags
// ---------------------------------------------------------------------------

/** Commands in the dispatcher COMMANDS table: name -> bin file or null. */
function dispatcherCommands(src) {
    const start = src.indexOf('const COMMANDS = {');
    const end = src.indexOf('\n};', start);
    assert.ok(start !== -1 && end !== -1, 'could not find the COMMANDS table in bin/vant.js');
    const map = new Map();
    for (const line of src.slice(start, end).split('\n')) {
        const m = line.match(/^\s*['"]?([a-z][a-z0-9-]*)['"]?\s*:\s*(?:'([^']+\.js)'|null)\s*,?/);
        if (m) map.set(m[1], m[2] || null);
    }
    return map;
}

/** Inline commands the dispatcher handles without a COMMANDS entry. */
function inlineCommands(src) {
    const m = src.match(/const _inlineCommands = new Set\(\[([^\]]+)\]\)/);
    assert.ok(m, 'could not find _inlineCommands in bin/vant.js');
    return [...m[1].matchAll(/'([a-z][a-z0-9-]*)'/g)].map((x) => x[1]);
}

const ROUTED = dispatcherCommands(VANT_SRC);
for (const name of inlineCommands(VANT_SRC)) if (!ROUTED.has(name)) ROUTED.set(name, null);
// Static built-ins handled before routing (help/version and their flag forms).
const BUILTINS = new Set(['help', 'version']);
const TOP_FLAGS = new Set(['--help', '-h', '--version', '-v', '--brain']);
// Commands whose first positional argument is a value (query, file, key, ...),
// not a subcommand. They can still have subcommands, but a bare value must not
// be mistaken for an unknown subcommand.
const VALUE_FIRST = new Set(['search', 'rerank', 'load', 'compress', 'erase', 'learn',
    'remember', 'address', 'locate', 'verify', 'help']);

/**
 * Minimal JS tokenizer for the flag-truth scan. Comments are skipped and
 * strings, template chunks and regex literals are returned with line numbers,
 * so a flag in prose/usage/error text is never mistaken for a flag the parser
 * actually reads. It only needs literals and adjacent tokens, not an AST.
 */
function scanJsTokens(src) {
    const tokens = [];
    let i = 0;
    let line = 1;
    let prev = null;
    const len = src.length;
    const idStart = /[A-Za-z_$]/;
    const idPart = /[A-Za-z0-9_$]/;

    function push(type, value, tokLine) {
        tokens.push({ type, value, line: tokLine });
        prev = { type, value };
    }
    function regexAllowed() {
        if (!prev) return true;
        if (prev.type === 'ident') {
            return /^(?:return|throw|case|delete|typeof|void|instanceof|in|of|new|do|else|yield|await)$/.test(prev.value);
        }
        if (prev.type === 'punct') return !/^(?:\)|\]|\}|\+\+|--)$/.test(prev.value) && prev.value !== '.';
        return false;
    }
    function readEscape() {
        const c = src[i++];
        if (c === undefined) return { text: '', lines: 0 };
        if (c === 'n') return { text: '\n', lines: 0 };
        if (c === 'r') return { text: '\r', lines: 0 };
        if (c === 't') return { text: '\t', lines: 0 };
        if (c === 'b') return { text: '\b', lines: 0 };
        if (c === 'f') return { text: '\f', lines: 0 };
        if (c === 'v') return { text: '\v', lines: 0 };
        if (c === '0') return { text: '\0', lines: 0 };
        if (c === '\n') return { text: '', lines: 1 };
        if (c === '\r') { if (src[i] === '\n') i++; return { text: '', lines: 1 }; }
        if (c === 'x') {
            const h = src.slice(i, i + 2);
            if (/^[0-9a-fA-F]{2}$/.test(h)) { i += 2; return { text: String.fromCharCode(parseInt(h, 16)), lines: 0 }; }
            return { text: 'x', lines: 0 };
        }
        if (c === 'u') {
            if (src[i] === '{') {
                const close = src.indexOf('}', i + 1);
                if (close !== -1) {
                    const h = src.slice(i + 1, close);
                    if (/^[0-9a-fA-F]+$/.test(h)) { i = close + 1; return { text: String.fromCodePoint(parseInt(h, 16)), lines: 0 }; }
                }
            }
            const h = src.slice(i, i + 4);
            if (/^[0-9a-fA-F]{4}$/.test(h)) { i += 4; return { text: String.fromCharCode(parseInt(h, 16)), lines: 0 }; }
            return { text: 'u', lines: 0 };
        }
        return { text: c, lines: 0 };
    }
    function scanTemplate() {
        const startLine = line;
        let chunkLine = startLine;
        let buf = '';
        i++;
        while (i < len) {
            const c = src[i];
            if (c === '`') {
                if (buf.length) push('string', buf, chunkLine);
                i++;
                return;
            }
            if (c === '\\') {
                i++;
                const esc = readEscape();
                buf += esc.text;
                line += esc.lines;
                continue;
            }
            if (c === '$' && src[i + 1] === '{') {
                if (buf.length) push('string', buf, chunkLine);
                buf = '';
                i += 2;
                let depth = 1;
                while (i < len && depth > 0) {
                    const e = src[i];
                    if (e === '/' && src[i + 1] === '/') {
                        i += 2;
                        while (i < len && src[i] !== '\n') i++;
                        continue;
                    }
                    if (e === '/' && src[i + 1] === '*') {
                        i += 2;
                        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                            if (src[i] === '\n') line++;
                            i++;
                        }
                        i += 2;
                        continue;
                    }
                    if (e === "'" || e === '"') {
                        const q = e;
                        i++;
                        while (i < len) {
                            if (src[i] === '\\') { i += 2; continue; }
                            if (src[i] === q) { i++; break; }
                            if (src[i] === '\n') line++;
                            i++;
                        }
                        continue;
                    }
                    if (e === '`') {
                        i++;
                        while (i < len && src[i] !== '`') {
                            if (src[i] === '\\') { i += 2; continue; }
                            if (src[i] === '\n') line++;
                            i++;
                        }
                        i++;
                        continue;
                    }
                    if (e === '{') depth++;
                    else if (e === '}') depth--;
                    if (e === '\n') line++;
                    i++;
                }
                chunkLine = line;
                continue;
            }
            if (c === '\n') line++;
            buf += c;
            i++;
        }
        if (buf.length) push('string', buf, chunkLine);
    }

    while (i < len) {
        const c = src[i];
        if (c === '\n') { line++; i++; continue; }
        if (/\s/.test(c)) { i++; continue; }
        if (c === '#' && i === 0 && src[1] === '!') {
            while (i < len && src[i] !== '\n') i++;
            continue;
        }
        if (c === '/' && src[i + 1] === '/') {
            i += 2;
            while (i < len && src[i] !== '\n') i++;
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            i += 2;
            while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') line++;
                i++;
            }
            i += 2;
            continue;
        }
        if (c === "'" || c === '"') {
            const q = c;
            const startLine = line;
            i++;
            let val = '';
            while (i < len) {
                const ch = src[i];
                if (ch === q) { i++; break; }
                if (ch === '\\') {
                    i++;
                    const esc = readEscape();
                    val += esc.text;
                    line += esc.lines;
                    continue;
                }
                if (ch === '\n') line++;
                val += ch;
                i++;
            }
            push('string', val, startLine);
            continue;
        }
        if (c === '`') { scanTemplate(); continue; }
        if (c === '/' && regexAllowed()) {
            const startLine = line;
            let pat = '';
            let inClass = false;
            i++;
            while (i < len) {
                const ch = src[i];
                if (ch === '\\') { pat += ch + (src[i + 1] || ''); i += 2; continue; }
                if (ch === '[') inClass = true;
                else if (ch === ']') inClass = false;
                if (ch === '/' && !inClass) { i++; break; }
                if (ch === '\n') line++;
                pat += ch;
                i++;
            }
            while (i < len && /[A-Za-z]/.test(src[i])) i++;
            push('regex', pat, startLine);
            continue;
        }
        if (idStart.test(c)) {
            const start = i;
            while (i < len && idPart.test(src[i])) i++;
            push('ident', src.slice(start, i), line);
            continue;
        }
        if (/[0-9]/.test(c)) {
            i++;
            while (i < len && /[0-9A-Za-z_.]/.test(src[i])) i++;
            prev = { type: 'value', value: '0' };
            continue;
        }
        const two = src.slice(i, i + 2);
        if (['=>', '===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--'].includes(two)) {
            push('punct', two, line);
            i += 2;
            continue;
        }
        push('punct', c, line);
        i++;
    }
    return tokens;
}

const HELPER_FLAG_RE = /^(?:_[A-Za-z0-9_]*)?(?:flag|flagValue|flagVal|getArg|keyvals|has|hasFlag|argFlag|argValue|optionValue|opt)$/i;
const FLAG_EXACT_RE = /^(?:--[A-Za-z][A-Za-z0-9_-]*|-[A-Za-z])$/;

function addRegexFlags(pattern, flags) {
    for (const m of String(pattern).matchAll(/(?<![\w-])(--[A-Za-z][A-Za-z0-9_-]*)/g)) flags.add(m[1]);
    for (const m of String(pattern).matchAll(/--\((?::\?)?([^()]+)\)/g)) {
        for (const alt of m[1].split('|')) {
            const name = alt.trim();
            if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) flags.add('--' + name);
        }
    }
    for (const m of String(pattern).matchAll(/(^|[^A-Za-z0-9_-])-([A-Za-z])(?![A-Za-z0-9_-])/g)) flags.add('-' + m[2]);
}

function findMatchingBrace(src, open) {
    let depth = 0;
    let quote = null;
    for (let i = open; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i++; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return i; }
    }
    return -1;
}

/** Flags a source file actually reads/accepts, never flags mentioned only in prose. */
function extractExecFlagsFromSource(src) {
    const flags = new Set();
    const tokens = scanJsTokens(src);
    for (let idx = 0; idx < tokens.length; idx++) {
        const t = tokens[idx];
        if (t.type === 'string') {
            if (FLAG_EXACT_RE.test(t.value)) flags.add(t.value);
            const p1 = tokens[idx - 1];
            const p2 = tokens[idx - 2];
            if (p1 && p1.type === 'punct' && p1.value === '(' && p2 && p2.type === 'ident' && HELPER_FLAG_RE.test(p2.value)) {
                const v = t.value;
                if (FLAG_EXACT_RE.test(v)) flags.add(v);
                else if (/^[A-Za-z]$/.test(v)) flags.add('-' + v.toLowerCase());
                else if (/^[A-Za-z][A-Za-z0-9-]*$/.test(v)) flags.add('--' + v);
            }
        } else if (t.type === 'regex') {
            addRegexFlags(t.value, flags);
        }
    }
    // Spec tables (e.g. COMMAND_SPECS, TRAVELER_SPECS) declare flags as keys or short letters.
    for (const m of src.matchAll(/\b(?:const|let|var)\s+[A-Z][A-Z0-9_]*SPECS?\s*=\s*\{/g)) {
        const open = src.indexOf('{', m.index);
        const close = findMatchingBrace(src, open);
        if (close === -1) continue;
        const block = src.slice(open + 1, close);
        for (const inner of block.matchAll(/([a-z][a-z0-9-]*)\s*:\s*\{([^{}]*)\}/g)) {
            for (const pair of inner[2].matchAll(/([a-z][a-z0-9-]*)\s*:\s*(['"])(--?[A-Za-z][A-Za-z0-9_-]*|[a-z])\2/g)) {
                const val = pair[3];
                if (val.startsWith('-')) flags.add(val);
                else if (/^[a-z]$/.test(val)) flags.add('-' + val);
                flags.add('--' + pair[1]);
            }
        }
    }
    return flags;
}

const BIN_FLAG_CACHE = new Map();
function fileExecFlags(file) {
    if (BIN_FLAG_CACHE.has(file)) return BIN_FLAG_CACHE.get(file);
    const src = binSource(file);
    const flags = extractExecFlagsFromSource(src);
    // security's `metrics` subcommand delegates argv parsing to lib/metrics-report.js.
    if (file === 'security.js' && /require\(['"]\.\.\/lib\/metrics-report\.js['"]\)/.test(src)) {
        const p = path.join(ROOT, 'lib', 'metrics-report.js');
        if (fs.existsSync(p)) {
            for (const f of extractExecFlagsFromSource(fs.readFileSync(p, 'utf8'))) flags.add(f);
        }
    }
    BIN_FLAG_CACHE.set(file, flags);
    return flags;
}

/** The flag set a command's own source accepts (plus dispatcher-wide flags). */
function flagsForCommand(name, map) {
    const allowed = new Set(TOP_FLAGS);
    const binFiles = [];
    const file = map.get(name);
    if (file) binFiles.push(file);
    if (!file) {
        binFiles.push('vant.js');
        const own = path.join(ROOT, 'bin', name + '.js');
        if (fs.existsSync(own)) binFiles.push(name + '.js');
    }
    for (const b of binFiles) for (const f of fileExecFlags(b)) allowed.add(f);
    return allowed;
}

const BIN_SOURCE_CACHE = new Map();
function binSource(file) {
    if (!BIN_SOURCE_CACHE.has(file)) {
        const p = path.join(ROOT, 'bin', file);
        BIN_SOURCE_CACHE.set(file, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
    }
    return BIN_SOURCE_CACHE.get(file);
}

const GLOBAL_FLAGS = new Set(TOP_FLAGS);
for (const name of [...ROUTED.keys(), ...BUILTINS]) {
    for (const f of flagsForCommand(name, ROUTED)) GLOBAL_FLAGS.add(f);
}

/** Source text of the bin(s) that handle a command, including delegating bins. */
function sourceForCommand(name, map) {
    const binFiles = [];
    const file = map.get(name);
    if (file) binFiles.push(file);
    else {
        binFiles.push('vant.js');
        if (fs.existsSync(path.join(ROOT, 'bin', name + '.js'))) binFiles.push(name + '.js');
    }
    return binFiles.map(binSource).join('\n');
}

function commandHasSubcommand(name, token, map) {
    const src = sourceForCommand(name, map);
    const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[^A-Za-z0-9_-])' + esc + '(?:$|[^A-Za-z0-9_-])').test(src);
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/** Remove an unquoted shell comment (`#` at start or after whitespace). */
function stripComment(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === '\\' && quote === '"') { i++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    return line;
}

/** Split shell command line on &&, ||, ; and | outside quotes and $(...). */
function splitShell(line) {
    const parts = [];
    let cur = '';
    let quote = null;
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            cur += ch;
            if (ch === '\\' && quote === '"' && i + 1 < line.length) { cur += line[++i]; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
        if (ch === '$' && line[i + 1] === '(') { depth++; cur += ch; continue; }
        if (ch === ')' && depth > 0) { depth--; cur += ch; continue; }
        if (depth === 0 && ch === ';') { parts.push(cur); cur = ''; continue; }
        if (depth === 0 && (ch === '&' || ch === '|') && line[i + 1] === ch) {
            parts.push(cur); cur = ''; i++; continue;
        }
        if (depth === 0 && ch === '|') { parts.push(cur); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts.map((p) => p.trim()).filter(Boolean);
}

/** Shell-like tokenizer that records whether each token was quoted. */
function tokenize(str) {
    const tokens = [];
    let cur = '';
    let quote = null;
    let quoted = false;
    let has = false;
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (quote) {
            if (ch === quote) { quote = null; continue; }
            if (ch === '\\' && quote === '"' && i + 1 < str.length) { cur += str[++i]; continue; }
            cur += ch;
            continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; quoted = true; has = true; continue; }
        if (ch === '\\' && i + 1 < str.length) { cur += str[++i]; has = true; continue; }
        if (/\s/.test(ch)) {
            if (has) { tokens.push({ value: cur, quoted }); cur = ''; quoted = false; has = false; }
            continue;
        }
        cur += ch;
        has = true;
    }
    if (has) tokens.push({ value: cur, quoted });
    return tokens;
}

/** Strip a leading prompt and leading VAR=value prefixes. */
function stripPrefix(segment) {
    let s = segment.trim();
    s = s.replace(/^\$\s+/, '');
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/;
    while (assign.test(s)) s = s.replace(assign, '');
    return s;
}

/** True when a string is shaped like a vant invocation (after prefixes). */
function isInvocation(s) {
    return /^(?:vant(?:\s|$)|node\s+bin\/vant\.js(?:\s|$)|npx\s+vant(?:\s|$))/.test(s);
}

/**
 * Extract command/flag facts from one shell line.
 * Returns { invocations: [{ command, flags, text }], findings: [...] }.
 */
function scanShellLine(line, file, lineNo, map) {
    const result = { invocations: [], findings: [] };
    const clean = stripComment(String(line || ''));
    const segments = [];
    for (const seg of splitShell(clean)) {
        // Unwrap `NAME=$(vant ...)` command substitutions.
        const sub = seg.match(/^[A-Za-z_][A-Za-z0-9_]*=\$\((.*)\)$/);
        if (sub) segments.push(sub[1].trim());
        else segments.push(seg);
    }
    for (const raw of segments) {
        const text = stripPrefix(raw);
        if (!isInvocation(text)) continue;
        const tokens = tokenize(text);
        if (!tokens.length) continue;
        let i = 0;
        const head = tokens[0].value;
        if (head === 'node') { i = 2; } // node bin/vant.js
        else if (head === 'npx') { i = 2; } // npx vant
        else { i = 1; } // vant
        const afterHead = tokens.slice(i);
        if (!afterHead.length) continue; // bare `vant` / `vant --help` handled as top-level

        let cmd = null;
        const preFlags = [];
        let j = 0;
        for (; j < afterHead.length; j++) {
            const t = afterHead[j];
            if (t.quoted) break;
            if (t.value === '--brain') { preFlags.push(t.value); j++; continue; }
            if (t.value.startsWith('--brain=')) { preFlags.push('--brain'); continue; }
            if (t.value.startsWith('-')) { preFlags.push(t.value); continue; }
            cmd = t.value;
            j++;
            break;
        }
        for (const pf of preFlags) {
            const base = pf.includes('=') ? pf.slice(0, pf.indexOf('=')) : pf;
            if (!TOP_FLAGS.has(base)) {
                result.findings.push({ code: 'unknown-top-flag', file, line: lineNo, message: 'unknown top-level flag `' + pf + '` in docs' });
            }
        }
        if (!cmd) continue;
        if (!/^[a-z][a-z0-9-]*$/.test(cmd)) continue; // placeholder such as <command>

        const flagTokens = [];
        for (const t of afterHead.slice(j)) {
            if (t.quoted) continue;
            const v = t.value;
            if (v === '--') break;
            if (/^--[A-Za-z][A-Za-z0-9_-]*(=.*)?$/.test(v)) flagTokens.push(v.includes('=') ? v.slice(0, v.indexOf('=')) : v);
            else if (/^-[A-Za-z]$/.test(v)) flagTokens.push(v);
        }
        result.invocations.push({ command: cmd, flags: flagTokens, file, line: lineNo });

        const known = map.has(cmd) || BUILTINS.has(cmd);
        if (!known) {
            result.findings.push({ code: 'unknown-command', file, line: lineNo, message: 'documented command `vant ' + cmd + '` is not routed by bin/vant.js' });
            continue;
        }
        const allowed = flagsForCommand(cmd, map);
        for (const f of flagTokens) {
            if (!allowed.has(f)) {
                result.findings.push({ code: 'unknown-flag', file, line: lineNo, message: 'documented flag `' + f + '` does not exist for `vant ' + cmd + '`' });
            }
        }
        // A literal first positional token is a subcommand unless the command
        // is value-first. Flags before the first positional hide whether the
        // next token is a subcommand or a flag value, so they skip this check.
        const first = afterHead[j];
        if (first && !first.quoted && !first.value.startsWith('-') &&
            /^[a-z][a-z0-9-]*$/.test(first.value) &&
            !VALUE_FIRST.has(cmd) && !commandHasSubcommand(cmd, first.value, map)) {
            result.findings.push({ code: 'unknown-subcommand', file, line: lineNo,
                message: 'documented subcommand `' + first.value + '` does not exist for `vant ' + cmd + '`' });
        }
    }
    return result;
}

/** Inline spans that are deliberately refused input, not documented commands. */
const INLINE_EXEMPTIONS = new Map([
    // VAF's word-stacking row shows `vant vant vant` as a blocked-pattern sample.
    ['docs/security/vaf.md', new Set(['vant vant vant'])],
    // Deliberate refusal / migration examples: the docs name these to say the
    // shape is gone or rejected, not as supported commands.
    ['docs/operations/audit-anchor.md', new Set(['vant audit verify'])],
    ['docs/dashboard/runbook-relay.md', new Set(['vant relay off'])],
    ['docs/operations/relay-playbook.md', new Set(['vant relay off'])],
    ['docs/security/airgap-propagation.md', new Set(['vant stego encode', 'vant stego decode'])],
    ['docs/reference/cli.md', new Set(['vant spawn frobnicate', 'vant branch frobnicate', 'vant compress --verbose'])],
]);

/** Collect all invocations from one markdown file (fences + inline code). */
function scanMarkdown(file, text, map) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const exempt = INLINE_EXEMPTIONS.get(rel) || new Set();
    const invocations = [];
    const findings = [];
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    let inFence = false;
    let buffer = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNo = i + 1;
        if (/^\s*(```|~~~)/.test(line)) {
            if (inFence && buffer !== null) {
                const r = scanShellLine(buffer, file, i + 1, map);
                invocations.push(...r.invocations); findings.push(...r.findings);
                buffer = null;
            }
            inFence = !inFence;
            continue;
        }
        if (inFence) {
            if (/\\\s*$/.test(line)) {
                buffer = (buffer === null ? '' : buffer + ' ') + line.replace(/\\\s*$/, '');
                continue;
            }
            const logical = buffer === null ? line : buffer + ' ' + line;
            buffer = null;
            const r = scanShellLine(logical, file, lineNo, map);
            invocations.push(...r.invocations); findings.push(...r.findings);
            continue;
        }
        for (const m of line.matchAll(/`([^`]+)`/g)) {
            const textSpan = m[1].trim();
            if (exempt.has(textSpan)) continue;
            if (!isInvocation(stripPrefix(textSpan))) continue;
            const r = scanShellLine(textSpan, file, lineNo, map);
            invocations.push(...r.invocations); findings.push(...r.findings);
        }
    }
    return { invocations, findings };
}

function markdownFiles() {
    const files = [];
    (function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (entry.name.endsWith('.md')) files.push(p);
        }
    })(DOCS);
    if (fs.existsSync(README)) files.push(README);
    const RELEASE = path.join(ROOT, 'release');
    if (fs.existsSync(RELEASE)) {
        for (const entry of fs.readdirSync(RELEASE, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.isFile() && entry.name.endsWith('.md')) files.push(path.join(RELEASE, entry.name));
        }
    }
    return files;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const files = markdownFiles();
const allInvocations = [];
const allFindings = [];
const fencedCommands = new Set();

for (const file of files) {
    const rel = path.relative(ROOT, file);
    const text = fs.readFileSync(file, 'utf8');
    const r = scanMarkdown(file, text, ROUTED);
    allInvocations.push(...r.invocations);
    allFindings.push(...r.findings);
    // Fenced examples: every invocation inside a code fence counts.
    let inFence = false;
    let buffer = null;
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(```|~~~)/.test(line)) {
            if (inFence && buffer !== null) {
                const rr = scanShellLine(buffer, rel, i + 1, ROUTED);
                for (const inv of rr.invocations) fencedCommands.add(inv.command);
                buffer = null;
            }
            inFence = !inFence;
            continue;
        }
        if (!inFence) continue;
        if (/\\\s*$/.test(line)) { buffer = (buffer === null ? '' : buffer + ' ') + line.replace(/\\\s*$/, ''); continue; }
        const logical = buffer === null ? line : buffer + ' ' + line;
        buffer = null;
        const rr = scanShellLine(logical, rel, i + 1, ROUTED);
        for (const inv of rr.invocations) fencedCommands.add(inv.command);
    }
}

const HELP_SRC = fs.readFileSync(path.join(ROOT, 'bin', 'help.js'), 'utf8');

function helpCardKeys() {
    const set = new Set();
    for (const m of HELP_SRC.matchAll(/^ {4}['"]?([a-zA-Z0-9-]+)['"]?\s*:\s*\{/gm)) set.add(m[1]);
    return set;
}

function scanHelpSurface() {
    const findings = [];
    const lines = HELP_SRC.split('\n');
    let refs = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(?:\/\/|\*)/.test(line)) continue;
        const text = line.replace(/\\n/g, ' ');
        const refRe = /\bvant\s+([a-z][a-z0-9-]*)\b/g;
        let m;
        while ((m = refRe.exec(text)) !== null) {
            const verb = m[1];
            if (!ROUTED.has(verb) && !BUILTINS.has(verb)) continue;
            refs++;
            const tailStart = m.index + m[0].length;
            const next = text.slice(tailStart).search(/\bvant\s+[a-z][a-z0-9-]*\b/);
            const rest = next === -1 ? text.slice(tailStart) : text.slice(tailStart, tailStart + next);
            const segment = rest.split(/[`'"]/)[0];
            const flags = [...segment.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((x) => '--' + x[1]);
            if (!flags.length) continue;
            const allowed = new Set([...TOP_FLAGS, ...flagsForCommand(verb, ROUTED)]);
            for (const f of flags) {
                if (!allowed.has(f)) {
                    findings.push({ file: 'bin/help.js', line: i + 1,
                        message: 'help card flag `' + f + '` does not exist for `vant ' + verb + '`' });
                }
            }
        }
        if (/^\s*usage:\s*/.test(line)) {
            for (const um of line.matchAll(/\bvant\s+([a-z][a-z0-9-]*)\b/g)) {
                const verb = um[1];
                if (!ROUTED.has(verb) && !BUILTINS.has(verb)) {
                    findings.push({ file: 'bin/help.js', line: i + 1,
                        message: 'help card usage names unknown command `vant ' + verb + '`' });
                }
            }
        }
    }
    return { findings, refs };
}

const helpSurface = scanHelpSurface();

// ---------------------------------------------------------------------------
// Help cards, runtime help/error text, and standalone documented flags
// ---------------------------------------------------------------------------

const BIN_OWNERS = new Map();
for (const [cmd, file] of ROUTED) {
    if (!file) continue;
    if (!BIN_OWNERS.has(file)) BIN_OWNERS.set(file, []);
    BIN_OWNERS.get(file).push(cmd);
}

/** Every flag named in a help card belongs to that card's command or a named command. */
function scanHelpCards(helpSource = HELP_SRC) {
    const findings = [];
    let commandRefs = 0;
    let flagRefs = 0;
    let card = null;
    const lines = String(helpSource).split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const head = line.match(/^ {4}['"]?([a-zA-Z0-9-]+)['"]?\s*:\s*\{/);
        if (head) { card = head[1]; continue; }
        if (!card) continue;
        if (/^\s*(?:\/\/|\*)/.test(line)) continue;
        const text = line.replace(/\\n/g, ' ');
        const refs = [];
        const refRe = /\bvant\s+([a-z][a-z0-9-]*)\b/g;
        let rm;
        while ((rm = refRe.exec(text)) !== null) {
            const cmd = rm[1];
            if (ROUTED.has(cmd) || BUILTINS.has(cmd)) {
                refs.push({ idx: rm.index, cmd });
                commandRefs++;
            } else if (/^\s*usage:\s*/.test(text)) {
                findings.push({ code: 'unknown-help-command', file: 'bin/help.js', line: i + 1,
                    message: 'help card usage names unknown command `vant ' + cmd + '`' });
            }
        }
        const flagRe = /(?<![\w-])(--[A-Za-z][A-Za-z0-9_-]*|-[A-Za-z])(?![\w-])/g;
        const optionLine = /^\s*(?:-[A-Za-z](?:,|\s)|--[A-Za-z])/.test(text);
        let fm;
        while ((fm = flagRe.exec(text)) !== null) {
            const f = fm[1];
            if (TOP_FLAGS.has(f)) continue;
            if (externalCommandBefore(text, fm.index)) continue;
            let chosen = null;
            for (let k = refs.length - 1; k >= 0; k--) {
                if (refs[k].idx < fm.index) { chosen = refs[k].cmd; break; }
            }
            if (!chosen && refs.length && !optionLine) chosen = refs[0].cmd;
            if (!chosen) chosen = card;
            if (!ROUTED.has(chosen) && !BUILTINS.has(chosen)) continue;
            flagRefs++;
            if (!flagsForCommand(chosen, ROUTED).has(f)) {
                findings.push({ code: 'unknown-help-flag', file: 'bin/help.js', line: i + 1,
                    message: 'help card flag `' + f + '` does not exist for `vant ' + chosen + '`' });
            }
        }
    }
    return { findings, commandRefs, flagRefs };
}

/** True when the flag at idx follows an external command example (git/node/npm/...). */
function externalCommandBefore(line, idx) {
    const prefix = line.slice(0, idx);
    let cut = 0;
    for (const sep of [';', '|', '&', '`']) {
        const p = prefix.lastIndexOf(sep);
        if (p >= cut) cut = p + 1;
    }
    const segment = prefix.slice(cut);
    return /\b(?:git|node|npm|npx|gh|docker|curl|bash|sh)(?:'s)?\s+/i.test(segment);
}

const RUNTIME_MSG_RE = /(?:\bvant\b|\busage\s*:|\bunknown\b|\binvalid\b|\boption|\bflag|\bargument|\brefus|\berror\b|\bneeds?\b|\brequires?\b|\bmust\b|\bcannot\b|\bmissing\b|\bexpected\b|\bchoose\b|\brerun\b|\bcommand\b|\bexample\b|\bknown\b|\bsupported\b|\buse\b|\boptions\b|\bwithout\b)/i;

/**
 * Scan runtime string literals in a bin/lib source for `vant <cmd>` and flag
 * names in help/error/usage text. Flags are checked against the command named
 * on the line, else the bin file's routed command, else the CLI's flag union.
 */
function scanRuntimeSource(rel, src) {
    const findings = [];
    let commandRefs = 0;
    let flagMentions = 0;
    const isBin = rel.startsWith('bin/');
    const base = path.basename(rel);
    const owners = BIN_OWNERS.get(base) || [];
    const ownerFlags = new Set();
    if (isBin && owners.length) {
        for (const o of owners) for (const f of flagsForCommand(o, ROUTED)) ownerFlags.add(f);
    }
    const fallbackFileFlagSet = () => {
        if (isBin) {
            if (owners.length) return ownerFlags;
            const name = base.replace(/\.js$/, '');
            if (ROUTED.has(name) || BUILTINS.has(name)) return flagsForCommand(name, ROUTED);
        }
        return GLOBAL_FLAGS;
    };
    if (!src.includes('-')) return { findings, commandRefs, flagMentions };
    for (const token of scanJsTokens(src)) {
        if (token.type !== 'string') continue;
        const value = token.value;
        if (!value || !value.includes('-') || !/\s/.test(value) || !RUNTIME_MSG_RE.test(value)) continue;
        const valueLines = value.split('\n');
        for (let li = 0; li < valueLines.length; li++) {
            const line = valueLines[li];
            if (!line.trim()) continue;
            const lineNo = token.line + li;
            const refs = [];
            const refRe = /\bvant\s+([a-z][a-z0-9-]*)\b/g;
            let rm;
            while ((rm = refRe.exec(line)) !== null) {
                const cmd = rm[1];
                if (!ROUTED.has(cmd) && !BUILTINS.has(cmd)) {
                    const after = line.slice(rm.index + rm[0].length).replace(/^[ \t]+/, '');
                    const usageLike = /^\s*(?:\$\s*)?(?:usage:\s*)?vant\s/i.test(line) || /^\s*usage\s*:/i.test(line);
                    if (/^(?:--[A-Za-z]|\[)/.test(after) || (after === '' && usageLike)) {
                        commandRefs++;
                        findings.push({ code: 'unknown-runtime-command', file: rel, line: lineNo,
                            message: 'runtime message names unknown command `vant ' + cmd + '`: ' + line.trim().slice(0, 140) });
                    }
                    continue;
                }
                refs.push({ idx: rm.index, cmd });
                commandRefs++;
            }
            const flagRe = /(?<![\w-])(--[A-Za-z][A-Za-z0-9_-]*|-[A-Za-z])(?![\w-])/g;
            const optionLine = /^\s*(?:-[A-Za-z](?:,|\s)|--[A-Za-z])/.test(line);
            let fm;
            while ((fm = flagRe.exec(line)) !== null) {
                const f = fm[1];
                if (TOP_FLAGS.has(f)) continue;
                if (externalCommandBefore(line, fm.index)) continue;
                let chosen = null;
                for (let k = refs.length - 1; k >= 0; k--) {
                    if (refs[k].idx < fm.index) { chosen = refs[k].cmd; break; }
                }
                if (!chosen && refs.length && !optionLine) chosen = refs[0].cmd;
                const allowed = chosen ? flagsForCommand(chosen, ROUTED) : fallbackFileFlagSet();
                flagMentions++;
                if (!allowed.has(f)) {
                    findings.push({ code: 'unknown-runtime-flag', file: rel, line: lineNo, flag: f,
                        message: 'runtime message names flag `' + f + '` that does not exist for ' +
                            (chosen ? '`vant ' + chosen + '`' : rel) + ': ' + line.trim().slice(0, 140) });
                }
            }
        }
    }
    return { findings, commandRefs, flagMentions };
}

/** Standalone backticked flags in docs prose (e.g. `--raw`) must exist somewhere in the CLI. */
const NON_CLI_DOC_FLAG_MENTIONS = new Set([
    '--allow-admin-bypass', '--allow-code', '--allow-missing-npm-attestation', '--allowed',
    '--anchor', '--clean', '--clobber', '--deep', '--dir', '--env-file', '--forbidden', '--full',
    '--gh', '--grep', '--ignore-scripts', '--latest', '--local', '--max-http-header-size',
    '--min-score', '--modules', '--nc-store', '--no-auto-nc', '--no-sync', '--now', '--offline',
    '--prerelease', '--probe', '--provenance-check', '--read-only', '--require', '--require-new',
    '--stamp-fs', '--write'
]);
const DOCUMENTED_MISSING_FLAGS = new Map([
    ['--raw', {
        docs: ['docs/security/index.md', 'docs/security/threat-model.md'],
        runtime: ['lib/term.js'],
        owner: 'lib/term.js + bin/vant.js dispatcher gate; terminal-hygiene slice #604 (VANT lane)'
    }]
]);

function scanDocStandaloneFlags() {
    const findings = [];
    const knownMissing = [];
    let checked = 0;
    for (const file of files) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        if (!rel.startsWith('docs/') && rel !== 'README.md') continue;
        const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
        let inFence = false;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
            if (inFence) continue;
            for (const m of line.matchAll(/`([^`]+)`/g)) {
                const tok = m[1].trim();
                if (!/^--[A-Za-z][A-Za-z0-9_-]*$/.test(tok)) continue;
                checked++;
                if (GLOBAL_FLAGS.has(tok) || NON_CLI_DOC_FLAG_MENTIONS.has(tok)) continue;
                const known = DOCUMENTED_MISSING_FLAGS.get(tok);
                if (known && known.docs.includes(rel)) {
                    knownMissing.push({ flag: tok, file: rel, line: i + 1 });
                    continue;
                }
                findings.push({ code: 'unknown-doc-flag', file: rel, line: i + 1,
                    message: 'documented standalone flag `' + tok + '` does not exist in any CLI command' });
            }
        }
    }
    return { findings, knownMissing, checked };
}

/** Flags backticked next to a command-shaped inline span (table rows, prose). */
function scanDocRefFlags() {
    const findings = [];
    let checked = 0;
    for (const file of files) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        if (!rel.startsWith('docs/') && rel !== 'README.md') continue;
        const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
        let inFence = false;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
            if (inFence) continue;
            if (!/^\s*\|/.test(line)) continue; // table rows: command in one cell, its flags in the row
            const refs = [];
            const flagSpans = [];
            for (const m of line.matchAll(/`([^`]+)`/g)) {
                const t = m[1].trim();
                const rm = /^vant\s+([a-z][a-z0-9-]*)\b/.exec(t);
                if (rm && (ROUTED.has(rm[1]) || BUILTINS.has(rm[1]))) {
                    refs.push({ idx: m.index, cmd: rm[1] });
                    continue;
                }
                if (/^--[A-Za-z][A-Za-z0-9_-]*$/.test(t)) flagSpans.push({ idx: m.index, flag: t });
            }
            if (!refs.length) continue;
            for (const fs of flagSpans) {
                if (TOP_FLAGS.has(fs.flag)) continue;
                if (externalCommandBefore(line, fs.idx)) continue;
                let chosen = null;
                for (let k = refs.length - 1; k >= 0; k--) {
                    if (refs[k].idx < fs.idx) { chosen = refs[k].cmd; break; }
                }
                if (!chosen) continue;
                checked++;
                if (!flagsForCommand(chosen, ROUTED).has(fs.flag)) {
                    findings.push({ code: 'unknown-doc-ref-flag', file: rel, line: i + 1,
                        message: 'documented flag `' + fs.flag + '` does not exist for `vant ' + chosen + '`' });
                }
            }
        }
    }
    return { findings, checked };
}

const helpCards = scanHelpCards();
const runtime = { findings: [], commandRefs: 0, flagMentions: 0, files: 0 };
for (const dir of ['bin', 'lib']) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.js') || (dir === 'bin' && entry.name === 'help.js')) continue;
        const rel = dir + '/' + entry.name;
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const r = scanRuntimeSource(rel, src);
        runtime.findings.push(...r.findings);
        runtime.commandRefs += r.commandRefs;
        runtime.flagMentions += r.flagMentions;
        runtime.files++;
    }
}
const standaloneDocs = scanDocStandaloneFlags();
const proseRefs = scanDocRefFlags();

const knownRuntimeMissing = runtime.findings.filter((f) => {
    const known = f.flag && DOCUMENTED_MISSING_FLAGS.get(f.flag);
    return f.code === 'unknown-runtime-flag' && known && known.runtime.includes(f.file);
});
const runtimeIssues = runtime.findings.filter((f) => !knownRuntimeMissing.includes(f));

console.log('\nDocumented CLI command and flag coverage (T1258-VANT-KCQ36)\n');

check('every documented `vant` command exists in the dispatcher', () => {
    const bad = allFindings.filter((f) => f.code === 'unknown-command');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'unknown documented commands:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('every documented flag exists in its command', () => {
    const bad = allFindings.filter((f) => f.code === 'unknown-flag' || f.code === 'unknown-top-flag');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'unknown documented flags:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('every documented subcommand exists in its command', () => {
    const bad = allFindings.filter((f) => f.code === 'unknown-subcommand');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'unknown documented subcommands:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('the scan found real invocations and flags (not an empty pass)', () => {
    assert.ok(allInvocations.length >= 1000, 'expected 1000+ documented invocations, found ' + allInvocations.length);
    const flagCount = allInvocations.reduce((n, inv) => n + inv.flags.length, 0);
    assert.ok(flagCount >= 300, 'expected 300+ documented flag tokens, found ' + flagCount);
    assert.ok(allInvocations.some((inv) => inv.command === 'health' && inv.flags.includes('--json')),
        'control invocation vant health --json was not found');
});

check('every routed command has a fenced example in docs or README', () => {
    const missing = [...ROUTED.keys(), ...BUILTINS].filter((c) => !fencedCommands.has(c)).sort();
    assert.deepStrictEqual(missing, [],
        'commands with no fenced example: ' + missing.join(', '));
});

check('every routed, inline and built-in command has a help card in bin/help.js', () => {
    const keys = helpCardKeys();
    const missing = [...ROUTED.keys(), ...BUILTINS].filter((c) => !keys.has(c)).sort();
    assert.deepStrictEqual(missing, [],
        'commands with no help card in bin/help.js: ' + missing.join(', '));
});

check('bin/help.js cards and banner name only real commands and flags', () => {
    assert.ok(helpSurface.refs >= 50, 'help surface scanner found only ' + helpSurface.refs + ' command references');
    assert.deepStrictEqual(helpSurface.findings.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'stale help-card commands or flags:\n' + helpSurface.findings.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('every flag named in bin/help.js cards exists for its command', () => {
    const bad = helpCards.findings.filter((f) => f.code === 'unknown-help-flag' || f.code === 'unknown-help-command');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'stale help-card flags/commands:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('runtime help and error messages name only real commands', () => {
    const bad = runtime.findings.filter((f) => f.code === 'unknown-runtime-command');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'stale commands in runtime messages:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('runtime help and error messages name only flags their command accepts', () => {
    const bad = runtimeIssues.filter((f) => f.code === 'unknown-runtime-flag');
    assert.deepStrictEqual(bad.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'stale flags in runtime messages:\n' + bad.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('standalone documented flags exist in the CLI (with one recorded missing flag)', () => {
    assert.deepStrictEqual(standaloneDocs.findings.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'unknown standalone documented flags:\n' + standaloneDocs.findings.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
    assert.ok(standaloneDocs.knownMissing.some((x) => x.flag === '--raw'),
        'the documented missing --raw flag was not recorded; update DOCUMENTED_MISSING_FLAGS if it was fixed');
});

check('flags named beside command refs in docs prose/table rows exist for that command', () => {
    assert.deepStrictEqual(proseRefs.findings.map((f) => f.file + ':' + f.line + ' ' + f.message), [],
        'unknown documented command/flag references:\n' + proseRefs.findings.slice(0, 30).map((f) => '  ' + f.file + ':' + f.line + ' ' + f.message).join('\n'));
});

check('the runtime/help/standalone scans found real names (not an empty pass)', () => {
    assert.ok(runtime.files >= 100, 'expected 100+ bin/lib files scanned, found ' + runtime.files);
    assert.ok(runtime.commandRefs >= 50, 'expected 50+ runtime message command refs, found ' + runtime.commandRefs);
    assert.ok(runtime.flagMentions >= 100, 'expected 100+ runtime message flag mentions, found ' + runtime.flagMentions);
    assert.ok(helpCards.commandRefs >= 20 && helpCards.flagRefs >= 50,
        'help-card scan found only ' + helpCards.commandRefs + ' command refs / ' + helpCards.flagRefs + ' flag refs');
    assert.ok(standaloneDocs.checked >= 100, 'standalone docs scan found only ' + standaloneDocs.checked + ' flags');
    assert.ok(proseRefs.checked >= 10, 'prose/table ref scan found only ' + proseRefs.checked + ' flags');
});

check('the runtime message scanner catches a fictional command and flag (self-check)', () => {
    const bad = scanRuntimeSource('bin/metrics.js', "console.error('Usage: vant frobnicate --definitely-not-a-flag');");
    assert.ok(bad.findings.some((f) => f.code === 'unknown-runtime-command' && /frobnicate/.test(f.message)),
        'a fictional runtime command was accepted');
    assert.ok(bad.findings.some((f) => f.code === 'unknown-runtime-flag' && /--definitely-not-a-flag/.test(f.message)),
        'a fictional runtime flag was accepted');
    const control = scanRuntimeSource('bin/health.js', "console.error('Usage: vant health [--json]');");
    assert.deepStrictEqual(control.findings, [], 'a valid runtime message produced findings: ' + JSON.stringify(control.findings));
});

check('the executable flag extractor ignores flags mentioned only in prose (self-check)', () => {
    const src = "const usage = 'Usage: vant health [--not-real-flag]'; const parsed = opts.flag('real-option'); if (argv.includes('--json')) {}";
    const flags = extractExecFlagsFromSource(src);
    assert.ok(flags.has('--json'), 'a real parsed flag was missed');
    assert.ok(flags.has('--real-option'), 'a helper-parsed flag was missed');
    assert.ok(!flags.has('--not-real-flag'), 'a flag mentioned only in usage prose was accepted as parsed');
});

check('the help card scanner catches a fictional flag (self-check)', () => {
    const fake = "const COMMANDS = {\n    health: {\n        usage: 'vant health [--fake-flag]'\n    }\n};\n";
    const bad = scanHelpCards(fake);
    assert.ok(bad.findings.some((f) => f.code === 'unknown-help-flag' && /--fake-flag/.test(f.message)),
        'a fictional help-card flag was accepted');
    const good = "const COMMANDS = {\n    health: {\n        usage: 'vant health [--json]'\n    }\n};\n";
    assert.deepStrictEqual(scanHelpCards(good).findings, [], 'a valid help card produced findings');
});

check('the parser catches a fictional command, flag and subcommand (self-check)', () => {
    const fakeMap = new Map(ROUTED);
    const badCmd = scanMarkdown('fake.md', '```bash\nvant definitely-not-a-command --json\n```\n', fakeMap);
    assert.ok(badCmd.findings.some((f) => f.code === 'unknown-command' && /definitely-not-a-command/.test(f.message)),
        'a fictional command was accepted');
    const badFlag = scanMarkdown('fake.md', '```bash\nvant health --definitely-not-a-flag\n```\n', fakeMap);
    assert.ok(badFlag.findings.some((f) => f.code === 'unknown-flag' && /--definitely-not-a-flag/.test(f.message)),
        'a fictional flag on a real command was accepted');
    const badTop = scanMarkdown('fake.md', '```bash\nvant --definitely-not-a-top-flag health\n```\n', fakeMap);
    assert.ok(badTop.findings.some((f) => f.code === 'unknown-top-flag'),
        'a fictional top-level flag was accepted');
    const badSub = scanMarkdown('fake.md', '```bash\nvant audit verify\n```\n', fakeMap);
    assert.ok(badSub.findings.some((f) => f.code === 'unknown-subcommand' && /verify/.test(f.message)),
        'the removed audit verify subcommand was accepted');
    const badSubFake = scanMarkdown('fake.md', '```bash\nvant guest frobnicate\n```\n', fakeMap);
    assert.ok(badSubFake.findings.some((f) => f.code === 'unknown-subcommand' && /frobnicate/.test(f.message)),
        'a fictional subcommand on a real command was accepted');
    const control = scanMarkdown('fake.md', '```bash\nvant health --json\n```\n', fakeMap);
    assert.deepStrictEqual(control.findings, [], 'a valid control produced findings: ' + JSON.stringify(control.findings));
    const subControl = scanMarkdown('fake.md', '```bash\nvant guest list\n```\n', fakeMap);
    assert.deepStrictEqual(subControl.findings, [], 'a valid subcommand produced findings: ' + JSON.stringify(subControl.findings));
    const quoted = scanMarkdown('fake.md', '```bash\nvant learn mykey "--not-a-flag"\n```\n', fakeMap);
    assert.deepStrictEqual(quoted.findings, [], 'a quoted value was read as a flag: ' + JSON.stringify(quoted.findings));
});

check('inline code spans count as invocations, and prose mentions do not', () => {
    const fakeMap = new Map(ROUTED);
    // `vant` in prose is a word, not an invocation (an inline span with no args).
    const prose = scanMarkdown('fake.md', '`vant` CLI loads a `.env` file; `vant health --json` prints one object.\n', fakeMap);
    assert.deepStrictEqual(prose.findings, [], 'prose mention or valid inline span produced findings: ' + JSON.stringify(prose.findings));
    assert.ok(prose.invocations.some((inv) => inv.command === 'health'),
        'a valid inline code invocation was not counted');
    const badInline = scanMarkdown('fake.md', 'Use `vant health --not-a-real-flag` to check.\n', fakeMap);
    assert.ok(badInline.findings.some((f) => f.code === 'unknown-flag'), 'an inline-code fictional flag was accepted');
    const assign = scanMarkdown('fake.md', '```bash\nVANT_GATE_STRICT=0 vant health --json\n```\n', fakeMap);
    assert.deepStrictEqual(assign.findings, [], 'an env-prefixed invocation produced findings');
    assert.ok(assign.invocations.some((inv) => inv.command === 'health'), 'an env-prefixed invocation was not counted');
    const sub = scanMarkdown('fake.md', '```bash\nOUT=$(vant health --json)\n```\n', fakeMap);
    assert.ok(sub.invocations.some((inv) => inv.command === 'health'), 'a command substitution was not counted');
});

const docFlagTokens = allInvocations.reduce((n, inv) => n + inv.flags.length, 0);
const totalNames = allInvocations.length + docFlagTokens + helpSurface.refs + helpCards.commandRefs +
    helpCards.flagRefs + runtime.commandRefs + runtime.flagMentions + standaloneDocs.checked + proseRefs.checked;
console.log(`Names checked: ${totalNames} (docs invocations ${allInvocations.length}, docs flags ${docFlagTokens}, ` +
    `help refs ${helpCards.commandRefs}, help flags ${helpCards.flagRefs}, ` +
    `runtime refs ${runtime.commandRefs}, runtime flags ${runtime.flagMentions}, ` +
    `standalone docs flags ${standaloneDocs.checked}, prose/table flags ${proseRefs.checked}); ` +
    `documented missing flag dispositions: ${DOCUMENTED_MISSING_FLAGS.size} (--raw).`);
console.log('\n=== docs CLI command coverage: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Files scanned: ' + files.length + ', invocations: ' + allInvocations.length);
    process.exit(1);
}
