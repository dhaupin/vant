#!/usr/bin/env node
/**
 * Tool capability contract (vant#683) - one row per MCP tool
 *
 * THE GAP: the door registers 300+ tools and there is no table that says, for a
 * single tool, which capability it needs, whether the door classes it as a write
 * and what a guest gets when it calls it. The facts exist, but only inside three
 * modules (`lib/mcp.js` `_isMcpWriteMethod`, `lib/guests.js` `classifyTool`,
 * `lib/delegation.js` `capabilityFor`), so an operator cannot audit the surface
 * without reading all three.
 *
 * WHAT THIS DOES: derives every row from those three live functions. Nothing is
 * hand-written, so the page cannot disagree with the door unless the registry
 * changes. `tests/tool-contract.test.js` regenerates the table and fails when the
 * page and the registry differ.
 *
 * WHAT THIS IS NOT: enforcement. A row records what each gate answers today; it
 * does not add a gate. The limits are named on the page.
 *
 * Usage:
 *   node scripts/tool-contract.js            print the table
 *   node scripts/tool-contract.js --write    rewrite docs/reference/tool-capabilities.md
 *   node scripts/tool-contract.js --check    exit 1 when the page is stale
 */

'use strict';

// Repository check CLI: requires lib/mcp, which reads standalone config/state.
// Explicit legacy posture keeps the checker runnable outside a configured sandbox.
if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DOC_PATH = path.join(ROOT, 'docs', 'reference', 'tool-capabilities.md');
const PERMALINK = '/reference/tool-capabilities';
const NAV_ORDER = 122;

const DOOR_CLASSES = ['read', 'write'];
const GUEST_VERDICTS = ['read', 'write', 'admin'];

/**
 * THE READ-ONLY RULE (vant#683). A tool is READ-ONLY when BOTH name-based
 * classifiers answer `read`: the door class (`_isMcpWriteMethod`) and the guest
 * verdict (`classifyTool`). Neither is a proof. Two independent classifiers
 * agreeing is the strongest signal the tree carries without running the tool,
 * and the probe below is what turns the signal into evidence.
 */
const READONLY_RULE = 'door class read AND guest verdict read';

/**
 * The sample. Every name here is read-classified today (pin P1 fails when one
 * drifts out of the class). The first group runs offline with no arguments; the
 * last two need arguments, so the probe SENDS none and reports them as skipped
 * by name - a skip is counted, never read as a pass.
 */
const PROBE_SAMPLE = [
    'agent_list',
    'brain_list',
    'brain_geo_list',
    'carriers_list',
    'era_list',
    'stream_list',
    'traveler_list',
    'compute_list',
    'market_search',
    'skill_proto_list',
    'brain_state',
    'brain_read',
    'auth_verify'
];

/** Files a call may touch without that being a brain write. */
const PROBE_EXCLUDES = [/\.lock$/, /\.pid$/, /(^|\/)\.git(\/|$)/];
const PROBE_CHILD_TIMEOUT_MS = 60000;

/**
 * Every tool with its three verdicts, sorted by name.
 * A derivation that answers nothing is a hard failure: an empty cell in a
 * capability table reads as "no requirement", which is the one thing it must
 * never mean.
 */
function buildRows() {
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const guests = require(path.join(ROOT, 'lib', 'guests'));
    const delegation = require(path.join(ROOT, 'lib', 'delegation'));
    if (typeof mcp.listTools !== 'function') {
        throw new Error('tool-contract: lib/mcp.js exposes no listTools() accessor');
    }
    const rows = mcp.listTools().map((tool) => {
        const name = tool && tool.name;
        if (typeof name !== 'string' || name.length === 0) {
            throw new Error('tool-contract: the registry holds a tool with no name');
        }
        const door = mcp._isMcpWriteMethod(name) ? 'write' : 'read';
        const guest = guests.classifyTool(name);
        const capability = delegation.capabilityFor({ mcp: { tool: name } });
        for (const [label, value] of [['door class', door], ['guest verdict', guest], ['delegation capability', capability]]) {
            if (typeof value !== 'string' || value.length === 0) {
                throw new Error('tool-contract: ' + name + ' has no ' + label);
            }
        }
        return { tool: name, door, guest, capability };
    });
    rows.sort((a, b) => a.tool.localeCompare(b.tool));
    const seen = new Set();
    for (const row of rows) {
        if (seen.has(row.tool)) throw new Error('tool-contract: duplicate tool ' + row.tool);
        seen.add(row.tool);
    }
    return rows;
}

