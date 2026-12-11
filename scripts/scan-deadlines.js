#!/usr/bin/env node
'use strict';

/**
 * Deadline scan: an outbound call with no deadline holds a promise chain forever.
 *
 * The bug class is a call that can wait more than any budget allows. A peer that
 * accepts a socket and never answers turns every outer budget into a lie: the
 * wall clock keeps running while the call cannot. In a mesh, one such call site
 * is enough to take the node out of the ring.
 *
 *   node scripts/scan-deadlines.js            # human output, exit 1 on an unreviewed site
 *   node scripts/scan-deadlines.js --json     # machine output
 *   node scripts/scan-deadlines.js --target <tree> --dir lib
 *
 * What counts as an outbound call
 *   - `fetch(...)` (bare, `network.fetch`, `net.fetch`) - the wrapper inherits
 *     `CONFIG.DEFAULT_TIMEOUT_MS`, a bare global does not.
 *   - `<http|https>.request|get(...)`, including a destructured alias.
 *   - `net.connect(...)` / `tls.connect(...)`.
 *   - the child-process verbs (`execFile`, `execFileSync`, `spawn`, `spawnSync`,
 *     `exec`, `execSync`) when the file imports them from `child_process`.
 *
 * How a site proves a deadline
 *   The call's own argument text must name one: `timeout`, `timeoutMs`,
 *   `signal`, `AbortSignal.timeout`, `AbortController`, `deadline`,
 *   `withTimeout(`, or a policy constant (`DEFAULT_TIMEOUT`, `_TIMEOUT_MS`,
 *   `POLICY.`, `DEADLINE`). The scan reads the whole argument list, never one
 *   line, because option objects wrap.
 *
 * Decision rows (keyed by file + the source line, so a changed line needs a
 * re-review - that is the point)
 *   decision 'ok'   the site is bounded another way (a wrapper that owns the
 *                   deadline, a local socket that cannot hang, a probe whose
 *                   own budget is the deadline)
 *   decision 'gap'  a REAL missing deadline: reported on every run, counted,
 *                   and fixed in lib/ - never blessed, never silent
 *
 * Vendored files (`lib/vendor/**`, and every file VENDOR.json declares) are
 * skipped: the body is upstream's and pinned by hash.
 */

const fs = require('fs');
const path = require('path');

const CHILD_VERBS = ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync'];

