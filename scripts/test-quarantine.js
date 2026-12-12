#!/usr/bin/env node
/**
 * Test quarantine gate (vant#654) - `node scripts/test-quarantine.js`
 *
 * THE PROBLEM: a skipped test is a check that answers "fine" without looking.
 * For a security suite that is not a small thing: the skip hides the gap it
 * was written to catch, and a green wall then says the gap is closed. The
 * house has no record of WHICH suite was skipped, by WHOM, or until WHEN.
 *
 * THE POLICY this gate enforces:
 *
 *   - every literal skip marker in tests/ must be named in tests/quarantine.json
 *   - every register entry must name a suite that still carries a skip
 *     (otherwise the entry has outlived its reason and must be closed)
 *   - every entry carries an owner, a reason, an opened date and an expiry
 *   - the default window is 30 days. A maintainer may extend it once, to 90
 *     days, by naming themselves in `extendedBy`. A longer window is refused.
 *   - a SECURITY assertion may never be quarantined. A suite that grades a
 *     security property is refused with SECURITY_QUARANTINE, whether the
 *     register names it in SECURITY_SUITES or the entry itself sets
 *     `security: true`. Fix the suite or its determinism instead.
 *
 * THE SECURITY CLASSIFICATION is a declared list plus the entry's own word. It
 * is not a heuristic: a pattern that guessed from the file name or the assert
 * text would flag half the tree, and a gate that is wrong on every run gets
 * turned off. What it cannot see: a security assertion inside a suite that is
 * not declared, and a suite whose pins were weakened instead of skipped. The
 * list is short on purpose and grows by one line when a suite joins it.
 *
 * The scan is STATIC and read-only. It reads bytes; it never runs a suite,
 * never edits one, and never deletes a register entry.
 *
 * Marker detection is word-boundary aware on purpose: the first draft matched
 * a bare `xit(` and flagged every suite in the tree, because `process.exit(`
 * ends in it. See tests/quarantine-policy.test.js pin Q7.
 *
 * Usage:
 *   node scripts/test-quarantine.js            report and exit 0/1
 *   node scripts/test-quarantine.js --json     machine-readable report
 *   node scripts/test-quarantine.js --root DIR scan another tree (fixtures)
 *
 * Exit: 0 clean, 1 problems found, 2 usage error.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const REGISTER_REL = path.join('tests', 'quarantine.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 31;   // "30 days" with a one-day clock allowance
const EXTENDED_WINDOW_DAYS = 90;  // one maintainer extension
const MIN_REASON_CHARS = 10;

/**
 * Suites that grade a security property. A quarantine for any of these is
 * refused: the gap they catch must be fixed, not parked behind a date. This is
 * a declared list, not a guess, because a heuristic would flag half the tree.
 * Every path here is checked by the pin suite, so a renamed suite fails loudly.
 */
const SECURITY_SUITES = [
    'tests/taint-authority.test.js',
    'tests/delegation-attenuation.test.js',
    'tests/ssrf-redirect-hops.test.js',
    'tests/crypto-inventory.test.js',
    'tests/token-url-leak.test.js',
    'tests/audit-anchor.test.js',
    'tests/security-event-schema.test.js'
];

/**
 * A skip is not one syntax. These are the literal forms the tree uses or is
 * likely to grow. Each entry names its shape so a report says WHAT it found.
 */
