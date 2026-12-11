#!/usr/bin/env node
/**
 * Vant Security CLI
 *
 * (audit round 20) Every verb here printed its INTENT ("Scanning: .",
 * "Running security audit...", "Generating security report...") and exited 0
 * while never calling lib/security.js - `vant security audit` as a CI step
 * was a green light that ran nothing. The verbs that have a real function in
 * the lib are now wired; the one that does not (filesystem scanning - there
 * is no scanner in lib/security.js) refuses with a named reason and rc 1
 * instead of pretending.
 *
 * Usage:
 *   vant security audit            Run the lib's own self-test suite
 *   vant security report           Layer / capability status
 *   vant security scan <path>      Refused: no filesystem scanner exists
 *
 * Exit codes: 0 ok · 1 refusal or a failed check · 2 usage error.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

const USAGE = `Vant Security CLI - security utilities

Usage:
  vant security audit              Run the lib self-test suite (rc 1 if any test fails)
  vant security report             Layer / capability status
  vant security metrics [--since 7d] [--json] [--prometheus]
                                   Refusal counts from the audit ledger (see --help)
  vant security scan <path>        Refused: lib/security.js has no filesystem scanner
  vant security check <item>       Refused: no item checker (use audit/report)

Exit codes: 0 ok · 1 refusal or failed check · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

(async () => {
    const security = require('../lib/security');

    if (subcmd === 'audit' || subcmd === 'review') {
        const r = await security.runSelfTests();
        const tests = Array.isArray(r && r.tests) ? r.tests : [];
        const failed = tests.filter(t => !t || t.passed !== true);
        console.log(JSON.stringify(r, null, 2));
        if (tests.length === 0) {
            console.error('\u2717 the self-test suite answered no results');
            process.exit(1);
        }
        if (failed.length > 0) {
            console.error('\u2717 ' + failed.length + ' of ' + tests.length + ' self-tests failed: ' +
                failed.map(t => (t && t.name) || 'unnamed').join(', '));
            process.exit(1);
        }
        console.log('\u2713 ' + tests.length + ' self-tests passed');
        process.exit(0);
    }

    if (subcmd === 'report' || subcmd === 'summary') {
        console.log(JSON.stringify(security.getStatus(), null, 2));
        process.exit(0);
    }

    if (subcmd === 'metrics') {
        // The report is a read of the hash-chained ledger; it exits 0 on any
        // verdict on purpose (a gate on 'suspicious' fails every quiet week).
        const { main } = require('../scripts/metrics-report.js');
        process.exit(main(args.slice(1)));
    }

    if (subcmd === 'scan' || subcmd === 'check') {
        return refuse('security ' + subcmd,
            'lib/security.js exports runSelfTests(), getStatus() and checkBrainHealth(); ' +
            'there is no path scanner. Use `vant security audit` for the self-test suite ' +
            'or `vant security report` for layer status.');
    }

    console.error('Unknown security command: ' + subcmd);
    console.error(USAGE);
    process.exit(2);
})().catch(err => {
    console.error('Security error: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
});
