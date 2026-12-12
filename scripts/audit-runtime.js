#!/usr/bin/env node
'use strict';

/**
 * Runtime scan (vant#548): a module that reaches the network or the process
 * layer directly opts out of every gate the tree built around those calls.
 *
 *   node scripts/audit-runtime.js                # human output, exit 1 on a finding
 *   node scripts/audit-runtime.js --json         # machine output
 *   node scripts/audit-runtime.js --target <dir> # scan another tree
 *
 * What gates
 *   `http`, `https`, `net`, `dns`, `child_process`, `vm` in `lib/**` outside
 *   the ALLOW ledger. These are the modules that turn a string into a request
 *   or a process: the SSRF wall (`lib/network.js`), the argv-only shell
 *   (`lib/shell.js`), the vm contexts with code generation off. A module that
 *   requires one of them without a ledger row is a finding, printed file:line.
 *
 * What does NOT gate, and why that is not a blessing
 *   `fs`. Measured today: 95 files under `lib/` call the `fs` built-in
 *   directly. A gate that is red on every run for 95 files is a gate that gets
 *   switched off in a week, and the migration to `lib/storage/*` is its own
 *   piece of work. So the scan PRINTS the fs census on every run (file count,
 *   call sites) and exits 0 on it. The number is in the output; it is not
 *   forgotten, and it is not allowed to grow silently either - the census line
 *   names the count, so a diff in CI shows a new one.
 *
 * A ledger row is a decision, not a silence
 *   decision 'ok'   this file IS the sanctioned path for that module (the
 *                   reason names the call shape that makes it safe)
 *   decision 'gap'  measured bypass: printed on every run, and the reason
 *                   names the fix
 * A row that matches no live require fails (a stale blessing), and a new
 * require with no row fails the tree.
 *
 * Vendored code (`lib/vendor/**`, pinned by hash in VENDOR.json) is skipped:
 * its body is not ours to change.
 */

const fs = require('fs');
const path = require('path');

const MODS = '(?:node:)?(fs|http|https|net|dns|child_process|vm)';

// `require('fs')`, `require( "node:fs" )`, `import fs from 'fs'`, and the
// inline `require('fs').readFileSync` shape.
const REQUIRE_RE = new RegExp(
    'require\\s*\\(\\s*[\'"`]' + MODS + '[\'"`]\\s*\\)'
    + '|\\bfrom\\s+[\'"`]' + MODS + '[\'"`]'
    + '|\\bimport\\s*\\(\\s*[\'"`]' + MODS + '[\'"`]\\s*\\)',
    'g'
);

/** Modules that gate. `fs` is measured, not gated - see the header. */
const GATED = new Set(['http', 'https', 'net', 'dns', 'child_process', 'vm']);

