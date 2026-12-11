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

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC_PATH = path.join(ROOT, 'docs', 'reference', 'tool-capabilities.md');
const PERMALINK = '/reference/tool-capabilities';
const NAV_ORDER = 122;

const DOOR_CLASSES = ['read', 'write'];
const GUEST_VERDICTS = ['read', 'write', 'admin'];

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
- **Read class is not read-only by construction.** The classifier reads the tool
  name. A domain verb that reads like a read verb needs an explicit override
  (\`vant_memory_state\` and \`market_list\` carry one), and a tool that mutates
  under a read name is a defect in the classifier, not in this page.
- **The delegation capability is a default, not a declaration.** It maps the tool
  name to a capability; a task may state its own \`capability\` and that value wins.
- **Spawn-class tools map to \`canExecute\`.** \`lib/delegation.js\`
  \`TOOL_CAPABILITIES\` lists no \`agent_*\` verb, so \`agent_spawn\` and
  \`work_assign\` ask for \`canExecute\` rather than \`canSpawn\`. The sandbox gate
  still demands \`canSpawn\` when the crew is minted, but this column alone does
  not, and the table shows what the function answers today.
- **This page says nothing about arguments.** It does not grade an input schema,
  an origin, an egress rule or a taint record. Those are separate gates.

## Regenerate

\`\`\`bash
node scripts/tool-contract.js --write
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

function main(argv) {
    const rows = buildRows();
    const date = new Date().toISOString().slice(0, 10);
    if (argv.includes('--write')) {
        fs.writeFileSync(DOC_PATH, renderPage(rows, date));
        console.log('tool-contract: wrote ' + path.relative(ROOT, DOC_PATH) + ' (' + rows.length + ' tools)');
        return 0;
    }
    if (argv.includes('--check')) {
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
    buildRows,
    renderSummary,
    renderTable,
    renderPage,
    parseTable,
    stamp
};

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
    // lib/mcp.js opens timers and connectors at load; a CLI that printed its
    // answer must not wait on them.
    process.exit(process.exitCode);
}
