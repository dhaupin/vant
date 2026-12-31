#!/usr/bin/env node
/**
 * Vant Audit Generator
 *
 * Generates dynamic AUDIT.md report from codebase analysis.
 * Report logic lives in lib/audit-report.js (pass 24) — this CLI keeps
 * only arg parsing, repo containment, and output modes.
 * (lib/audit.js itself is the shared audit/logger — do not repurpose it.)
 *
 * USAGE:
 *   vant audit                  # Generate to stdout
 *   vant audit --out AUDIT.md   # Write to file (--out FILE or --out=FILE)
 *   vant audit --json           # JSON output
 *   vant audit tamper-status    # Read the tamper journal (--json, --ack, --by NAME)
 *
 * INTEGRATION:
 *   - GitHub Actions: After build job
 *   - Scheduled: Weekly/monthly workflow
 *   - Manual: On demand
 */

const fs = require('fs');
const path = require('path');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'audit-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'audit-cli' }); }

// (pass 24) Install root via VANT_REPO_ROOT anchor (dispatcher sets it for
// routed commands; direct invocation falls back to this install tree).
const ROOT = require('../lib/anchor').getRepoRoot();
const args = process.argv.slice(2);

const REPORT_USAGE = 'Usage: vant audit [--out FILE|--out=FILE|--json]';
const TAMPER_USAGE = 'Usage: vant audit tamper-status [--json] [--ack] [--by NAME]';
const ACCEPTED = 'Accepted: --out FILE | --out=FILE | --json | tamper-status [--json] [--ack] [--by NAME]';

// (round 434) `vant audit tamper-status` is the surface three doctor remedies name
// when the trail is suspect, torn or tampered (`lib/doctor-security.js`). The
// journal and its reader already existed (`lib/audit.js` tamperStatus /
// acknowledgeTamper) and NOTHING exposed them, so the advice dead-ended in the
// one scenario it exists for.
function runTamperStatus(argv) {
    const audit = require('../lib/audit');
    let jsonMode = false;
    let ack = false;
    let by = null;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') { jsonMode = true; continue; }
        if (a === '--ack') { ack = true; continue; }
        if (a === '--by' || a.startsWith('--by=')) {
            const v = a === '--by' ? argv[i + 1] : a.slice('--by='.length);
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error('--by needs a name');
                console.error(TAMPER_USAGE);
                process.exit(2);
            }
            by = v;
            if (a === '--by') i++;
            continue;
        }
        console.error('Unknown argument(s): ' + a);
        console.error(TAMPER_USAGE);
        process.exit(2);
    }

    if (ack) {
        _checkWrite();
        const res = audit.acknowledgeTamper(by || 'operator');
        if (jsonMode) {
            console.log(JSON.stringify(res, null, 2));
            process.exit(0);
        }
        if (!res.acknowledged) {
            console.log('Nothing to acknowledge: the tamper journal holds no unacknowledged tear.');
            process.exit(0);
        }
        console.log('Acknowledged the tear recorded at ' + res.tamperAt + ' (by ' + res.by + ' at ' + res.at + ').');
        console.log('The acknowledgement is itself a journal record, so the trail keeps the evidence.');
        process.exit(0);
    }

    _checkRead();
    // Reading the LEDGER is what detects a tear: the salvage, the evidence copy and
    // the journal write all live in getLedger(), while tamperStatus() only reads the
    // journal. Without this read the command answered "clean, 0 tear(s)" and exited 0
    // on a torn trail until something else happened to read the ledger first - the
    // dead end the verb exists to close. An unrecoverable tear journals itself and
    // then throws, so the refusal is caught and the journal is read either way.
    try { audit.getLedger(); } catch (e) { /* journaled before the refusal */ }
    const st = audit.tamperStatus();
    const journal = audit.TAMPER_JOURNAL_FILE;
    // Exit codes: 0 clean, 1 the trail is not clean (a tear, or a journal that
    // cannot be read), 2 usage. A read that answers "the evidence is degraded"
    // must not look like a pass to a script.
    const dirty = st.tampered === true || Boolean(st.unreadable);
    if (jsonMode) {
        console.log(JSON.stringify({ ...st, journal }, null, 2));
        process.exit(dirty ? 1 : 0);
    }
    if (st.unreadable) {
        console.error('Audit tamper journal: UNREADABLE (' + journal + ')');
        console.error('  reason: ' + st.unreadable);
        console.error('  the journal cannot be parsed, so its chain cannot be trusted; keep a copy and re-anchor.');
        process.exit(1);
    }
    if (!st.tampered) {
        console.log('Audit tamper journal: clean (' + journal + ', ' + (st.count || 0) + ' tear(s) recorded)');
        if (st.journalUnwritable) console.log('  last write failed: ' + st.journalUnwritable);
        process.exit(0);
    }
    console.log('Audit tamper journal: TAMPERED (' + journal + ')');
    console.log('  recorded: ' + st.at);
    if (st.file) console.log('  file: ' + st.file);
    if (Number.isFinite(st.bytes)) console.log('  bytes: ' + st.bytes);
    if (Number.isFinite(st.salvagedEntries)) console.log('  salvaged entries: ' + st.salvagedEntries);
    if (st.evidence) console.log('  evidence copy: ' + st.evidence);
    console.log('  recoverable: ' + (st.recoverable === false ? 'no' : 'yes'));
    if (st.reason) console.log('  reason: ' + st.reason);
    console.log('  tears recorded: ' + (st.count || 0));
    console.log('  acknowledge with: vant audit tamper-status --ack');
    process.exit(1);
}

