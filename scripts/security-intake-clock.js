#!/usr/bin/env node
/**
 * The disclosure clock, measured.
 *
 * GitHub does not timestamp the private report - a report becomes a security
 * advisory only once a maintainer triages it. So this clocks what is
 * measurable: how long each advisory has been open, against the fix target
 * its severity carries in .github/SECURITY.md, and which ones are past it
 * while still unpublished. The acknowledgement half of the clock is a human
 * habit (the advisory body records when the report arrived); this is the half
 * a machine can hold us to.
 *
 *   node scripts/security-intake-clock.js              # human table
 *   node scripts/security-intake-clock.js --json       # one machine row
 *   node scripts/security-intake-clock.js --repo o/r   # a fork's advisories
 *
 * Exit 0: nothing is past its target. Exit 1: at least one advisory is.
 * Exit 2: no token, so nothing was measured (never a silent pass).
 *
 * Token: GITHUB_TOKEN or GH_TOKEN. Reading advisories needs a token with
 * repository security-advisory read access; without one the API answers 404
 * for a private repository, which is why a missing token is a refusal here
 * rather than an empty table.
 */

const https = require('https');

// Business days, matching the response-target table in .github/SECURITY.md.
// A null target means the policy states no deadline (low: next minor release).
const TARGETS = {
    critical: { ack: 3, triage: 7, fix: 30 },
    high: { ack: 3, triage: 10, fix: 60 },
    medium: { ack: 5, triage: 15, fix: 90 },
    low: { ack: 10, triage: null, fix: null }
};

/**
 * Business days between two instants, ignoring the partial day at each end.
 * A Saturday-to-Monday gap is one business day, which is the unit the policy
 * is written in.
 */
function businessDaysBetween(from, to) {
    const start = new Date(from);
    const end = new Date(to);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
    if (end <= start) return 0;
    let days = 0;
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
    while (cursor < last) {
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        const day = cursor.getUTCDay();
        if (day !== 0 && day !== 6) days++;
    }
    return days;
}

/**
 * One advisory's verdict against the policy. Pure: the caller supplies the
 * clock, so a pin can freeze it.
 */
function verdictFor(advisory, now) {
    const severity = String(advisory.severity || '').toLowerCase();
    const target = TARGETS[severity] || null;
    const age = businessDaysBetween(advisory.created_at, now);
    const published = String(advisory.state || '').toLowerCase() === 'published';
    const row = {
        id: advisory.ghsa_id || advisory.cve_id || advisory.summary || '(unidentified)',
        severity: severity || 'unstated',
        state: advisory.state || 'unknown',
        created_at: advisory.created_at || null,
        ageBusinessDays: age,
        fixTargetBusinessDays: target ? target.fix : null,
        verdict: 'OK'
    };
    if (published) { row.verdict = 'PUBLISHED'; return row; }
    if (!target) { row.verdict = 'UNSTATED-SEVERITY'; return row; }
    if (age === null) { row.verdict = 'UNREADABLE-DATE'; return row; }
    if (target.fix !== null && age > target.fix) row.verdict = 'FIX-OVERDUE';
    return row;
}

function clock(advisories, now) {
    const rows = (advisories || []).map((a) => verdictFor(a, now));
    const overdue = rows.filter((r) => r.verdict === 'FIX-OVERDUE');
    return { rows, overdue, exitCode: overdue.length ? 1 : 0 };
}

function fetchAdvisories(repo, token) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: 'api.github.com',
            path: `/repos/${repo}/security-advisories?per_page=100`,
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'vant-security-intake-clock'
            },
            timeout: 15000
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    return reject(new Error(`advisories: HTTP ${res.statusCode} ${body.slice(0, 120)}`));
                }
                try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('advisories: unparseable body')); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('advisories: request timed out')));
        req.on('error', reject);
        req.end();
    });
}

function argOf(argv, name, fallback) {
    const at = argv.indexOf(name);
    return at !== -1 && argv[at + 1] ? argv[at + 1] : fallback;
}

async function main() {
    const argv = process.argv.slice(2);
    const asJson = argv.includes('--json');
    const repo = argOf(argv, '--repo', process.env.GITHUB_REPOSITORY || 'dhaupin/vant');
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!token) {
        console.error('security-intake-clock: no GITHUB_TOKEN/GH_TOKEN - nothing measured (not a pass)');
        process.exit(2);
    }
    let advisories;
    try {
        advisories = await fetchAdvisories(repo, token);
    } catch (e) {
        console.error(`security-intake-clock: ${e.message}`);
        process.exit(2);
    }
    const result = clock(advisories, new Date());
    if (asJson) {
        console.log(JSON.stringify({ repo, advisories: result.rows.length, overdue: result.overdue.length, rows: result.rows }));
    } else if (!result.rows.length) {
        console.log(`security-intake-clock: 0 advisories on ${repo} - nothing to clock`);
    } else {
        console.log(`security-intake-clock: ${repo}`);
        for (const r of result.rows) {
            const target = r.fixTargetBusinessDays === null ? 'no deadline' : `${r.fixTargetBusinessDays}bd`;
            console.log(`  ${r.verdict.padEnd(16)} ${r.id} [${r.severity}] open ${r.ageBusinessDays}bd (fix target ${target}, state ${r.state})`);
        }
        console.log(result.overdue.length
            ? `  ${result.overdue.length} advisory/advisories past the fix target`
            : '  every open advisory is inside its target');
    }
    process.exit(result.exitCode);
}

if (require.main === module) {
    main().catch((e) => { console.error(`security-intake-clock: ${e.message}`); process.exit(2); });
}

module.exports = { TARGETS, businessDaysBetween, verdictFor, clock };
