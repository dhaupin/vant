#!/usr/bin/env node
/**
 * `vant doctor --security` (vant#577) — the operator self-check.
 *
 *   node scripts/doctor-security.js           human report
 *   node scripts/doctor-security.js --json    machine report
 *
 * Exit: 0 ok or warn, 1 fail, 2 unknown (could not measure - not a pass).
 * The grading lives in `lib/doctor-security.js`; this file only prints.
 */

'use strict';

const { run, SCHEMA, CHECKS } = require('../lib/doctor-security');

const args = process.argv.slice(2);

if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: vant doctor --security [--json]');
    console.log('');
    console.log('Grades the hardening posture of THIS install. Exit 0 = ok/warn,');
    console.log('1 = fail, 2 = unknown (a check could not read its input).');
    process.exit(0);
}

const unknownArg = args.find((a) => a !== '--json');
if (unknownArg) {
    console.error('doctor-security: unknown argument "' + unknownArg + '" (use --json or --help)');
    process.exit(3);
}

const asJson = args.includes('--json');
const report = run();

if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.exitCode);
}

const SYMBOL = { ok: '\u2713', warn: '!', fail: '\u2717', unknown: '?' };

console.log('\nvant doctor --security  (' + SCHEMA + ')');
console.log('checks=' + report.total + '  status=' + report.status.toUpperCase() +
    '  ok=' + report.counts.ok + ' warn=' + report.counts.warn +
    ' fail=' + report.counts.fail + ' unknown=' + report.counts.unknown);
console.log('');

for (const r of report.rows) {
    console.log('  ' + SYMBOL[r.status] + ' ' + r.id + ' [' + r.severity + '] ' + r.detail);
    if (r.status !== 'ok') console.log('      remedy: ' + r.remedy);
}

console.log('');
if (report.status === 'fail') {
    console.log('FAIL: ' + report.fails.join(', '));
    if (report.unknowns.length) {
        console.log('Also unmeasured: ' + report.unknowns.join(', ') + ' (not a pass either)');
    }
} else if (report.status === 'unknown') {
    // Never print a pass line here: an unanswered check is not a green light.
    console.log('COULD NOT MEASURE: ' + report.unknowns.join(', '));
    console.log('This is not a pass. Fix the remedy above and run again.');
} else if (report.status === 'warn') {
    console.log('Findings on a working install: ' + report.warns.join(', '));
} else {
    console.log('All ' + report.total + ' checks answered ok.');
}

console.log('');
console.log('What this does not check: ' + CHECKS.length + ' checks only.');
console.log('See docs/operations/doctor-security.md for the list and the seams.');
process.exit(report.exitCode);
