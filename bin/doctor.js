#!/usr/bin/env node
/**
 * `vant doctor --security` (vant#577) — the operator self-check.
 *
 *   vant doctor --security            human report
 *   vant doctor --security --json     machine report
 *
 * Exit: 0 ok or warn, 1 fail, 2 unknown (could not measure - not a pass),
 * 3 usage. The grading lives in `lib/doctor-security.js`; this file only reads
 * the flags and prints. `--security` is accepted and optional: it is the only
 * mode that exists, and a bare `vant doctor` runs the same checks.
 */

'use strict';

const { run, SCHEMA, CHECKS } = require('../lib/doctor-security');
const nodeSupport = require('../lib/node-support');

/**
 * (vant#710) WHICH mycelium reader and wire this binary carries.
 *
 * The reader is vendored bytes pinned by commit, and the sidecar wire is one
 * contract version. Both are facts a reader can drift away from silently, so
 * the doctor prints them beside the layout and node versions. It does not
 * contact the sidecar: this door opens no sockets, by design.
 */
function myceliumPin() {
    try {
        const path = require('path');
        const v = JSON.parse(require('fs').readFileSync(
            path.join(__dirname, '..', 'lib', 'vendor', 'mycelium', 'VENDOR.json'), 'utf8'));
        const { MyceliumConnector } = require('../lib/connectors/mycelium');
        return {
            commit: v.commit || null,
            commitShort: v.commit_short || (v.commit ? String(v.commit).slice(0, 7) : null),
            snapshot: (v.contract && v.contract.snapshot) || null,
            delta: (v.contract && v.contract.delta) || null,
            contract: MyceliumConnector.SUPPORTED_CONTRACT,
            vendoredAt: v.vendored_at || null
        };
    } catch (e) {
        return { error: String((e && e.message) || e).slice(0, 160) };
    }
}

const USAGE = `Usage: vant doctor [--security] [--json]

Grades the hardening posture of THIS install with ${CHECKS.length} checks.
--security is accepted and optional; a bare \`vant doctor\` runs the same checks.
Exit 0 = ok/warn, 1 = fail, 2 = unknown (a check could not read its input) or usage error.`;

const SYMBOL = { ok: '\u2713', warn: '!', fail: '\u2717', unknown: '?' };

// One fact per line at 80 columns: a row's detail and remedy are prose, and the
// row that reports an unsigned brain history ran to 233 and 279 characters on a
// fresh install (tests/wave-v18-fresh-user.test.js F8/F9). The row DATA is
// unchanged - only this printer wraps - so every pin that reads report.rows
// still sees one string per field.
const WRAP_WIDTH = 78;
function wrapText(prefix, text, contIndent) {
    const words = String(text === undefined || text === null ? '' : text).split(/\s+/).filter(Boolean);
    if (!words.length) return prefix.trimEnd();
    const lines = [];
    let line = prefix;
    for (const word of words) {
        const next = line === '' ? word : line + (line.endsWith(' ') ? '' : ' ') + word;
        if (next.length > WRAP_WIDTH && line.trim() !== '') {
            lines.push(line.trimEnd());
            line = contIndent + word;
        } else {
            line = next;
        }
    }
    lines.push(line.trimEnd());
    return lines.join('\n');
}

/**
 * Run the door.
 * @param {string[]} argv - arguments after `doctor`
 * @returns {number} process exit code
 */
