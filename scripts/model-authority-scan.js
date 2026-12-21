#!/usr/bin/env node
'use strict';

/**
 * Model-authority scan (vant#585): a model's text must never become a path, a
 * command, or a module name without an explicit gate.
 *
 * THE LAW. Model output is untrusted input. It is never an instruction and
 * never a principal. The dangerous shapes are the ones where a string a model
 * wrote reaches something that acts on strings:
 *
 *   1. a PATH sink      `fs.*(`, `path.join(` feeding one, `createReadStream(`
 *   2. a COMMAND sink   `spawn(`, `exec(`, `execSync(`, `execFile(`
 *   3. a MODULE name    `require(<non-literal>)`, `import(<non-literal>)`
 *
 * THE RULE. A tainted token (`args.`, `params.`, `body.`, `req.body`,
 * `message.text`, ...) may reach one of those sinks only when a GATE sits on the
 * same line or within the three lines above it: `vaf`, `checkPathTraversal`,
 * `assertArguments`, `toolPayload`, `sanitize`, `safePath`, `assertSafe`.
 *
 * A dynamic `require(<non-literal>)` is always a finding: there is no gate that
 * makes a module name from data safe, and a brain is untrusted input (#622).
 *
 * HONESTY. This scan grades the SHAPE, not the data flow: a value that crosses
 * a function boundary is invisible to it, which is why it is a second net under
 * `lib/tool-payload.js` (which refuses undeclared arguments) and `lib/vaf.js`
 * (which refuses traversal and shell characters). A clean run means "no raw
 * tainted token sits on a sink line", not "no model can ever influence a path".
 * The reviewed-gap ledger below names the sites that are safe for a stated
 * reason; a row that matches nothing fails, so a stale blessing cannot hide a
 * new sink.
 *
 *   node scripts/model-authority-scan.js              # exit 1 on a finding
 *   node scripts/model-authority-scan.js --json
 *   node scripts/model-authority-scan.js --target <dir>
 *   node scripts/model-authority-scan.js --dir lib bin
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SINKS = [
    { kind: 'path', re: /\bfs\.(?:read|write|append|open|stat|lstat|unlink|rm|mkdir|rmdir|rename|copy|create|access|chmod|realpath)/ },
    { kind: 'path', re: /\bpath\.(?:join|resolve)\s*\(/ },
    { kind: 'path', re: /\bcreate(?:Read|Write)Stream\s*\(/ },
    // NOT `agents.spawn(` - a roster method, not a process.
    { kind: 'command', re: /(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(/ },
    // NOT `x.import(` (a method), and no space before the paren: a usage line
    // that says "a staged import (--to x)" is prose, not a call.
    { kind: 'module', re: /(?<![.\w])require\(\s*[^'"`\s)]/ },
    { kind: 'module', re: /(?<![.\w])import\(\s*[^'"`\s)]/ }
];

const TAINT = /\b(?:args|params|input|payload)\s*\.|\b(?:req|request|body)\s*\.\s*(?:body|query|params|args)|\bmessage\s*\.\s*(?:text|content)/;

const GATES = /\bvaf\b|checkPathTraversal|assertArguments|toolPayload|sanitize|safePath|assertSafe|assertKnownArgs|safeModulePath|ALLOWED_MODULES/;

/**
 * Collapse every string literal to nothing, so a RETURNED message that quotes
 * `require(esm)` or a console.log example is not read as code. A literal
 * module name (`require('./lib/x')`) then reads as `require()`, which the rules
 * below do not flag - only a name that came from a variable does.
 */
function stripStrings(line) {
    let out = '';
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            if (c === '\\') { i++; continue; }
            if (c === quote) quote = null;
            continue;
        }
        if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
        out += c;
    }
    return out;
}

/**
 * Sites that are safe for a stated reason. Each row is a decision, not a
 * silence: `file` + `match` (a substring of the line) + `why`.
 */
const ALLOW = [
    {
        file: 'lib/islands.js',
        match: 'require(entry.module)',
        decision: 'ok',
        why: 'entry comes from the frozen RUNTIME_ISLANDS table (vant#625), never from the definition'
    },
    {
        file: 'lib/skills.js',
        match: 'require(modulePath)',
        decision: 'ok',
        why: 'modulePath is the return of _safeModulePath(): a house module under lib/ or a refusal, nine lines above'
    },
    {
        file: 'lib/vector-modes.js',
        match: 'require(',
        decision: 'ok',
        why: 'the name comes from the MODES table with a CONST directory prefix; no caller text reaches it'
    },
    {
        file: 'lib/mcp.js',
        match: 'const mod = require(path)',
        decision: 'ok',
        why: 'every _lazyRequire caller passes a string literal; the pin walks the call sites to keep that true'
    },
    {
        file: 'lib/mcp.js',
        match: "require('./' + libName",
        decision: 'ok',
        why: 'libName walks the frozen coreLibs array in _autoWireCoreLibs, never a request value'
    },
    {
        file: 'lib/connectors/sidecar.js',
        match: 'require(',
        decision: 'safe',
        why: 'CLOSED in vant#814: lang is validated as a path segment by lib/sidecar.js assertLang and the derived srv path is contained under lib/connectors; the explicit srvPath is the caller own path (tests/sidecar-lang-authority.test.js S1/S6)'
    },
    {
        file: 'bin/build-test.js',
        match: 'require(',
        decision: 'safe',
        why: 'CLOSED in vant#814: the run.js probe is a literal specifier (require("../run.js")) behind an existsSync guard, so the target is statically readable'
    }
];

