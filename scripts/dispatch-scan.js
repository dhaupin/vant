#!/usr/bin/env node
'use strict';

/**
 * Dispatch scan (vant#549): a `handler` reachable without going through
 * `pipeline.run` is a door without the chain.
 *
 *   node scripts/dispatch-scan.js                # human output, exit 1 on a finding
 *   node scripts/dispatch-scan.js --json         # machine output
 *   node scripts/dispatch-scan.js --target <dir> # scan another tree
 *
 * The bug class
 *   The security chain (recursion guard -> sandbox capability gate -> VAF ->
 *   QoS -> escrow) lives inside `pipeline.run`. Round 3 found the MCP door
 *   calling `tool.handler(args)` DIRECTLY after the census rewrite orphaned
 *   `_executeWithSecurity`: every registered tool then bypassed the fail-closed
 *   gate and the tests still passed. The code looked reasonable in review.
 *
 * What it matches
 *   `<expr>.handler(` - a method call on something that holds a handler. Bare
 *   `handler(` is NOT matched: a local function named `handler` is how a caller
 *   passes one IN, and flagging every parameter would bury the real hits.
 *   Strings and comments are stripped first, so a comment that mentions
 *   `tool.handler(args)` (there are two, both explaining this bug) is not a hit.
 *
 * How a hit proves it is not a bypass
 *   pipeline   the call sits inside the parentheses of a `pipeline.run(`
 *              invocation in the same file - the operation slot is the chain's
 *   row        an ALLOW row for the file, with the reason naming the dispatch
 *              path (a scheduler firing its own registered job, the router
 *              calling its own registered route)
 * A row whose measured count no longer matches fails (a shifted or added call
 * is a decision someone has to make again), and a hit with no row fails.
 */

const fs = require('fs');
const path = require('path');

const CALL_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*handler\s*\(/g;
const PIPELINE_RE = /\bpipeline\s*\.\s*run\s*\(/g;

/**
 * Reviewed dispatch paths. `calls` is the measured number of non-pipeline hits
 * in the file: a change fails, so a new direct call is a review, not a diff.
 */
const ALLOW = [
    { file: 'lib/server.js', calls: 1, why: 'the router invokes its own REGISTERED route handler (line 853); the door applies auth and the rate limiter before the lookup, and a route is only in the table because lib/server.js put it there' },
    { file: 'lib/cron.js', calls: 3, why: 'the scheduler fires its own REGISTERED job/task handlers (lines 160, 335, 706) inside _invoke; a job is not a pipeline operation, and the fire is recorded (task:skipped / _fireFailed / _fireSucceeded)' },
];

/** The one site that IS the chain: `_executeTool` hands the handler to pipeline.run. */
const IN_CHAIN = [
    { file: 'lib/mcp.js', why: 'inside pipeline.run: `async () => await tool.handler(params)` is the operation slot of the chain (lib/mcp.js:6623)' },
];

/** Blank out strings, line comments and block comments, keeping offsets. */
function strip(text) {
    return text
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
        .replace(/(['"`])(?:\\.|(?!\1).)*\1/gs, (m) => m[0] + ' '.repeat(Math.max(0, m.length - 2)) + m[m.length - 1]);
}

/** Index ranges of every `pipeline.run(...)` argument list. */
function pipelineRanges(clean) {
    const ranges = [];
    let m;
    PIPELINE_RE.lastIndex = 0;
    while ((m = PIPELINE_RE.exec(clean))) {
        const open = m.index + m[0].length - 1;
        let depth = 0;
        for (let i = open; i < clean.length; i++) {
            if (clean[i] === '(') depth++;
            else if (clean[i] === ')') { depth--; if (!depth) { ranges.push([open, i]); break; } }
        }
    }
    return ranges;
}

/** Pure: every `.handler(` call with its line and whether it sits inside pipeline.run. */
function scanText(text) {
    const clean = strip(text);
    const ranges = pipelineRanges(clean);
    const out = [];
    let m;
    CALL_RE.lastIndex = 0;
    while ((m = CALL_RE.exec(clean))) {
        out.push({
            line: clean.slice(0, m.index).split('\n').length,
            expr: m[1],
            inPipeline: ranges.some(([a, b]) => m.index > a && m.index < b)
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

/** A row whose measured count moved is a decision someone has to make again. */
function computeStale(ledger, perFile) {
    const at = (f) => (typeof perFile.get === 'function' ? perFile.get(f) : perFile[f]) || 0;
    return ledger.filter((a) => at(a.file) !== a.calls)
        .map((a) => ({ file: a.file, pinned: a.calls, measured: at(a.file) }));
}

function scan(target = REPO) {
    const findings = [];
    const allowed = [];
    const direct = [];
    const perFile = new Map();
    const chainPerFile = new Map();
    for (const abs of listJsFiles(path.join(target, 'lib'))) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/')) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        for (const hit of scanText(text)) {
            if (hit.inPipeline) {                               // the chain's own slot
                chainPerFile.set(file, (chainPerFile.get(file) || 0) + 1);
                continue;
            }
            direct.push({ file, ...hit });
            perFile.set(file, (perFile.get(file) || 0) + 1);
            const row = ALLOW.find((a) => a.file === file);
            if (row) allowed.push({ file, line: hit.line, expr: hit.expr, why: row.why });
            else findings.push({ file, line: hit.line, expr: hit.expr });
        }
    }
    const stale = target === REPO ? computeStale(ALLOW, perFile) : [];
    const chain = target === REPO
        ? IN_CHAIN.filter((row) => chainPerFile.get(row.file)).map((row) => ({ ...row, calls: chainPerFile.get(row.file) }))
        : [];
    return { findings, allowed, stale, direct, chain };
}

function main() {
    const json = process.argv.includes('--json');
    const at = process.argv.indexOf('--target');
    const target = at > -1 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : REPO;
    const { findings, allowed, stale, direct, chain } = scan(target);
    if (json) {
        process.stdout.write(JSON.stringify({ findings, reviewed: allowed.length, stale, direct: direct.length }, null, 2) + '\n');
    } else {
        console.log('\ndispatch scan: `.handler(` reachable without pipeline.run\n');
        for (const f of findings) console.log(`  ✗ ${f.file}:${f.line}  ${f.expr}.handler( with no ledger row`);
        for (const s of stale) console.log(`  ✗ stale ledger row: ${s.file} pinned ${s.pinned}, measured ${s.measured}`);
        for (const a of allowed) console.log(`  · ${a.file}:${a.line}  ${a.expr}.handler( - reviewed: ${a.why.slice(0, 90)}...`);
        for (const c of chain) console.log(`  · ${c.file}  ${c.calls} call(s) inside pipeline.run - ${c.why}`);
        const inChain = direct.length && allowed.length === direct.length ? ' (all reviewed)' : '';
        console.log(`\n  ${findings.length} finding(s), ${allowed.length} reviewed direct call(s)${inChain}, ${stale.length} stale`);
        console.log('  calls inside pipeline.run are the chain\'s own slot and are not listed\n');
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, computeStale, ALLOW, IN_CHAIN };

if (require.main === module) main();
