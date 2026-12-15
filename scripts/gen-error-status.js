#!/usr/bin/env node
/**
 * Generate the "Status by Code" block in docs/reference/errors.md, the
 * machine-readable catalogue docs/reference/errors.json, and the browser
 * status map web/dashboard/src/lib/error-status.ts from the one status table
 * (`errors.httpStatusFor`), the literal rows (`lib/status-literals.js`) and the
 * Retry-After rules (`errors.RETRY_AFTER_RULES`).
 *
 *   node scripts/gen-error-status.js            write the Markdown block, the
 *                                               JSON catalogue and the browser map
 *   node scripts/gen-error-status.js --check    exit 1 when any output is stale
 *
 * The block is delimited by the two marker comments below. A regeneration
 * replaces everything between them; the rest of the page is left alone.
 * tests/error-status-table.test.js runs `buildBlock` and `buildCatalogue`
 * against the files, so a code added to CODES (or a row dropped) without a
 * regeneration fails the build.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'reference', 'errors.md');
const JSON_DOC = path.join(ROOT, 'docs', 'reference', 'errors.json');
const BROWSER_STATUS_DOC = path.join(ROOT, 'web', 'dashboard', 'src', 'lib', 'error-status.ts');
const BEGIN = '<!-- BEGIN generated: status-by-code (regenerate: node scripts/gen-error-status.js) -->';
const END = '<!-- END generated: status-by-code -->';

/**
 * The human-readable Retry-After rule for one `errors.RETRY_AFTER_RULES` value.
 * @param {string|number|null} rule
 * @returns {string}
 */
function _ruleText(rule) {
    if (rule === 'limiter') return 'limiter TTL';
    if (rule === 'daily-reset') return 'daily reset boundary';
    if (typeof rule === 'number') return rule + 's';
    return 'none (no header)';
}

/** The "Code | Retry-After rule" table for every 429-mapped code, sorted. */
function _retryAfterTable(rules) {
    const codes = Object.keys(rules || {}).sort();
    const lines = ['| Code | Retry-After rule |', '|------|------------------|'];
    for (const code of codes) {
        lines.push('| `' + code + '` | ' + _ruleText(rules[code]) + ' |');
    }
    return lines.join('\n');
}

function _codesByStatus(pairs) {
    const by = new Map();
    for (const [code, status] of pairs) {
        if (!by.has(status)) by.set(status, []);
        by.get(status).push(code);
    }
    const statuses = [...by.keys()].sort((a, b) => a - b);
    const lines = ['| Status | Codes |', '|--------|-------|'];
    for (const st of statuses) {
        const codes = by.get(st).sort();
        lines.push('| ' + st + ' | ' + codes.map((c) => '`' + c + '`').join(', ') + ' |');
    }
    return lines.join('\n');
}

/**
 * Build the generated block from the live table.
 * @param {object} errors - the lib/error module
 * @param {object} literals - the lib/status-literals map
 * @returns {string} the block, markers included
 */
function buildBlock(errors, literals) {
    const codePairs = Object.values(errors.CODES).map((code) => [
        code,
        errors.httpStatusFor(new errors.VantError('status table', { code }))
    ]);
    const literalPairs = Object.keys(literals)
        .map((code) => [code, errors.httpStatusFor(new errors.VantError('status table', { code }))])
        .filter(([, status]) => status < 500);

    return [
        BEGIN,
        '## Status by Code',
        '',
        'Every `CODES` value and the status `errors.httpStatusFor()` answers for it.',
        'The table is generated from `lib/error.js`; do not edit it by hand.',
        '',
        '### Status by CODES value',
        '',
        _codesByStatus(codePairs),
        '',
        '### Literal codes',
        '',
        'Literal codes (strings not in `CODES`) that `httpStatusFor()` maps below 500.',
        'A literal not listed here is a fault and answers 500.',
        '',
        _codesByStatus(literalPairs),
        '',
        '### Retry-After by 429 code',
        '',
        'The `errors.RETRY_AFTER_RULES` rule for every code the status table maps to `429`',
        '(`errors.retryAfterFor()` resolves it; a thrower\'s own `details.retryAfterSeconds` wins).',
        '',
        _retryAfterTable(errors.RETRY_AFTER_RULES),
        END
    ].join('\n');
}

/**
 * Build the machine-readable catalogue (docs/reference/errors.json) from the
 * same live table as the Markdown block. Shape: `{ source, codes }` where every
 * CODES value and every literal row appears once, sorted by code, with its
 * `status` and (only for a code mapped to 429) its `retryAfter` rule value.
 * @param {object} errors - the lib/error module
 * @param {object} literals - the lib/status-literals map
 * @returns {{source: string, codes: Record<string, {status: number, retryAfter?: (string|number|null)}>}}
 */
function buildCatalogue(errors, literals) {
    const rules = errors.RETRY_AFTER_RULES || {};
    const all = new Set([...Object.values(errors.CODES), ...Object.keys(literals)]);
    const codes = {};
    for (const code of [...all].sort()) {
        const status = errors.httpStatusFor(new errors.VantError('status table', { code }));
        const row = { status };
        if (status === 429 || Object.prototype.hasOwnProperty.call(rules, code)) {
            const rule = rules[code];
            row.retryAfter = rule === undefined ? null : rule;
        }
        codes[code] = row;
    }
    return { source: 'lib/error.js', codes };
}

