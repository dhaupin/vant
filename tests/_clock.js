'use strict';
/**
 * The live-fire clock seam (vant#453) — TEST-ONLY.
 *
 * Four suites (livefire-stress, livefire-lease, livefire-kill9, livefire-lease2)
 * spent ~100s of the wall waiting on durations they hand the lease and mutex:
 * a 2000ms TTL, a 10000ms stale window, a 12000ms contender loop. Those
 * magnitudes are arbitrary. What the suites prove is ORDERING — exactly one
 * CAS winner, a handover at expiry, a force-release mid-write, a stale
 * takeover after SIGKILL — and ordering survives a smaller clock.
 *
 * So the waits are injectable, and only for tests:
 *
 *   default                       fast (SCALE = 0.25)
 *   SLOW=1                        the real durations (the scheduled gate)
 *   VANT_TEST_CLOCK_SCALE=<n>     any scale, for a one-off probe
 *
 * Nothing in lib/ or bin/ reads this. The seam is a test helper, not an env
 * the product honours, so production behaviour is real-timer by construction
 * and no product default moved.
 *
 * Two helpers, because two kinds of wait exist:
 *
 *   ms(n)   a SEMANTIC duration: TTL, stale window, hold window, poll
 *           interval, retry loop bound. Scaling it preserves the scenario.
 *
 *   boot(n) a READINESS wait that has to survive a child process's startup:
 *           scaled, but never below BOOT_FLOOR_MS, because node boot plus the
 *           requires are real time and do not shrink with the scenario. (The
 *           suites prefer a child's own stdout marker over either — see
 *           runChild().waitFor — and boot() is the fallback for the waits
 *           that have no marker.)
 *
 * Deliberately NOT scaled by the callers: a child killer's timeout (an
 * absolute deadline measured from spawn, so it must cover real startup) and
 * an age planted to defeat a real staleness threshold (aging a file 90s past
 * a 60s sweep is the property, not a wait).
 */

const DEFAULT_FAST_SCALE = 0.25;
const BOOT_FLOOR_MS = 600;

function _readScale() {
    if (process.env.SLOW === '1' || process.env.SLOW === 'true') return 1;
    const raw = process.env.VANT_TEST_CLOCK_SCALE;
    if (raw !== undefined && raw !== '') {
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) return n;
    }
    return DEFAULT_FAST_SCALE;
}

const SCALE = _readScale();

/** A semantic duration, scaled. Never 0 (setTimeout(0) is a different wait). */
function ms(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return 1;
    return Math.max(1, Math.round(v * SCALE));
}

/** A readiness wait: scaled, but never below the real child-boot floor. */
function boot(n) {
    return Math.max(BOOT_FLOOR_MS, ms(n));
}

/** Sleep a semantic duration. */
function sleep(n) {
    return new Promise((resolve) => setTimeout(resolve, ms(n)));
}

module.exports = {
    SCALE,
    FAST_SCALE: DEFAULT_FAST_SCALE,
    BOOT_FLOOR_MS,
    SLOW: SCALE === 1,
    ms,
    boot,
    sleep
};