// One marker family: a deadline, an abort handle, or a named policy constant.
const DEADLINE = /[Tt]imeout|\bdeadline\b|\bsignal\b|AbortSignal|AbortController|withTimeout\s*\(|DEFAULT_?TIMEOUT|_TIMEOUT_MS|_TIMEOUT\b|\bDEADLINE\b|POLICY\b|_gitOpts\s*\(/;

/**
 * Reviewed decisions. `line` is the trimmed source line of the call, so a row
 * matches one exact call site and a rewrite asks for a new review.
 *   { file, call, decision: 'ok' | 'gap', why }
 */
/* eslint-disable max-len */
const ALLOW = [
    // ---- bounded another way (the deadline lives just outside the arguments)
    { file: 'lib/connectors/base.js', call: "spawn(cmd, args, {", decision: 'ok', why: 'the timer right below kills the child from `options.timeout || 30000`' },
    { file: 'lib/connectors/rust.js', call: "spawn(cmd, args, {", decision: 'ok', why: '`_spawn(cmd, args, timeout)` sets its own kill timer from that timeout' },
    { file: 'lib/sidecar.js', call: "spawn(cmd, args, {", decision: 'ok', why: 'the start timer below rejects on `spec.startTimeout` and the caller stops the proc' },
    { file: 'lib/connectors/pinecone.js', call: 'fetch(`${baseUrl}${path}`, opts)', decision: 'ok', why: '`opts.signal = AbortSignal.timeout(timeoutMs)` six lines above (line 146)' },
    // (vant#662) The hop now opens with `skipDomainCheck: false` before
    // `...options`, so the reviewed call text is the head of the call, not the
    // whole spread. The deadline is unchanged: `options.timeout` was merged from
    // CONFIG.DEFAULT_TIMEOUT_MS before the redirect hop.
    { file: 'lib/network.js', call: 'fetch(next, {', decision: 'ok', why: 'inside lib/network.js fetch(); `options.timeout` was merged from CONFIG.DEFAULT_TIMEOUT_MS before the redirect hop' },
    { file: 'lib/network.js', call: "fetch(url, { ...options, headers", decision: 'ok', why: 'the post() helper routes to the module fetch, which owns the deadline' },
    // ---- local git reads: no remote, no network, so no network deadline
    { file: 'lib/adapters/memstruct.js', call: "execFileSync('git', args, {", decision: 'ok', why: 'local `git log` read for file mtimes; no remote verb, stdio ignore' },
    { file: 'lib/connectors/gitea.js', call: "execSync('git remote get-url origin'", decision: 'ok', why: 'local config read at module load; no remote contact' },
    { file: 'lib/connectors/github.js', call: "execSync('git remote get-url origin'", decision: 'ok', why: 'local config read at module load; no remote contact' },
    { file: 'lib/connectors/gitlab.js', call: "execSync('git remote get-url origin'", decision: 'ok', why: 'local config read at module load; no remote contact' },
    { file: 'lib/connectors/selfhosted.js', call: "execSync('git remote get-url origin'", decision: 'ok', why: 'local config read at module load; no remote contact' },
    { file: 'lib/remote.js', call: "execSync('git remote get-url origin'", decision: 'ok', why: 'local config read; the same module bounds every real git op through _gitOpts()' },
    // ---- GAPS: real missing deadlines, reported on every run until lib/ wires them
    { file: 'lib/brain.js', call: 'fetch(url)', decision: 'gap', why: 'remote brain read with no deadline; a stuck remote holds the read forever and the catch turns it into `null` (silent)' },
    { file: 'lib/embedders/openai.js', call: 'fetch(`${this.baseUrl}/embeddings`', decision: 'gap', why: 'the OpenAI embedder call carries no signal or timeout; a hung provider blocks the embed' },
    { file: 'lib/branch.js', call: "execFileSync('git', args, {", decision: 'gap', why: 'no caller passes a deadline and execFileSync blocks the loop; a locked repo or a credential prompt hangs the process' },
];
/* eslint-enable max-len */

function readManifestVendors(target) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(target, 'lib', 'vendor', 'mycelium', 'VENDOR.json'), 'utf8'));
        return new Set((manifest.files || []).map((row) =>
            path.relative(target, path.resolve(target, 'lib', 'vendor', 'mycelium', row.local)).split(path.sep).join('/')));
    } catch (_e) {
        return new Set();
    }
}

/** Module aliases for `http`, `https`, `net`, `tls` and the child-process verbs. */
function aliases(text) {
    const http = new Set(['http', 'https']);
    const net = new Set(['net', 'tls']);
    const verbs = new Set();
    const REQ = /(?:const|let|var)\s+(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))\s*=\s*require\(\s*['"](http|https|net|tls|child_process)['"]\s*\)/g;
    let m;
    while ((m = REQ.exec(text)) !== null) {
        const mod = m[3];
        const names = (m[1] || '').split(',').map((s) => s.trim().split(':').pop().trim()).filter(Boolean);
        if (mod === 'child_process') {
            for (const n of names) if (CHILD_VERBS.includes(n)) verbs.add(n);
        } else if (mod === 'http' || mod === 'https') {
            if (m[2]) http.add(m[2]);
            else for (const n of names) if (n === 'request' || n === 'get') http.add('__fn:' + n);
        } else {
            if (m[2]) net.add(m[2]);
        }
    }
    return { http, net, verbs };
}

/**
 * Blank out comments, keeping every newline so a line number never moves.
 * A URL inside a string (`'https://x'`) is NOT a comment: the walk carries
 * quote state, so the `//` inside it survives.
 */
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
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { out += text[i] === '\n' ? '\n' : ' '; i++; }
            out += '  '; i += 2;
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

/** Argument text of a call whose `(` is at `open`. Stops at 120 lines. */
function argumentsOf(text, open) {
    let depth = 0;
    let i = open;
    const start = open + 1;
    let newlines = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i) + 1; continue; }
        if (ch === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); i = nl === -1 ? text.length : nl; continue; }
        if (ch === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i); i = end === -1 ? text.length : end + 2; continue; }
        if (ch === '\n' && ++newlines > 120) break;
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return { args: text.slice(start, i), end: i };
        } else if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
    }
    return { args: text.slice(start, Math.min(text.length, start + 4000)), end: -1 };
}

