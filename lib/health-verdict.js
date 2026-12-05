/**
 * The ONE health verdict (issues #450, #452, the 0.8.6 checkpoint sweep).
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
 * The two also disagreed on classification: backup NEVER/STALE printed as a
 * red `✗` for humans while the report called it a `warn`.
 *
 * This module is the single place a status becomes an exit code. Both surfaces
 * call it; neither keeps its own mapping.
 *
 * THE MAPPING (deliberate, and the reason warnings are not fatal):
 *
 *   ok   -> 0
 *   warn -> 0   a finding on a working install: no `.env` yet, allow-by-
 *               default sandbox, a brain never backed up, an unanchored fresh
 *               tree. A fresh install must not read as "broken".
 *   fail -> 1   the install cannot do what it claims: no brain at all, a
 *               missing install directory, content that diverged from its
 *               anchor, a corrupted report.
 *
 * `vant start` gates on this code (it labels a non-zero child `WARNINGS`), so
 * a fatal warning would turn every first boot into a warning boot.
 *
 * An unrecognised status is counted as a warn, never as ok: a row we cannot
 * classify must not buy a green light, and must not fail the install either.
 */

'use strict';

const STATUSES = Object.freeze(['ok', 'warn', 'fail']);

/** status -> process exit code. The only copy of this mapping in the repo. */
const EXIT = Object.freeze({ ok: 0, warn: 0, fail: 1 });

/**
 * Classify a list of check rows.
 *
 * @param {Array<{id: string, status: string}>} checks
 * @returns {{status: 'ok'|'warn'|'fail', exitCode: number,
 *            fails: string[], warns: string[],
 *            counts: {ok: number, warn: number, fail: number},
 *            total: number}}
 */
function classify(checks) {
    const rows = Array.isArray(checks) ? checks : [];
    const counts = { ok: 0, warn: 0, fail: 0 };
    const fails = [];
    const warns = [];
    for (const row of rows) {
        const raw = row && typeof row.status === 'string' ? row.status : 'warn';
        const status = STATUSES.includes(raw) ? raw : 'warn';
        counts[status] += 1;
        if (status === 'fail') fails.push(row && row.id ? row.id : '(unnamed)');
        else if (status === 'warn') warns.push(row && row.id ? row.id : '(unnamed)');
    }
    const status = counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : 'ok';
    return { status, exitCode: EXIT[status], fails, warns, counts, total: rows.length };
}

/** Classify a report object from `lib/health-report.collect()`. */
function verdict(report) {
    return classify(report && report.checks);
}

module.exports = { classify, verdict, EXIT, STATUSES };
