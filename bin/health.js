#!/usr/bin/env node
// Load the install's .env before the VAF chain hydrates config and storage.
require('../lib/primitives').loadEnvFile();
// Initialises the VAF security chain (kept for its side effect).
require("../lib/vaf");

/**
 * Vant Health Check
 * Checks system state and model integrity
 *
 * Usage: vant health [-h|--help] [-q|--quiet]
 *
 * (issues #450, #452, the #510 sweep) ONE VERDICT, TWO SURFACES.
 *
 * This file used to be a second judge: it ran its own copy of every probe,
 * picked its own glyphs (a never-backed-up brain drew a red `✗` here while the
 * machine report called it `warn`) and had no exit path at all, so a tree that
 * FAILED printed `✗` lines and exited 0. `vant start` reads this process's
 * code, which is how it stamped `Health: OK` over `✗ DIVERGED from last
 * anchor`.
 *
 * Now: `lib/health-report.collect()` judges, `lib/health-human.render()`
 * draws, `lib/health-verdict.js` maps the verdict to an exit code, and both
 * `vant health` and `vant health --json` exit from it. Warnings stay non-fatal
 * (a fresh install has no .env and has never backed up).
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help') {
    console.log('Usage: vant health [-h|--help] [-q|--quiet] [--sweep] [--json] [--strict]');
    console.log('');
    console.log('  -h, --help   Show this help');
    console.log('  -q, --quiet  Minimal output');
    console.log('  --sweep      Quarantine corrupt memory/state rows and remove stranded write temps');
    console.log('  --json       Machine-readable report on stdout (exit 1 when a check fails, issue #450)');
    console.log('  --strict     Treat a degraded (warn) row as fatal too - only a fully green tree exits 0');
    console.log('');
    console.log('Exit: 0 when every check is ok or warn (or ok only, under --strict);');
    console.log('      1 when a check fails OR cannot answer (unknown: a probe that hung past its');
    console.log('      deadline, threw, or returned no row) - an unanswered check is not a pass.');
    process.exit(0);
}

// (leftovers) THE FLAG SET IS CLOSED. An unknown flag used to be ignored
// entirely, so `vant health --jsonn` (or any typo) ran the human surface and
// exited on the tree's verdict — a mistyped flag read as accepted, and a
// container healthcheck that meant the machine contract silently got prose.
// The doors do not come through here (REST /health?deep=1 and the MCP tool
// call lib/health-report.collect() directly), so refusing an unknown flag
// cannot break them.
const KNOWN_FLAGS = new Set(['-h', '--help', '-q', '--quiet', '--sweep', '--json', '--strict']);
const unknownFlags = args.filter((a) => !KNOWN_FLAGS.has(a));
if (unknownFlags.length > 0) {
    console.error('vant health: unknown flag ' + unknownFlags.map((f) => JSON.stringify(f)).join(', ') +
        ' (known: -h/--help, -q/--quiet, --sweep, --json, --strict)');
    process.exit(2);
}

// Parse: support both -q/--quiet, and --sweep (pass 117 debris janitor:
// operator intent to actually REMOVE stranded write temps, not just report).
// -q/--quiet renders only the verdict line; the full human report stays the default.
const argsSet = new Set(args);
const sweep = argsSet.has('--sweep');
const jsonMode = argsSet.has('--json');
const quiet = argsSet.has('-q') || argsSet.has('--quiet');
// (vant#609) STRICT MODE: a machine that wants "only a fully green tree passes"
// asks for it. The default keeps `warn` non-fatal, because a fresh install has
// no .env and has never backed up - making that fatal turned every first boot
// into a warning boot, and `vant start` labels a non-zero child WARNINGS.
// `unknown` (a probe that did not answer) is fatal in BOTH modes.
const strict = argsSet.has('--strict');
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'health-cli' }); }

const { collect, resolveBrain } = require('../lib/health-report');
const { render } = require('../lib/health-human');
const { verdict } = require('../lib/health-verdict');

/**
 * (onboard-first-run) A brain with no anchor yet is a legitimate fresh
 * install: anchor NOW so the next run has a baseline to defend. This is the
 * only side effect health has, it never changes a status, and it lives here
 * (not in collect()) so a read-only surface - `--json`, `/health?deep=1` -
 * cannot write on a poll.
 *
 * @returns {string|null} the line to print in the integrity section
 */
function anchorBaselineIfNeeded(report) {
    const checks = report.checks || [];
    // (health lane, 2026-12-04) THE ANCHOR IS A WRITE, AND IT USED TO REPAIR
    // THE TREE IT HAD JUST CALLED FAILING. It fired for any unanchored tree,
    // including one whose brain/dirs checks failed: `anchorNow()` created
    // models/private/<brain>/, so the NEXT `vant health --json` (a container
    // probe, a cron) answered ok/0 for the very tree the human run printed as
    // FAIL - measured here in a temp cwd, human exit 1 then json exit 0. A
    // check must never manufacture the state it then measures, so anchoring
    // is now reserved for a tree with no failing row at all: a healthy,
    // merely unanchored install.
    if (checks.some((c) => c && c.status === 'fail')) return null;
    const row = checks.find((c) => c.id === 'brain-integrity');
    if (!row || row.status !== 'warn' || !row.data || row.data.lastAnchored !== null) return null;
    try {
        const { BrainVerifier } = require('../lib/state/brain-verify');
        new BrainVerifier(row.data.brainPath).anchorNow('vant health first anchor');
        return 'no anchor existed — baseline anchored (next run verifies against it)';
    } catch (e) {
        return 'no anchor recorded yet (baseline anchor failed: ' + e.message + ')';
    }
}

/**
 * The human surface: collect once, render from the rows, exit from the
 * verdict. Returns the verdict so a caller (and the pins) can inspect it.
 */
function run() {
    _checkRead();
    const report = collect({ sweep, strict });
    const anchorNote = anchorBaselineIfNeeded(report);
    const { text, verdict: v } = render(report, { anchorNote, quiet });
    process.stdout.write(text);
    return v;
}

// (issues #450, #452) THE MACHINE CONTRACT. `--json` emits the structured
// deep report and nothing else on stdout, so a container healthcheck or a
// dashboard can name the failing check. Exit 1 when a check FAILS (a 'warn'
// is a finding, not a break: a fresh tree has no .env and has never been
// backed up, which must not read as "this install is broken").
if (jsonMode) {
    _checkRead();
    let report;
    try {
        report = collect({ sweep, strict });
    } catch (e) {
        // A report that could not be BUILT is an unknown install, not a broken
        // one: no probe ran, so nothing is known. Exit is 1 either way; the
        // status is what the operator reads.
        report = {
            ok: false,
            status: 'unknown',
            exitCode: 1,
            strict,
            unknowns: ['report'],
            version: require('../package.json').version,
            generatedAt: new Date().toISOString(),
            checks: [{ id: 'report', status: 'fail', detail: e.message }]
        };
    }
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    // Set the code and let the loop drain: `process.exit()` can truncate a
    // piped stdout, and a healthcheck parsing the last JSON byte must see all
    // of it. (The pre-patch human path already terminated naturally.)
    process.exitCode = verdict(report).exitCode;
} else {
    process.exitCode = run().exitCode;
}

module.exports = { run, collect, render, verdict, resolveBrainPath: resolveBrain };
