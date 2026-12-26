'use strict';
/**
 * Edge flow control and the forward credential (vant#605).
 *
 * THE GAP this closes: the relay edge verified every inbound envelope
 * (HMAC header or seal) and then forwarded it to the hop target with no
 * credential of its own. It also accepted a forward for every request
 * that passed the gate, so a flood of valid envelopes became a flood of
 * outbound fetches: an unbounded fan-out from one edge isolate.
 *
 * WHAT IT DOES
 *   - a bounded slot pool: up to maxInFlight forwards run now, up to
 *     maxQueue wait, and the next request is REFUSED (drop-new). A
 *     request that was accepted is never silently dropped.
 *   - a separate bounded pool for the long-lived SSE streams: up to
 *     maxStreams run at once and the next stream is REFUSED (drop-new,
 *     no queue). A stream holds its slot until it ends, errors, or the
 *     client cancels.
 *   - a small per-isolate, per-client-IP fixed-window request budget that
 *     runs BEFORE body reads and HMAC work on the relay and stream doors.
 *     Its map is bounded (old expired windows are pruned, then the oldest
 *     live bucket is evicted) so a spray of client addresses cannot grow
 *     memory without limit.
 *   - `retryAfterSec` is the honest retry hint for the refusal.
 *   - `hmacHex` is the forward credential: HMAC-SHA256 over the exact
 *     forward request (method, origin, path, body). The edge sends the
 *     digest in `x-relay-forward`; the secret never rides upstream.
 *
 * WHAT IT DOES NOT DO
 *   - it does not queue bodies. A queued request is one waiting promise
 *     (the request object already exists in the isolate, and the body cap
 *     bounds it). The queue length is the only thing that grows.
 *   - it is per isolate. Workers isolates do not share memory, so this is
 *     a local backpressure valve, not a global rate limit. The platform's
 *     own concurrency is the outer bound.
 *
 * Runtime-agnostic: WebCrypto + standards only, so the same file serves
 * Cloudflare Workers and the Node test suite.
 */

const LIMITS = Object.freeze({
    maxInFlight: 16,
    maxQueue: 64,
    retryAfterSec: 1
});

const CODE_QUEUE_FULL = 'E_RELAY_QUEUE_FULL';
const CODE_EDGE_THROTTLED = 'E_EDGE_THROTTLED';

const STREAM_LIMITS = Object.freeze({
    maxStreams: 16,
    retryAfterSec: 1
});

// Fixed-window request budget. Defaults match the dashboard edge's rateGate.
const RATE_LIMITS = Object.freeze({
    perMinuteDefault: 120,
    bucketCap: 5000
});

let _inFlight = 0;
let _queued = 0;
let _accepted = 0;
let _refused = 0;
let _completed = 0;
let _streamsInFlight = 0;
let _streamsAccepted = 0;
let _streamsRefused = 0;
let _streamsCompleted = 0;
let _rateChecked = 0;
let _rateRefused = 0;
let _rateNow = null;
const _rateBuckets = new Map();

/** One token. `release` is idempotent and hands the slot to the next waiter. */
function _slot() {
    let done = false;
    return {
        ok: true,
        release() {
            if (done) return;
            done = true;
            _completed++;
            if (_waiters.length) {
                const next = _waiters.shift();
                _queued--;
                next(_slot());
            } else {
                _inFlight--;
            }
        }
    };
}

const _waiters = [];

/**
 * Take a forward slot.
 * @returns {{ok:true, release:Function} | Promise<{ok:true, release:Function}> |
 *           {ok:false, code:string, inFlight:number, queued:number, retryAfter:number}}
 * A waiting slot is a Promise; callers `await` either shape.
 */
function acquire(limits = LIMITS) {
    if (_inFlight < limits.maxInFlight) {
        _inFlight++;
        _accepted++;
        return _slot();
    }
    if (_queued < limits.maxQueue) {
        _queued++;
        _accepted++;
        return new Promise((resolve) => { _waiters.push(resolve); });
    }
    _refused++;
    return {
        ok: false,
        code: CODE_QUEUE_FULL,
        inFlight: _inFlight,
        queued: _queued,
        retryAfter: limits.retryAfterSec
    };
}

/** One stream token. `release` is idempotent and never goes negative. */
function _streamSlot() {
    let done = false;
    return {
        ok: true,
        release() {
            if (done) return;
            done = true;
            _streamsCompleted++;
            _streamsInFlight--;
        }
    };
}

/**
 * Take a long-lived stream slot. Drop-new with no queue: a live stream can
 * hold its slot indefinitely, so waiting streams would only build memory.
 * @returns {{ok:true, release:Function} |
 *           {ok:false, code:string, inFlight:number, retryAfter:number}}
 */
