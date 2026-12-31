#!/usr/bin/env node
/**
 * Help-vs-docs claim pins for `vant mcp`, `vant headless` and `vant load`.
 *
 * The docs row in docs/reference/cli.md and the command's own --help must
 * agree on every protocol, port, path and mapping claim the help makes. The
 * check is deliberately narrow: it only inspects the specific claim classes
 * below, and it runs negative controls so a broken extractor cannot pass as a
 * clean run.
 *
 * Run: node tests/help-docs-claims.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI_DOC = path.join(ROOT, 'docs', 'reference', 'cli.md');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
    if (cond) {
        passed++;
        console.log(`  ✓ ${name}`);
    } else {
        failed++;
        console.log(`  ✗ ${name}: ${detail || 'failed'}`);
    }
}

function runHelp(cmd) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), cmd, '--help'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function docRow(cmd) {
    const text = fs.readFileSync(CLI_DOC, 'utf8');
    const re = new RegExp('^\\| `vant ' + cmd + '` \\|.*$', 'm');
    const m = text.match(re);
    return m ? m[0] : '';
}

function escRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasPath(text, p) {
    return new RegExp('(?<![\\w/])' + escRe(p) + '(?![\\w/])').test(text);
}

/**
 * Claims in `helpText` that the docs `rowText` does not state.
 * Returned labels are stable strings for the negative controls.
 */
function missingClaims(cmd, helpText, rowText) {
    const missing = [];
    // A trailing Related section describes other commands (for example mcp
    // help names headless's POST /call); those are not claims about this one.
    const ownHelp = helpText.replace(/\nRelated:\s*\n[\s\S]*$/, '\n');

    // Protocol names. Compare only when the help actually names the protocol,
    // so a help page that says nothing about it cannot force row edits.
    const protocols = [
        { label: 'JSON-RPC', re: /\bJSON-RPC\b/i },
        { label: 'stdio', re: /\bstdio\b/i },
        { label: 'HTTP', re: /\bHTTP\b/ },
        { label: 'MCP', re: /\bMCP\b/ },
        { label: 'SSE', re: /\bSSE\b|server-sent events/i }
    ];
    for (const p of protocols) {
        if (p.re.test(ownHelp) && !p.re.test(rowText)) missing.push('protocol ' + p.label);
    }

    // Literal endpoint paths and method+path pairs from the help.
    const paths = new Set();
    for (const m of ownHelp.matchAll(/(?<![\w./-])\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*/g)) {
        const p = m[0].replace(/[.,;:]+$/, '');
        if (p.length > 1) paths.add(p);
    }
    for (const p of paths) {
        if (!hasPath(rowText, p)) missing.push('path ' + p);
    }
    const pairs = new Set();
    for (const m of ownHelp.matchAll(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/[A-Za-z0-9_/-]+)/g)) {
        pairs.add(m[1] + ' ' + m[2]);
    }
    for (const pair of pairs) {
        if (!rowText.includes(pair)) missing.push('method+path ' + pair);
    }

    // Port numbers from lines that talk about a port (avoids matching years or
    // unrelated numbers elsewhere in prose).
    const ports = new Set();
    for (const line of ownHelp.split('\n')) {
        if (!/\bport\b|PORT|--port|-p\b/i.test(line)) continue;
        for (const m of line.matchAll(/(?<![\w.-])(\d{4,5})(?![\w.-])/g)) ports.add(m[1]);
    }
    for (const port of ports) {
        if (!new RegExp('(?<![\\w.-])' + port + '(?![\\w.-])').test(rowText)) {
            missing.push('port ' + port);
        }
    }

    // Mapping claims belong to `vant load` only.
    if (cmd === 'load') {
        const mappings = [
            { label: 'immediate', re: /\bimmediate\b/i },
            { label: 'top-level', re: /\btop-level\b/i },
            { label: 'basename', re: /\bbasename\b/i },
            { label: 'nested', re: /\bnested\b/i },
            { label: 'flattened', re: /\bflatten(?:ed)?\b/i },
            { label: 'subdirectories', re: /\bsubdirector(?:y|ies)\b/i },
            { label: 'ignored', re: /\bignored\b/i },
            { label: 'no recursion', re: /\b(?:no recursion|non-?recursive)\b/i },
            { label: 'overwrite', re: /\boverwrit(?:e|es|ten)\b/i }
        ];
        for (const m of mappings) {
            if (m.re.test(ownHelp) && !m.re.test(rowText)) missing.push('mapping ' + m.label);
        }
    }

    return missing;
}

const COMMANDS = ['mcp', 'headless', 'load'];
const helps = {};
const rows = {};

for (const cmd of COMMANDS) {
    const h = runHelp(cmd);
    helps[cmd] = h.out;
    rows[cmd] = docRow(cmd);
    check(`vant ${cmd} --help exits 0`, h.code === 0, `exit ${h.code}: ${h.out.slice(0, 200)}`);
    check(`docs/reference/cli.md has a row for vant ${cmd}`, rows[cmd].length > 0, 'row not found');
    const missing = missingClaims(cmd, helps[cmd], rows[cmd]);
    check(`vant ${cmd} --help claims are stated in its docs row`,
        missing.length === 0, `missing: ${missing.join(', ')}`);
}

