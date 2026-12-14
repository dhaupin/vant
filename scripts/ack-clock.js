#!/usr/bin/env node
/**
 * The acknowledgement clock (vant#696).
 *
 * THE GAP: the policy states an acknowledgement target per severity - 3
 * business days for a critical or high report, 5 for medium, 10 for low - and
 * nothing measured the half a reporter feels first. The GitHub clock
 * (`scripts/security-intake-clock.js`) grades the fix half from advisory
 * timestamps, and `scripts/cve-clock.js` grades the published ledger. Neither
 * can say whether the first reply beat its target.
 *
 * THE RULE: every report becomes one row in `labs/security-intake.json`
 * (`id`, `severity`, `reported`, `acknowledged`), written when the report
 * arrives and updated when a maintainer replies. This clock parses the
 * acknowledgement column of `.github/SECURITY.md` and grades every row in the
 * business days the policy is written in.
 *
 *   node scripts/ack-clock.js                 # the committed ledger
 *   node scripts/ack-clock.js --week          # the weekly report, with counts
 *   node scripts/ack-clock.js --json          # one machine row
 *   node scripts/ack-clock.js --now 2026-12-31
 *   node scripts/ack-clock.js --ledger /tmp/x.json --targets-from /tmp/SECURITY.md
 *
 * Exit 0: every row is inside its acknowledgement target (or the ledger is
 *         empty, which prints as "nothing to clock" and never as a pass on
 *         responsiveness).
 * Exit 1: a late acknowledgement, an overdue open row, or a row that cannot be
 *         graded by name.
 * Exit 2: nothing was measured - a missing ledger, policy or table is a
 *         refusal, never an empty pass.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_LEDGER = path.join(ROOT, 'labs', 'security-intake.json');
const DEFAULT_POLICY = path.join(ROOT, '.github', 'SECURITY.md');
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

const LATE = new Set(['ACKED-LATE', 'ACK-OVERDUE']);
const UNGRADABLE = new Set(['UNSTATED-SEVERITY', 'UNREADABLE-DATE', 'BAD-ROW']);

/** Reuse the policy parser and the business-day count the other clocks use. */
function policyTools() {
    const cve = require('./cve-clock.js');
    return {
        parseTargets: cve.parseTargets,
        daysBetween: cve.daysBetween
    };
}

/**
 * One row's verdict. Pure: the caller supplies `now`, so a pin freezes it.
 * @param {object} row   { id, severity, reported, acknowledged|null }
 * @param {object} targets parsed policy table (ack cell per severity)
 * @param {Date} now
 */
function verdictFor(row, targets, now) {
    const r = row && typeof row === 'object' ? row : {};
    const { daysBetween } = policyTools();
    const out = {
        id: r.id ? String(r.id) : '(unidentified)',
        severity: String(r.severity || '').trim().toLowerCase(),
        reported: r.reported || null,
        acknowledged: r.acknowledged || null,
        targetDays: null,
        unit: null,
        elapsedDays: null,
        daysOver: 0,
        daysRemaining: null,
        verdict: 'ACKED'
    };

    if (!out.severity || !SEVERITIES.includes(out.severity)) { out.verdict = 'UNSTATED-SEVERITY'; return out; }
    const target = targets && targets[out.severity] ? targets[out.severity].ack : null;
    if (!target) { out.verdict = 'BAD-ROW'; return out; }
    out.targetDays = target.days;
    out.unit = target.unit;

    const start = daysBetween(out.reported, out.reported, target.unit);
    if (start === null) { out.verdict = 'UNREADABLE-DATE'; return out; }

    const endPoint = out.acknowledged || now;
    const elapsed = daysBetween(out.reported, endPoint, target.unit);
    if (elapsed === null) { out.verdict = 'UNREADABLE-DATE'; return out; }
    out.elapsedDays = elapsed;

    if (!out.acknowledged) {
        if (elapsed > target.days) {
            out.verdict = 'ACK-OVERDUE';
            out.daysOver = elapsed - target.days;
        } else {
            out.verdict = 'ACK-PENDING';
            out.daysRemaining = target.days - elapsed;
        }
        return out;
    }

    if (elapsed > target.days) {
        out.verdict = 'ACKED-LATE';
        out.daysOver = elapsed - target.days;
    } else {
        out.verdict = 'ACKED';
        out.daysRemaining = target.days - elapsed;
    }
    return out;
}

/** Grade every row; the exit code follows the worst answer. */
function clock(rows, targets, now) {
    const graded = (Array.isArray(rows) ? rows : []).map((row) => verdictFor(row, targets, now));
    const breaches = graded.filter((r) => LATE.has(r.verdict));
    const ungradable = graded.filter((r) => UNGRADABLE.has(r.verdict));
    return {
        rows: graded,
        breaches,
        ungradable,
        counts: {
            acked: graded.filter((r) => r.verdict === 'ACKED').length,
            pending: graded.filter((r) => r.verdict === 'ACK-PENDING').length,
            late: breaches.length,
            ungradable: ungradable.length
        },
        exitCode: breaches.length || ungradable.length ? 1 : 0
    };
}

