/**
 * The ONE health verdict (issues #450, #452, #609, the 0.8.6 checkpoint sweep).
 *
 * Before this module there were two surfaces and two answers:
 *
 *   - `lib/health-report.collect()` classified every row and the `--json`
 *     contract exited from `report.ok` (fail -> 1, warn -> 0).
 *   - `bin/health.js`'s human path classified the same checks a second time,
 *     with private glyphs, and had NO exit path at all: it printed
 *     `✗ DIVERGED from last anchor` and exited 0, so `vant start` (which reads
 *     the child's code) stamped `Health: OK` over a failing tree.
 *
 * This module is the single place a status becomes an exit code. Every surface
 * calls it; none keeps its own mapping.
 *
 * THE TRI-STATE (vant#609)
 * ------------------------
 * There are four statuses, and the fourth is the point:
 *
 *   ok      the probe answered, and the answer is good
 *   warn    the probe answered, and the answer is a finding on a working
 *           install ("degraded" in the issue's words: no `.env` yet, a brain
 *           never backed up, an allow-by-default sandbox)
 *   unknown the probe DID NOT ANSWER - it hung past its deadline, threw, or
 *           answered something this module cannot classify. Unknown is never
 *           read as `ok`. This is the defect the issue names: a green light
 *           that cannot go red trains the operator to trust it.
 *   fail    the install cannot do what it claims: no brain at all, a missing
 *           install directory, content that diverged from its anchor.
 *
 * RANKING: fail > unknown > warn > ok. A broken row outranks an unanswered one
 * (we know something, and it is bad); an unanswered row outranks a finding (we
 * cannot vouch for what we could not measure).
 *
 * EXIT CODES:
 *
 *   ok    -> 0
 *   warn  -> 0   DELIBERATE, and pinned by `health-verdict.test.js` V3/V6: a
 *                fresh install has no `.env` and has never backed up. Making
 *                warnings fatal turned every first boot into a warning boot,
 *                and `vant start` labels a non-zero child WARNINGS.
 *   unknown -> 1 the install cannot vouch for itself, which is not a pass.
 *   fail  -> 1
 *
 * STRICT MODE (`{strict: true}`, `vant health --strict`): `warn` also exits 1.
 * A machine that wants "only a fully green tree passes" asks for it; the
 * default stays friendly to a first run. This is how the issue's "exit non-zero
 * for degraded" is honoured without breaking first boot.
 *
 * BACK-COMPAT ALIAS: the string `degraded` normalises to `warn` - a caller
 * using the issue's vocabulary gets the mapped status, not a new one.
 */

'use strict';

const STATUSES = Object.freeze(['ok', 'warn', 'unknown', 'fail']);

/** Rank for aggregation. Higher wins. */
const RANK = Object.freeze({ ok: 0, warn: 1, unknown: 2, fail: 3 });

/** status -> process exit code. The only copy of this mapping in the repo. */
const EXIT = Object.freeze({ ok: 0, warn: 0, unknown: 1, fail: 1 });

/** The same mapping when the caller asks for a fully green tree. */
const EXIT_STRICT = Object.freeze({ ok: 0, warn: 1, unknown: 1, fail: 1 });

/** Names callers use for the same state. */
const ALIASES = Object.freeze({ degraded: 'warn' });

/**
 * Normalise one row's status. An unrecognised string is `unknown`, never `ok`
 * and never a `warn`: we could not classify the answer, so we cannot vouch.
 */
function normalise(raw) {
    if (typeof raw !== 'string') return 'unknown';
    const s = raw.trim().toLowerCase();
    if (STATUSES.includes(s)) return s;
    if (Object.prototype.hasOwnProperty.call(ALIASES, s)) return ALIASES[s];
    return 'unknown';
}

/**
 * Classify a list of check rows.
 *
 * @param {Array<{id: string, status: string}>} checks
 * @param {{strict?: boolean}} [options]
 * @returns {{status: 'ok'|'warn'|'unknown'|'fail', exitCode: number,
 *            strict: boolean, fails: string[], warns: string[],
 *            unknowns: string[],
 *            counts: {ok: number, warn: number, unknown: number, fail: number},
 *            total: number}}
 */
function classify(checks, options = {}) {
    const strict = options && options.strict === true;
    const counts = { ok: 0, warn: 0, unknown: 0, fail: 0 };
    const fails = [];
    const warns = [];
    const unknowns = [];
    if (!Array.isArray(checks)) {
        // A missing or malformed check list is an UNANSWERED probe, not an
        // empty healthy one: unknown never reads as ok.
        counts.unknown = 1;
        unknowns.push('(checks)');
        return {
            status: 'unknown',
            exitCode: (strict ? EXIT_STRICT : EXIT).unknown,
            strict,
            fails, warns, unknowns,
            counts,
            total: 1
        };
    }
    const rows = checks;
    let status = 'ok';
    for (const row of rows) {
        const s = normalise(row && row.status);
        counts[s] += 1;
        if (s === 'fail') fails.push(row && row.id ? row.id : '(unnamed)');
        else if (s === 'unknown') unknowns.push(row && row.id ? row.id : '(unnamed)');
        else if (s === 'warn') warns.push(row && row.id ? row.id : '(unnamed)');
        if (RANK[s] > RANK[status]) status = s;
    }
    return {
        status,
        exitCode: (strict ? EXIT_STRICT : EXIT)[status],
        strict,
        fails,
        warns,
        unknowns,
        counts,
        total: rows.length
    };
}

/** Classify a report object from `lib/health-report.collect()`. */
function verdict(report, options = {}) {
    const strict = options.strict === true || !!(report && report.strict === true);
    return classify(report && report.checks, { strict });
}

/**
 * Read the verdict OUT of the rendered human report.
 *
 * `vant start` runs `vant health` as a child and must repeat the verdict health
 * reached, not re-derive one from the exit code: warn is exit 0 by design
 * (round 74), so `healthCode === 0 ? 'OK'` stamped `Health: OK` over a report
 * whose own last line said `Health: WARN - backup, sandbox`. Two verdicts for
 * one check, disagreeing, on the first command a new user runs.
 *
 * The verdict line is prefixed with a status glyph (`  ! Health: WARN - ...`),
 * so the match allows anything before the word on that line, and ANSI colour is
 * stripped first. Answers null when the text carries no verdict line at all.
 */
function parseVerdictLine(text) {
    // eslint-disable-next-line no-control-regex
    const plain = String(text == null ? '' : text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
    const m = plain.match(/(?:^|\n)[^\n]*?Health: (OK|WARN|UNKNOWN|FAIL)\b([^\n]*)/);
    if (!m) return null;
    return { status: m[1].toLowerCase(), line: (m[1] + (m[2] || '')).trim() };
}

module.exports = { classify, verdict, normalise, EXIT, EXIT_STRICT, RANK, STATUSES, ALIASES, parseVerdictLine };