const MARKERS = [
    { code: 'SUITE_SKIP', re: /(?:^|[^\w$.])(?:describe|suite|context)\.skip\s*\(/ },
    { code: 'TEST_SKIP', re: /(?:^|[^\w$.])(?:it|test|spec)\.skip\s*\(/ },
    { code: 'XDESCRIBE', re: /(?:^|[^\w$.])xdescribe\s*\(/ },
    { code: 'XIT', re: /(?:^|[^\w$.])xit\s*\(/ },
    { code: 'XTEST', re: /(?:^|[^\w$.])xtest\s*\(/ },
    { code: 'SKIP_OPTION', re: /\bskip\s*:\s*true\b/ },
    { code: 'SKIP_COMMENT', re: /(?:\/\/|\/\*|#)\s*SKIP\b/ }
];

function usage() {
    return [
        'Usage: node scripts/test-quarantine.js [--json] [--root DIR]',
        '',
        'Every literal test skip in tests/ must be named in tests/quarantine.json',
        'with an owner, a reason, an opened date and an expiry.',
        'A security suite may not be quarantined: fix the suite instead.',
        '',
        'Exit: 0 clean, 1 problems found, 2 usage error.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { json: false, root: DEFAULT_ROOT, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--root') {
            const next = argv[i + 1];
            if (!next) return { error: '--root needs a directory' };
            opts.root = path.resolve(next);
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

/** Every `*.test.js` / `*.test.mjs` under tests/, relative to the root. */
function listSuites(root) {
    const dir = path.join(root, 'tests');
    const out = [];
    if (!fs.existsSync(dir)) return out;
    (function walk(d) {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules' || entry.name === 'fixtures') continue;
                walk(p);
            } else if (/\.test\.(js|mjs|cjs)$/.test(entry.name)) {
                out.push(path.relative(root, p).split(path.sep).join('/'));
            }
        }
    })(dir);
    return out.sort();
}

/**
 * Static scan. A marker is reported once per line, with the shape that matched,
 * so two different forms on one line do not look like one finding.
 */
function scanSuites(root) {
    const markers = [];
    const suites = listSuites(root);
    for (const rel of suites) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            for (const m of MARKERS) {
                if (m.re.test(lines[i])) {
                    markers.push({
                        file: rel,
                        line: i + 1,
                        marker: m.code,
                        text: lines[i].trim().slice(0, 160)
                    });
                }
            }
        }
    }
    return { suites, markers };
}

function readRegister(root) {
    const file = path.join(root, REGISTER_REL);
    if (!fs.existsSync(file)) return { entries: [], missing: true, problems: [] };
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return {
            entries: [],
            missing: false,
            problems: [{
                code: 'REGISTER_UNREADABLE',
                message: REGISTER_REL + ' is not valid JSON: ' + e.message
            }]
        };
    }
    if (!Array.isArray(parsed)) {
        return {
            entries: [],
            missing: false,
            problems: [{
                code: 'REGISTER_UNREADABLE',
                message: REGISTER_REL + ' must be a JSON array of entries'
            }]
        };
    }
    return { entries: parsed, missing: false, problems: [] };
}

function isoDay(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const t = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(t) ? t : null;
}

function nonEmpty(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * One entry, checked against the policy. Returns a list of problems; an entry
 * that produces any problem contributes nothing else to the verdict.
 */
function validateEntry(entry, index) {
    const problems = [];
    const where = 'register entry ' + (index + 1);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return [{ code: 'INVALID_ENTRY', message: where + ': must be an object' }];
    }
    if (!nonEmpty(entry.file) || !/^tests\/.+\.test\.(js|mjs|cjs)$/.test(entry.file)) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "file" must be a path under tests/ ending in .test.js'
        });
    }
    if (!nonEmpty(entry.owner)) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "owner" is required (a skipped security check needs a name)'
        });
    }
    if (!nonEmpty(entry.reason) || entry.reason.trim().length < MIN_REASON_CHARS) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "reason" must say what is skipped and why (' + MIN_REASON_CHARS + '+ chars)'
        });
    }
    if (entry.security !== undefined && typeof entry.security !== 'boolean') {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "security" must be true or false when it is present'
        });
    }
    const opened = isoDay(entry.opened);
    const expires = isoDay(entry.expires);
    if (opened === null || expires === null) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "opened" and "expires" must be YYYY-MM-DD dates'
        });
        return problems;
    }
    const windowDays = Math.round((expires - opened) / DAY_MS);
    const extended = nonEmpty(entry.extendedBy);
    const limit = extended ? EXTENDED_WINDOW_DAYS : DEFAULT_WINDOW_DAYS;
    if (windowDays <= 0) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': "expires" must be after "opened"'
        });
    } else if (windowDays > limit) {
        problems.push({
            code: 'INVALID_ENTRY',
            file: entry.file,
            message: where + ': window of ' + windowDays + ' days exceeds ' + limit +
                (extended ? '' : ' (a maintainer extension needs "extendedBy")')
        });
    }
    return problems;
}