// Truth pins: the help and the docs row both state the measured behaviour.
check('mcp help and row say the HTTP door is not JSON-RPC at /mcp and returns 404',
    /not MCP JSON-RPC/i.test(helps.mcp) && /not MCP JSON-RPC/i.test(rows.mcp) &&
    hasPath(helps.mcp, '/mcp') && /404/.test(helps.mcp) &&
    hasPath(rows.mcp, '/mcp') && /404/.test(rows.mcp) &&
    /\bPOST \/mcp\/exec\b/.test(helps.mcp) && /\bGET \/mcp\/tools\b/.test(helps.mcp),
    'mcp help or docs row lost the door truth');

{
    const h = helps.headless.replace(/\s+/g, ' ');
    const r = rows.headless.replace(/\s+/g, ' ');
    // T1281: this pin used to require the OLD wording ("a busy port still prints
    // up, never exits"), which was the defect: the swallowed bind error printed
    // "Headless pod up" over a pod with no door. The property is a refusal that
    // names the knob and the hatch, plus defined exit codes.
    check('headless help and row say a busy port is a refusal naming the knob and the holder command',
        /\bbusy\b/i.test(h) && /\bbusy\b/i.test(r) &&
        /refus/i.test(h) && /refus/i.test(r) &&
        /VANT_MCP_PORT/.test(h) && /VANT_MCP_PORT/.test(r) &&
        /vant network port/.test(h) && /vant network port/.test(r) &&
        /exit 0/i.test(h) && /exit 0/i.test(r) &&
        /SIGINT\/SIGTERM/.test(h) && /SIGINT\/SIGTERM/.test(r),
        'headless busy-port or exit-code wording drifted');
}

{
    const h = helps.mcp.replace(/\s+/g, ' ');
    const r = rows.mcp.replace(/\s+/g, ' ');
    // T1281: the help named the flag and the default and stopped there, so a user
    // who met PORT_IN_USE read the help, then had to find docs/runtime/mcp.md.
    // The clause is compared against the refusal the product actually prints
    // (lib/port-guard.js), so the two cannot drift apart word by word.
    const refusal = require('../lib/port-guard')
        .refusal('mcp', 4599, { code: 'EADDRINUSE' }, '127.0.0.1').message;
    const clause = 'set VANT_MCP_PORT (or --port) to a free port, or run `vant network port <n>` to see what holds it';
    check('mcp help and row say a busy port is a refusal naming the knobs and the holder command',
        /\bbusy\b/i.test(h) && /\brefus/i.test(h) && /PORT_IN_USE/.test(h) &&
        /VANT_MCP_PORT/.test(h) && /--port/.test(h) && /vant network port/.test(h) &&
        /\bbusy\b/i.test(r) && /PORT_IN_USE/.test(r) && /VANT_MCP_PORT/.test(r) && /vant network port/.test(r),
        'mcp busy-port wording drifted from the refusal');
    check('mcp help carries the refusal clause word for word',
        h.includes(clause) && refusal.replace('vant network port 4599', 'vant network port <n>').includes(clause),
        'the help clause and the refusal message disagree');
}

check('load help and row say only top-level files map and nested keys stay nested',
    /\btop-level\b/i.test(helps.load) && /\btop-level\b/i.test(rows.load) &&
    /\bnested\b/i.test(helps.load) && /\bnested\b/i.test(rows.load) &&
    /\bsubdirector/i.test(helps.load) && /\bsubdirector/i.test(rows.load) &&
    /\b(?:no recursion|non-?recursive)\b/i.test(helps.load) &&
    /\b(?:no recursion|non-?recursive)\b/i.test(rows.load),
    'load mapping wording drifted');

// Negative controls: the checker must fail when a claim is absent from the row.
{
    const m = missingClaims('mcp',
        'HTTP JSON tool door on port 3457; JSON-RPC is only on --stdio. POST /mcp/exec runs one tool. GET /mcp returns 404.',
        'HTTP JSON tool door on 3457; POST /mcp/exec runs one tool.');
    check('negative control: missing protocol claim is caught',
        m.includes('protocol JSON-RPC') && m.includes('protocol stdio'),
        `got ${JSON.stringify(m)}`);
    check('negative control: missing port claim is caught',
        missingClaims('mcp', 'Port for server mode (default: 3457)', 'HTTP tool door').includes('port 3457'),
        'port mismatch was not caught');
    check('negative control: missing path claim is caught',
        missingClaims('mcp', 'GET /mcp returns 404', 'GET /mcp/tools').includes('path /mcp'),
        'path mismatch was not caught');
}
{
    const m = missingClaims('load',
        'Only the top level is mapped: each file becomes one top-level key; nested keys stay nested and are not flattened; subdirectories are ignored (no recursion).',
        'Loads brain files from models/<name>.');
    check('negative control: missing mapping claims are caught',
        m.includes('mapping top-level') && m.includes('mapping nested') &&
        m.includes('mapping flattened') && m.includes('mapping subdirectories') &&
        m.includes('mapping ignored') && m.includes('mapping no recursion'),
        `got ${JSON.stringify(m)}`);
    check('negative control: honest help and row pass',
        missingClaims('load',
            'Maps top-level keys; nested keys stay nested, not flattened; subdirectories are ignored (no recursion).',
            'Maps top-level keys; nested keys stay nested, not flattened; subdirectories are ignored (non-recursive).').length === 0,
        'honest pair reported claims');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
