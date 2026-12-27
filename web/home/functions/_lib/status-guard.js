/**
 * Request budget and failed-admin lockout for the status doors.
 *
 * This is a fixed-window guard keyed on Cloudflare's CF-Connecting-IP. When
 * the Pages D1 binding (`DB`) is present, the counters live in `status_meta`
 * so every isolate enforces the same budget and lockout. If the binding is
 * absent or a shared query fails, the guard falls back to the per-isolate
 * memory counters so a broken store never becomes an open door.
 */

const WINDOW_MS = 60_000;
const ADMIN_RATE_LIMIT = 30;
const SUMMARY_RATE_LIMIT = 60;
const ADMIN_MAX_FAILURES = 5;
const ADMIN_LOCK_MS = 5 * 60_000;
const FAILURE_WINDOW_MS = 15 * 60_000;
const META_PREFIX = 'guard:';

const _buckets = new Map();
const _failures = new Map();
const _metaReady = new WeakSet();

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

function budgetMetaKey(scope, request) {
    return META_PREFIX + 'budget:' + scope + ':' + clientIp(request);
}

function failureMetaKey(request) {
    return META_PREFIX + 'fail:' + clientIp(request);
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

function nextFailureRow(row, now) {
    const base = (!row || row.locked) ? { count: 0, firstAt: now, lockedUntil: 0 } : row;
    const next = {
        count: base.count + 1,
        firstAt: base.firstAt,
        lockedUntil: base.lockedUntil || 0,
    };
    if (next.count >= ADMIN_MAX_FAILURES) {
        next.lockedUntil = now + ADMIN_LOCK_MS;
    }
    return next;
}

function failureVerdict(next, now) {
    if (next.lockedUntil && next.lockedUntil > now) {
        return {
            locked: true,
            count: next.count,
            retryAfterSeconds: Math.max(1, Math.ceil((next.lockedUntil - now) / 1000)),
        };
    }
    return { locked: false, count: next.count, retryAfterSeconds: 0 };
}

export function recordAdminFailure(request, now = Date.now()) {
    const key = failureKey(request);
    const row = activeFailure(request, now);
    const next = nextFailureRow(row, now);
    _failures.set(key, next);
    return failureVerdict(next, now);
}

export function clearAdminFailures(request) {
    _failures.delete(failureKey(request));
}

async function ensureMetaTable(db) {
    if (!db || typeof db.prepare !== 'function') throw new Error('D1 binding unavailable');
    if (_metaReady.has(db)) return;
    await db.prepare(
        'CREATE TABLE IF NOT EXISTS status_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    ).run();
    _metaReady.add(db);
}

async function readMeta(db, key) {
    const row = await db.prepare('SELECT value FROM status_meta WHERE key = ?').bind(key).first();
    if (!row || row.value === undefined || row.value === null) return null;
    return String(row.value);
}

async function writeMeta(db, key, value) {
    await db.prepare(
        'INSERT INTO status_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).bind(key, value).run();
}

function parseSharedBudget(raw) {
    if (!raw) return null;
    try {
        const row = JSON.parse(raw);
        if (!row || typeof row !== 'object') return null;
        const count = Number(row.count);
        const resetAt = Number(row.resetAt);
        if (!Number.isFinite(count) || count < 0 || !Number.isFinite(resetAt)) return null;
        return { count: Math.floor(count), resetAt };
    } catch (e) {
        return null;
    }
}

async function sharedTakeBudget(db, scope, request, limit, now) {
    await ensureMetaTable(db);
    const key = budgetMetaKey(scope, request);
    let bucket = parseSharedBudget(await readMeta(db, key));
    if (!bucket || now >= bucket.resetAt) {
        bucket = { count: 0, resetAt: now + WINDOW_MS };
    }
    bucket.count += 1;
    await writeMeta(db, key, JSON.stringify(bucket));
    if (bucket.count > limit) {
        return {
            allowed: false,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
        };
    }
    return { allowed: true, remaining: limit - bucket.count, retryAfterSeconds: 0 };
}

async function takeBudgetWithStore(db, scope, request, limit, now, opts = {}) {
    const local = opts.localVerdict || takeBudget(scope, request, limit, now);
    if (!db) return local;
    try {
        const shared = await sharedTakeBudget(db, scope, request, limit, now);
        if (!shared.allowed) return shared;
        if (!local.allowed) return local;
        return shared;
    } catch (e) {
        return local;
    }
}

export async function takeAdminBudgetShared(db, request, now = Date.now(), opts = {}) {
    return takeBudgetWithStore(db, 'admin', request, ADMIN_RATE_LIMIT, now, opts);
}

export async function takeSummaryBudgetShared(db, request, now = Date.now()) {
    return takeBudgetWithStore(db, 'summary', request, SUMMARY_RATE_LIMIT, now);
}

function parseSharedFailure(raw) {
    if (!raw) return null;
    try {
        const row = JSON.parse(raw);
        if (!row || typeof row !== 'object') return null;
        const count = Number(row.count);
        const firstAt = Number(row.firstAt);
        const lockedUntil = Number(row.lockedUntil) || 0;
        if (!Number.isFinite(count) || !Number.isFinite(firstAt)) return null;
        return { count: Math.max(0, Math.floor(count)), firstAt, lockedUntil };
    } catch (e) {
        return null;
    }
}

function activeSharedFailure(row, now) {
    if (!row || row.count <= 0) return null;
    if (row.lockedUntil && now < row.lockedUntil) {
        return {
            locked: true,
            retryAfterSeconds: Math.max(1, Math.ceil((row.lockedUntil - now) / 1000)),
            count: row.count,
        };
    }
    if (now - row.firstAt > FAILURE_WINDOW_MS || (row.lockedUntil && now >= row.lockedUntil)) {
        return null;
    }
    return { locked: false, retryAfterSeconds: 0, count: row.count };
}

export async function adminLockoutShared(db, request, now = Date.now()) {
    const local = adminLockout(request, now);
    if (!db) return local;
    try {
        await ensureMetaTable(db);
        const row = parseSharedFailure(await readMeta(db, failureMetaKey(request)));
        const shared = activeSharedFailure(row, now);
        if (shared && shared.locked) {
            if (local && local.retryAfterSeconds > shared.retryAfterSeconds) {
                return { ...shared, retryAfterSeconds: local.retryAfterSeconds };
            }
            return shared;
        }
        return local;
    } catch (e) {
        return local;
    }
}

export async function recordAdminFailureShared(db, request, now = Date.now()) {
    const local = recordAdminFailure(request, now);
    if (!db) return local;
    try {
        await ensureMetaTable(db);
        const key = failureMetaKey(request);
        const parsed = parseSharedFailure(await readMeta(db, key));
        const active = activeSharedFailure(parsed, now);
        const row = active
            ? { count: active.count, firstAt: parsed.firstAt, lockedUntil: parsed.lockedUntil, locked: active.locked }
            : null;
        const next = nextFailureRow(row, now);
        await writeMeta(db, key, JSON.stringify(next));
        const shared = failureVerdict(next, now);
        if (local.locked || shared.locked) {
            return {
                locked: true,
                count: Math.max(local.count || 0, shared.count || 0),
                retryAfterSeconds: Math.max(local.retryAfterSeconds || 0, shared.retryAfterSeconds || 0),
            };
        }
        return shared;
    } catch (e) {
        return local;
    }
}

export async function clearAdminFailuresShared(db, request) {
    clearAdminFailures(request);
    if (!db) return;
    try {
        await ensureMetaTable(db);
        await writeMeta(db, failureMetaKey(request), JSON.stringify({ count: 0, firstAt: 0, lockedUntil: 0 }));
    } catch (e) {
        // Local state is already cleared; a shared clear failure must not fail auth.
    }
}

/** Test-only reset of the module-scope counters. */
export function _resetStatusGuards() {
    _buckets.clear();
    _failures.clear();
}