/** True when the `)` is followed by `{`: a method or function DEFINITION. */
function isDefinition(text, end) {
    if (end < 0) return false;
    let i = end + 1;
    while (i < text.length && /\s/.test(text[i])) i++;
    return text[i] === '{';
}

/** The call sites in one source text. Pure: the test drives this directly. */
function scanText(source, file = 'fixture.js') {
    // Comments are blanked first: a line comment that MENTIONS fetch() is prose,
    // not a call site (three files said so in a comment and the first pass
    // reported them).
    const text = stripComments(source);
    const { http, net, verbs } = aliases(text);
    const sites = [];
    const lines = text.split('\n');
    const lineAt = (index) => text.slice(0, index).split('\n').length;

    const push = (index, kind, name, enforce) => {
        const line = lineAt(index);
        const open = text.indexOf('(', index + name.length);
        if (open === -1) return;
        const { args, end } = argumentsOf(text, open);
        if (isDefinition(text, end)) return;              // `async fetch({..}) {` is a definition
        const bounded = DEADLINE.test(args);
        const src = (lines[line - 1] || '').trim();
        sites.push({
            file,
            line,
            kind,
            call: name,
            bounded,
            policy: !enforce,
            expr: src.slice(0, 160),
            why: bounded ? 'names a deadline' : (enforce ? null : 'inherits the wrapper deadline'),
        });
    };

    // fetch: the wrapper inherits a deadline, a bare global does not.
    const FETCH = /(^|[^.\w$])(fetch)\s*\(/g;
    let m;
    while ((m = FETCH.exec(text)) !== null) {
        const before = text.slice(Math.max(0, m.index - 12), m.index + m[1].length);
        if (/function\s+$/.test(before)) continue;             // a definition
        if (/[.\w$]$/.test(m[0].slice(0, m[0].indexOf('fetch')))) continue;
        push(m.index + m[1].length, 'fetch', 'fetch', true);
    }
    const WRAPPED_FETCH = /(?:network|net)\.(fetch)\s*\(/g;
    while ((m = WRAPPED_FETCH.exec(text)) !== null) {
        push(m.index, 'fetch', m[0].replace(/\s*\($/, ''), false);
    }

    // http(s).request / .get, through the module or a destructured verb
    for (const alias of http) {
        const re = alias.startsWith('__fn:')
            ? new RegExp('(^|[^.\\w$])(' + alias.slice(5) + ')\\s*\\(', 'g')
            : new RegExp('(^|[^.\\w$])' + alias.replace(/[$]/g, '\\$') + '\\.(request|get)\\s*\\(', 'g');
        while ((m = re.exec(text)) !== null) {
            const name = alias.startsWith('__fn:') ? alias.slice(5) : alias + '.' + m[2];
            push(m.index + m[1].length, 'http', name, true);
        }
    }

    // net/tls.connect
    for (const alias of net) {
        const re = new RegExp('(^|[^.\\w$])' + alias.replace(/[$]/g, '\\$') + '\\.connect\\s*\\(', 'g');
        while ((m = re.exec(text)) !== null) push(m.index + m[1].length, 'socket', alias + '.connect', true);
    }

    // child-process verbs, only when the file imports them
    for (const verb of verbs) {
        const re = new RegExp('(^|[^.\\w$])' + verb + '\\s*\\(', 'g');
        while ((m = re.exec(text)) !== null) {
            const before = text.slice(Math.max(0, m.index - 12), m.index + m[1].length);
            if (/function\s+$/.test(before)) continue;
            push(m.index + m[1].length, 'process', verb, true);
        }
    }

    return sites.sort((a, b) => a.line - b.line);
}

function listJsFiles(target, dirs) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { walk(full); continue; }
            if (e.name.endsWith('.js')) out.push(full);
        }
    };
    for (const d of dirs) walk(path.join(target, d));
    return out.sort();
}