/**
 * The one rule a register cannot buy: a security assertion is fixed, not
 * parked. Two shapes reach it, because both are honest ways to name the suite:
 * the declared list in this file, and the entry's own `security: true`.
 */
function securityProblem(entry) {
    if (entry.security === true) {
        return {
            code: 'SECURITY_QUARANTINE',
            file: entry.file,
            declared: 'entry',
            message: entry.file + ' is declared a security suite by its own register entry: ' +
                'a security assertion is fixed, never quarantined'
        };
    }
    if (SECURITY_SUITES.includes(entry.file)) {
        return {
            code: 'SECURITY_QUARANTINE',
            file: entry.file,
            declared: 'list',
            message: entry.file + ' grades a security property (declared in SECURITY_SUITES): ' +
                'fix the suite or its determinism instead'
        };
    }
    return null;
}

function evaluate(root, now) {
    const { suites, markers } = scanSuites(root);
    const register = readRegister(root);
    const problems = register.problems.slice();

    const byFile = new Map();
    for (const m of markers) {
        if (!byFile.has(m.file)) byFile.set(m.file, []);
        byFile.get(m.file).push(m);
    }

    const registered = new Map();
    register.entries.forEach((entry, index) => {
        const entryProblems = validateEntry(entry, index);
        if (entryProblems.length) { problems.push(...entryProblems); return; }
        const expires = isoDay(entry.expires);
        if (registered.has(entry.file)) {
            problems.push({
                code: 'INVALID_ENTRY',
                file: entry.file,
                message: 'duplicate register entry for ' + entry.file
            });
            return;
        }
        const security = securityProblem(entry);
        if (security) problems.push(security);
        registered.set(entry.file, entry);
        if (expires < now) {
            problems.push({
                code: 'EXPIRED',
                file: entry.file,
                owner: entry.owner,
                expires: entry.expires,
                message: 'quarantine for ' + entry.file + ' expired on ' + entry.expires +
                    ' (owner: ' + entry.owner + ') - fix the suite or re-open with a new reason'
            });
        }
    });

    for (const [file, found] of byFile.entries()) {
        if (!registered.has(file)) {
            const first = found[0];
            problems.push({
                code: 'UNREGISTERED_SKIP',
                file,
                line: first.line,
                marker: first.marker,
                message: file + ':' + first.line + ' carries a skip (' + first.marker +
                    ') that tests/quarantine.json does not name'
            });
        }
    }

    for (const [file, entry] of registered.entries()) {
        if (!byFile.has(file)) {
            problems.push({
                code: 'STALE_ENTRY',
                file,
                owner: entry.owner,
                message: 'register entry for ' + file +
                    ' has outlived its skip - the suite no longer carries one, so close the entry'
            });
        }
    }

    return {
        ok: problems.length === 0,
        root,
        suites: suites.length,
        markers,
        securitySuites: SECURITY_SUITES.length,
        register: register.entries.length,
        registerFile: REGISTER_REL.split(path.sep).join('/'),
        problems
    };
}

function printHuman(report) {
    if (report.ok) {
        console.log('QUARANTINE: PASS (' + report.markers.length + ' skip marker(s) in ' +
            report.suites + ' suites, ' + report.register + ' register entry(ies), ' +
            report.securitySuites + ' security suite(s) that may not be quarantined)');
        return;
    }
    console.log('QUARANTINE: FAIL (' + report.problems.length + ' problem(s))');
    for (const p of report.problems) console.log('  ' + p.code + ': ' + p.message);
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) {
        console.error(opts.error + '\n\n' + usage());
        return 2;
    }
    if (opts.help) {
        console.log(usage());
        return 0;
    }
    const report = evaluate(opts.root, Date.now());
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = {
    MARKERS,
    SECURITY_SUITES,
    DEFAULT_WINDOW_DAYS,
    EXTENDED_WINDOW_DAYS,
    listSuites,
    scanSuites,
    validateEntry,
    evaluate,
    main
};
