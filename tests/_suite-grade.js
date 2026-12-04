'use strict';

/**
 * The wall's self-report backstop, extracted so it can be pinned.
 *
 * `tests/run-all.js` grades each suite primarily by EXIT CODE. The backstop
 * exists for the one shape an exit code cannot catch: a suite that fails a pin,
 * logs it, and still exits 0. For that, the runner has to read the suite's own
 * summary — and it has to read the shape the repo actually writes.
 *
 * Measured before this helper existed: 300 of 316 suites print
 * `N passed, N failed`; exactly ONE prints `Failed: N`. The old inline parser
 * knew only `Failed: N`, so the backstop was blind to almost every suite it was
 * built to guard.
 *
 * It also answers a second question the wall could not ask: did the suite run
 * anything at all? A run that reports zero passes and zero failures, or a
 * `Total: 0`, exits 0 and used to be counted as a clean pass — an empty pin is
 * not a pass.
 *
 * TWO LAWS this parser keeps, both learned from a false positive while pinning:
 *
 *  - Parse LINE BY LINE, never across the whole blob. `(\d+)\s+failed` against
 *    `Passed: 4\n  Failed: 0` matches "4" and "Failed" across the newline and
 *    reports four failures for a clean run; `\s` crosses lines, `[ \t]` does
 *    not. A summary is a line, so the unit of parsing is a line.
 *  - Both signals are MAX over every summary line, never the first: a suite may
 *    print per-group summaries (`0 passed, 0 failed` for a skipped group)
 *    before the real total. Only when NO line reports a nonzero pass or total
 *    is the run called empty.
 */

function parseSelfReport(out) {
    const text = String(out || '');
    const failed = [];
    const passed = [];
    const total = [];

    for (const line of text.split('\n')) {
        const cap = (re) => {
            const m = line.match(re);
            return m ? parseInt(m[1], 10) : null;
        };
        // A LABELLED line ("Passed: 20  Failed: 0") is parsed only through its
        // labels: the loose "N failed" form would read the number before the
        // word — 20 — and report twenty failures for a clean one-line summary.
        const labelled = /\b(?:Failed|Passed):/i.test(line);
        const failRes = labelled
            ? [/\bFailed:?[ \t]+(\d+)/i]
            : [/\bFailed:?[ \t]+(\d+)/i, /(?:^|[ \t,;(])(\d+)[ \t]+failed\b/i];
        const passRes = labelled
            ? [/\bPassed:?[ \t]+(\d+)/i]
            : [/\bPassed:?[ \t]+(\d+)/i, /(?:^|[ \t,;(])(\d+)[ \t]+passed\b/i];
        for (const n of failRes.map(cap)) {
            if (n !== null) failed.push(n);
        }
        for (const n of passRes.map(cap)) {
            if (n !== null) passed.push(n);
        }
        const t = cap(/\bTotal:?[ \t]+(\d+)/i);
        if (t !== null) total.push(t);
    }

    const maxFailed = failed.length ? Math.max(...failed) : 0;
    const sawPass = passed.length > 0;
    const sawTotal = total.length > 0;
    const maxPassed = sawPass ? Math.max(...passed) : 0;
    const maxTotal = sawTotal ? Math.max(...total) : 0;
    const empty = maxFailed === 0 && ((sawPass && maxPassed === 0) || (sawTotal && maxTotal === 0));

    return { failed: maxFailed, passed: maxPassed, total: maxTotal, sawPass, sawTotal, empty };
}

module.exports = { parseSelfReport };