/** Which acknowledgement targets the policy must carry for a clock to mean anything. */
function missingTargets(targets) {
    const missing = [];
    for (const sev of SEVERITIES) {
        if (!targets || !targets[sev] || !targets[sev].ack) missing.push(sev + ' acknowledgement target');
    }
    return missing;
}

/** Read the ledger: `{ intake: [...] }` or a bare array. */
function readLedger(file) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.intake) ? doc.intake : null);
    if (!rows) throw new Error('ledger: expected { intake: [...] } or an array');
    return rows;
}

/** The Monday that starts the week `now` falls in, as an ISO date. */
function weekStart(now) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const day = d.getUTCDay();
    d.setUTCDate(d.getUTCDate() - (day === 0 ? 6 : day - 1));
    return d.toISOString().slice(0, 10);
}

function main(argv) {
    const args = Array.isArray(argv) ? argv : [];
    const argOf = (name, fallback) => {
        const at = args.indexOf(name);
        return at !== -1 && args[at + 1] ? args[at + 1] : fallback;
    };
    const asJson = args.includes('--json');
    const weekly = args.includes('--week');
    const ledgerPath = path.resolve(argOf('--ledger', DEFAULT_LEDGER));
    const policyPath = path.resolve(argOf('--targets-from', DEFAULT_POLICY));
    const nowRaw = argOf('--now', null);
    const now = nowRaw ? new Date(nowRaw) : new Date();

    if (!Number.isFinite(now.getTime())) {
        console.error('ack-clock: --now is not a readable date: ' + nowRaw);
        return 2;
    }

    let markdown;
    try {
        markdown = fs.readFileSync(policyPath, 'utf8');
    } catch (e) {
        console.error('ack-clock: cannot read the policy at ' + policyPath + ' - nothing measured (not a pass)');
        return 2;
    }
    const { parseTargets } = policyTools();
    const targets = parseTargets(markdown);
    const missing = missingTargets(targets);
    if (missing.length) {
        console.error('ack-clock: the policy table is incomplete: ' + missing.join(', ') + ' - nothing measured (not a pass)');
        return 2;
    }

    let rows;
    try {
        rows = readLedger(ledgerPath);
    } catch (e) {
        const why = e && e.code === 'ENOENT'
            ? 'the ledger at ' + ledgerPath + ' is missing'
            : (e && e.message ? e.message : String(e));
        console.error('ack-clock: ' + why + ' - nothing measured (not a pass)');
        return 2;
    }

    const result = clock(rows, targets, now);
    const page = path.relative(ROOT, ledgerPath).split(path.sep).join('/');

    if (asJson) {
        console.log(JSON.stringify({
            schema: 'vant.ack-clock/1',
            now: now.toISOString(),
            week: weekStart(now),
            ledger: page,
            intake: result.rows.length,
            counts: result.counts,
            rows: result.rows,
            exitCode: result.exitCode
        }));
        return result.exitCode;
    }

    if (!result.rows.length) {
        console.log('ack-clock: 0 intake rows in ' + page + ' - nothing to clock');
        console.log('  an empty ledger is not a responsiveness claim: it means no report was recorded');
        return 0;
    }

    if (weekly) console.log('ack-clock: week of ' + weekStart(now));
    console.log('ack-clock: ' + page + ' (' + result.rows.length + ' intake row(s))');
    for (const r of result.rows) {
        const target = r.targetDays === null ? 'no target' : r.targetDays + (r.unit === 'business' ? 'bd' : 'd');
        const detail = r.verdict === 'ACK-PENDING'
            ? r.daysRemaining + 'bd remaining'
            : (r.daysOver ? r.daysOver + 'bd over' : (r.elapsedDays === null ? 'age unreadable' : r.elapsedDays + 'bd'));
        console.log('  ' + r.verdict.padEnd(16) + ' ' + r.id + ' [' + r.severity + '] ' + detail + ' (ack target ' + target + ')');
    }
    console.log('  acked ' + result.counts.acked + ', pending ' + result.counts.pending
        + ', late ' + result.counts.late + ', ungradable ' + result.counts.ungradable);
    if (result.breaches.length) {
        console.log('  ' + result.breaches.length + ' acknowledgement(s) past the target');
    } else if (result.ungradable.length) {
        console.log('  ' + result.ungradable.length + ' row(s) could not be graded - named above, not ignored');
    } else {
        console.log('  every recorded report is inside its acknowledgement target');
    }
    return result.exitCode;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (e) {
        console.error('ack-clock: ' + (e && e.message ? e.message : String(e)));
        process.exitCode = 2;
    }
}

module.exports = {
    SEVERITIES,
    DEFAULT_LEDGER,
    DEFAULT_POLICY,
    verdictFor,
    clock,
    missingTargets,
    readLedger,
    weekStart
};
