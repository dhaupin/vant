'use strict';

/**
 * The wall's per-suite guard, derived from the measured cost table instead of
 * being one flat number.
 *
 * `tests/run-all.js` kills a suite at `PER_SUITE_TIMEOUT_MS` and reports it as
 * TIMEOUT (exit 2). That guard exists to name a HANG — a suite whose child
 * never answers. It is not a correctness gate, and a flat 120s assumed every
 * suite's wall time is CPU-bound.
 *
 * One family is not: `forum-decisions-persistence` writes a full state file per
 * decision (~1,250 of them) and is bound by fsync. Measured 2026-12-04:
 *
 *   - 4-vCPU measurement (the cost table's own baseline): 28s
 *   - this sandbox, ~150ms per fsync: 196s, 12/12 pins passing
 *   - the same suite at the pre-campaign commit on the same disk: 196s too
 *
 * So the flat guard turned a healthy run into `sweep (2) failure` on CI, and
 * raising 120000 to a bigger flat number would hide the next genuinely hung
 * suite for just as long. Deriving the guard from the suite's own measurement
 * keeps the guard proportional: a suite that takes four times its measured cost
 * is not slow any more, it is stuck.
 *
 * Clamped at both ends:
 *   - never below PER_SUITE_TIMEOUT_MS, so an unlisted (2s default) suite still
 *     gets the same generous guard it always had;
 *   - never above HEAVY_SUITE_TIMEOUT_MS, so the worst case still finishes
 *     inside the 12-minute CI job with the timeout named.
 */

const PER_SUITE_TIMEOUT_MS = 120000;
const HEAVY_SUITE_TIMEOUT_MS = 240000;
const GUARD_MULTIPLE = 4;

/**
 * @param {number} costMs the suite's measured cost (tests/run-all.js SUITE_COST_MS)
 * @returns {number} the wall-clock guard for that suite
 */
function timeoutFor(costMs) {
    const cost = Number.isFinite(costMs) && costMs > 0 ? costMs : 0;
    return Math.max(PER_SUITE_TIMEOUT_MS, Math.min(HEAVY_SUITE_TIMEOUT_MS, cost * GUARD_MULTIPLE));
}

module.exports = { PER_SUITE_TIMEOUT_MS, HEAVY_SUITE_TIMEOUT_MS, GUARD_MULTIPLE, timeoutFor };
