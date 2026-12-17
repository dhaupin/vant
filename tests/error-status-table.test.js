#!/usr/bin/env node
/**
 * (round 115) THE STATUS TABLE IS DATA, AND THE DOCS ARE GENERATED FROM IT.
 *
 * `httpStatusFor` used to be a long if-chain grown by rounds 109-114. It is
 * now two data maps (`CODE_HTTP_STATUS`, `INPUT_HTTP_STATUS`) plus the handful
 * of real rules (code-less "Unauthorized" message, explicit 4xx statusCode,
 * `VAF_` prefix, SyntaxError, the literal map, the 500 fallback), in the same
 * precedence order. `scripts/gen-error-status.js` prints the table into
 * `docs/reference/errors.md`.
 *
 * This suite pins:
 *   T1  the generated block in docs/reference/errors.md is current
 *   T2  every CODES value appears in the doc with the status the table answers
 *   T3  every literal code in lib/status-literals.js appears with its status
 *   T4  spot checks (404/400/403/409/413/429/500/500)
 *   T5  both maps only name CODES values, hold integer statuses, and do not
 *       overlap (so "the earlier map wins" stays a rule with no exceptions)
 *   T6  (5a) the dead 501 sentence is gone: a 501 through the door is a 5xx,
 *       generic body, no code - the upgrade socket writes its own JSON
 *   T7  (5b) a code wins over the "Unauthorized" message text; the message
 *       rule still answers 401 for a CODE-LESS error
 *   T8  the precedence order is unchanged: statusCode escape, VAF_ prefix,
 *       SyntaxError, unknown code -> 500
 *   T9  the generated block has a "Retry-After by 429 code" table: every code
 *       that httpStatusFor() maps to 429 appears exactly once with the rule
 *       text for its errors.RETRY_AFTER_RULES value
 *   T10 the retry table contains no code that does not map to 429 (set
 *       equality: the status table and the retry table cannot drift)
 *   T11 docs/reference/errors.json is current and equals `buildCatalogue`
 *       (fails when the JSON catalogue is stale or missing)
 *   T12 the catalogue lists every CODES value and every literal key once, with
 *       the table status, an integer 400-599, and `retryAfter` ONLY on 429
 *       codes (equal to errors.RETRY_AFTER_RULES[code]); no extra top-level
 *       fields (set equality: the JSON catalogue and the table cannot drift)
 *   T13 web/dashboard/src/lib/error-status.ts (the browser status map) is
 *       current and equals buildBrowserStatus (T11 for the browser mirror)
 *
 * Run: node tests/error-status-table.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const literals = require(path.join(ROOT, 'lib', 'status-literals'));
const gen = require(path.join(ROOT, 'scripts', 'gen-error-status'));
const DOC = path.join(ROOT, 'docs', 'reference', 'errors.md');
const JSON_DOC = gen.JSON_DOC || path.join(ROOT, 'docs', 'reference', 'errors.json');

const CODES = errors.CODES;
const DOC_TEXT = fs.readFileSync(DOC, 'utf8');
const BLOCK = gen.buildBlock(errors, literals);
const CATALOGUE = gen.buildCatalogue(errors, literals);
const JSON_TEXT = fs.existsSync(JSON_DOC) ? fs.readFileSync(JSON_DOC, 'utf8') : null;

let passed = 0, failed = 0;
const failures = [];
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

/** Parse the "Status | Codes" tables of a block into status + code set. */
function parseTables(block) {
    const sections = { codes: new Set(), literals: new Set() };
    let current = null;
    for (const line of block.split('\n')) {
        if (/^### Status by CODES value/.test(line)) { current = sections.codes; continue; }
        if (/^### Literal codes/.test(line)) { current = sections.literals; continue; }
        if (!current) continue;
        const m = line.match(/^\|\s*(\d{3})\s*\|\s*(.+)\s*\|$/);
        if (!m) continue;
        const status = Number(m[1]);
        for (const code of m[2].split(',')) {
            const c = code.trim().replace(/^`|`$/g, '');
            if (!c) continue;
            assert(!current.has(c), 'code appears twice in the generated table: ' + c);
            current.add(c);
            current[c] = status;
        }
    }
    return sections;
}

/** Pull a labelled table out of the doc block. */
function docSections() {
    const block = gen.currentBlock(DOC_TEXT);
    assert.ok(block, 'the generated block markers are missing from docs/reference/errors.md');
    const parts = block.split(/^### /m);
    const codesPart = parts.find((p) => /^Status by CODES value/.test(p)) || '';
    const litPart = parts.find((p) => /^Literal codes/.test(p)) || '';
    const pick = (text) => {
        const map = new Map();
        for (const line of text.split('\n')) {
            const m = line.match(/^\|\s*(\d{3})\s*\|\s*(.+)\s*\|$/);
            if (!m) continue;
            for (const code of m[2].split(',')) {
                const c = code.trim().replace(/^`|`$/g, '');
                if (c) map.set(c, Number(m[1]));
            }
        }
        return map;
    };
    return { codes: pick(codesPart), literals: pick(litPart) };
}

/** The human-readable rule text the generated retry table must carry. */
function ruleText(rule) {
    if (rule === 'limiter') return 'limiter TTL';
    if (rule === 'daily-reset') return 'daily reset boundary';
    if (typeof rule === 'number') return rule + 's';
    return 'none (no header)';
}

/** Every code that the status table maps to 429 (CODES union literal map). */
function codesMapped429() {
    const all = new Set([
        ...Object.values(CODES),
        ...Object.keys(literals),
        ...Object.keys(errors.RETRY_AFTER_RULES || {})
    ]);
    return new Set([...all].filter((code) =>
        errors.httpStatusFor(new errors.VantError('pin', { code })) === 429));
}

/** Parse the generated "Retry-After by 429 code" table into code -> rule text. */
function retryTable(block) {
    const parts = block.split(/^### /m);
    const part = parts.find((p) => /^Retry-After by 429 code/.test(p));
    assert.ok(part, 'the generated block has no "### Retry-After by 429 code" section');
    const map = new Map();
    for (const line of part.split('\n')) {
        const m = line.match(/^\|\s*`([A-Z0-9_]+)`\s*\|\s*(.+?)\s*\|$/);
        if (!m) continue;
        assert(!map.has(m[1]), 'code appears twice in the Retry-After table: ' + m[1]);
        map.set(m[1], m[2]);
    }
    return map;
}

console.log('\n\ud83d\udccb ERROR STATUS TABLE (round 115)\n');

pin('T1: the generated block in docs/reference/errors.md is current', () => {
    assert.strictEqual(gen.currentBlock(DOC_TEXT), BLOCK,
        'docs/reference/errors.md is stale: run "node scripts/gen-error-status.js"');
});

pin('T2: every CODES value appears in the doc with the status the table answers', () => {
    const doc = docSections();
    assert.strictEqual(doc.codes.size, Object.values(CODES).length,
        'doc lists ' + doc.codes.size + ' CODES values, CODES has ' + Object.values(CODES).length);
    for (const code of Object.values(CODES)) {
        const want = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.strictEqual(doc.codes.get(code), want, code + ' doc says ' + doc.codes.get(code) + ', table says ' + want);
    }
});

pin('T3: every literal code in lib/status-literals.js appears with its status', () => {
    const doc = docSections();
    const names = Object.keys(literals);
    assert.strictEqual(doc.literals.size, names.length,
        'doc lists ' + doc.literals.size + ' literals, the map has ' + names.length);
    for (const code of names) {
        const want = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.ok(want < 500, 'literal map row maps to ' + want + ': ' + code);
        assert.strictEqual(doc.literals.get(code), want, code + ' doc says ' + doc.literals.get(code) + ', table says ' + want);
    }
});

pin('T4: spot checks', () => {
    const rows = [
        ['FILE_NOT_FOUND', 404],
        ['FORMAT_INVALID', 400],
        ['E_AGENT_ISOLATED', 403],
        ['LOCKED', 409],
        ['STORAGE_CAPACITY_EXCEEDED', 413],
        ['RATE_LIMITED', 429],
        ['STORAGE_ERROR', 500],
        ['CHAIN_WITNESS_FAILED', 500],
        ['E_UPGRADE_NO_SURFACE', 501]
    ];
    for (const [code, want] of rows) {
        const got = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.strictEqual(got, want, code + ' -> ' + got + ' (want ' + want + ')');
    }
});

pin('T5: both maps name only CODES values, hold integer statuses, and do not overlap', () => {
    const known = new Set(Object.values(CODES));
    const a = errors.CODE_HTTP_STATUS;
    const b = errors.INPUT_HTTP_STATUS;
    assert.ok(a && b, 'the data maps are not exported');
    for (const [label, map] of [['CODE_HTTP_STATUS', a], ['INPUT_HTTP_STATUS', b]]) {
        const keys = Object.keys(map);
        assert.ok(keys.length > 0, label + ' is empty');
        for (const code of keys) {
            assert.ok(known.has(code), label + ' names a code CODES does not define: ' + code);
            assert.ok(Number.isInteger(map[code]) && map[code] >= 400 && map[code] <= 501,
                label + ' has a non-status row: ' + code + ' -> ' + map[code]);
        }
    }
    for (const code of Object.keys(a)) {
        assert.strictEqual(b[code], undefined, code + ' is in both maps; the precedence would be implicit');
    }
});

pin('T6: the dead 501 sentence is gone; a 501 is a generic 5xx body with no code', () => {
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: CODES.E_UPGRADE_NO_SURFACE })), 501);
    assert.strictEqual(errors.DOOR_MESSAGES[CODES.E_UPGRADE_NO_SURFACE], undefined,
        'DOOR_MESSAGES still has a row a 501 body can never serve');
    assert.strictEqual(errors.STATUS_MESSAGES[501], undefined,
        'STATUS_MESSAGES still has a 501 row a 5xx body can never serve');
    const err = new errors.VantError('pin', { code: CODES.E_UPGRADE_NO_SURFACE });
    assert.strictEqual(errors.doorMessageFor(CODES.E_UPGRADE_NO_SURFACE, 501), 'Internal error');
    const built = errors.doorErrorBody(err, { requestId: 'pin-501' });
    assert.strictEqual(built.status, 501);
    assert.strictEqual(built.fault, true);
    assert.strictEqual(built.body.message, 'Internal error');
    assert.strictEqual(built.body.code, undefined, 'a 5xx body must not carry a code');
});