function allowFor(file, expr) {
    return ALLOW.find((a) => a.file === file && expr.includes(a.call)) || null;
}

function scan(target = path.resolve(__dirname, '..'), dirs = ['lib']) {
    const vendored = readManifestVendors(target);
    const findings = [];
    const reviewed = [];
    for (const abs of listJsFiles(target, dirs)) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/') || vendored.has(file)) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        for (const site of scanText(text, file)) {
            if (site.bounded || site.policy) { reviewed.push({ ...site, decision: 'bounded' }); continue; }
            const entry = allowFor(file, site.expr);
            const row = { ...site, decision: entry ? entry.decision : null, reason: entry ? entry.why : null };
            (entry ? reviewed : findings).push(row);
        }
    }
    return { findings, reviewed };
}

function staleAllowEntries(reviewed) {
    return ALLOW.filter((a) => !reviewed.some((r) => r.file === a.file && r.expr.includes(a.call)));
}

function main() {
    const json = process.argv.includes('--json');
    const dirs = [];
    for (let i = 0; i < process.argv.length; i++) {
        if (process.argv[i] === '--dir' && process.argv[i + 1]) dirs.push(process.argv[i + 1]);
    }
    const targetArg = process.argv.indexOf('--target');
    const target = targetArg > -1 && process.argv[targetArg + 1]
        ? path.resolve(process.argv[targetArg + 1])
        : path.resolve(__dirname, '..');
    const { findings, reviewed } = scan(target, dirs.length ? dirs : ['lib']);
    const repoScan = target === path.resolve(__dirname, '..') && dirs.length === 0;
    const stale = repoScan ? staleAllowEntries(reviewed) : [];
    const gaps = reviewed.filter((r) => r.decision === 'gap');

    if (json) {
        process.stdout.write(JSON.stringify({
            findings,
            gaps,
            bounded: reviewed.filter((r) => r.decision === 'bounded').length,
            ok: reviewed.filter((r) => r.decision === 'ok').length,
            stale,
        }, null, 2) + '\n');
    } else {
        console.log('\ndeadline scan: outbound calls and the deadline they carry\n');
        for (const f of findings) {
            console.log(`  ✗ ${f.file}:${f.line}  ${f.call} - no deadline, no decision`);
            console.log(`      ${f.expr}`);
        }
        for (const s of stale) console.log(`  ✗ stale decision row: ${s.file} ${s.call} matched nothing`);
        if (gaps.length) {
            console.log('\n  GAPS (real missing deadlines, allowed for now, fix belongs in lib/):');
            for (const g of gaps) console.log(`  ! ${g.file}:${g.line}  ${g.call} - ${g.reason}`);
        }
        const bounded = reviewed.filter((r) => r.decision === 'bounded').length;
        const ok = reviewed.filter((r) => r.decision === 'ok').length;
        console.log(`\n  ${findings.length} unreviewed, ${bounded} carry a deadline, ${ok} bounded another way, ${gaps.length} gaps, ${stale.length} stale\n`);
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, staleAllowEntries, ALLOW, argumentsOf, stripComments, isDefinition };

if (require.main === module) main();
