#!/usr/bin/env node
/**
 * Documented CLI command and flag existence gate (T1258-VANT-KCQ36).
 *
 * Every `vant ...` invocation that ships in docs markdown files or README.md
 * must name a command the dispatcher routes, every unquoted flag in that
 * invocation must exist in the command's own source (the same set the
 * dispatcher uses to refuse an unknown option, via lib/cli-args
 * `flagsMentionedIn`), and a literal first subcommand must be handled by that
 * command's source. A documented flag or subcommand no line of the command
 * reads is a false promise, and this suite fails on it.
 *
 * The scan reads docs/**, release/*.md and README.md, and nothing else:
 *   - fenced code blocks (with `$ ` prompts, leading `VAR=value` prefixes,
 *     `node bin/vant.js` forms, backslash continuations, `$(...)` command
 *     substitutions and shell separators);
 *   - inline code spans whose whole text starts with the invocation.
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
const { flagsMentionedIn } = require('../lib/cli-args');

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

/** The flag set a command's own source declares. */
function flagsForCommand(name, map) {
    const allowed = new Set(['--help', '-h']);
    const binFiles = [];
    const file = map.get(name);
    if (file) binFiles.push(file);
    if (!file) {
        binFiles.push('vant.js');
        const own = path.join(ROOT, 'bin', name + '.js');
        if (fs.existsSync(own)) binFiles.push(name + '.js');
    }
    for (const b of binFiles) {
        const p = path.join(ROOT, 'bin', b);
        if (!fs.existsSync(p)) continue;
        for (const f of flagsMentionedIn(binSource(b))) allowed.add(f);
    }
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
    ['docs/reference/cli.md', new Set(['vant spawn frobnicate', 'vant branch frobnicate'])],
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

console.log('\n=== docs CLI command coverage: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Files scanned: ' + files.length + ', invocations: ' + allInvocations.length);
    process.exit(1);
}