pin('T7: a code wins over the "Unauthorized" message; a code-less error still gets 401', () => {
    const coded = new errors.VantError('Unauthorized - valid API key required', { code: CODES.VAF_REQUIRED_FIELD });
    assert.strictEqual(errors.httpStatusFor(coded), 400,
        'a coded refusal was classed by its message text');
    const auth = new errors.VantError('Unauthorized', { code: CODES.AUTH_DENIED });
    assert.strictEqual(errors.httpStatusFor(auth), 401);
    const sudo = new errors.VantError('no', { code: CODES.SUDO_DENIED });
    assert.strictEqual(errors.httpStatusFor(sudo), 401);
    const bare = new Error('Unauthorized');
    assert.strictEqual(bare.code, undefined);
    assert.strictEqual(errors.httpStatusFor(bare), 401,
        'the message fallback stopped working for a code-less error');
    const defaulted = new errors.VantError('Unauthorized');
    assert.strictEqual(defaulted.code, CODES.UNKNOWN);
    assert.strictEqual(errors.httpStatusFor(defaulted), 500,
        'a VantError always carries a code (UNKNOWN); it must not be classed by its message');
});

pin('T8: the precedence order is unchanged', () => {
    // an explicit 4xx statusCode is honoured for a code the early map does not know
    const lit = new errors.VantError('x', { code: 'E_CREW_SIGN', statusCode: 400 });
    assert.strictEqual(errors.httpStatusFor(lit), 400);
    const literal = new errors.VantError('x', { code: 'LOCKED', statusCode: 418 });
    assert.strictEqual(errors.httpStatusFor(literal), 418, 'the statusCode escape runs before the literal map');
    // ...and it does not override the early class map
    const early = new errors.VantError('x', { code: CODES.AUTH_DENIED, statusCode: 418 });
    assert.strictEqual(errors.httpStatusFor(early), 401, 'the early class map runs before the statusCode escape');
    // VAF_ prefix
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('x', { code: 'VAF_SOMETHING_NEW' })), 400);
    // SyntaxError
    assert.strictEqual(errors.httpStatusFor(new SyntaxError('bent body')), 400);
    // unknown code -> 500
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('x', { code: 'E_NOT_A_CODE' })), 500);
    // nothing / plain error -> 500
    assert.strictEqual(errors.httpStatusFor(null), 500);
    assert.strictEqual(errors.httpStatusFor(new Error('boom')), 500);
});

