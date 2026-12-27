/**
 * Per-isolate request budget and failed-admin lockout for the status doors.
 *
 * This is a fixed-window guard keyed on Cloudflare's CF-Connecting-IP. It
 * stops one caller from hammering D1/CPU or guessing STATUS_ADMIN_KEY from a
 * single isolate. Cloudflare runs many isolates, so this is not a global
 * DDoS limit; a D1-backed counter would be needed for cross-isolate bounds.
 */

const WINDOW_MS = 60_000;
const ADMIN_RATE_LIMIT = 60;
const SUMMARY_RATE_LIMIT = 60;
const ADMIN_MAX_FAILURES = 5;
const ADMIN_LOCK_MS = 5 * 60_000;
const FAILURE_WINDOW_MS = 15 * 60_000;

const _buckets = new Map();
const _failures = new Map();

export const STATUS_GUARD_LIMITS = Object.freeze({
    WINDOW_MS,
    ADMIN_RATE_LIMIT,
    SUMMARY_RATE_LIMIT,
    ADMIN_MAX_FAILURES,
    ADMIN_LOCK_MS,
});

function clientIp(request) {
    const raw = request && request.headers && typeof request.headers.get === 'function'
        ? request.headers.get('CF-Connecting-IP')
        : null;
    const text = typeof raw === 'string' ? raw.trim().slice(0, 64) : '';
    return text || 'unknown';
}

function takeBudget(scope, request, limit, now) {
    const key = scope + ':' + clientIp(request);
    let bucket = _buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
        bucket = { count: 0, resetAt: now + WINDOW_MS };
        _buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
        return {
            allowed: false,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
        };
    }
    return { allowed: true, remaining: limit - bucket.count, retryAfterSeconds: 0 };
}

export function takeAdminBudget(request, now = Date.now()) {
    return takeBudget('admin', request, ADMIN_RATE_LIMIT, now);
}

export function takeSummaryBudget(request, now = Date.now()) {
    return takeBudget('summary', request, SUMMARY_RATE_LIMIT, now);
}

function failureKey(request) {
    return clientIp(request);
}

function activeFailure(request, now) {
    const key = failureKey(request);
    const row = _failures.get(key);
    if (!row) return null;
    if (row.lockedUntil && now < row.lockedUntil) {
        return {
            locked: true,
            retryAfterSeconds: Math.max(1, Math.ceil((row.lockedUntil - now) / 1000)),
            count: row.count,
        };
    }
    if (now - row.firstAt > FAILURE_WINDOW_MS || (row.lockedUntil && now >= row.lockedUntil)) {
        _failures.delete(key);
        return null;
    }
    return { locked: false, retryAfterSeconds: 0, count: row.count };
}

export function adminLockout(request, now = Date.now()) {
    const row = activeFailure(request, now);
    return row && row.locked ? row : null;
}

export function recordAdminFailure(request, now = Date.now()) {
    const key = failureKey(request);
    let row = activeFailure(request, now);
    if (!row || row.locked) {
        row = { count: 0, firstAt: now, lockedUntil: 0 };
    }
    const next = {
        count: row.count + 1,
        firstAt: row.firstAt,
        lockedUntil: row.lockedUntil || 0,
    };
    if (next.count >= ADMIN_MAX_FAILURES) {
        next.lockedUntil = now + ADMIN_LOCK_MS;
    }
    _failures.set(key, next);
    if (next.lockedUntil && next.lockedUntil > now) {
        return {
            locked: true,
            count: next.count,
            retryAfterSeconds: Math.max(1, Math.ceil((next.lockedUntil - now) / 1000)),
        };
    }
    return { locked: false, count: next.count, retryAfterSeconds: 0 };
}

export function clearAdminFailures(request) {
    _failures.delete(failureKey(request));
}

/** Test-only reset of the module-scope counters. */
export function _resetStatusGuards() {
    _buckets.clear();
    _failures.clear();
}