function listFiles(dir) {
    const out = [];
    // An absolute target lets the pin point the scan at a fixture directory
    // outside the repo (tests/model-output-law.test.js does exactly that).
    const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return out;
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
            const p = path.join(d, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.relative(ROOT, p));
        }
    };
    walk(abs);
    return out.sort();
}

function allowed(file, line) {
    return ALLOW.some((row) => row.file === file && line.includes(row.match));
}


/** @returns {{file:string,line:number,kind:string,source:string}[]} */
function scan(dirs) {
    const findings = [];
    for (const dir of dirs) {
        for (const file of listFiles(dir)) {
            const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const trimmed = line.trim();
                // A comment cannot execute, and this repo's comments quote the
                // very shapes the scan forbids (the #168 `execSync(args.join`).
                if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
                const code = stripStrings(line);
                const sink = SINKS.find((s) => s.re.test(code));
                if (!sink) continue;
                if (sink.kind === 'module') {
                    // `import(data) {` is a method definition, not a dynamic import.
                    if (/^\s*(?:async\s+)?import\s*\([^)]*\)\s*\{/.test(code)) continue;
                    // A module path is usually vet by a helper just above the
                    // call (skills.js: _safeModulePath nine lines up), so the
                    // gate window for a module sink is 12 lines, not 3.
                    const above = lines.slice(Math.max(0, i - 12), i).join('\n');
                    if (GATES.test(stripStrings(above))) continue;
                    if (allowed(file, line)) continue;
                    findings.push({ file, line: i + 1, kind: 'module', source: line.trim() });
                    continue;
                }
                // In `bin/` the token `args` is the operator's CLI argv, not a
                // model's output; the law is about model text, so the taint
                // rule grades `lib/` only. The module rule above still grades
                // every directory: a module name from a path is dangerous no
                // matter who wrote it.
                if (file.startsWith('bin/')) continue;
                if (!TAINT.test(code)) continue;
                const window = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
                if (GATES.test(stripStrings(window))) continue;
                if (allowed(file, line)) continue;
                findings.push({ file, line: i + 1, kind: sink.kind, source: line.trim() });
            }
        }
    }
    return findings;
}

const args = process.argv.slice(2);
const json = args.includes('--json');
const targetIdx = args.indexOf('--target');
const dirIdx = args.indexOf('--dir');
const dirs = dirIdx >= 0
    ? args.slice(dirIdx + 1).filter((a) => !a.startsWith('--'))
    : ['lib', 'bin'];

const findings = scan(targetIdx >= 0 ? args[targetIdx + 1].split(',') : dirs);
const stale = ALLOW.filter((row) => {
    const abs = path.join(ROOT, row.file);
    if (!fs.existsSync(abs)) return true;
    return !fs.readFileSync(abs, 'utf8').split('\n').some((l) => l.includes(row.match));
});

const gaps = ALLOW.filter((row) => row.decision === 'gap');

if (json) {
    console.log(JSON.stringify({ findings, gaps, reviewed: ALLOW.filter((r) => r.decision === 'ok'), staleAllow: stale }, null, 2));
} else {
    console.log('\nmodel authority scan: a model string on a path, command or module sink\n');
    for (const f of findings) {
        console.log('  \u2717 ' + f.file + ':' + f.line + '  (' + f.kind + ' sink)');
        console.log('      ' + f.source.slice(0, 160));
    }
    if (gaps.length) {
        console.log('\n  known gaps (reviewed, still open - the fix is named):');
        for (const g of gaps) console.log('  \u00b7 ' + g.file + '  ' + g.why);
    }
    if (stale.length) {
        console.log('\n  stale reviewed-gap row(s) - the line they name is gone:');
        for (const s of stale) console.log('  \u00b7 ' + s.file + '  \u2026' + s.match + '\u2026');
    }
    console.log('\n  ' + findings.length + ' finding(s), ' + gaps.length + ' known gap(s), '
        + (ALLOW.length - gaps.length) + ' reviewed safe, ' + stale.length + ' stale\n');
}

process.exit(findings.length || stale.length ? 1 : 0);