function countBy(rows, key, values) {
    const out = {};
    for (const value of values) out[value] = 0;
    for (const row of rows) out[row[key]] = (out[row[key]] || 0) + 1;
    return out;
}

function renderSummary(rows) {
    const door = countBy(rows, 'door', DOOR_CLASSES);
    const guest = countBy(rows, 'guest', GUEST_VERDICTS);
    const capabilities = {};
    for (const row of rows) capabilities[row.capability] = (capabilities[row.capability] || 0) + 1;
    const lines = [];
    lines.push('| Group | Value | Tools |');
    lines.push('|---|---|---|');
    for (const value of DOOR_CLASSES) lines.push('| Door class | ' + value + ' | ' + door[value] + ' |');
    for (const value of GUEST_VERDICTS) lines.push('| Guest verdict | ' + value + ' | ' + (guest[value] || 0) + ' |');
    for (const value of Object.keys(capabilities).sort()) {
        lines.push('| Delegation capability | `' + value + '` | ' + capabilities[value] + ' |');
    }
    return lines.join('\n');
}

function renderTable(rows) {
    const lines = [];
    lines.push('| Tool | Door class | Guest verdict | Delegation capability |');
    lines.push('|---|---|---|---|');
    for (const row of rows) {
        lines.push('| `' + row.tool + '` | ' + row.door + ' | ' + row.guest + ' | `' + row.capability + '` |');
    }
    return lines.join('\n');
}

function stamp(rows, date) {
    return 'Tool count: ' + rows.length + ' (registry: ' + rows.length + '). Generated: ' + date + '.';
}