/** Call sites, for the census and for the row evidence. */
const CALL_RE = /\bfs\.[a-zA-Z]+\s*\(|\bhttp\.(?:request|get|createServer)\s*\(|\bhttps\.(?:request|get|createServer)\s*\(|\b(?:execFileSync|execSync|spawnSync|spawn|execFile)\s*\(|\bvm\.(?:runInContext|createContext|runInNewContext|runInThisContext)\s*\(|\bdns\.[a-zA-Z]+\s*\(/g;

/**
 * Reviewed decisions, keyed by file + module. `layout` is what the row claims
 * about the file, and the scan checks it: a row for a module the file no longer
 * requires is stale and fails.
 */
const ALLOW = [
    // ---- the sanctioned paths
    { file: 'lib/network.js', mods: 'http+https+dns', decision: 'ok', why: 'THE egress wall: SSRF refusal, DNS pin, redirect cap. Every other module reaches the network through it' },
    { file: 'lib/server.js', mods: 'http+https', decision: 'ok', why: 'the REST door itself: the listener and TLS termination are this file\'s job' },
    { file: 'lib/mcp.js', mods: 'http', decision: 'ok', why: 'the MCP door\'s own listener (require at line 6633), the same shape as lib/server.js' },
    { file: 'lib/api.js', mods: 'http', decision: 'ok', why: 'client transport to the loopback door: the host is forced to 127.0.0.1 (line 1211)' },
    { file: 'lib/webhooks.js', mods: 'http', decision: 'ok', why: 'the INBOUND webhook listener (http.createServer at line 517); nothing here makes an outbound request' },
    { file: 'lib/shell.js', mods: 'child_process', decision: 'ok', why: 'the one sanctioned executor: argv array, VAF + sudo gate, audited' },
    { file: 'lib/sidecar.js', mods: 'http+child_process', decision: 'ok', why: 'spawns the language sidecars it built (execFile, fixed path) and probes their loopback port' },
    { file: 'lib/storage/remote.js', mods: 'child_process', decision: 'ok', why: 'the remote storage adapter: spawnSync of the configured transport with an argv array' },
    { file: 'lib/connectors/base.js', mods: 'child_process', decision: 'ok', why: 'BaseConnector spawns the language runtime with an argv array and a timeout' },
    { file: 'lib/connectors/rust.js', mods: 'child_process', decision: 'ok', why: 'spawns rustc / the connector binary with an argv array and an explicit env' },
    { file: 'lib/connectors/github.js', mods: 'child_process', decision: 'ok', why: 'one FIXED command: execSync(\'git remote get-url origin\'), no caller data' },
    { file: 'lib/connectors/gitlab.js', mods: 'child_process', decision: 'ok', why: 'one FIXED command: execSync(\'git remote get-url origin\'), no caller data' },
    { file: 'lib/connectors/gitea.js', mods: 'child_process', decision: 'ok', why: 'one FIXED command: execSync(\'git remote get-url origin\'), no caller data' },
    { file: 'lib/connectors/selfhosted.js', mods: 'child_process', decision: 'ok', why: 'one FIXED command: execSync(\'git remote get-url origin\'), no caller data' },
    { file: 'lib/connectors/node.js', mods: 'vm', decision: 'ok', why: 'runs connector code in a vm context with an explicit timeout on every runInContext' },
    { file: 'lib/config.js', mods: 'vm', decision: 'ok', why: 'evaluates a config module in a vm with codeGeneration off (the round-4 escape is pinned in tests/audit-round4.test.js)' },
    { file: 'lib/config.js', mods: 'child_process', decision: 'ok', why: 'the OPTIONAL OS keychain read (vant#599): execFileSync on the platform tool (security / secret-tool) with fixed argv, no shell, stdin ignored and a 1500ms timeout; an absent tool answers null' },
    { file: 'lib/storage/config.js', mods: 'vm', decision: 'ok', why: 'same shape as lib/config.js: vm with codeGeneration off (tests/audit-round4.test.js)' },
    { file: 'lib/remote.js', mods: 'child_process', decision: 'ok', why: 'git transport: execFileSync with a validated argv array, plus one fixed git string at line 6' },
    { file: 'lib/branch.js', mods: 'child_process', decision: 'ok', why: 'execFileSync(\'git\', args) with a validated argv array (the injection class fixed in round 60)' },
    { file: 'lib/adapters/memstruct.js', mods: 'child_process', decision: 'ok', why: 'execFileSync(\'git\', args) to read file mtimes for the freshness cache' },
    { file: 'lib/cron.js', mods: 'child_process', decision: 'ok', why: 'execFile with an argv array, a timeout, SIGKILL and a 1MB maxBuffer' },

    // ---- measured bypasses: printed on every run until the fix lands
    { file: 'lib/context.js', mods: 'child_process', decision: 'gap', why: 'execSync runs the fixed string \'git diff --stat HEAD 2>/dev/null || echo ""\': no caller data, but it is a shell string and it hides its own failure. execFile is the fix' },
];

/**
 * Mark every character that is CODE (1) versus inside a comment, a string, a
 * template literal or a regex literal (0). A require is only a require when it
 * starts in code: the tree has a comment that names `require('child_process')`
 * and a message string that quotes one, and neither is a require.
 *
 * Char-by-char, not a regex: a regex literal can hold a brace and a template
 * literal can hold a backtick, so a regex-based stripper loses offsets.
 */
const REGEX_PREV = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'instanceof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await']);

function codeMask(text) {
    const mask = new Uint8Array(text.length).fill(1);
    const kill = (i) => { if (i < text.length) mask[i] = 0; };
    let i = 0, prev = '', word = '';
    while (i < text.length) {
        const c = text[i], n = text[i + 1];
        if (c === '/' && n === '/') {
            while (i < text.length && text[i] !== '\n') { kill(i); i++; }
            continue;
        }
        if (c === '/' && n === '*') {
            const close = text.indexOf('*/', i + 2);
            const stop = close < 0 ? text.length : close + 2;
            for (; i < stop; i++) kill(i);
            prev = '*';
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            const quote = c;
            kill(i); i++;
            while (i < text.length) {
                if (text[i] === '\\') { kill(i); kill(i + 1); i += 2; continue; }
                const ch = text[i];
                kill(i); i++;
                if (ch === quote) break;
            }
            prev = quote;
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
    return mask;
}

/** Pure: the modules a source text requires, with the line of the first require. */
function scanText(text) {
    const mask = codeMask(text);
    const found = new Map();
    let m;
    REQUIRE_RE.lastIndex = 0;
    while ((m = REQUIRE_RE.exec(text))) {
        if (!mask[m.index]) continue;                          // a mention, not a require
        const mod = m[1] || m[2] || m[3];
        if (!mod || found.has(mod.replace(/^node:/, ''))) continue;
        found.set(mod, { mod: mod.replace(/^node:/, ''), line: text.slice(0, m.index).split('\n').length });
    }
    let calls = 0;
    CALL_RE.lastIndex = 0;
    while ((m = CALL_RE.exec(text))) if (mask[m.index]) calls++;
    return { mods: [...found.values()], calls };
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

/**
 * @returns {{findings: Array, allowed: Array, gaps: Array, stale: Array,
 *            fsCensus: {files: number, calls: number, sample: string[]}}}
 */
function scan(target = path.resolve(__dirname, '..')) {
    const root = path.join(target, 'lib');
    const findings = [];
    const allowed = [];
    const fsCensus = { files: 0, calls: 0, sample: [] };
    for (const abs of listJsFiles(root)) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/')) continue;          // copied body, pinned by hash
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        const { mods, calls } = scanText(text);
        if (!mods.length) continue;
        const names = mods.map((r) => r.mod);
        if (names.includes('fs')) {
            fsCensus.files++;
            fsCensus.calls += calls;
            if (fsCensus.sample.length < 5) fsCensus.sample.push(file);
        }
        for (const rec of mods) {
            if (!GATED.has(rec.mod)) continue;
            const row = ALLOW.find((a) => a.file === file && a.mods.split('+').includes(rec.mod));
            const hit = { file, line: rec.line, mod: rec.mod, calls };
            if (!row) { findings.push(hit); continue; }
            allowed.push({ ...hit, decision: row.decision, why: row.why });
        }
    }
    const gaps = allowed.filter((r) => r.decision === 'gap');
    const repoScan = target === path.resolve(__dirname, '..');
    return { findings, allowed, gaps, stale: repoScan ? staleRows(ALLOW, allowed) : [], fsCensus };
}

/** A row that matches no live require is a stale blessing. Pure: the test pins it. */
function staleRows(ledger, allowed) {
    return ledger.filter((a) => !a.mods.split('+').every((mod) => allowed.some((r) => r.file === a.file && r.mod === mod)))
        .map((a) => ({ file: a.file, mods: a.mods }));
}

function main() {
    const json = process.argv.includes('--json');
    const at = process.argv.indexOf('--target');
    const target = at > -1 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : path.resolve(__dirname, '..');
    const { findings, allowed, gaps, stale, fsCensus } = scan(target);
    if (json) {
        process.stdout.write(JSON.stringify({ findings, gaps, reviewed: allowed.length - gaps.length, stale, fsCensus }, null, 2) + '\n');
    } else {
        console.log('\nruntime scan: http/https/net/dns/child_process/vm in lib outside the ledger\n');
        for (const f of findings) console.log(`  ✗ ${f.file}:${f.line}  requires '${f.mod}' with no ledger row`);
        for (const s of stale) console.log(`  ✗ stale ledger row: ${s.file} (${s.mods}) matched no live require`);
        if (gaps.length) {
            console.log('\n  known gaps (reviewed bypasses - fix is named):');
            for (const g of gaps) console.log(`  · ${g.file}:${g.line}  '${g.mod}' - ${g.why}`);
        }
        console.log(`\n  fs census (measured, NOT gated): ${fsCensus.files} file(s), ${fsCensus.calls} call site(s)`
            + (fsCensus.files ? ` - e.g. ${fsCensus.sample.join(', ')}` : ''));
        console.log(`\n  ${findings.length} finding(s), ${allowed.length - gaps.length} reviewed, `
            + `${gaps.length} known gap(s), ${stale.length} stale\n`);
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, staleRows, ALLOW, GATED };

if (require.main === module) main();