function main(argv) {
    const args = Array.isArray(argv) ? argv.slice() : [];

    if (args.includes('-h') || args.includes('--help')) {
        console.log(USAGE);
        return 0;
    }

    const unknownArg = args.find((a) => a !== '--json' && a !== '--security');
    if (unknownArg) {
        console.error('vant doctor: unknown argument "' + unknownArg + '" (known: --security, --json, -h/--help)');
        console.error(USAGE);
        console.error('Run `vant doctor --help` for usage.');
        return 2;
    }

    const asJson = args.includes('--json');
    const report = run();

    // (vant#656) The brain layout is a WRITE-SAFETY fact, not a hardening
    // check: a tree written by a newer binary is read-only to this one, and an
    // operator needs to see the two versions side by side. A reader that can
    // read the tree may still write nothing. Reported on every run, so the
    // green lines never imply "writable".
    let layout;
    try {
        const s = require('../lib/migrations').status();
        layout = {
            onDisk: s.markerVersion,
            markerState: s.markerState,
            supported: s.targetVersion,
            readOnly: !!s.downgrade,
            refusal: s.downgrade || null
        };
    } catch (e) {
        layout = {
            onDisk: null, markerState: 'unknown', supported: null, readOnly: null,
            error: String((e && e.message) || e).slice(0, 160)
        };
    }
    // (vant#645) The Node.js support policy is an environment fact, like the
    // layout: a newer major WARNS (the operator may be trying the next LTS on
    // purpose) and only a below-floor version changes the exit code.
    let nodeVerdict;
    try {
        nodeVerdict = nodeSupport.check();
    } catch (e) {
        nodeVerdict = {
            version: process.versions.node, major: null, status: 'unknown', ok: false, line: null,
            message: 'the node support policy could not be read: ' + String((e && e.message) || e).slice(0, 160)
        };
    }
    const exitCode = (layout.readOnly || nodeSupport.fails()) ? 1 : report.exitCode;
    const mycelium = myceliumPin();

    // (vant#640) ORPHANS BEFORE THE REAPER RUNS. A dead process's escrow hold,
    // an in-flight traveler and a stale lockfile are REPORTED by this door and
    // never reclaimed here: a self-check must not mutate the thing it grades.
    // A lane that cannot be read is named, never answered as "none".
    let orphans;
    try {
        orphans = require('../lib/orphan-reaper').scan();
    } catch (e) {
        orphans = {
            ok: false, orphans: [],
            problems: [{ lane: 'orphans', reason: 'unreadable', error: String((e && e.message) || e).slice(0, 160) }]
        };
    }
    const orphanProblems = (orphans && orphans.problems) || [];
    const orphanCount = (orphans && orphans.orphans ? orphans.orphans.length : 0);

    if (asJson) {
        console.log(JSON.stringify(Object.assign({}, report, {
            orphans: (orphans && orphans.orphans) || [],
            orphanProblems,
            layout,
            node: nodeVerdict,
            mycelium
        }), null, 2));
        return exitCode;
    }

    console.log('\nvant doctor  (' + SCHEMA + ')');
    console.log('checks=' + report.total + '  status=' + report.status.toUpperCase() +
        '  ok=' + report.counts.ok + ' warn=' + report.counts.warn +
        ' fail=' + report.counts.fail + ' unknown=' + report.counts.unknown);
    console.log('');
    console.log('layout: ' + (layout.markerState === 'absent' ? 'no marker (fresh tree)' : 'v' + layout.onDisk)
        + '  this binary supports up to v' + layout.supported + '  '
        + (layout.readOnly ? 'READ-ONLY' : 'writable'));
    if (layout.readOnly) console.log('  refusal: ' + layout.refusal.message);
    if (layout.error) console.log('  layout could not be read: ' + layout.error);
    console.log('node: v' + nodeVerdict.version + '  ' + String(nodeVerdict.status).toUpperCase()
        + ' - ' + nodeVerdict.message);
    if (mycelium.error) {
        console.log('mycelium: pin unreadable - ' + mycelium.error);
    } else {
        console.log(wrapText('', 'mycelium: pinned ' + mycelium.commitShort + '  bytes: ' + mycelium.snapshot
            + ' / ' + mycelium.delta + '  wire: contract ' + mycelium.contract, ''));
        console.log(wrapText('', 'sidecar: not contacted (doctor opens no sockets) - a vector search reads its live contract', ''));
    }
    console.log('');

    for (const r of report.rows) {
        console.log(wrapText('  ' + SYMBOL[r.status] + ' ' + r.id + ' [' + r.severity + '] ', r.detail, '      '));
        if (r.status !== 'ok') console.log(wrapText('      remedy: ', r.remedy, '              '));
    }

    // Only when there is something to say: a clean tree's report is byte-stable.
    if (orphanCount > 0 || orphanProblems.length > 0) {
        console.log('');
        for (const o of (orphans.orphans || [])) {
            console.log('  ! orphan [' + o.kind + '] ' + (o.id || o.reqId) + ' owner pid ' + (o.ownerPid === null ? 'unknown' : o.ownerPid) + ' is gone');
        }
        for (const p of orphanProblems) {
            console.log('  ? orphans not measured (' + p.lane + '): ' + (p.error || p.reason));
        }
        console.log('  Reclaim with: node -e "require(\'./lib/orphan-reaper\').reap()"');
    }

    console.log('');
    if (layout.readOnly) {
        console.log('READ-ONLY: this binary is older than the brain layout. Upgrade the binary before any write.');
    } else if (report.status === 'fail') {
        console.log('FAIL: ' + report.fails.join(', '));
        if (report.unknowns.length) {
            console.log('Also unmeasured: ' + report.unknowns.join(', ') + ' (not a pass either)');
        }
    } else if (report.status === 'unknown') {
        // Never print a pass line here: an unanswered check is not a green light.
        console.log('COULD NOT MEASURE: ' + report.unknowns.join(', '));
        console.log('This is not a pass. Fix the remedy above and run again.');
    } else if (report.status === 'warn') {
        console.log(wrapText('', 'Findings on a working install: ' + report.warns.join(', '), ''));
    } else {
        console.log('All ' + report.total + ' checks answered ok.');
    }

    console.log('');
    console.log(wrapText('', 'See https://github.com/dhaupin/vant/blob/axolotl/docs/operations/doctor-security.md for the list and the seams.', ''));
    console.log(wrapText('', 'A remedy that names docs/<page>.md means that checkout; the same page is published at https://docs.creadev.org/vant/<page>.', ''));
    console.log(wrapText('', 'What this does not check: network calls, certificate expiry, DNS, brain content, docker posture and remediation.', ''));
    return exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, USAGE };
