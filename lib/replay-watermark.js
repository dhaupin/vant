#!/usr/bin/env node
/**
 * Replay watermark (stability/mesh #536) — a monotonic high-water mark of the
 * freshness stamps a route has ALREADY accepted, one number per route.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS, AND WHAT IT REPLACES
 *
 * The webhook intake defends a signed wire with a bounded dedupe pool
 * (`REPLAY_SEEN_MAX`) backed by a TTL ledger. Both are SETS of signatures, so
 * both forget: the pool evicts the oldest half under a flood, the ledger drops
 * rows past `VANT_WEBHOOK_REPLAY_TTL_MS`. A captured envelope replayed after
 * either event was accepted — and the flood that evicts it is attacker-driven.
 *
 * A watermark is not a set. It is ONE number per route (the highest freshness
 * stamp accepted), so it is bounded by construction, cannot be flooded, and it
 * is cheap to persist. An envelope whose stamp sits BELOW the mark is a replay
 * even when its signature was forgotten, and even after the process restarted.
 *
 * WHICH STAMP. The stamp is whatever the intake already enforces: a numeric
 * payload `ts` (ms), or the route's declared `timestampHeader` (seconds or ms
 * by magnitude). Sealed lanes pass the seal's own `ts`. The watermark only
 * covers envelopes that CARRY a usable stamp; a ts-less envelope has no
 * ordering, so its refusal (or its allow-list exception) belongs to the intake
 * policy, not here.
 *
 * STRICTLY BELOW, NOT AT-OR-BELOW. Two envelopes can legitimately share one
 * millisecond stamp (a burst, or two senders on one clock tick), and a
 * `stamp <= mark` rule would refuse the second as a replay. Equal stamps stay
 * with the signature dedupe (which is exact); the mark refuses everything
 * OLDER, which is the shape a captured envelope has.
 *
 * FUTURE STAMPS DO NOT POISON THE MARK. The intake tolerates small skew, so a
 * stamp ahead of now is accepted; the mark is advanced to `min(stamp, now)` so
 * one future-dated envelope cannot refuse every honest envelope behind it.
 *
 * BEST-EFFORT PERSISTENCE, same contract as the replay ledger: an unwritable
 * path keeps the in-memory mark (the refusal still works for this process) and
 * warns once. A refusal is never turned into an error page by a disk problem.
 * ═══════════════════════════════════════════════════════════════════════
 */

'use strict';

const fs = require('fs');
const primitives = require('./primitives');
const clock = require('./clock');

const STORE_VERSION = 1;

/** Empty store: `routes` maps route name -> highest accepted stamp (ms). */
function emptyStore() {
    return { v: STORE_VERSION, routes: {} };
}

/**
 * Read a store from disk. Anything unreadable, corrupt, or written by a
 * future shape answers an empty store: a watermark is an optimization over
 * the signature dedupe, so a cold start must never refuse honest traffic.
 * @param {string} file
 * @returns {{v:number, routes:Object<string,number>}}
 */
function load(file) {
    if (typeof file !== 'string' || !file) return emptyStore();
    let data;
    try {
        if (!fs.existsSync(file)) return emptyStore();
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return emptyStore();
    }
    if (!data || typeof data !== 'object' || !data.routes || typeof data.routes !== 'object') return emptyStore();
    const store = emptyStore();
    for (const route of Object.keys(data.routes)) {
        const n = Number(data.routes[route]);
        if (typeof route === 'string' && route && Number.isFinite(n) && n > 0) store.routes[route] = n;
    }
    return store;
}

/**
 * Atomically persist a store. Mode 0600: the file names routes and their
 * traffic times, which is operator context, not public data.
 * @returns {boolean} true when the bytes landed
 */
function persist(file, store) {
    if (typeof file !== 'string' || !file) return false;
    try {
        primitives.atomicWriteFile(file, JSON.stringify(store), { mode: 0o600 });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * The store key: a route, plus the declaring sender when the envelope names
 * one. Keying per peer keeps one noisy sender from refusing another sender's
 * traffic on the same route: a mark is only meaningful for one origin's clock.
 */
function keyFor(route, peer) {
    const r = typeof route === 'string' ? route : '';
    const p = typeof peer === 'string' ? peer.trim().slice(0, 200) : '';
    return p ? r + '\u0000' + p : r;
}

/** The mark for a route (0 when unset). */
function mark(store, route, peer) {
    if (!store || !store.routes) return 0;
    const key = keyFor(route, peer);
    if (!key) return 0;
    const n = Number(store.routes[key]);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Verdict for an envelope stamp. `stampMs` must be a finite positive number;
 * a caller that has no stamp must not ask (see the intake's ts-less branch).
 * @returns {{ok:true}|{ok:false, code:number, error:string, watermark:number}}
 */
function check(store, route, stampMs, peer) {
    if (!Number.isFinite(stampMs) || stampMs <= 0) {
        return { ok: false, code: 401, error: 'Refused: envelope has no usable freshness stamp' };
    }
    const seen = mark(store, route, peer);
    if (seen > 0 && stampMs < seen) {
        return {
            ok: false,
            code: 409,
            error: 'Replay detected: envelope is older than the route freshness watermark',
            watermark: seen
        };
    }
    return { ok: true };
}

/**
 * Advance the mark to `stampMs`, capped at now so a future-dated envelope
 * cannot refuse the honest ones behind it. Returns true when the mark moved.
 */
function advance(store, route, stampMs, nowMs, peer) {
    if (!store || !store.routes) return false;
    const key = keyFor(route, peer);
    if (!key) return false;
    if (!Number.isFinite(stampMs) || stampMs <= 0) return false;
    const now = Number.isFinite(nowMs) ? nowMs : clock.nowWall();
    const value = Math.min(stampMs, now);
    if (value <= mark(store, route, peer)) return false;
    store.routes[key] = value;
    return true;
}

module.exports = {
    STORE_VERSION,
    emptyStore,
    load,
    persist,
    keyFor,
    mark,
    check,
    advance
};
