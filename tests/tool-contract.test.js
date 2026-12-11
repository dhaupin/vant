#!/usr/bin/env node
/**
 * Tool capability contract drift pin (vant#683)
 *
 * The page docs/reference/tool-capabilities.md is GENERATED from the live
 * registry. This suite is the check that keeps it generated: it derives every
 * row again from lib/mcp.js, lib/guests.js and lib/delegation.js and compares.
 *
 * Pins:
 *   K1  the page lists every registry tool, with the same door class, the same
 *       guest verdict and the same delegation capability (DISCRIMINATING: delete
 *       one row from the page, or change one verdict, and this fails)
 *   K2  the stamped tool count and registry count equal the live registry
 *       (DISCRIMINATING: a tool added without regenerating fails here)
 *   K3  the summary block equals a fresh derivation (DISCRIMINATING: the counts
 *       catch a swapped verdict even when the row text still parses)
 *   K4  every row answers all three questions, and every capability is a
 *       `can...` name (CONTROL: holds on both trees, and stops a later
 *       generator change from emitting an empty cell that reads as "no rule")
 *   K5  no duplicate tool rows (CONTROL, same reason)
 *   K6  the page carries the frontmatter the docs gate requires (CONTROL)
 *
 * Run: node tests/tool-contract.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const contract = require(path.join(ROOT, 'scripts', 'tool-contract.js'));

const results = { passed: 0, failed: 0 };

function report(name, ok, detail) {
    if (ok) { results.passed++; console.log('  \u2713 ' + name); }
    else { results.failed++; console.log('  \u2717 ' + name + (detail === undefined ? '' : ': ' + detail)); }
}

console.log('\n\ud83d\udcd0 TOOL CAPABILITY CONTRACT (vant#683)\n');

const rows = contract.buildRows();
const markdown = fs.readFileSync(contract.DOC_PATH, 'utf8');
const documented = contract.parseTable(markdown);

// ------------------------------------------------------------------- K1 ---
const key = (r) => [r.tool, r.door, r.guest, r.capability].join('|');
const expected = rows.map(key);
const actual = documented.map(key);
const missing = rows.filter((r) => !documented.some((d) => d.tool === r.tool)).map((r) => r.tool);
const extra = documented.filter((d) => !rows.some((r) => r.tool === d.tool)).map((d) => d.tool);
const changed = rows.filter((r) => {
    const d = documented.find((x) => x.tool === r.tool);
    return d && key(d) !== key(r);
}).map((r) => r.tool);
report('K1 the page matches the live registry (' + rows.length + ' tools)',
    expected.length === actual.length && expected.every((v, i) => v === actual[i]),
    JSON.stringify({ missing: missing.slice(0, 5), extra: extra.slice(0, 5), changed: changed.slice(0, 5) }));

// ------------------------------------------------------------------- K2 ---
const stamped = markdown.match(/^Tool count: (\d+) \(registry: (\d+)\)\. Generated: (\d{4}-\d{2}-\d{2})\.$/m);
report('K2 the stamped count equals the live registry',
    !!stamped && Number(stamped[1]) === rows.length && Number(stamped[2]) === rows.length,
    stamped ? stamped[0] : 'no count line found');

// ------------------------------------------------------------------- K3 ---
report('K3 the summary block equals a fresh derivation',
    markdown.includes(contract.renderSummary(rows)),
    'summary block drifted from the registry');

// ------------------------------------------------------------------- K4 ---
const invalid = documented.filter((r) => !contract.DOOR_CLASSES.includes(r.door)
    || !contract.GUEST_VERDICTS.includes(r.guest)
    || !/^can[A-Z]/.test(r.capability));
report('K4 every row answers all three questions', invalid.length === 0,
    JSON.stringify(invalid.slice(0, 5)));

// ------------------------------------------------------------------- K5 ---
const seen = new Set();
const duplicates = [];
for (const row of documented) {
    if (seen.has(row.tool)) duplicates.push(row.tool);
    seen.add(row.tool);
}
report('K5 no duplicate tool rows', duplicates.length === 0, JSON.stringify(duplicates.slice(0, 5)));

// ------------------------------------------------------------------- K6 ---
const frontmatter = ['version: 0.8.6', 'permalink: ' + contract.PERMALINK, 'layout: default',
    'title: Tool capability contract', 'nav_order: ' + contract.NAV_ORDER];
const missingMeta = frontmatter.filter((line) => !markdown.split('---')[1].includes(line));
report('K6 the page carries the docs frontmatter', missingMeta.length === 0, JSON.stringify(missingMeta));

console.log('\nPassed: ' + results.passed + '  Failed: ' + results.failed + '\n');
process.exit(results.failed === 0 ? 0 : 1);