function renderPage(rows, date) {
    const readOnly = rows.filter((r) => r.door === 'read' && r.guest === 'read').length;
    const spawnCap = (rows.find((r) => r.tool === 'agent_spawn') || {}).capability || 'canSpawn';
    const workCap = (rows.find((r) => r.tool === 'work_assign') || {}).capability || spawnCap;
    return `---
version: 0.8.6
permalink: ${PERMALINK}
layout: default
title: Tool capability contract
description: Every MCP tool with its door class, its guest verdict and the delegation capability it needs, generated from the live registry.
nav_order: ${NAV_ORDER}
---

# Tool capability contract

${stamp(rows, date)}

Three questions per tool, each answered by the function the runtime asks:

| Column | Source | Meaning |
|---|---|---|
| Door class | \`lib/mcp.js\` \`_isMcpWriteMethod()\` | \`write\` runs under the PRIVATE pipeline (capability gate, escrow). \`read\` runs under PUBLIC. |
| Guest verdict | \`lib/guests.js\` \`classifyTool()\` | \`admin\` is refused at the door. \`write\` needs \`canWrite\`. \`read\` is open to an observer. |
| Delegation capability | \`lib/delegation.js\` \`capabilityFor()\` | The capability a delegated task needs before a deputy may run it. |

## Registry

${renderTable(rows)}

## Summary

${renderSummary(rows)}

## The read-only probe

A row is derived from names. The probe is the measurement:

\`\`\`bash
node scripts/tool-contract.js --probe           # report, exit 0 or 1
node scripts/tool-contract.js --probe --json    # one line, prefixed PROBE-JSON
node scripts/tool-contract.js --probe --sample agent_list,compute_list
\`\`\`

The rule: a tool is READ-ONLY when BOTH name-based classifiers answer \`read\`,
the door class and the guest verdict. On this tree that is ${readOnly} of ${rows.length} tools.

The probe runs the sample through the real dispatch path, each call in its own
child process with \`VANT_BRAIN\` pointed at a fresh temp directory, and
snapshots that tree before and after the call. A changed byte is a FAIL, and the
report names the tool and the path.

| Result | Meaning |
|---|---|
| \`clean\` | It ran, it returned, and it wrote nothing |
| \`wrote\` | It wrote at least one file: FAIL, even when the call also threw |
| \`skipped\` | It answered an error without writing: counted, never a pass |
| \`unknown\` | The registry holds no such tool: FAIL |
| \`unclassified\` | The rule does not call it read-only: FAIL |

The sample. These run with no arguments: \`agent_list\`, \`brain_list\`,
\`brain_geo_list\`, \`cron_list\`, \`era_list\`, \`stream_list\`, \`traveler_list\`,
\`compute_list\`, \`market_search\`, \`skill_proto_list\`, \`brain_state\`.
\`brain_read\` and \`auth_verify\` need arguments, so the probe sends none and
reports them as skipped by name. A skip is not a pass: the summary line always
prints how many ran and how many were skipped.

The probe sees the brain tree only. A write to a log outside it, to another
directory, or over the network is invisible to the snapshot. It also grades one
call per tool, so a write that fires on the second call, or only under a flag,
is out of reach. The read-only class is ${readOnly} of ${rows.length} tools; the sample is ${PROBE_SAMPLE.length}.

## What this proves

Every registered tool answers all three questions, and the answers come from the
same functions the door calls. A tool that appears here has a named write class, a
named guest verdict and a named delegation capability. A tool missing from the
registry is a tool the door cannot call.

The drift is checked, not trusted: \`tests/tool-contract.test.js\` regenerates this
table from the live registry and fails when the page and the registry differ, so a
new tool that lands without a row is a red gate.

## What this does not prove

- **A table is not enforcement.** The rows record what the gates answer. Only the
  gate refuses a call.
- **An unclassified tool is fail-closed write.** The door class and the guest
  verdict both default to \`write\` for a tool name they do not recognise, so a
  missing row is not a hole; it is the stricter class.
- **A read row is measured, not assumed.** The probe above grades a sample of
  the read-only class against a temp brain and refuses a write. It is evidence
  for those tools, not a proof for all ${readOnly}. A domain verb that reads like a read
  verb needs an explicit override (\`vant_memory_state\` and \`market_list\` carry
  one), and a tool that mutates under a read name is a defect in the classifier
  that the probe reports as a write.
- **The delegation capability is a default, not a declaration.** It maps the tool
  name to a capability; a task may state its own \`capability\` and that value wins.
- **Spawn-class tools map to \`${spawnCap}\`.** \`capabilityFor()\` answers
  \`${spawnCap}\` for \`agent_spawn\` and \`${workCap}\` for \`work_assign\`, as the
  table above shows. The sandbox gate also demands \`${spawnCap}\` when the crew is minted.
- **This page says nothing about arguments.** It does not grade an input schema,
  an origin, an egress rule or a taint record. Those are separate gates.

## Regenerate

\`\`\`bash
node scripts/tool-contract.js --write    # regenerate this page
node scripts/tool-contract.js --check    # exit 1 when this page is stale
node scripts/tool-contract.js --probe    # grade the read-only sample
\`\`\`
`;
}

/** The tool rows of a page, in order: [{tool, door, guest, capability}]. */
function parseTable(markdown) {
    const lines = String(markdown).split('\n');
    const header = lines.findIndex((line) => line.trim() === '| Tool | Door class | Guest verdict | Delegation capability |');
    if (header === -1) return [];
    const rows = [];
    for (let i = header + 2; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('|')) break;
        const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
        if (cells.length !== 4) continue;
        rows.push({
            tool: cells[0].replace(/^`|`$/g, ''),
            door: cells[1],
            guest: cells[2],
            capability: cells[3].replace(/^`|`$/g, '')
        });
    }
    return rows;
}

