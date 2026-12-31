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
 *   vant security signals          Recent anomaly signals from the audit chain
 *   vant security scan <path>      Refused: no filesystem scanner exists
 *
 * `signals` (vant#608) reads the DURABLE half: the rows the boot wiring
 * exports to `audit.log('anomaly:*', ...)`. The detector's in-memory baseline
 * does not survive a restart, but the signals do, so this reader works in a
 * fresh process and a past incident is still listable.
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
  vant security signals [--json] [--limit N] [--code CODE]
                                   Recent anomaly signals from the audit chain
  vant security scan <path>        Refused: lib/security.js has no filesystem scanner
  vant security check <item>       Refused: no item checker (use audit/report)

Exit codes: 0 ok · 1 refusal or failed check · 2 usage error`;

if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}

function refuseExtraArgs(verb, call) {
    const extra = args.slice(1);
    if (extra.length === 0) return;
    console.error('vant security ' + verb + ': unexpected argument' + (extra.length === 1 ? '' : 's') + ': ' + extra.join(' '));
    console.error('Usage: vant security ' + call);
    console.error('Run `vant security --help` for usage.');
    process.exit(2);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

/**
 * `vant security signals` - read the anomaly rows the boot wiring wrote.
 *
 * This is a READER over the audit chain, not over the live detector: the
 * baseline is in-process, but the exported rows are durable, so a fresh
 * process (and a past incident) can still be listed. One JSON object on
 * stdout for `--json`; diagnostics never go there (lib/audit.js logs to
 * stderr). Exit 0 on any verdict: a quiet week is not a failure.
 */
function signals(rest) {
    let json = false;
    let limit = 20;
    let code = null;
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') { json = true; continue; }
        if (a === '--limit' || a === '--code') {
            const v = rest[++i];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error('vant security signals: ' + a + ' needs a value');
                console.error('Usage: vant security signals [--json] [--limit N] [--code CODE]');
                console.error('Run `vant security --help` for usage.');
                process.exit(2);
            }
            if (a === '--limit') limit = parseInt(v, 10); else code = v;
            continue;
        }
        if (a.startsWith('--limit=')) { limit = parseInt(a.slice('--limit='.length), 10); continue; }
        if (a.startsWith('--code=')) { code = a.slice('--code='.length); if (!code) { console.error('vant security signals: --code needs a value'); console.error('Usage: vant security signals [--json] [--limit N] [--code CODE]'); console.error('Run `vant security --help` for usage.'); process.exit(2); } continue; }
        console.error('vant security signals: unknown argument "' + a + '" (use [--json] [--limit N] [--code CODE])');
        console.error('Usage: vant security signals [--json] [--limit N] [--code CODE]');
        console.error('Run `vant security --help` for usage.');
        process.exit(2);
    }
    if (!Number.isInteger(limit) || limit < 1) {
        console.error('vant security signals: --limit needs a positive integer');
        console.error('Usage: vant security signals [--json] [--limit N] [--code CODE]');
        console.error('Run `vant security --help` for usage.');
        process.exit(2);
    }

    const audit = require('../lib/audit');
    let entries;
    try {
        entries = audit.getLedger().entries || [];
    } catch (e) {
        console.error('vant security signals: the audit ledger could not be read: ' + (e && e.message ? e.message : e));
        process.exit(1);
    }

    const all = entries.filter((r) => String((r && r.action) || '').startsWith('anomaly:'));
    const chosen = code ? all.filter((r) => r && r.data && r.data.code === code) : all;
    const rows = chosen.slice(-limit).map((r) => {
        const d = (r && r.data && typeof r.data === 'object') ? r.data : {};
        return {
            timestamp: r.timestamp,
            action: r.action,
            code: d.code || null,
            severity: d.severity || null,
            subject: d.subject || null,
            brain: d.brain === undefined ? null : d.brain,
            count: Number.isFinite(d.count) ? d.count : 1,
            windowMs: Number.isFinite(d.windowMs) ? d.windowMs : null,
            threshold: Number.isFinite(d.threshold) ? d.threshold : null,
            detail: (d.detail && typeof d.detail === 'object') ? d.detail : {}
        };
    });

    let source = '(unknown)';
    try {
        const path = require('path');
        const brain = require('../lib/brain');
        if (typeof brain.getBrainPath === 'function') source = path.join(brain.getBrainPath(), '.audit.json');
    } catch { /* the path is a courtesy; the rows are the report */ }

    const answer = {
        schema: 'vant-security-signals/1',
        source,
        counts: { rows: rows.length, total: all.length },
        signals: rows
    };

    if (json) {
        process.stdout.write(JSON.stringify(answer, null, 2) + '\n');
        process.exit(0);
    }

    console.log('anomaly signals  (' + answer.schema + ')');
    console.log('  source  ' + source);
    console.log('  rows    ' + rows.length + ' of ' + all.length);
    if (rows.length === 0) {
        console.log('  (none)');
        process.exit(0);
    }
    for (const row of rows) {
        const when = Number.isFinite(Number(row.timestamp)) ? new Date(Number(row.timestamp)).toISOString() : String(row.timestamp);
        const detail = Object.entries(row.detail).slice(0, 4).map(([k, v]) => k + '=' + v).join(' ');
        console.log('  ' + when + '  ' + String(row.severity || '?').padEnd(6) + '  ' +
            String(row.code || '?').padEnd(30) + '  ' + String(row.subject || '?') +
            (detail ? '  ' + detail : ''));
    }
    process.exit(0);
}

(async () => {
    const security = require('../lib/security');

    if (subcmd === 'audit' || subcmd === 'review') {
        refuseExtraArgs(subcmd, 'audit');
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
        refuseExtraArgs(subcmd, 'report');
        console.log(JSON.stringify(security.getStatus(), null, 2));
        process.exit(0);
    }

    if (subcmd === 'metrics') {
        // The report is a read of the hash-chained ledger; it exits 0 on any
        // verdict on purpose (a gate on 'suspicious' fails every quiet week).
        const { main } = require('../lib/metrics-report.js');
        process.exit(main(args.slice(1)));
    }

    if (subcmd === 'signals' || subcmd === 'anomaly') {
        return signals(args.slice(1));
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