pin('T9: the generated block has a Retry-After table covering every 429-mapped code with its rule text', () => {
    const table = retryTable(BLOCK);
    const mapped = codesMapped429();
    assert.strictEqual(table.size, mapped.size,
        'retry table lists ' + table.size + ' codes, the table maps ' + mapped.size + ' to 429');
    for (const code of mapped) {
        assert.ok(table.has(code), code + ' maps to 429 but is missing from the Retry-After table');
        const want = ruleText(errors.RETRY_AFTER_RULES[code]);
        assert.strictEqual(table.get(code), want, code + ' retry rule doc says ' + table.get(code) + ', rule says ' + want);
    }
    // the DOC AGENT reads is current too (T1 already pins block equality)
    assert.strictEqual(retryTable(gen.currentBlock(DOC_TEXT)).size, mapped.size);
});

pin('T10: the retry table lists no code that does not map to 429 (status table and retry table agree)', () => {
    const table = retryTable(BLOCK);
    const mapped = codesMapped429();
    const extra = [...table.keys()].filter((code) => !mapped.has(code));
    assert.strictEqual(extra.length, 0, 'retry table names codes that are not 429-mapped: ' + extra.join(', '));
    const ruleExtras = Object.keys(errors.RETRY_AFTER_RULES).filter((code) => !mapped.has(code));
    assert.strictEqual(ruleExtras.length, 0, 'RETRY_AFTER_RULES names codes that are not 429-mapped: ' + ruleExtras.join(', '));
    for (const code of Object.values(CODES)) {
        const st = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.strictEqual(table.has(code), st === 429, code + ' (status ' + st + ') retry table membership disagrees');
    }
});

