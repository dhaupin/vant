#!/usr/bin/env node
/**
 * ONE machine-readable verdict for the docs gates (vant#558).
 *
 * WHY. The docs gates printed prose a human read, and CI consumed only their
 * exit code: `DOCS STYLE: PASS (188 files)`. A dashboard cannot trend that
 * without parsing it, and a summary that names a COUNT cannot say which file
 * failed without a reader scraping the lines above it.
 *
 * SCOPE, and why this one. `npm run lint:docs` chains six gates:
 *
 *   scripts/check-docs-style.js          -> gate `docs-style`
 *   scripts/check-docs-links.js          -> gate `docs-links`
 *   scripts/check-docs-frontmatter.js    -> gate `docs-frontmatter`
 *   scripts/check-docs-nav.js            -> gate `docs-nav`
 *   scripts/check-language.js            -> gate `language`
 *   scripts/check-docs-truthfulness.js   -> gate `docs-truthfulness`
 *
 * They were the whole docs chain, they already shared a shape (walk a tree,
 * collect lines, exit 1), and none of them had a machine mode. The other gate
 * families either already emit `--json` (scan-*, audit-*, audit-deps,
 * tool-contract, coverage-floor, and check-claims-tests under its own
 * `vant.claims-tests/1` shape). The last prose-only gate, the fiction-signature
 * gate (`npm run lint:claims`), is converted too -> gate `fiction-signatures`,
 * so both chained families are uniform.
 *
 * SHAPE (schema version 1):
 *
 *   {
 *     "gate":      "docs-style",        // stable id, one per script
 *     "version":   1,                   // THIS shape; bump on any change
 *     "verdict":   "pass" | "fail",     // findings.length === 0 ? pass : fail
 *     "counts":    { "files": 188, "findings": 0 },
 *     "findings":  [{ "code": "...", "file": "docs/x.md", "line": 12,
 *                     "message": "trailing whitespace" }],
 *     "generated": "2026-12-12T17:00:00.000Z"   // ISO 8601, this run
 *   }
 *
 * THE CONTRACT THE PINS HOLD:
 *   - with `--json`, exactly ONE JSON object on stdout and nothing else;
 *   - `file` is repo-relative POSIX (`docs/...`, `labs/...`, `README.md`);
 *   - the exit code agrees with the verdict: pass -> 0, fail -> 1
 *     (`exitCode()`), for every gate;
 *   - without `--json`, the human output is byte-identical to before.
 *
 * A finding has EXACTLY four keys (`code`, `file`, `line`, `message`) so a
 * consumer can read every gate the same way. `line` is null when the gate's
 * finding is not about one line (a missing frontmatter field, say).
 *
 * This module never decides a gate's findings. It fixes the SHAPE and the
 * exit-code agreement, so the gates cannot drift apart.
 */

'use strict';

const path = require('path');

/** The one schema version. Bump it when a field is added, removed or renamed. */
const SCHEMA_VERSION = 1;

/** The stable gate ids. An unknown id is a bug, not a verdict. */
const GATE_IDS = Object.freeze([
    'docs-style',
    'docs-links',
    'docs-frontmatter',
    'docs-nav',
    'language',
    'docs-truthfulness',
    'fiction-signatures'
]);

/** A path in the wire shape: relative, POSIX separators. */
function wirePath(file) {
    return String(file === undefined || file === null ? '' : file).split(path.sep).join('/').split('\\').join('/');
}

/**
 * One finding, with exactly the four keys the schema names.
 *
 * @param {string} code - short stable slug (`trailing-whitespace`, `broken-link`)
 * @param {string} file - repo-relative path
 * @param {number|null} line - 1-based line, or null
 * @param {string} message - human text, the same words the human line uses
 * @returns {{code:string,file:string,line:number|null,message:string}}
 */
function finding(code, file, line, message) {
    if (typeof code !== 'string' || code.length === 0) {
        throw new Error('gate-json: a finding needs a code (got ' + JSON.stringify(code) + ')');
    }
    return Object.freeze({
        code,
        file: wirePath(file),
        line: Number.isInteger(line) && line > 0 ? line : null,
        message: String(message === undefined || message === null ? '' : message)
    });
}

/**
 * Build the verdict object. It is a DATA answer: `verdict` is derived from
 * the findings, never passed in, so a gate cannot answer "pass" with
 * findings attached.
 *
 * @param {string} gate - one of GATE_IDS
 * @param {number} files - documents traversed
 * @param {Array} findings - from finding()
 * @returns {{gate:string,version:number,verdict:string,counts:object,findings:Array,generated:string}}
 */
function report(gate, files, findings) {
    if (GATE_IDS.indexOf(gate) === -1) {
        throw new Error('gate-json: unknown gate id ' + JSON.stringify(gate) + ' (known: ' + GATE_IDS.join(', ') + ')');
    }
    const list = Array.isArray(findings) ? findings : [];
    for (const f of list) {
        const keys = Object.keys(f).sort().join(',');
        if (keys !== 'code,file,line,message') {
            throw new Error('gate-json: a finding must carry exactly code,file,line,message (got ' + keys + ')');
        }
    }
    const count = Number(files);
    return {
        gate,
        version: SCHEMA_VERSION,
        verdict: list.length === 0 ? 'pass' : 'fail',
        counts: Object.freeze({
            files: Number.isInteger(count) && count >= 0 ? count : 0,
            findings: list.length
        }),
        findings: Object.freeze(list.slice()),
        generated: new Date().toISOString()
    };
}

/** The one line a `--json` consumer reads. Stdout only, nothing else. */
function emit(answer) {
    process.stdout.write(JSON.stringify(answer) + '\n');
    return answer;
}

/** The exit code the verdict asks for. Pass is 0; anything else is 1. */
function exitCode(answer) {
    return answer && answer.verdict === 'pass' ? 0 : 1;
}

/** Is `--json` on this command line? */
function wantsJson(argv) {
    return (argv || process.argv).includes('--json');
}

module.exports = {
    SCHEMA_VERSION,
    GATE_IDS,
    finding,
    report,
    emit,
    exitCode,
    wantsJson
};