// A bare word is a typo, not a request: `vant audit zzz` generated the full
// report and exited 0 before round 18. The verb set is closed and named.
if (args.length && !String(args[0]).startsWith('-') && args[0] !== 'tamper-status') {
    console.error('Unknown argument(s): ' + args[0]);
    console.error(ACCEPTED);
    console.error(REPORT_USAGE);
    console.error(TAMPER_USAGE);
    process.exit(2);
}
if (args[0] === 'tamper-status') runTamperStatus(args.slice(1));

// (round 18) A bare argument was ignored: `vant audit zzz` generated the full
// report and exited 0, so a typo looked like a completed audit.
const _stray = [];
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help' || a === '--json') continue;
    if (a === '--out') {
        const v = args[i + 1];
        if (v === undefined || v === '' || String(v).startsWith('-')) {
            console.error('--out needs a file path');
            console.error('Usage: vant audit [--out FILE|--out=FILE|--json]');
            console.error('Run `vant audit --help` for usage.');
            process.exit(2);
        }
        i++;
        continue;
    }
    if (a.startsWith('--out=')) {
        if (!a.slice('--out='.length)) {
            console.error('--out needs a file path');
            console.error('Usage: vant audit [--out FILE|--out=FILE|--json]');
            console.error('Run `vant audit --help` for usage.');
            process.exit(2);
        }
        continue;
    }
    _stray.push(a);
}
if (_stray.length) {
    console.error('Unknown argument(s): ' + _stray.join(' '));
    console.error(ACCEPTED);
    console.error(REPORT_USAGE);
    console.error(TAMPER_USAGE);
    process.exit(2);
}

// Show help
if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Vant Audit Generator

USAGE:
  vant audit                       # Generate to stdout
  vant audit --out FILE            # Write to file
  vant audit --json                # JSON output
  vant audit tamper-status         # Read the tamper journal
  vant audit tamper-status --json  # The same answer, machine-readable
  vant audit tamper-status --ack   # Acknowledge the latest tear (--by NAME)

The tamper journal is the durable record of every torn or tampered audit trail
(round 54). \`tamper-status\` exits 0 on a clean journal, 1 when the trail is not
clean (a tear, or a journal that cannot be read), and 2 on a usage error.

EXAMPLES:
  vant audit --out AUDIT.md
  vant audit --json > audit.json
  vant audit tamper-status
`);
    process.exit(0);
}

function main() {
    _getSandbox();
    if (_sandbox) _checkRead();

    // (pass 24) Report generation lives in lib/audit-report.js — importable
    // and unit-testable; the CLI is thin: args, containment, output.
    // (lib/audit.js is the shared logger; the report generator must not
    // live there — first extraction attempt clobbered it.)
    const { generateAuditReport } = require('../lib/audit-report');
    const { report } = generateAuditReport({ root: ROOT });

    // (pass 23 census) Accept both --out FILE and --out=FILE; validate the
    // path (repo containment + vaf) before the on-purpose raw fs write.
    const eqForm = args.find(a => a.startsWith('--out='))?.split('=')[1];
    const spForm = (() => { const i = args.indexOf('--out'); return i !== -1 ? args[i + 1] : undefined; })();
    const outFile = eqForm || spForm;
    const jsonMode = args.includes('--json');

    if (outFile) {
        _checkWrite();
        const rel = path.relative(ROOT, path.resolve(ROOT, outFile));
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            console.error('Error: --out must stay inside the repo (got: ' + outFile + ')');
            process.exit(1);
        }
        const vaf = require('../lib/vaf');
        const check = vaf.checkPathTraversal(rel);
        if (check.blocked) {
            console.error('Error: --out path blocked: ' + check.reason);
            process.exit(1);
        }
        fs.writeFileSync(path.join(ROOT, rel), report);
        console.error('Audit written to: ' + rel);
    } else if (jsonMode) {
        console.log(JSON.stringify({ generated: new Date().toISOString(), report: report }, null, 2));
    } else {
        console.log(report);
    }
}

main();