pin('T11: docs/reference/errors.json is current and equals buildCatalogue', () => {
    assert.ok(JSON_TEXT !== null, 'docs/reference/errors.json is missing: run "node scripts/gen-error-status.js"');
    assert.strictEqual(JSON_TEXT, JSON.stringify(CATALOGUE, null, 2) + '\n',
        'docs/reference/errors.json is stale: run "node scripts/gen-error-status.js"');
    let parsed;
    assert.doesNotThrow(() => { parsed = JSON.parse(JSON_TEXT); }, 'docs/reference/errors.json is not valid JSON');
    assert.ok(parsed && parsed.codes && typeof parsed.codes === 'object' && !Array.isArray(parsed.codes),
        'docs/reference/errors.json has no codes map');
});

pin('T12: the catalogue lists every code with its table status and exact retry rule', () => {
    assert.ok(JSON_TEXT !== null, 'docs/reference/errors.json is missing');
    const parsed = JSON.parse(JSON_TEXT);
    const codes = parsed.codes || {};
    const expected = new Set([...Object.values(CODES), ...Object.keys(literals)]);
    assert.deepStrictEqual(Object.keys(codes).sort(), [...expected].sort(),
        'catalogue keys differ from CODES union literals');
    assert.deepStrictEqual(Object.keys(parsed).sort(), ['codes', 'source'],
        'catalogue has unexpected top-level fields');
    assert.strictEqual(parsed.source, 'lib/error.js');
    assert.deepStrictEqual(Object.keys(codes), [...Object.keys(codes)].sort(),
        'catalogue keys must be sorted alphabetically');
    for (const code of expected) {
        const row = codes[code];
        assert.ok(row && typeof row === 'object' && !Array.isArray(row), code + ' has no catalogue row');
        const want = errors.httpStatusFor(new errors.VantError('pin', { code }));
        assert.strictEqual(row.status, want, code + ' catalogue says ' + row.status + ', table says ' + want);
        assert.ok(Number.isInteger(row.status) && row.status >= 400 && row.status <= 599,
            code + ' catalogue status is not an integer 400-599: ' + row.status);
        const hasRule = Object.prototype.hasOwnProperty.call(row, 'retryAfter');
        assert.strictEqual(hasRule, want === 429,
            code + ' (status ' + want + ') retryAfter presence disagrees');
        if (want === 429) {
            assert.deepStrictEqual(row.retryAfter, errors.RETRY_AFTER_RULES[code],
                code + ' catalogue retryAfter differs from errors.RETRY_AFTER_RULES');
        }
        const allowedKeys = want === 429 ? ['retryAfter', 'status'] : ['status'];
        assert.deepStrictEqual(Object.keys(row).sort(), allowedKeys, code + ' catalogue row has extra fields');
    }
    for (const code of Object.keys(errors.RETRY_AFTER_RULES || {})) {
        assert.ok(codes[code], 'RETRY_AFTER_RULES names a code missing from the catalogue: ' + code);
        assert.deepStrictEqual(codes[code].retryAfter, errors.RETRY_AFTER_RULES[code],
            'RETRY_AFTER_RULES rule missing from the catalogue for ' + code);
    }
});

pin('T13: the browser status map is current and equals buildBrowserStatus', () => {
    const browserDoc = gen.BROWSER_STATUS_DOC;
    assert.ok(browserDoc, 'gen-error-status does not export BROWSER_STATUS_DOC');
    assert.ok(fs.existsSync(browserDoc), 'web/dashboard/src/lib/error-status.ts is missing: run "node scripts/gen-error-status.js"');
    assert.strictEqual(fs.readFileSync(browserDoc, 'utf8'), gen.buildBrowserStatus(errors, literals),
        'web/dashboard/src/lib/error-status.ts is stale: run "node scripts/gen-error-status.js"');
});

console.log(`\n=== error status table: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
