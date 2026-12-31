#!/usr/bin/env node
/**
 * Docs truthfulness gate (R3-F9, #193) - the checker the docs-parity
 * rounds (#191-#194) kept asking for: verify what the prose PROMISES
 * exists against the actual tree, mechanically.
 *
 * Three check classes (all conservative: unknown shapes are skipped,
 * only PROVEN-absent findings fail):
 *
 * 1. LIB REFERENCES - every `require('./lib/x')` inside docs markdown
 *    must resolve to a real file (lib/x.js, lib/x/index.js, lib/x.mjs).
 *
 * 2. CLI VERBS - every `vant <verb> [sub...]` fenced/inline in docs must
 *    route to something real: the bin/vant.js COMMANDS table, an inline
 *    dispatcher handler, or a built-in. A bin/<verb>.js file that is not
 *    routed does not count: a command must be reachable from `vant`. Only
 *    flags verbs whose FIRST token is entirely unknown (proven-absent class).
 *
 * 3. LIB MODULE EXPORTS - for `require('./lib/x')` mentions, named
 *    method call docs (lib/x.method(` or `x.method(` right after an
 *    intro) are NOT checked yet (too shape-dependent); this checker's
 *    job is the cheap PROVEN classes: module existence + command
 *    existence. Deeper export checking stays with the round process.
 *
 * Fenced code blocks and inline code spans are the scan targets (the
 * same data-domain check-docs-style.js uses). Plain command lines that
 * start with `vant` are also scanned, so an unformatted example cannot
 * slip past. Other prose without code is not parsed.
 *
 * Escape hatch: `<!-- TRUTHFULNESS-OK: reason -->` line exempts the
 * single line after it.
 *
 * `--json` (vant#558) answers the one machine shape from scripts/gate-json.js
 * (gate id `docs-truthfulness`, schema version 1), so this gate joins the rest
 * of the `npm run lint:docs` chain. The findings are the same findings: a lib
 * reference that does not resolve (`lib-module-missing`), an unknown vant verb
 * (`unknown-verb`), or a file that cannot be read (`unreadable`). Without the
 * flag the human output is unchanged, byte for byte.
 *
 * Run: node scripts/check-docs-truthfulness.js [--json]
 */

const fs = require('fs');
const path = require('path');
const gateJson = require('./gate-json');

const GATE = 'docs-truthfulness';

