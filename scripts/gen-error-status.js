#!/usr/bin/env node
/**
 * Generate the "Status by Code" block in docs/reference/errors.md from the one
 * status table (`errors.httpStatusFor`) and the literal rows
 * (`lib/status-literals.js`).
 *
 *   node scripts/gen-error-status.js            write the block into the doc
 *   node scripts/gen-error-status.js --check    exit 1 when the doc is stale
 *
 * The block is delimited by the two marker comments below. A regeneration
 * replaces everything between them; the rest of the page is left alone.
 * tests/error-status-table.test.js runs `buildBlock` against the doc, so a
 * code added to CODES (or a row dropped) without a regeneration fails the build.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'reference', 'errors.md');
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
    if (process.argv.includes('--check')) {
        if (currentBlock(doc) !== block) {
            console.error('STATUS TABLE STALE: docs/reference/errors.md does not match the table.');
            console.error('fix: run "node scripts/gen-error-status.js" and commit the regenerated block.');
            process.exit(1);
        }
        console.log('STATUS TABLE: PASS (docs/reference/errors.md matches the table)');
        return;
    }
    const next = applyToDoc(doc, block);
    if (next === doc) {
        console.log('STATUS TABLE: unchanged');
        return;
    }
    fs.writeFileSync(DOC, next);
    console.log('STATUS TABLE: written to docs/reference/errors.md');
}

if (require.main === module) main();

module.exports = { buildBlock, applyToDoc, currentBlock, BEGIN, END };
