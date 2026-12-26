#!/usr/bin/env node
'use strict';

/**
 * `vant conform` — build or verify a conformance evidence bundle (vant#566).
 *
 *   vant conform --profile iso9001|iso27001 [--since YYYY-MM-DD] [--out evidence.zip]
 *   vant conform --verify evidence.zip
 *
 * Exit codes follow the CLI law: 2 for a usage refusal (bad or missing flag,
 * unknown profile), 1 for an operational refusal (a clause has no evidence in
 * the window, or the bundle failed verification), 0 when every clause is
 * evidenced and the bundle verifies.
 */

const fs = require('fs');
const path = require('path');
const conformance = require('../lib/conformance');

// lib/conformance.js is pure over this adapter: the fs call sites live in the
// bin, so the lib/ census (scripts/audit-runtime.js) does not grow for a
// feature that only reads a ledger and writes one file.
const io = {
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    readdir: (dir) => fs.readdirSync(dir)
};

const USAGE = [
    'vant conform - build or verify a conformance evidence bundle',
    '',
    '  vant conform --profile iso9001|iso27001 [--since YYYY-MM-DD] [--out evidence.zip]',
    '  vant conform --verify evidence.zip',
    '',
    'Options:',
    '  --profile <name>   conformance map to walk: iso9001 or iso27001 (default: iso9001)',
    '  --since <date>     window start, YYYY-MM-DD or ISO (default: 30 days ago)',
    '  --out <file.zip>   bundle path (default: conformance-<profile>-<date>.zip)',
    '  --verify <file>    re-check a bundle instead of building one',
    '  --json             machine-readable summary on stdout',
    '  --help, -h         show this help',
    '',
    'Exit: 0 every clause evidenced and the bundle verifies; 1 operational refusal;',
    '      2 usage refusal.'
].join('\n');

function fail(code, message) {
    console.error('conform: ' + message);
    return code;
}

function summary(result, profile) {
    const counts = result.counts;
    console.log('CONFORM ' + profile + ': ' + counts.clauses + ' clause(s), '
        + counts.evidenced + ' evidenced, ' + counts.unevidenced + ' unevidenced, '
        + counts.records + ' record(s) since ' + result.since);
    console.log('  bundle: ' + path.resolve(result.out));
    console.log('  manifest sha256: ' + result.digest);
    if (result.unevidenced.length) {
        console.error('  unevidenced: ' + result.unevidenced.join(', '));
        console.error('CONFORM: FAIL (a clause with no record in the window is a gap, not a pass)');
    } else {
        console.log('CONFORM: PASS');
    }
}

function main(argv) {
    const args = Array.isArray(argv) ? argv.slice() : [];
    if (args.includes('--help') || args.includes('-h')) {
        console.log(USAGE);
        return 0;
    }
    // Bare invocation prints the usage screen on STDOUT and exits 2 (the
    // house shape: bin/trust.js does the same). tests/ci.js's smoke judge reads
    // a nonzero exit as "runs" only when stdout carries the usage screen.
    if (!args.length) {
        console.log(USAGE);
        return 2;
    }

    const options = { profile: 'iso9001', case: 'build' };
    const valueOf = (flag) => {
        const at = args.indexOf(flag);
        if (at < 0) return { given: false };
        const value = args[at + 1];
        if (value === undefined || String(value).startsWith('--')) return { given: true, value: null };
        return { given: true, value };
    };

    const known = new Set(['--profile', '--since', '--out', '--verify', '--json']);
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--json') continue;
        if (!known.has(arg)) return fail(2, 'unknown option ' + arg + '\n\n' + USAGE);
        const value = args[i + 1];
        if (value === undefined || String(value).startsWith('--')) return fail(2, arg + ' needs a value\n\n' + USAGE);
        i++;
    }

    const profileArg = valueOf('--profile');
    if (profileArg.given) {
        if (!Object.prototype.hasOwnProperty.call(conformance.PROFILES, profileArg.value)) {
            return fail(2, 'unknown profile ' + JSON.stringify(profileArg.value)
                + ' (known: ' + Object.keys(conformance.PROFILES).join(', ') + ')');
        }
        options.profile = profileArg.value;
    }

    const verifyArg = valueOf('--verify');
    const outArg = valueOf('--out');
    const sinceArg = valueOf('--since');
    if (verifyArg.given && (outArg.given || sinceArg.given)) {
        return fail(2, '--verify checks an existing bundle; it takes no --out or --since');
    }

    const asJson = args.includes('--json');

    if (verifyArg.given) {
        const file = verifyArg.value;
        let result;
        try {
            result = conformance.verify(fs.readFileSync(file));
        } catch (e) {
            return fail(1, (e.code ? e.code + ': ' : '') + e.message);
        }
        if (asJson) {
            console.log(JSON.stringify(result, null, 2));
        } else if (result.ok) {
            const counts = result.manifest && result.manifest.counts ? result.manifest.counts : {};
            console.log('CONFORM VERIFY: PASS (' + (result.manifest ? result.manifest.entries.length : 0) + ' entries, '
                + (counts.clauses === undefined ? '?' : counts.clauses) + ' clause(s), '
                + (counts.unevidenced === undefined ? '?' : counts.unevidenced) + ' unevidenced)');
            console.log('  manifest sha256: ' + result.digest);
        } else {
            for (const problem of result.problems) console.error('  ' + problem);
            console.error('CONFORM VERIFY: FAIL (' + result.problems.length + ' problem(s))');
        }
        return result.ok ? 0 : 1;
    }

    if (sinceArg.given) {
        try {
            conformance.parseSince(sinceArg.value);
        } catch (e) {
            return fail(2, e.message);
        }
        options.since = sinceArg.value;
    }

    const today = new Date().toISOString().slice(0, 10);
    options.out = outArg.given ? outArg.value : 'conformance-' + options.profile + '-' + today + '.zip';

    let result;
    try {
        result = conformance.build(Object.assign({ io }, options));
        fs.mkdirSync(path.dirname(path.resolve(result.out)), { recursive: true });
        fs.writeFileSync(result.out, result.archive);
    } catch (e) {
        return fail(1, (e.code ? e.code + ': ' : '') + e.message);
    }
    if (asJson) {
        const printable = Object.assign({}, result);
        delete printable.archive;
        console.log(JSON.stringify(printable, null, 2));
    } else {
        summary(result, options.profile);
    }
    return result.ok ? 0 : 1;
}

module.exports = { main, USAGE };

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