// ==================== READ-ONLY PROBE (vant#683) ====================

/**
 * Which tools both classifiers call read. Returns the rule, the names and the
 * census, so a report can state how large the class it grades actually is.
 */
function classifyReadOnly(rows) {
    const readOnly = rows.filter((r) => r.door === 'read' && r.guest === 'read').map((r) => r.tool);
    const writing = rows.filter((r) => r.door === 'read' && r.guest === 'read' ? false : true).map((r) => r.tool);
    return {
        rule: READONLY_RULE,
        total: rows.length,
        readOnly,
        census: { readOnly: readOnly.length, writing: writing.length }
    };
}

/** Every file under a tree, with its size and digest. */
function snapshotTree(root) {
    const out = {};
    (function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            const rel = path.relative(root, full).split(path.sep).join('/');
            if (PROBE_EXCLUDES.some((re) => re.test(rel))) continue;
            if (entry.isDirectory()) { walk(full); continue; }
            if (!entry.isFile()) continue;
            try {
                const bytes = fs.readFileSync(full);
                out[rel] = crypto.createHash('sha256').update(bytes).digest('hex') + ':' + bytes.length;
            } catch (e) {
                out[rel] = 'unreadable';
            }
        }
    })(root);
    return out;
}

/** What changed between two snapshots. */
function diffTrees(before, after) {
    const changes = [];
    for (const rel of Object.keys(after)) {
        if (!(rel in before)) changes.push({ path: rel, kind: 'added' });
        else if (before[rel] !== after[rel]) changes.push({ path: rel, kind: 'changed' });
    }
    for (const rel of Object.keys(before)) {
        if (!(rel in after)) changes.push({ path: rel, kind: 'removed' });
    }
    changes.sort((a, b) => a.path.localeCompare(b.path));
    return changes;
}

function skipReason(outcome) {
    if (!outcome) return 'the dispatcher answered nothing';
    if (outcome.code === 'MCP_INPUT_INVALID') return 'requires arguments; the probe sends none';
    const message = String(outcome.error || 'an error').split('\n')[0].slice(0, 120);
    return 'the tool answered an error (' + (outcome.code || 'no code') + '): ' + message;
}

/**
 * Run each sampled tool against `root`, snapshotting around it. A change is a
 * FAIL even when the call also errored: a tool that writes and then throws has
 * still written. A tool that errors WITHOUT writing is a skip, named.
 */
function probeReadOnly(options) {
    const root = options.root;
    const sample = options.sample || PROBE_SAMPLE;
    const known = new Set(options.readOnly || []);
    const results = [];
    for (const tool of sample) {
        if (known.size > 0 && !known.has(tool)) {
            results.push({ tool, status: 'unclassified', reason: 'the ' + READONLY_RULE + ' rule does not classify it as read-only' });
            continue;
        }
        const before = snapshotTree(root);
        let outcome;
        try {
            outcome = options.dispatch(tool);
        } catch (e) {
            outcome = { tool, ok: false, code: e && e.code, error: String((e && e.message) || e) };
        }
        const changes = diffTrees(before, snapshotTree(root));
        if (changes.length > 0) {
            results.push({ tool, status: 'wrote', changes, note: outcome && outcome.error ? String(outcome.error).slice(0, 120) : null });
        } else if (outcome && outcome.ok) {
            results.push({ tool, status: 'clean' });
        } else if (outcome && outcome.code === 'not found') {
            results.push({ tool, status: 'unknown', reason: 'the registry holds no tool by that name' });
        } else {
            results.push({ tool, status: 'skipped', reason: skipReason(outcome) });
        }
    }
    const wrote = results.filter((r) => r.status === 'wrote');
    const unknown = results.filter((r) => r.status === 'unknown' || r.status === 'unclassified');
    const skipped = results.filter((r) => r.status === 'skipped');
    return {
        ok: results.length > 0 && wrote.length === 0 && unknown.length === 0,
        rule: READONLY_RULE,
        sample,
        results,
        ran: results.length - skipped.length - unknown.length,
        skipped: skipped.length,
        wrote: wrote.length,
        unknown: unknown.length
    };
}