const ROOT = path.join(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const README = path.join(ROOT, 'README.md');

// ---------------------------------------------------------------------------
// CLI-verb truth source
// ---------------------------------------------------------------------------

function vantCommands() {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');
    const names = new Set();
    // Read only the real COMMANDS table slice. Earlier versions scanned raw
    // keys and any `case 'x':` in the dispatcher, which let unrelated object
    // keys and unparsed branches count as commands.
    let m;
    const start = src.indexOf('const COMMANDS = {');
    const end = start === -1 ? -1 : src.indexOf('\n};', start);
    if (start !== -1 && end !== -1) {
        const block = src.slice(start, end);
        const re = /^\s*['"]?([a-z][a-z0-9-]*)['"]?\s*:\s*(?:'[^']*'|null)\s*,?/gm;
        while ((m = re.exec(block)) !== null) names.add(m[1]);
    }
    // Inline commands handled by the dispatcher without a COMMANDS entry
    // (learn, remember, address, locate, headless).
    const inline = src.match(/const\s+_inlineCommands\s*=\s*new Set\(\[([^\]]*)\]\)/);
    if (inline) {
        const inlineRe = /['"]([a-z][a-z0-9-]*)['"]/g;
        while ((m = inlineRe.exec(inline[1])) !== null) names.add(m[1]);
    }
    // Static dispatcher built-ins (`vant help`, `vant version`).
    names.add('help');
    names.add('version');
    return names;
}

const BIN_ALLOW = new Set(['vant', 'all', 'help', 'version', '-h', '--help',
    // non-vant tools that appear in fenced install blocks with a vant shape
    'npm', 'npx', 'git', 'docker', 'node', 'yarn', 'pnpm', 'bun'
]);

function libResolves(rel) {
    // rel like './lib/foo' (no extension) or with one
    const candidates = [
        path.join(ROOT, rel + '.js'),
        path.join(ROOT, rel, 'index.js'),
        path.join(ROOT, rel + '.mjs'),
        path.join(ROOT, rel + '.json')
    ];
    return candidates.some(p => fs.existsSync(p) && fs.statSync(p).isFile());
}

// ---------------------------------------------------------------------------
// Scan one markdown file
// ---------------------------------------------------------------------------

function stripExemptLines(text) {
    // TRUTHFULNESS-OK exempts the SINGLE line after the comment (agents
    // cite the exact promise they are waiving).
    const lines = text.split('\n');
    return lines.map((line, i) => {
        if (/TRUTHFULNESS-OK/.test(line) && lines[i + 1] !== undefined) {
            lines[i + 1] = '';
        }
        return /TRUTHFULNESS-OK/.test(line) ? '' : null;
    }).map((v, i) => (v === null ? lines[i] : '')).join('\n');
}

function codeSpans(text) {
    // Inline code + fenced blocks (fenced blocks have no backticks to nest
    // for our hapless prose target)
    const spans = [];
    // Fenced blocks
    const fenceRe = /```[\s\S]*?```/g;
    let m;
    while ((m = fenceRe.exec(text)) !== null) spans.push(m[0]);
    // Inline spans (single passes)
    const inlineRe = /`[^`\n]+`/g;
    while ((m = inlineRe.exec(text)) !== null) spans.push(m[0]);
    return spans;
}

function checkFile(file, ctx) {
    const findings = [];
    const raw = fs.readFileSync(file, 'utf8');
    const text = stripExemptLines(raw);
    const rel = path.relative(ROOT, file);

    for (const span of codeSpans(text)) {
        // 1) lib requires
        const reqRe = /require\('\.\/(lib\/[a-z0-9-]+)'\)/g;
        let m;
        while ((m = reqRe.exec(span)) !== null) {
            const relPath = m[1];
            const line = raw.substr(0, raw.indexOf(m[0])).split('\n').length;
            if (!libResolves(m[1])) {
                findings.push({
                    code: 'lib-module-missing',
                    file: rel,
                    line,
                    message: `lib module does not exist: ${relPath}`
                });
            }
        }

        // 2) CLI verbs: `vant <verb> ...`. Guard: the token "vant" must
        // not be an arbitrary word ("environment", "vantage") - require a
        // shell prompt context or bin/vant.js path or start-of-line
        const verbRe = /(?:^|\n|&&|;|\$ )\s*(?:vant|node\s+bin\/vant\.js)\s+([a-z][a-z0-9-]*)(\s+[a-z-][a-z0-9-]*)?/g;
        const scannable = ' ' + span.replace(/^\s*```[a-z]*\s*\n?/, '').replace(/```\s*$/, '');
        while ((m = verbRe.exec(scannable)) !== null) {
            const verb = m[1];
            const sub = m[2] ? m[2].trim() : null;
            if (BIN_ALLOW.has(verb)) continue;
            if (ctx.commands.has(verb)) continue;
            // m[0] is relative to scannable - backtrack via verb occurrence in span
            const verbIdx = span.indexOf('vant ' + verb);
            const line = verbIdx === -1 ? 0 : raw.substr(0, raw.indexOf(span.slice(0, verbIdx + 12))).split('\n').length;
            findings.push({
                code: 'unknown-verb',
                file: rel,
                line,
                message: `unknown vant verb in docs: ${verb}${sub ? ' ' + sub : ''}`
            });
        }
    }

    // Plain command lines (outside fenced blocks): catch an unformatted
    // `vant <missing>` example that is not written as a code span.
    const rawLines = raw.split('\n');
    const textLines = text.split('\n');
    let inFence = false;
    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        if ((textLines[i] || '').trim() === '') continue; // blank or exempted line
        const m = /^\s*(?:\$\s+)?(?:vant|node\s+bin\/vant\.js)\s+([a-z][a-z0-9-]*)\b/.exec(line);
        if (!m) continue;
        const verb = m[1];
        if (BIN_ALLOW.has(verb) || ctx.commands.has(verb)) continue;
        findings.push({
            code: 'unknown-verb',
            file: rel,
            line: i + 1,
            message: `unknown vant verb in docs: ${verb}`
        });
    }

    return findings;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function walk(dir, out) {
    for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p, out);
        else if (f.endsWith('.md')) out.push(p);
    }
}

function main() {
    const files = [];
    walk(DOCS_DIR, files);
    files.push(README);

    const ctx = { commands: vantCommands() };

    const findings = [];
    for (const f of files) {
        try { findings.push(...checkFile(f, ctx)); }
        catch (e) {
            findings.push({
                code: 'unreadable',
                file: path.relative(ROOT, f),
                line: 0,
                message: `unreadable (${e.message})`
            });
        }
    }

    // (vant#558) One JSON object on stdout and nothing else. The exit code is
    // derived from the verdict by the shared helper, so it cannot drift from
    // the shape the other docs gates answer.
    if (gateJson.wantsJson()) {
        const answer = gateJson.report(GATE, files.length, findings.map((f) =>
            gateJson.finding(f.code, f.file, f.line, f.message)));
        gateJson.emit(answer);
        process.exit(gateJson.exitCode(answer));
    }

    if (findings.length === 0) {
        console.log(`DOCS TRUTHFULNESS: PASS (${files.length} markdown files, ${ctx.commands.size} routed verbs cross-checked)`);
        process.exit(0);
    }
    console.log(`DOCS TRUTHFULNESS: FAIL (${findings.length} proven-absent promises)\n`);
    for (const f of findings) console.log(`  ${f.file}:${f.line} ${f.message}`);
    console.log('\nFix the promise in the doc OR add the missing thing to the tree.');
    console.log('Deliberate fiction/preview: exempt with <!-- TRUTHFULNESS-OK: reason --> on the line.');
    process.exit(1);
}

main();