function acquireStream(limits = STREAM_LIMITS) {
    if (_streamsInFlight < limits.maxStreams) {
        _streamsInFlight++;
        _streamsAccepted++;
        return _streamSlot();
    }
    _streamsRefused++;
    return {
        ok: false,
        code: CODE_QUEUE_FULL,
        inFlight: _streamsInFlight,
        retryAfter: limits.retryAfterSec
    };
}

/** Strict positive integer or the default. Bad values never disable the gate. */
function _perMinute(env) {
    const raw = env && env.VANT_EDGE_RATE_PER_MIN;
    const s = typeof raw === 'number' ? String(raw) : (typeof raw === 'string' ? raw.trim() : '');
    if (!/^\d+$/.test(s)) return RATE_LIMITS.perMinuteDefault;
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : RATE_LIMITS.perMinuteDefault;
}

/**
 * Spend one request from the per-client-IP fixed-window budget.
 * @param {object} env - Pages env (reads VANT_EDGE_RATE_PER_MIN)
 * @param {string} ip - CF-Connecting-IP or 'local' when the header is absent
 * @param {number} [nowMs] - test seam; defaults to the edge clock, then Date.now()
 * @returns {null | {ok:false, code:string, retryAfterSeconds:number}}
 */
function checkRequestBudget(env, ip, nowMs) {
    const limit = _perMinute(env);
    const now = (typeof nowMs === 'number' && Number.isFinite(nowMs))
        ? nowMs
        : (_rateNow ? _rateNow() : Date.now());
    const window = Math.floor(now / 60000);
    const key = (typeof ip === 'string' && ip.length) ? ip : 'local';
    if (!_rateBuckets.has(key) && _rateBuckets.size >= RATE_LIMITS.bucketCap) {
        for (const [bucketKey, bucket] of _rateBuckets) {
            if (bucket.window !== window) _rateBuckets.delete(bucketKey);
        }
        if (_rateBuckets.size >= RATE_LIMITS.bucketCap) {
            const oldest = _rateBuckets.keys().next().value;
            if (oldest !== undefined) _rateBuckets.delete(oldest);
        }
    }
    const bucket = _rateBuckets.get(key);
    _rateChecked++;
    if (!bucket || bucket.window !== window) {
        // Delete before set so a fresh window moves the key to the newest
        // eviction slot instead of keeping its original insertion order.
        if (bucket) _rateBuckets.delete(key);
        _rateBuckets.set(key, { window, count: 1 });
        return null;
    }
    bucket.count++;
    if (bucket.count > limit) {
        _rateRefused++;
        return {
            ok: false,
            code: CODE_EDGE_THROTTLED,
            retryAfterSeconds: Math.max(1, Math.ceil(((window + 1) * 60000 - now) / 1000))
        };
    }
    return null;
}

/** Test seam only: inject a clock for the fixed-window budget. */
function setRateClock(fn) {
    _rateNow = typeof fn === 'function' ? fn : null;
}

/** Operator-facing counters. No secret, no body, no client identity. */
function stats() {
    return {
        inFlight: _inFlight,
        queued: _queued,
        accepted: _accepted,
        refused: _refused,
        completed: _completed,
        limits: LIMITS,
        streamsInFlight: _streamsInFlight,
        streamsAccepted: _streamsAccepted,
        streamsRefused: _streamsRefused,
        streamsCompleted: _streamsCompleted,
        streamLimits: STREAM_LIMITS,
        rateChecked: _rateChecked,
        rateRefused: _rateRefused,
        rateBuckets: _rateBuckets.size,
        rateLimits: RATE_LIMITS
    };
}

/** Test seam only. Production never resets a live limiter. */
function reset() {
    _inFlight = 0;
    _queued = 0;
    _accepted = 0;
    _refused = 0;
    _completed = 0;
    _waiters.length = 0;
    _streamsInFlight = 0;
    _streamsAccepted = 0;
    _streamsRefused = 0;
    _streamsCompleted = 0;
    _rateChecked = 0;
    _rateRefused = 0;
    _rateBuckets.clear();
    _rateNow = null;
}

/**
 * HMAC-SHA256 hex over a message. Throws on an empty key: an HMAC keyed by
 * nothing is a checksum, not a credential.
 */
async function hmacHex(secret, message) {
    if (typeof secret !== 'string' || secret.length === 0) {
        throw new Error('edge-control: hmacHex needs a non-empty secret');
    }
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        enc.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(String(message)));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

module.exports = {
    LIMITS, STREAM_LIMITS, RATE_LIMITS,
    CODE_QUEUE_FULL, CODE_EDGE_THROTTLED,
    acquire, acquireStream, checkRequestBudget, setRateClock,
    stats, reset, hmacHex
};