/** The child half: one tool, one temp brain, one JSON line. */
async function probeOne(tool) {
    const out = { tool };
    try {
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const result = await mcp.execute(tool, {});
        out.result = result;
        out.ok = true;
        if (result && typeof result === 'object' && typeof result.error === 'string') {
            out.ok = false;
            out.code = result.error;
            out.error = result.error + (Array.isArray(result.problems) ? ': ' + result.problems.join('; ') : '');
        }
    } catch (e) {
        out.ok = false;
        out.code = e && e.code ? e.code : null;
        out.error = String((e && e.message) || e);
    }
    process.stdout.write('\nPROBE-ONE ' + JSON.stringify(out) + '\n');
    return 0;
}

/** The parent half: a fresh temp brain per tool, so a write is attributable. */
function runInChild(tool, root) {
    const child = cp.spawnSync(process.execPath, [__filename, '--probe-one', tool], {
        cwd: root,
        env: Object.assign({}, process.env, { VANT_BRAIN: root }),
        encoding: 'utf8',
        timeout: PROBE_CHILD_TIMEOUT_MS
    });
    const line = String(child.stdout || '').split('\n').filter((l) => l.startsWith('PROBE-ONE ')).pop();
    if (!line) {
        return { tool, ok: false, code: 'PROBE_CHILD_FAILED', error: child.error ? String(child.error.message) : 'the child printed no result (exit ' + child.status + ')' };
    }
    try { return JSON.parse(line.slice('PROBE-ONE '.length)); } catch (e) {
        return { tool, ok: false, code: 'PROBE_CHILD_FAILED', error: 'unreadable child result' };
    }
}