/**
 * Build the browser status map (web/dashboard/src/lib/error-status.ts) from
 * the same catalogue: a static `STATUS_BY_CODE` table so the dashboard's
 * returned-refusal mirror can give a refused row the same status class as
 * Node without importing lib/error.js. Sorted by code, one row per code.
 * @param {object} errors - the lib/error module
 * @param {object} literals - the lib/status-literals map
 * @returns {string} the TypeScript module text
 */
function buildBrowserStatus(errors, literals) {
    const catalogue = buildCatalogue(errors, literals);
    const lines = Object.keys(catalogue.codes).sort().map((code) =>
        '  ' + JSON.stringify(code) + ': ' + catalogue.codes[code].status + ','
    );
    return [
        '// GENERATED by scripts/gen-error-status.js from lib/error.js + lib/status-literals.js.',
        '// Do not edit by hand. Regenerate: node scripts/gen-error-status.js',
        '// Browser mirror of errors.httpStatusFor({ code }) for a returned refusal.',
        '',
        'export const STATUS_BY_CODE: Readonly<Record<string, number>> = {',
        ...lines,
        '};',
        ''
    ].join('\n');
}

/**
 * Put the block into the doc text. Replaces the marked block when it exists;
 * otherwise inserts it before the "## Error Codes" heading.
 * @param {string} doc
 * @param {string} block
 * @returns {string}
 */
function applyToDoc(doc, block) {
    const start = doc.indexOf(BEGIN);
    const end = doc.indexOf(END);
    if (start !== -1 && end !== -1 && end > start) {
        return doc.slice(0, start) + block + doc.slice(end + END.length);
    }
    const heading = '\n## Error Codes\n';
    const at = doc.indexOf(heading);
    if (at !== -1) return doc.slice(0, at) + '\n' + block + '\n' + doc.slice(at);
    return doc.replace(/\s*$/, '') + '\n\n' + block + '\n';
}

function currentBlock(doc) {
    const start = doc.indexOf(BEGIN);
    const end = doc.indexOf(END);
    if (start === -1 || end === -1 || end < start) return null;
    return doc.slice(start, end + END.length);
}

function main() {
    const errors = require(path.join(ROOT, 'lib', 'error'));
    const literals = require(path.join(ROOT, 'lib', 'status-literals'));
    const doc = fs.readFileSync(DOC, 'utf8');
    const block = buildBlock(errors, literals);
    const catalogueText = JSON.stringify(buildCatalogue(errors, literals), null, 2) + '\n';
    const browserText = buildBrowserStatus(errors, literals);
    const existingJson = fs.existsSync(JSON_DOC) ? fs.readFileSync(JSON_DOC, 'utf8') : null;
    const existingBrowser = fs.existsSync(BROWSER_STATUS_DOC)
        ? fs.readFileSync(BROWSER_STATUS_DOC, 'utf8') : null;
    if (process.argv.includes('--check')) {
        const docStale = currentBlock(doc) !== block;
        const jsonStale = existingJson !== catalogueText;
        const browserStale = existingBrowser !== browserText;
        if (docStale) {
            console.error('STATUS TABLE STALE: docs/reference/errors.md does not match the table.');
        }
        if (jsonStale) {
            console.error('STATUS TABLE STALE: docs/reference/errors.json does not match the table.');
        }
        if (browserStale) {
            console.error('STATUS TABLE STALE: web/dashboard/src/lib/error-status.ts does not match the table.');
        }
        if (docStale || jsonStale || browserStale) {
            console.error('fix: run "node scripts/gen-error-status.js" and commit the regenerated files.');
            process.exit(1);
        }
        console.log('STATUS TABLE: PASS (docs/reference/errors.md, docs/reference/errors.json and web/dashboard/src/lib/error-status.ts match the table)');
        return;
    }
    const next = applyToDoc(doc, block);
    const docChanged = next !== doc;
    const jsonChanged = existingJson !== catalogueText;
    const browserChanged = existingBrowser !== browserText;
    if (!docChanged && !jsonChanged && !browserChanged) {
        console.log('STATUS TABLE: unchanged');
        return;
    }
    const written = [];
    if (docChanged) {
        fs.writeFileSync(DOC, next);
        written.push('docs/reference/errors.md');
    }
    if (jsonChanged) {
        fs.writeFileSync(JSON_DOC, catalogueText);
        written.push('docs/reference/errors.json');
    }
    if (browserChanged) {
        fs.writeFileSync(BROWSER_STATUS_DOC, browserText);
        written.push('web/dashboard/src/lib/error-status.ts');
    }
    console.log('STATUS TABLE: written to ' + written.join(' and '));
}

if (require.main === module) main();

module.exports = { buildBlock, buildCatalogue, buildBrowserStatus, applyToDoc, currentBlock, BEGIN, END, JSON_DOC, BROWSER_STATUS_DOC };