function probeCli(opts) {
    const rows = buildRows();
    const census = classifyReadOnly(rows);
    const sample = opts.sample || PROBE_SAMPLE;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-tool-probe-'));
    let report;
    try {
        report = probeReadOnly({
            root,
            sample,
            readOnly: census.readOnly,
            dispatch: (tool) => runInChild(tool, root)
        });
    } finally {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
    report.census = census.census;
    report.rule = census.rule;
    if (opts.json) {
        // ONE marked line, not a pretty-printed blob: lib/mcp.js prints its own
        // load notices on stdout, so a reader must be able to find the report
        // without trusting that nothing else is on the stream.
        console.log('PROBE-JSON ' + JSON.stringify(report));
    } else {
        console.log('READ-ONLY PROBE: ' + (report.ok ? 'PASS' : 'FAIL') +
            ' (rule: ' + census.rule + '; ' + report.ran + ' ran, ' + report.skipped + ' skipped, ' +
            report.wrote + ' wrote, ' + report.unknown + ' unknown)' +
            '  [read-only class: ' + census.census.readOnly + ' of ' + census.total + ' tools]');
        for (const r of report.results) {
            if (r.status === 'clean') console.log('  ✓ ' + r.tool + ' (wrote nothing)');
            else if (r.status === 'wrote') console.log('  ✗ ' + r.tool + ' WROTE ' + r.changes.map((c) => c.kind + ' ' + c.path).join(', '));
            else if (r.status === 'skipped') console.log('  - ' + r.tool + ' (skipped: ' + r.reason + ')');
            else console.log('  ✗ ' + r.tool + ' (' + r.status + ': ' + r.reason + ')');
        }
        console.log('  A tool can write and then throw, so a change is graded before the error.');
    }
    return report.ok ? 0 : 1;
}

function usage() {
    return [
        'Usage: node scripts/tool-contract.js [--write|--check|--probe]',
        '',
        '  --write          rewrite docs/reference/tool-capabilities.md',
        '  --check          exit 1 when the page and the registry disagree',
        '  --probe          run each sampled read-only tool against a temp brain',
        '  --json           one machine-readable line, prefixed PROBE-JSON',
        '  --sample a,b     probe these tools instead of the built-in sample',
        '',
        'Exit: 0 clean, 1 a write or a stale page, 2 usage.',
        'A probe runs with VANT_BRAIN pointed at a temp dir and is deleted after.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { write: false, check: false, probe: false, json: false, sample: null, probeOne: null, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--write') opts.write = true;
        else if (a === '--check') opts.check = true;
        else if (a === '--probe') opts.probe = true;
        else if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--sample') {
            const next = argv[++i];
            if (!next) return { error: '--sample needs a comma-separated list' };
            opts.sample = next.split(',').map((s) => s.trim()).filter(Boolean);
            if (opts.sample.length === 0) return { error: '--sample named no tool' };
        } else if (a === '--probe-one') {
            const next = argv[++i];
            if (!next) return { error: '--probe-one needs a tool name' };
            opts.probeOne = next;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) { console.error(opts.error + '\n\n' + usage()); return 2; }
    if (opts.help) { console.log(usage()); return 0; }
    if (opts.probeOne) return probeOne(opts.probeOne).then((code) => process.exit(code));
    if (opts.probe) return probeCli(opts);
    const rows = buildRows();
    const date = new Date().toISOString().slice(0, 10);
    if (opts.write) {
        fs.writeFileSync(DOC_PATH, renderPage(rows, date));
        console.log('tool-contract: wrote ' + path.relative(ROOT, DOC_PATH) + ' (' + rows.length + ' tools)');
        return 0;
    }
    if (opts.check) {
        let markdown = '';
        try { markdown = fs.readFileSync(DOC_PATH, 'utf8'); } catch (e) {
            console.error('tool-contract: cannot read ' + path.relative(ROOT, DOC_PATH) + ': ' + e.message);
            return 1;
        }
        const documented = parseTable(markdown);
        const expected = rows.map((r) => [r.tool, r.door, r.guest, r.capability].join('|')).join('\n');
        const actual = documented.map((r) => [r.tool, r.door, r.guest, r.capability].join('|')).join('\n');
        if (expected !== actual) {
            console.error('tool-contract: the page and the registry disagree - run node scripts/tool-contract.js --write');
            return 1;
        }
        console.log('tool-contract: page matches the registry (' + rows.length + ' tools)');
        return 0;
    }
    console.log(stamp(rows, date));
    console.log('');
    console.log(renderTable(rows));
    console.log('');
    console.log(renderSummary(rows));
    return 0;
}

module.exports = {
    DOC_PATH,
    PERMALINK,
    NAV_ORDER,
    DOOR_CLASSES,
    GUEST_VERDICTS,
    READONLY_RULE,
    PROBE_SAMPLE,
    PROBE_EXCLUDES,
    buildRows,
    classifyReadOnly,
    snapshotTree,
    diffTrees,
    probeReadOnly,
    runInChild,
    renderSummary,
    renderTable,
    renderPage,
    parseTable,
    stamp,
    usage
};

if (require.main === module) {
    // lib/mcp.js opens timers and connectors at load; a CLI that printed its
    // answer must not wait on them. The child half of the probe is async, so a
    // promise is settled before the exit, never coerced into one.
    const result = main(process.argv.slice(2));
    if (result && typeof result.then === 'function') {
        result.then((code) => process.exit(code));
    } else {
        process.exit(typeof result === 'number' ? result : process.exitCode || 0);
    }
}
