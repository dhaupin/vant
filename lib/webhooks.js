/**
 * Vant Webhook System (v0.8.6)
 * WITH EVENT EMISSIONS - HTTP triggers emit globally
 *
 * Inbound webhook receiver + event triggers for automations
 * Used for GitHub events, custom services, and automation triggers
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        // (pass 33) return the handler count — the server reports it in the
        // HTTP response and callers can detect the -1 recursion-blocked case.
        return _event.emit(event, data);
    }
    return 0;
}

const http = require('http');
const crypto = require('crypto');
const Encrypt = require('./encrypt');
const logger = require('./audit');
const _Storage = require('./storage');
const network = require('./network');
const _vaf = require('./vaf');
const { QoS } = require('./qos');
const pipeline = require('./pipeline');
const bulkheads = require('./bulkhead');
// (pass 33) brain was USED (audit log write) but never imported — every
// webhook event logged '[Webhook] Brain log error: brain is not defined'
// and the audit trail silently vanished. Caught by the pass-33 live probe.
const brain = require('./brain');
// (pass 35) _checkNetwork threw `new errors.VantError` with no errors module
// in scope — a ReferenceError its own catch swallowed, so the network
// capability gate silently no-op'd. Same latent bug class onboard had.
const errors = require('./error');
// (vant#618) operator-supplied patterns compile through one guard. A filter is
// supplied by a config file or a peer, and a catastrophic pattern blocks the
// only thread: the guard refuses the shape at LOAD with a typed code.
const regexSafety = require('./regex-safety');

// (r10) Routed through the shared gate.js helper. The old inline probe called
// sandbox.canNetwork() (the STATIC verdict, false-by-default) and swallowed
// its own refusal in `catch (e) {}` — the throw lived INSIDE the try — so a
// configured canNetwork:false sandbox was never enforced on the webhook send
// path. gate.js consults sandbox.can(), allows the untouched stub with one
// advisory, and enforces once the sandbox is explicitly configured. Bind
// (startServer) is intentionally NOT gated here: a local listener is not an
// outbound network op (see lib/server.js:78 for the same distinction).
function _checkNetwork() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canNetwork', { scope: 'webhooks' });
    if (!verdict.allowed) {
        throw new errors.VantError('Network permission required for webhook operations' + gate.refusalDetail(verdict), { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
}

// (vant#685) Creating, rotating or widening a route is a WRITE to the
// operator's webhook surface. Before this, a principal with no capability could
// register a route and point it at any sender (the abuse-case E row: "a webhook
// route can be created or widened by a principal with no capability to do it").
// The same shared gate as the send path: an absent or untouched sandbox allows
// (standalone posture), an explicitly configured one enforces.
function _checkWrite(operation) {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'webhooks' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required to ' + gate.refusalDetail(verdict) + operation, { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
}

const _qos = new QoS();
// (R8) Durable replay ledger filesystem + atomic write (the gates/horcrux
// safe-write precedent): a flush must never leave a torn dedupe file.
const fs = require('fs');
const _primitives = require('./primitives');

// Environment
// (pass 127) Was 3456 - the REST server's port; two listeners can never
// co-exist in one process. 3467 is unassigned in the Vant block.
// (pass 179 Wave B) env vars route through the config registry — these
// getters are the only read points; registry key: webhook.*
const _configWH = require('./config');
const WEBHOOK_PORT = _configWH.webhookPort();
const WEBHOOK_SECRET = _configWH.webhookSecret();
const WEBHOOK_URL = _configWH.webhookUrl();

// Webhook Registry
const webhooks = new Map();

// Event filters (JMESPath patterns)
const filters = new Map();

// (pass 42 live-fire) Replay/freshness defense for signed envelopes.
// Crew-bus signs ENVELOPE BYTES, so a captured request replays bit-perfect
// forever (probe-verified: identical bytes + identical signature dispatched
// twice, 10-minute-old ts dispatched). The signed bytes themselves are the
// dedupe key: same bytes = same signature = replay. Fresh envelopes carry a
// numeric ts; a route whose source timestamps in a HEADER declares it at
// register (`timestampHeader`), which makes the header required and enforced
// so a ts-less payload still has a freshness horizon.
// (stability/mesh #536) A route with NEITHER has no ordering at all, so its
// envelopes are REFUSED unless the operator names the route in
// VANT_WEBHOOK_TSLESS_ALLOW (the documented exception list for GitHub-shaped
// sources). The stamp is also checked against a monotonic per-route watermark
// (see below), which is what closes the replay-after-eviction hole.
const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const REPLAY_SEEN_MAX = 5000; // per route; bounded memory
const REPLAY_TTL_MS = _configWH.webhookReplayTtlMs(); // (R8) retention horizon; module read of record
// (delivery-truth) A count threshold was the wrong shape here: it meant a
// process handling fewer envelopes than the threshold never wrote the ledger
// at all. The ordinary write is time-throttled (below); `force` bypasses it.
const REPLAY_FLUSH_MIN_MS = 2000; // at most one ordinary ledger write per 2s
const replaySeen = new Map(); // routeName -> Map(signatureHex -> firstSeenTs)

// ==================== CLOCK GUARD ON FRESHNESS ====================
// Replay windows, replay sweeps, watermark clocks and seal ages used plain
// `Date.now()`. A wall-clock step could widen the window (a backward step
// re-admits a stale stamp) or shrink it (a forward step expires live rows).
// One guard per module, re-created when the clock SOURCE changes so a test
// that installs `clock.fake()` starts from a fresh baseline. Every freshness
// decision asks the guard first and returns a typed refusal while untrusted.
let _webhookClockGuard = null;
let _webhookClockGuardSource = null;
let _webhookClockRefusals = 0;

function _webhookClockTrust(decision) {
    const clock = require('./clock');
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_webhookClockGuard || src !== _webhookClockGuardSource) {
        _webhookClockGuard = clockGuard.createGuard();
        _webhookClockGuardSource = src;
    }
    try {
        _webhookClockGuard.assertTrusted(decision);
        return { trusted: true, now: clock.nowWall() };
    } catch (e) {
        return {
            trusted: false,
            code: (e && e.code) || 'E_CLOCK_UNTRUSTED',
            message: (e && e.message) || ('webhooks: refusing ' + decision + ' - the wall clock moved'),
            details: (e && e.details) || {}
        };
    }
}

function _webhookClockRefusal(decision, trust) {
    _webhookClockRefusals++;
    return {
        ok: false,
        code: 401,
        clockCode: (trust && trust.code) || 'E_CLOCK_UNTRUSTED',
        error: (trust && trust.message) || ('webhooks: refusing ' + decision + ' - the wall clock moved')
    };
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetWebhookClockGuard() {
    _webhookClockGuard = null;
    _webhookClockGuardSource = null;
}

/** How many webhook freshness decisions were refused on an untrusted clock. */
function clockRefusals() {
    return _webhookClockRefusals;
}

// (R8, 2026-11-04 walkthrough round) DURABLE replay dedupe. Pass-42's pool
// was memory-only and the pass-42 residual stayed: (a) any restart FORGOT
// every seen signature — a captured signed request replayed cleanly after
// the process died (replayAccepted pre-fix, probe-verified); (b) the
// 5000-entry capacity fallback EVICTED (= accepted) under a flood, so an
// evicted signature replayed too; (c) the map already stored a
// firstSeenTs and never read it. Now the route's seen-map HYDRATES from a
// JSON ledger on first use, age-sweeps entries past the TTL (the freshness
// horizon for ts-less sources — the pre-fix behavior replayed such an
// envelope forever: after restart, or after 2501 flood events), flushes
// throttled + atomically, and the capacity fallback runs only AFTER stale
// entries are swept. Ledger path: explicit VANT_WEBHOOK_REPLAY_LEDGER
// override, else the current brain's orgchart state (the escrow/teams
// state-store seam; where the .agent_tmp stores migrated in layout v3).
// (stability/mesh #536) The set's forgetfulness is now BACKSTOPPED by a
// monotonic watermark for every stamped route: eviction and TTL can no longer
// resurrect a captured envelope, because its stamp sits below the mark.
// BEST-EFFORT by design: an unusable ledger path keeps the in-memory pool
// (HMAC still gates delivery — dedupe is the defense against CAPTURED
// envelopes, not primary auth) and warns once rather than failing delivery.
const _replayPersist = { _hydrated: new Set(), _dirty: 0, _lastFlushAt: 0, _warnedMissing: false };

function _replayWarn(msg) {
    if (_replayPersist._warnedMissing) return;
    _replayPersist._warnedMissing = true;
    logger.warn(`[Webhook] R8 replay ledger: ${msg}`);
}

// (stability/mesh #536) MONOTONIC REPLAY WATERMARK. The dedupe pool above is
// a SET, so it forgets: the capacity fallback evicts the oldest half under a
// flood, and the ledger drops rows past the retention TTL. A captured
// envelope replayed after either event was accepted, and the flood that
// evicts it is attacker-driven. A watermark is ONE number per route — the
// highest freshness stamp accepted — so it is bounded by construction, cannot
// be flooded away, and it is persisted next to the ledger. An envelope OLDER
// than the mark is a replay even when its signature was forgotten, and even
// after a restart. lib/replay-watermark.js owns the store shape and the
// strictly-below rule; this module owns the path, the policy and the IO.
const _watermark = require('./replay-watermark');
const _watermarkState = { store: null, file: null, loaded: false, warned: false };

/** Watermark store path: explicit override, else a sibling of the ledger so
 * both stores stay in the same brain-scoped directory (and both follow the
 * test's ledger override). Unresolvable = null (in-memory mark only). */
function _watermarkPath() {
    const override = _configWH.webhookWatermarkLedger();
    if (override) return override;
    const ledger = _replayLedgerPath();
    if (!ledger) return null;
    return ledger.replace(/\.json$/i, '') + '.watermark.json';
}

/** Lazily load the store once per process (the mark is monotonic, so a later
 * read would only lose advances). */
function _watermarkStore() {
    if (_watermarkState.loaded) return _watermarkState.store;
    _watermarkState.loaded = true;
    _watermarkState.file = _watermarkPath();
    _watermarkState.store = _watermark.load(_watermarkState.file);
    return _watermarkState.store;
}

/** Refusal (or null) for an envelope stamp against the route's mark. */
/**
 * The declaring sender of an envelope, used to key the watermark per peer.
 * A mark is one origin's clock, so two senders on one route must not share it:
 * a fresher event from sender B would otherwise refuse sender A's traffic.
 */
function _watermarkPeer(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const raw = payload.from || payload.sender || payload.source || '';
    return typeof raw === 'string' ? raw : '';
}

function _watermarkRefusal(routeName, stampMs, peer) {
    const verdict = _watermark.check(_watermarkStore(), routeName, stampMs, peer);
    if (!verdict.ok) return { ok: false, code: verdict.code, error: verdict.error };
    return null;
}

/** Advance + persist. A mark that cannot be written stays in memory for this
 * process and warns once — a disk problem must never refuse honest traffic. */
function _watermarkAdvance(routeName, stampMs, peer, trustedNow) {
    const store = _watermarkStore();
    let now = trustedNow;
    if (!Number.isFinite(now)) {
        const trust = _webhookClockTrust('a webhook watermark advance');
        if (!trust.trusted) return;
        now = trust.now;
    }
    if (!_watermark.advance(store, routeName, stampMs, now, peer)) return;
    if (!_watermark.persist(_watermarkState.file, store) && !_watermarkState.warned) {
        _watermarkState.warned = true;
        logger.warn('[Webhook] replay watermark: store unwritable — the mark is in-memory for this process');
    }
}

/** The ts-less exception list: VANT_WEBHOOK_TSLESS_ALLOW names the routes
 * allowed to send envelopes with no usable freshness stamp. `*` = every route.
 * Empty (the default) = refuse, because a signature over bytes with no
 * timestamp has no ordering and its only defense is a set that forgets. */
function _tslessAllowed(routeName) {
    const allow = _configWH.webhookTslessAllow();
    if (allow.indexOf('*') !== -1) return true;
    return allow.indexOf(String(routeName)) !== -1;
}

/** Parse the envelope's freshness stamp. Returns `{kind:'stamp', ms}`,
 * `{kind:'absent'}` (no ts, no declared header, no caller stamp), or
 * `{kind:'refuse', code, error}`. The refusal messages are the ones the
 * header law and its pins already assert; this is the single read point. */
function _freshnessStamp(payload, opts = {}, trustedNow) {
    // A caller that verified the stamp itself (the sealed lane's seal.ts)
    // hands it in — the seal IS the credential there and the body has no ts.
    if (Number.isFinite(opts.stampMs) && opts.stampMs > 0) return { kind: 'stamp', ms: opts.stampMs };
    let now = trustedNow;
    const ageRefusal = (tsMs, staleMessage) => {
        if (!Number.isFinite(now)) {
            const trust = _webhookClockTrust('a webhook freshness check');
            if (!trust.trusted) {
                const refusal = _webhookClockRefusal('a webhook freshness check', trust);
                return { kind: 'refuse', code: refusal.code, clockCode: refusal.clockCode, error: refusal.error };
            }
            now = trust.now;
        }
        if (Math.abs(now - tsMs) > REPLAY_WINDOW_MS) {
            return { kind: 'refuse', code: 401, error: staleMessage };
        }
        return null;
    };
    if (payload && typeof payload === 'object' && typeof payload.ts === 'number') {
        const refusal = ageRefusal(payload.ts, 'Stale envelope: ts outside replay window');
        if (refusal) return refusal;
        return { kind: 'stamp', ms: payload.ts };
    }
    if (opts.timestampHeaderName) {
        const label = String(opts.timestampHeaderName);
        const raw = opts.timestampHeaderValue;
        if (raw === undefined || raw === null || String(raw).trim() === '') {
            return { kind: 'refuse', code: 401, error: `Missing freshness header: ${label}` };
        }
        const n = Number(String(raw).trim());
        if (!Number.isFinite(n) || n <= 0) {
            return { kind: 'refuse', code: 401, error: `Malformed freshness header: ${label}` };
        }
        // Seconds vs milliseconds by magnitude (1e12 ms is year 33658; any
        // unix-second value today is ~1.7e9).
        const tsMs = n < 1e12 ? n * 1000 : n;
        const refusal = ageRefusal(tsMs, `Stale envelope: ${label} outside replay window`);
        if (refusal) return refusal;
        return { kind: 'stamp', ms: tsMs };
    }
    return { kind: 'absent' };
}

/** Ledger path: env override, else the current brain's orgchart state
 * (escrow/teams seam). Unresolvable = null (in-memory only, warn once).
 * (pass-179 canon) this getter is the only read point for the override. */
function _replayLedgerPath() {
    const override = _configWH.webhookReplayLedger();
    if (override) return override;
    try {
        let brainName = null;
        try {
            const stateStore = require('./state-store');
            if (stateStore && stateStore.currentBrain) brainName = stateStore.currentBrain();
        } catch (e) { /* fall through to brain.js */ }
        if (!brainName || typeof brainName !== 'string') {
            const brainMod = require('./brain');
            brainName = brainMod.getCurrentBrain ? brainMod.getCurrentBrain() : 'vant';
        }
        if (!brainName || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brainName)) return null;
        return 'models/private/' + brainName + '/orgchart/webhook-replay.json';
    } catch (e) { return null; }
}

/** Merge a hydrated route's entries (within TTL only), clamping clock skew. */
function _replayHydrate(routeName, trustedNow) {
    if (_replayPersist._hydrated.has(routeName)) return;
    _replayPersist._hydrated.add(routeName);
    const ledger = _replayLedgerPath();
    if (!ledger) { _replayWarn('ledger path unresolvable — dedupe is in-memory only for this process'); return; }
    let entries = null;
    try {
        if (!fs.existsSync(ledger)) return; // first boot under this ledger: nothing to hydrate
        const data = JSON.parse(fs.readFileSync(ledger, 'utf8'));
        entries = data && data[routeName];
    } catch (e) {
        _replayWarn('ledger unreadable (' + e.message + ') — starting dedupe cold for: ' + routeName);
        return;
    }
    if (!entries || typeof entries !== 'object') return;
    const seen = replaySeen.get(routeName);
    if (!seen) return; // hydrate only fills an existing route map (check() created it)
    let now = trustedNow;
    if (!Number.isFinite(now)) {
        const trust = _webhookClockTrust('a webhook replay ledger hydrate');
        if (!trust.trusted) return;
        now = trust.now;
    }
    for (const sig of Object.keys(entries)) {
        const ts = Number(entries[sig]);
        if (!Number.isFinite(ts) || ts > now) continue; // future-stamped or corrupt: skip
        if (now - ts > REPLAY_TTL_MS) continue; // retained entries past TTL are already forgettable — do not resurrect them
        if (!seen.has(sig)) seen.set(sig, ts); // FIRST-seen binding: hydration never bumps an existing stamp
    }
}

/** Atomically flush the WHOLE dedupe table (all known routes), throttled.
 * Only entries still inside the TTL are written — the file is a retention
 * cache, not an archive. Returns true when a write actually happened. */
function _replayFlush(force = false, trustedNow) {
    const ledger = _replayLedgerPath();
    if (!ledger) return false;
    let now = trustedNow;
    if (!Number.isFinite(now)) {
        const trust = _webhookClockTrust('a webhook replay ledger flush');
        if (!trust.trusted) return false;
        now = trust.now;
    }
    if (!force && _replayPersist._dirty === 0) return false;
    // (delivery-truth) The interval only throttles the ORDINARY path. A forced
    // flush (exit, server close, capacity overflow) is the last chance to write
    // the ledger at all, so it must not be declined for being "too soon" - that
    // read as success and wrote nothing.
    if (!force && _replayPersist._lastFlushAt && (now - _replayPersist._lastFlushAt) < REPLAY_FLUSH_MIN_MS) return false;
    try {
        const snapshot = {};
        for (const [routeName, seen] of replaySeen) {
            const routeEntries = {};
            for (const [sig, ts] of seen) {
                if ((now - ts) > REPLAY_TTL_MS) continue; // swept-eligible rows are never persisted
                routeEntries[sig] = ts;
            }
            if (Object.keys(routeEntries).length) snapshot[routeName] = routeEntries;
        }
        _primitives.atomicWriteFile(ledger, JSON.stringify(snapshot, null, 0));
        _replayPersist._dirty = 0;
        _replayPersist._lastFlushAt = now;
        return true;
    } catch (e) {
        _replayWarn('flush failed (' + e.message + ') — dedupe stays in-memory');
        return false;
    }
}

/** (delivery-truth) A clean exit is the ordinary end of a CLI/webhook run, and
 * it was the moment the dedupe table was thrown away unwritten: the ledger
 * only flushed on count overflow. The hook is installed on the FIRST accepted
 * signature (a process that never dedupe-checks never pays for it), is
 * best-effort by the same contract as every other ledger write, and cannot
 * change an exit code. SIGKILL still loses whatever is unflushed; the
 * throttle bounds that loss to REPLAY_FLUSH_MIN_MS of accepted envelopes. */
function _installReplayExitHook() {
    if (_replayPersist._exitHooked) return;
    _replayPersist._exitHooked = true;
    try {
        process.on('exit', () => {
            try { _replayFlush(true); } catch (e) { /* best-effort, as everywhere */ }
        });
    } catch (e) { /* a host that forbids exit listeners keeps the throttled writes */ }
}

/** (R8) Retention sweep: forget first-seen stamps past the TTL. This IS the
 * freshness horizon for ts-less sources — forgetting is acceptance, the same
 * pass-42 trade the ts-ful window already made, now bounded by TTL + retention
 * instead of pool-eviction + restart. */
function _replaySweep(seen, trustedNow) {
    let now = trustedNow;
    if (!Number.isFinite(now)) {
        const trust = _webhookClockTrust('a webhook replay sweep');
        if (!trust.trusted) return;
        now = trust.now;
    }
    for (const [sig, ts] of seen) {
        if ((now - ts) > REPLAY_TTL_MS) seen.delete(sig);
    }
}

function _replayCheck(routeName, payload, signatureHex, opts = {}) {
    if (!signatureHex) return { ok: true };
    // Canonical dedupe key: hex verifies case-insensitively, so the raw
    // header string let an attacker replay a captured envelope as
    // sig.toUpperCase() (or any case mix) - a "new" key every time.
    signatureHex = String(signatureHex).toLowerCase();
    const clockTrust = _webhookClockTrust('a webhook replay check');
    if (!clockTrust.trusted) {
        return _webhookClockRefusal('a webhook replay check', clockTrust);
    }
    const now = clockTrust.now;
    let seen = replaySeen.get(routeName);
    if (!seen) {
        seen = new Map();
        replaySeen.set(routeName, seen);
        _replayHydrate(routeName, now);
    }
    if (seen.has(signatureHex)) {
        return { ok: false, code: 409, error: 'Replay detected: envelope already processed' };
    }
    // Freshness + watermark. A crew envelope is timestamped at send; a route
    // whose source stamps in a HEADER (Slack-style) declares `timestampHeader`
    // at register, which the intake then requires; the sealed lane hands in
    // the seal's own ts. Those stamps are checked against the window AND the
    // route's monotonic watermark (#536), so an envelope captured once is
    // refused by AGE even after its signature was evicted from the pool. A
    // route with NO usable stamp has no ordering at all, so it is refused
    // unless the operator names it in VANT_WEBHOOK_TSLESS_ALLOW.
    const freshness = _freshnessStamp(payload, opts, now);
    if (freshness.kind === 'refuse') {
        return Object.assign({ ok: false, code: freshness.code, error: freshness.error },
            freshness.clockCode ? { clockCode: freshness.clockCode } : {});
    }
    if (freshness.kind === 'absent') {
        if (!_tslessAllowed(routeName)) {
            return {
                ok: false,
                code: 401,
                error: 'Refused: envelope carries no freshness stamp and route is not in VANT_WEBHOOK_TSLESS_ALLOW'
            };
        }
    } else {
        const watermarkRefusal = _watermarkRefusal(routeName, freshness.ms, _watermarkPeer(payload));
        if (watermarkRefusal) return watermarkRefusal;
    }
    seen.set(signatureHex, now);
    if (freshness.kind === 'stamp') _watermarkAdvance(routeName, freshness.ms, _watermarkPeer(payload), now);
    _replaySweep(seen, now);
    _replayPersist._dirty++;
    _installReplayExitHook();
    if (seen.size > REPLAY_SEEN_MAX) {
        // Capacity fallback runs AFTER the sweep (stale rows already left),
        // dropping the oldest half of what remains (insertion-ordered).
        const drop = Math.floor(REPLAY_SEEN_MAX / 2);
        let n = 0;
        for (const k of seen.keys()) { if (n++ >= drop) break; seen.delete(k); }
        _replayFlush(true, now);
    } else {
        // (delivery-truth) This used to flush only at REPLAY_FLUSH_BATCH (25)
        // inserts, so a process that handled 24 envelopes wrote NO ledger at
        // all and its dedupe died with it (probe-verified: the same signed
        // body replayed 200 after a clean exit). The write is throttled by
        // TIME now instead of by count: at most one atomic write per
        // REPLAY_FLUSH_MIN_MS, and the first delivery creates the ledger.
        _replayFlush(false, now);
    }
    return { ok: true };
}

/**
 * Register webhook source
 * @param {object} config - { name, source, eventKeyExpr, signatureHeader, secret,
 *   replyCapable, dispatch, sealMode, sealKeys, timestampHeader }
 */
function register(config) {
    _checkWrite('register a webhook route');
    const { name, source, eventKeyExpr = 'type', signatureHeader = 'X-Signature-256', secret, replyCapable = false, dispatch = null, sealMode = false, sealKeys = null, timestampHeader = null, allowSources = null, liveInfo = null } = config;

    const webhook = {
        name,
        source,
        eventKeyExpr,
        signatureHeader,
        // Freshness source for payloads that carry no numeric `ts` (the
        // Slack/GitHub-shaped body). When declared, the header is REQUIRED and
        // its stamp must sit inside the replay window; a request missing or
        // mangling it is refused (fail closed). Null = dedupe-only posture.
        timestampHeader: (typeof timestampHeader === 'string' && timestampHeader.trim()) ? timestampHeader.trim() : null,
        secret: secret || WEBHOOK_SECRET,

        // (r/2 relay, prd-relay.md §2) reply-capable routes carry a
        // dispatch-produced `reply` object in the HTTP ack - the delivery
        // mechanism the RELAY face rides (the relay's sender needs the
        // forwarded/door answer back OVER THE SAME POST, not a webhook
        // side-effect). (pass 236 live-fire) The plain `event.emit` path
        // fires handlers SYNCHRONOUSLY but NEVER awaits their promises -
        // an async relay dispatch completed after the ack was already
        // gone (probe-verified: dispatched:0, no reply). So a
        // replyCapable route DECLARES an awaited dispatch hook: the POST
        // handler awaits it and merges its reply into the ack. Plain
        // webhook routes keep the crew-shaped ack; nothing changes.
        replyCapable: replyCapable === true,
        dispatch: (typeof dispatch === 'function') ? dispatch : null,
        // (r/2 SEALED lane, prd-relay.md §2.2) A sealMode route accepts the
        // seal INSIDE the payload as the credential - the browser-rider
        // lane, where the seal IS the auth: payload = { ct,
        // seal: { sig, ts } }, sig = HMAC-SHA256(secret, ct) hex. The
        // seal binds freshness + replay defense to the CT bytes
        // themselves; on a valid seal the header law is skipped. Off by
        // default - the header law stays the crew baseline. sealKeys is
        // the VERIFY SET: keys whose seal is honored (the pod mounts
        // [gateKey, channelKey] - the paired rider holds the channel key
        // from the binding moment, never the gate key). Defaults to the
        // route secret (single-key law everywhere else).
        sealMode: sealMode === true,
        // (vant#603) The MOUNTED verify set holds independent seal keys (the
        // paired rider's channel key): the seal lane verifies against
        // `sealKeys` UNION the route's live keys (`_routeKeys`). rotate()
        // scrubs the retired route secret from this list, so the seal lane
        // keeps the old route secret only for its overlap window instead of
        // forever.
        sealKeys: (Array.isArray(sealKeys) ? sealKeys : [])
            .filter((k) => typeof k === 'string' && k.length >= 16),
        // (vant#603) The sources this route accepts (IPv4, IPv4 CIDR, or an
        // exact IPv6 literal). Absent/empty = the pre-603 posture (any peer).
        // A malformed entry refuses HERE, at load, never on a live request.
        allowSources: _parseAllowSources(allowSources),
        // (vant#603) Secrets retired by rotate(), each valid until its window
        // closes. Never serialized (see /info) and pruned on every check.
        previousSecrets: [],
        // (wave v15) Optional non-secret live metadata callback for /info/<name>
        // (the relay uses it to publish its serving process's liveness
        // counters so a fresh CLI can report them). Never add secrets here.
        liveInfo: (typeof liveInfo === 'function') ? liveInfo : null,
        enabled: true,
        createdAt: new Date().toISOString()
    };

    // (pass 42 live-fire) A route without a secret can never authenticate:
    // HMAC with an undefined key throws in Encrypt.hmacSign, and the old
    // fail-open verifySignature was its only "protection". Refuse to serve
    // unauthenticated routes instead of inviting forgeries.
    if (!webhook.secret) {
        throw new errors.VantError('Webhook route refuses to bind without a secret (pass VANT_WEBHOOK_SECRET or secret:)',
            { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    // A declared freshness header that is not a usable header name would
    // silently degrade the route to dedupe-only, which is the posture the
    // declaration exists to escape. Refuse the config instead.
    if (timestampHeader !== null && timestampHeader !== undefined && webhook.timestampHeader === null) {
        throw new errors.VantError('Webhook route timestampHeader must be a non-empty header name',
            { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }

    webhooks.set(name, webhook);

    // EVENT: webhook registered (integration connected)
    _emit('webhook:registered', {
        name,
        source,
        timestamp: Date.now()
    });

    logger.info(`[Webhook] Registered: ${name} (${source})`);

    return {
        id: name,
        // (2026-12-04) The intake routes on the hook NAME: startServer() takes
        // `url.pathname.slice(1)` and looks up webhooks.get(path), and the map is
        // keyed by name. Handing back the source here minted a URL that 404s
        // whenever name !== source.
        webhook_url: `${WEBHOOK_URL}/${name}`,
        source,
        replyCapable: webhook.replyCapable,
        enabled: true
    };
}

/**
 * Verify webhook signature.
 * (pass 42 live-fire) FAIL-CLOSED: a missing signature or a missing secret
 * REFUSES. The old `if (!signature || !secret) return true` meant ANY route
 * with a configured secret still accepted an unsigned request — an attacker
 * who can reach the port forges envelopes wholesale (probe-verified: unsigned
 * crew envelopes dispatched with 200). Secretless routes are refused at
 * register() so this belt keeps them from ever binding.
 */
function verifySignature(payload, signature, secret) {
    if (!secret || !signature) return false;
    return Encrypt.hmacVerify(payload, secret, signature);
}

// ==================== ROTATION (vant#603) ====================

/** How long a retired secret keeps authenticating. 24h by default: long
 *  enough to hand the new secret to every sender, short enough that a leaked
 *  one stops working. Override per call with `rotate(name, { windowMs })`. */
const ROTATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Drop retired secrets whose window has closed. */
function _prunePrevious(webhook, now) {
    if (!Array.isArray(webhook.previousSecrets)) webhook.previousSecrets = [];
    webhook.previousSecrets = webhook.previousSecrets.filter(
        (p) => p && typeof p.secret === 'string' && p.secret && Number(p.validUntil) > now
    );
    return webhook.previousSecrets;
}

/** Every secret that may authenticate this route RIGHT NOW: the current one,
 *  plus each retired one whose window is still open. */
function _routeKeys(webhook, trustedNow) {
    if (!webhook) return [];
    const keys = [];
    if (typeof webhook.secret === 'string' && webhook.secret) keys.push(webhook.secret);
    let now = trustedNow;
    if (!Number.isFinite(now)) {
        const trust = _webhookClockTrust('a webhook rotation-window check');
        if (!trust.trusted) return keys;
        now = trust.now;
    }
    for (const p of _prunePrevious(webhook, now)) {
        if (keys.indexOf(p.secret) === -1) keys.push(p.secret);
    }
    return keys;
}

/** Header (and seal) credential against a SET of live keys. First match wins;
 *  `hmacVerify` is constant-time per key and a non-string signature answers
 *  false, so a hostile header cannot throw. */
function _verifyAgainst(payload, signature, keys) {
    for (const key of keys) {
        if (verifySignature(payload, signature, key)) return true;
    }
    return false;
}

/**
 * Mint a new secret for a registered route and keep the old one valid for an
 * overlap window (vant#603). The caller must hand `secret` to every sender
 * before the window closes; `/info/<name>` never exposes it.
 * @param {string} name the route name
 * @param {{windowMs?: number}} [opts]
 * @returns {{name:string, secret:string, rotatedAt:number, previousValidUntil:number}}
 */
function rotate(name, opts = {}) {
    _checkWrite('rotate a webhook route secret');
    const webhook = webhooks.get(name);
    if (!webhook) {
        throw new errors.VantError('webhook route ' + JSON.stringify(String(name).slice(0, 80)) + ' is not registered',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }
    const windowMs = opts.windowMs === undefined ? ROTATION_WINDOW_MS : opts.windowMs;
    if (!Number.isFinite(windowMs) || windowMs < 0) {
        throw new errors.VantError('rotate windowMs must be a finite number of milliseconds >= 0',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }
    const clockTrust = _webhookClockTrust('a webhook rotation-window check');
    if (!clockTrust.trusted) {
        _webhookClockRefusals++;
        throw new errors.VantError(clockTrust.message, {
            code: clockTrust.code || 'E_CLOCK_UNTRUSTED',
            retryable: false,
            details: clockTrust.details
        });
    }
    const now = clockTrust.now;
    _prunePrevious(webhook, now);
    const oldSecret = webhook.secret;
    const fresh = crypto.randomBytes(32).toString('hex');
    // A mounted sealKeys copy of the retiring route secret must not outlive
    // the rotation window: `_routeKeys` already carries the old secret through
    // previousSecrets for the overlap, so scrub it from sealKeys here. Other
    // mounted keys (the paired rider's channel key) stay untouched.
    if (Array.isArray(webhook.sealKeys) && webhook.sealKeys.length) {
        webhook.sealKeys = webhook.sealKeys.filter((k) => k !== oldSecret);
    }
    webhook.previousSecrets.push({ secret: oldSecret, validUntil: now + windowMs });
    webhook.secret = fresh;
    webhook.rotatedAt = now;
    // Emitted and logged WITHOUT the secret: a rotation is auditable, the key
    // is not.
    _emit('webhook:rotated', { name: webhook.name, source: webhook.source, validUntil: now + windowMs });
    logger.info(`[Webhook] Rotated: ${webhook.name} (old secret valid ${windowMs}ms more)`);
    return { name: webhook.name, secret: fresh, rotatedAt: now, previousValidUntil: now + windowMs };
}

// ==================== SOURCE ALLOWLIST (vant#603) ====================

/** Map a peer address to a comparable form: `::ffff:127.0.0.1` is IPv4. */
function _normPeer(addr) {
    if (typeof addr !== 'string' || !addr) return null;
    let a = addr.trim();
    if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7);
    return a || null;
}

function _intToIpv4(n) {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function _ipv4ToInt(addr) {
    if (typeof addr !== 'string') return null;
    const parts = addr.split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const v = Number(p);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n >>> 0;
}

/** One allowlist entry -> a rule, or a typed refusal at LOAD. An IPv6 literal
 *  matches exactly; an IPv6 CIDR is refused by name rather than half-supported. */
function _parseSourceRule(entry) {
    const refuse = (why) => {
        throw new errors.VantError('webhook allowSources entry ' + JSON.stringify(String(entry).slice(0, 80)) + ' ' + why,
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    };
    if (typeof entry !== 'string' || !entry.trim()) refuse('must be a non-empty string (IPv4, IPv4 CIDR, or an IPv6 literal)');
    const raw = entry.trim();
    const slash = raw.indexOf('/');
    if (slash !== -1) {
        const base = _ipv4ToInt(raw.slice(0, slash));
        const bitsRaw = raw.slice(slash + 1);
        const bits = Number(bitsRaw);
        if (base === null || !/^\d{1,2}$/.test(bitsRaw) || bits > 32) {
            refuse('is not an IPv4 CIDR block (a.b.c.d/n, n 0-32); IPv6 CIDR is not supported - list the exact address instead');
        }
        return { kind: 'v4', base, bits };
    }
    const v4 = _ipv4ToInt(raw);
    if (v4 !== null) return { kind: 'v4', base: v4, bits: 32 };
    if (/^[0-9a-f:]+$/i.test(raw) && raw.indexOf(':') !== -1) return { kind: 'v6', literal: raw.toLowerCase() };
    refuse('is not an IPv4 address, an IPv4 CIDR block, or an IPv6 literal');
    return null;    // unreachable: refuse throws
}

function _parseAllowSources(list) {
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list)) {
        throw new errors.VantError('webhook allowSources must be an array of source addresses or CIDR blocks',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }
    // An EMPTY list would refuse every sender while reading like "no limit".
    // Omit the key for the open posture; an empty list is a mistake, refused.
    if (!list.length) {
        throw new errors.VantError('webhook allowSources is empty - omit it for an open route, or list the sources it accepts',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }
    return list.map(_parseSourceRule);
}

/** May this peer send to this route? No allowlist = yes (the old posture).
 *  A peer address that cannot be read is REFUSED: an allowlist that cannot
 *  see who is calling must not answer "anyone". */
function _sourceAllowed(webhook, remoteAddress) {
    const rules = webhook && webhook.allowSources;
    if (!Array.isArray(rules) || !rules.length) return true;
    const addr = _normPeer(remoteAddress);
    if (!addr) return false;
    const ip = _ipv4ToInt(addr);
    for (const r of rules) {
        if (r.kind === 'v6') {
            if (addr.toLowerCase() === r.literal) return true;
            continue;
        }
        if (ip === null) continue;
        const mask = r.bits === 0 ? 0 : (0xFFFFFFFF << (32 - r.bits)) >>> 0;
        if (((ip & mask) >>> 0) === ((r.base & mask) >>> 0)) return true;
    }
    return false;
}

/**
 * Parse event with JMESPath filter
 */
async function parseEvent(webhook, payload) {
    // Simple JMESPath-like extraction
    const key = webhook.eventKeyExpr;
    const eventType = key.includes('.')
        ? key.split('.').reduce((obj, k) => obj?.[k], payload)
        : payload[key];

    return eventType;
}

/**
 * Add event filter
 */
function addFilter(webhookName, eventPattern, filterExpr) {
    _checkWrite('add a webhook route filter');
    const key = `${webhookName}:${eventPattern}`;
    // (vant#618) Validate at LOAD, not on the first event: an oversized filter or
    // an oversized glob inside it refuses here, typed. `matchFilter` still fails
    // closed for anything that reaches it.
    regexSafety.validateFilterExpression(filterExpr);
    filters.set(key, filterExpr);
    logger.info(`[Webhook] Filter: ${key} = ${filterExpr}`);
}

/**
 * Resolve a dotted JMESPath-ish path against the payload. Null-safe.
 */
function _filterLookup(path, payload) {
    return path.split('.').reduce((obj, k) => (obj == null ? undefined : obj[k]), payload);
}

/**
 * Compile a glob pattern ('myorg/*') to an anchored regex, escaping every
 * regex metacharacter except `*`.
 */
function _filterGlobToRegex(pattern) {
    // (vant#618) The old inline build escaped metacharacters and mapped `*` to
    // `.*`, which is linear for one star and quadratic for a run of them, with no
    // length bound. `globToRegExp` collapses star runs and caps the source; the
    // caller's try/catch keeps a refusal fail-closed.
    return regexSafety.globToRegExp(pattern);
}

/**
 * Match event against filter.
 * (round-4b, R4-8) This evaluator FAILED OPEN. The glob branch destructured
 * the regex match array instead of the capture groups, so `path`/`pattern`
 * held the whole match string and `new RegExp('^glob(...)$')` matched
 * everything; `icontains` returned true for non-matching payloads; and any
 * expression the parser did not recognize returned `true`. A filter is the
 * one thing meant to NARROW which events reach a handler, so a wrong `true`
 * dispatches events the operator meant to exclude. Every branch now returns a
 * real boolean and an unparseable expression REFUSES (fail-closed).
 */
function matchFilter(filterExpr, payload) {
    if (!filterExpr) return true;
    if (typeof filterExpr !== 'string') return false;

    try {
        // equality: <path> == <literal>   (literal: 'x', "x", `x`, or bare)
        const eq = filterExpr.match(/^\s*([\w.]+)\s*==\s*(.+?)\s*$/);
        if (eq) {
            let value = eq[2].replace(/^`|`$/g, '');
            if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
                value = value.slice(1, -1);
            }
            const actual = _filterLookup(eq[1], payload);
            return actual != null && String(actual) === String(value);
        }

        const glob = filterExpr.match(/glob\(\s*([\w.]+)\s*,\s*(['"])(.*?)\2\s*\)/);
        if (glob) {
            const actual = _filterLookup(glob[1], payload);
            if (typeof actual !== 'string') return false;
            return _filterGlobToRegex(glob[3]).test(actual);
        }

        const icontains = filterExpr.match(/icontains\(\s*([\w.]+)\s*,\s*(['"])(.*?)\2\s*\)/);
        if (icontains) {
            const actual = _filterLookup(icontains[1], payload);
            if (typeof actual !== 'string') return false;
            return actual.toLowerCase().includes(icontains[3].toLowerCase());
        }

        const contains = filterExpr.match(/contains\(\s*([\w.]+)\s*,\s*(['"])(.*?)\2\s*\)/);
        if (contains) {
            const actual = _filterLookup(contains[1], payload);
            if (Array.isArray(actual)) return actual.map(String).includes(contains[3]);
            if (typeof actual === 'string') return actual.includes(contains[3]);
            return false;
        }

        // An expression we cannot evaluate must NOT authorize the event.
        logger.warn(`[Webhook] Unrecognized filter (fail-closed): ${filterExpr}`);
        return false;
    } catch (e) {
        logger.warn(`[Webhook] Filter error (fail-closed): ${e.message}`);
        return false;
    }
}

/**
 * Start webhook server.
 * (pass 42 live-fire) Binds LOOPBACK by default — the old listen(port) with
 * no host advertised HMAC-authenticated (and historically fail-open)
 * envelope endpoints to the whole LAN. VANT_WEBHOOK_BIND is the explicit
 * opt-out for real multi-host crew deployments.
 */
function startServer(portOrOptions = WEBHOOK_PORT) {
    _checkNetwork();
    const optionShape = !!(portOrOptions && typeof portOrOptions === 'object');
    const port = optionShape
        ? (portOrOptions.port !== undefined ? portOrOptions.port : WEBHOOK_PORT)
        : portOrOptions;
    const bind = (optionShape && portOrOptions.host) ? portOrOptions.host : _configWH.webhookBind();
    const server = http.createServer(async (req, res) => {
        // The base is a CONSTANT: only req.url's pathname is read, and deriving
        // the base from the `port` argument made a caller's bad argument (e.g.
        // startServer({ port: 0 })) throw here - BEFORE the try block - so every
        // request became an uncaught exception instead of a served refusal.
        const url = new URL(req.url, 'http://localhost');
        const path = url.pathname.slice(1); // remove leading /

        // CORS
        // (round-4b, R4-7) Was a blanket `Access-Control-Allow-Origin: *`,
        // which let ANY web page read every response of this
        // HMAC-authenticated endpoint cross-origin (the secret-disclosure
        // above turned that into full envelope forgery). The webhook intake
        // is a server-to-server surface and needs no browser CORS; allow only
        // an explicit opt-in origin list (config webhook.corsOrigins), and
        // echo a matched origin instead of `*`.
        const _reqOrigin = req.headers.origin;
        const _corsAllow = _configWH.webhookCorsOrigins();
        if (_reqOrigin && Array.isArray(_corsAllow) && _corsAllow.includes(_reqOrigin)) {
            res.setHeader('Access-Control-Allow-Origin', _reqOrigin);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Signature-256');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        try {
            // Health check
            if (path === 'health') {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, HEAD' });
                    res.end(JSON.stringify({ error: 'Method not allowed' }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok', webhooks: webhooks.size }));
                return;
            }

            // Get webhook info
            // (round-4b, R4-7) This route is UNAUTHENTICATED and used to
            // return the whole route object — including `secret` and
            // `sealKeys`, the HMAC key that authenticates every inbound
            // envelope on the route. Combined with the `Access-Control-
            // Allow-Origin: *` below, any web page the operator visits could
            // read a loopback route's signing secret cross-origin and then
            // forge envelopes. The route now returns NON-SECRET metadata
            // only; the secret is never serialized.
            // Exactly `info` or `info/<name>`: a bare prefix test swallowed
            // every route whose NAME starts with "info" (a crew node named
            // `informer` 404'd on every signed POST).
            if (path === 'info' || path.startsWith('info/')) {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, HEAD' });
                    res.end(JSON.stringify({ error: 'Method not allowed' }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                const source = path.split('/')[1];
                const webhook = webhooks.get(source);
                if (!webhook) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Not found' }));
                    return;
                }
                const liveInfo = (typeof webhook.liveInfo === 'function') ? webhook.liveInfo() : null;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
                    id: webhook.name,
                    name: webhook.name,
                    source: webhook.source,
                    eventKeyExpr: webhook.eventKeyExpr,
                    signatureHeader: webhook.signatureHeader,
                    // Freshness posture is metadata an operator needs to judge
                    // replay exposure: a header-enforced route refuses stale
                    // stamps; a dedupe-only route leans on the ledger retention.
                    timestampHeader: webhook.timestampHeader,
                    freshness: webhook.timestampHeader
                        ? 'header:' + webhook.timestampHeader
                        : 'payload-ts-or-tsless-list',
                    replyCapable: webhook.replyCapable,
                    sealMode: webhook.sealMode,
                    // (vant#603) Metadata only: what the route accepts and
                    // whether a rotation is in flight. No secret, ever.
                    allowSources: Array.isArray(webhook.allowSources)
                        ? webhook.allowSources.map((r) => (r.kind === 'v6' ? r.literal : _intToIpv4(r.base) + '/' + r.bits))
                        : null,
                    rotatedAt: webhook.rotatedAt || null,
                    previousValidUntil: (Array.isArray(webhook.previousSecrets) && webhook.previousSecrets.length)
                        ? Math.max(...webhook.previousSecrets.map((p) => Number(p.validUntil) || 0))
                        : null,
                    enabled: webhook.enabled,
                    createdAt: webhook.createdAt,
                    ...(liveInfo && typeof liveInfo === 'object' ? { liveness: liveInfo } : {})
                }));
                return;
            }

            // Webhook event
            if (req.method === 'POST') {
                // (round-38) RESOLVE THE ROUTE FIRST. The body is unauthenticated
                // bytes; reading and parsing it before knowing a route exists
                // answered 400 for a malformed body on an unknown path and 404
                // for a well-formed one — a free route-existence probe for a
                // stranger, plus parse work on a path nobody registered. An
                // unknown route now answers the SAME 401 a badly-signed KNOWN
                // route does, before a byte is parsed.
                const webhook = webhooks.get(path);
                if (!webhook) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Invalid signature' }));
                    // Responding early is the point; reading is not. Drain what
                    // the client is still sending without buffering it.
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                // (vant#603) SOURCE FIRST: the check costs one comparison and
                // runs before a byte of the body is read or parsed. 403 with
                // NO body - the operator's own verdict to a network they
                // already declared untrusted. It is sent for a REGISTERED
                // route only, so it never becomes a route-existence oracle
                // for the open routes around it.
                if (!_sourceAllowed(webhook, req.socket && req.socket.remoteAddress)) {
                    res.writeHead(403);
                    res.end();
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                // A moved wall clock must refuse the freshness/rotation lane
                // before any credential or replay decision answers from it.
                const requestClock = _webhookClockTrust('a webhook request freshness check');
                if (!requestClock.trusted) {
                    const refusal = _webhookClockRefusal('a webhook request freshness check', requestClock);
                    res.writeHead(refusal.code, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: refusal.error, code: refusal.clockCode }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                const requestNow = requestClock.now;
                const chunks = [];
                // (r/2 relay) The doors share the 1MB body cap posture
                // (lib/mcp.js EW1, lib/server.js 413) - the webhook intake
                // previously read chunks unbounded. Same cap, same posture.
                const WEBHOOK_BODY_LIMIT = 1024 * 1024;
                const declaredLength = Number(req.headers['content-length']);
                if (Number.isFinite(declaredLength) && declaredLength > WEBHOOK_BODY_LIMIT) {
                    res.writeHead(413, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Body too large (1 MiB cap)' }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }
                let bodySize = 0;
                for await (const chunk of req) {
                    bodySize += chunk.length;
                    if (bodySize > WEBHOOK_BODY_LIMIT) { chunks.length = 0; break; }
                    chunks.push(chunk);
                }
                if (bodySize > WEBHOOK_BODY_LIMIT) {
                    res.writeHead(413, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Body too large (1 MiB cap)' }));
                    return;
                }
                const payload = Buffer.concat(chunks).toString();
                // (the bare-ride hoist re-binds this binding) let, not const:
                // the SEALED hop-LAST-MILE hoists the blind-forwarded
                // { ct, seal } body into its ride envelope in place so ONE
                // credential lane guards both shapes.
                // (delivery-truth) An empty, unparseable or NON-OBJECT body used
                // to land in the 500 branch with the parser's own message quoted
                // back (a client mistake answered as a server fault), and a JSON
                // array or null then blew up in parseEvent. Both are a 400 now,
                // and the object requirement is checked before anything reads a
                // field off the body.
                // (round-38) CREDENTIAL FIRST, INTERPRETATION SECOND. The
                // header signature is an HMAC over the RAW bytes, so it can be
                // judged before the body is understood. Judging the parse
                // first answered 400 "Malformed JSON body" to an UNSIGNED
                // caller on a known route and 401 on an unknown one — the same
                // existence oracle through another door, and a body-shape
                // verdict handed to someone who never proved they may send it.
                // Now an unsigned request is 401 whatever its bytes are, and a
                // 400 is reachable only by a caller holding the route secret.
                const signature = req.headers[String(webhook.signatureHeader || 'X-Signature-256').toLowerCase()];
                // (vant#603) Every LIVE key, not only the current one: a
                // rotated route keeps its retired secret until its window
                // closes, then refuses it with no further action.
                const headerOk = _verifyAgainst(payload, signature, _routeKeys(webhook, requestNow));
                let body = null;
                let bodyError = null;
                try {
                    body = JSON.parse(payload);
                } catch (e) {
                    bodyError = 'Malformed JSON body';
                }
                if (!bodyError && (!body || typeof body !== 'object' || Array.isArray(body))) {
                    bodyError = 'Body must be a JSON object';
                }

                // (r/2 SEALED lane) On a sealMode route, a COMPLETE seal
                // inside the payload ({ sig, ts } over the ct bytes) is the
                // credential: a valid seal skips the header law entirely (the
                // browser rider signs the ct, not the wire). A PRESENT seal
                // that fails verify is refused like a missigned header; no
                // seal at all falls through to the header lane unchanged
                // (the pod's own node-crew sends). Seal freshness + replay
                // reuse the SAME window/cap as pass 42 - the seal's sig is
                // its own dedupe key on a ':seal' namespace so a header-
                // signed send and a seal-signed send never collide.
                //
                // (r/2 SEALED hop-LAST-MILE, pass 275) A blind middlebox
                // relay cannot speak a gate key it never held, so the
                // sealed hop arrives at the receiving pod as a BARE-RIDE
                // body { ct, seal } with no event envelope. ONE seal law
                // guards both shapes: hoist the bare-ride body into the
                // ride envelope BEFORE the credential lanes — the verify
                // lane below then checks the SAME sig (over the SAME ct
                // bytes) against the SAME verify set, freshness window and
                // dedupe pool. A malformed seal (missing sig/ts types) does
                // NOT hoist: the body then falls to the header lane and
                // refuses 401 like any unsigned body (pass 42 untouched).
                let authenticated = false;
                if (webhook.sealMode && body && typeof body === 'object'
                    && !body.event && body.payload === undefined
                    && typeof body.ct === 'string'
                    && body.seal && typeof body.seal === 'object'
                    && typeof body.seal.sig === 'string'
                    && typeof body.seal.ts === 'number') {
                    body = {
                        event: 'relay.ride',
                        from: 'sealed-last-mile',
                        ts: body.seal.ts,
                        nonce: body.seal.sig.slice(0, 16),
                        payload: body,
                        v: { major: 2 }
                    };
                }
                if (webhook.sealMode && body && typeof body === 'object'
                    && body.payload && typeof body.payload === 'object'
                    && typeof body.payload.ct === 'string'
                    && body.payload.seal && typeof body.payload.seal === 'object'
                    && typeof body.payload.seal.sig === 'string'
                    && typeof body.payload.seal.ts === 'number') {
                    const seal = body.payload.seal;
                    // the VERIFY SET: any mounted key honors the seal (the
                    // paired rider's channel-key seals verify without the
                    // browser ever seeing the gate key). Constant-time per
                    // key via hmacVerify, first match wins, none = refused.
                    // (vant#603) The mounted keys UNION the live rotating
                    // keys: a mount cannot pin a secret past its rotation
                    // window, and a rotation cannot unmount a paired rider.
                    const keys = [];
                    for (const key of [...(webhook.sealKeys || []), ..._routeKeys(webhook, requestNow)]) {
                        if (typeof key === 'string' && key && keys.indexOf(key) === -1) keys.push(key);
                    }
                    const sealKeyed = _verifyAgainst(body.payload.ct, seal.sig, keys);
                    if (!sealKeyed) {
                        // (round-38) ONE unauthenticated refusal for the whole
                        // intake: a seal-shaped body addressed to a route that
                        // does not exist must not be distinguishable from this
                        // one by its message.
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Invalid signature' }));
                        return;
                    }
                    const sealClock = _webhookClockTrust('a webhook seal freshness check');
                    if (!sealClock.trusted) {
                        const refusal = _webhookClockRefusal('a webhook seal freshness check', sealClock);
                        res.writeHead(refusal.code, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: refusal.error, code: refusal.clockCode }));
                        return;
                    }
                    const sealAge = Math.abs(sealClock.now - seal.ts);
                    if (sealAge > REPLAY_WINDOW_MS) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Stale seal: ts outside replay window' }));
                        return;
                    }
                    // The seal's OWN ts is the freshness stamp for this lane
                    // (the body has none): the age check above bounds it and
                    // the watermark refuses a captured seal after eviction.
                    const sealReplay = _replayCheck(webhook.name + ':seal', body, 'seal:' + seal.sig, { stampMs: seal.ts });
                    if (!sealReplay.ok) {
                        res.writeHead(sealReplay.code, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(sealReplay.clockCode
                            ? { error: sealReplay.error, code: sealReplay.clockCode }
                            : { error: sealReplay.error }));
                        return;
                    }
                    authenticated = true;
                }

                if (!authenticated && !headerOk) {
                    // fail-closed: unsigned requests are refused whenever a
                    // secret is configured — which is always, since register()
                    // refuses secretless routes. (round-38: the verdict was
                    // computed from the raw bytes before the parse, above.)
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Invalid signature' }));
                    return;
                }
                // (round-38) Only a CREDENTIALED caller reaches a body-shape
                // verdict — see the ordering note above.
                if (bodyError) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: bodyError }));
                    return;
                }

                if (!authenticated) {
                    // (pass 42 live-fire) Replay + freshness gate on the signed
                    // bytes. Identical signed envelope = 409; stale ts = 401.
                    // NOTE: `payload` is the raw body STRING here; `body` is the
                    // parsed envelope — freshness reads ts off the object, or
                    // off the route's declared timestampHeader when the body
                    // carries none.
                    const replay = _replayCheck(webhook.name, body, String(signature || ''), {
                        timestampHeaderName: webhook.timestampHeader,
                        timestampHeaderValue: webhook.timestampHeader
                            ? req.headers[webhook.timestampHeader.toLowerCase()]
                            : undefined
                    });
                    if (!replay.ok) {
                        res.writeHead(replay.code, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(replay.clockCode
                            ? { error: replay.error, code: replay.clockCode }
                            : { error: replay.error }));
                        return;
                    }
                }

                // Parse event type
                const eventType = await parseEvent(webhook, body);
                // (delivery-truth) A body without the route's event key used to
                // be emitted on the `webhook:undefined` channel and acked as
                // received: the route declared what it was listening for, so an
                // envelope that does not carry it is refused by name.
                if (eventType === undefined || eventType === null || eventType === '') {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Envelope has no event at ' + webhook.eventKeyExpr }));
                    return;
                }
                logger.info(`[Webhook] Event: ${eventType}`);

                // Get filter
                const filterKey = `${webhook.name}:${eventType}`;
                const filterExpr = filters.get(filterKey);

                // Match filter
                if (filterExpr && !matchFilter(filterExpr, body)) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ filtered: true }));
                    return;
                }

                // Log to brain
                try {
                    const audit = {
                        type: 'webhook',
                        source: webhook.source,
                        event: eventType,
                        timestamp: new Date().toISOString()
                    };
                    // SECURITY: Use brain.write (includes VAF → QoS → Escrow by default)
                    await brain.write('audit', 'logger.md', JSON.stringify(audit, null, 2));
                } catch (e) {
                    logger.warn(`[Webhook] Brain log error: ${e.message}`);
                }

                // (r/2 relay, pass 236) The AWAITED dispatch hook: a
                // replyCapable route's answer is produced HERE, before the
                // ack is written - the hook's reply rides the SAME POST
                // back. Errors become a typed refusal reply, never a 500:
                // the envelope WAS received (HMAC verified) - the answer
                // shapes downstream, honestly.
                let hookReply;
                if (webhook.replyCapable && webhook.dispatch) {
                    try {
                        hookReply = await webhook.dispatch(body, { webhook: webhook.name, event: eventType });
                    } catch (hookErr) {
                        hookReply = { ok: false, code: 'E_DISPATCH', error: hookErr.message };
                    }
                }

                // (pass 33) EMIT the event into the event system. The header
                // always claimed "HTTP triggers emit globally" but only
                // registration emitted — the actual event never did, so
                // nothing (consensus, islands, cron, crew nodes) could react
                // to an HTTP trigger. Channel: 'webhook:<event>' with source
                // + payload + parse metadata.
                // (pass 65 live-fire fix) The ack previously reported the
                // EVENT-SYSTEM subscriber count as `handlers` — a receiver
                // that DROPPED the envelope in its own gate (crew-bus's
                // version/scope gates) still acked received:true handlers:N,
                // so a sender could not tell delivery from silent refusal.
                // The emit now carries a `dispatched` collector: handlers
                // that actually dispatch mark it, and the ack reports the
                // truth. received stays true (HTTP + HMAC verified);
                // dispatched is the honest per-route answer.
                const dispatchState = { dispatched: 0 };
                // (delivery-truth) The emit contract counts INVOCATIONS. A
                // subscriber that threw was swallowed and still counted, so
                // `handlers: 2` looked identical whether two consumers got the
                // envelope or both threw it away. The collector the emitter
                // fills in makes the difference reportable here.
                const emitState = { failed: 0, tapFailed: 0 };
                let handlerCount = 0;
                try {
                    handlerCount = _emit('webhook:' + eventType, {
                        source: webhook.source,
                        webhook: webhook.name,
                        event: eventType,
                        body,
                        timestamp: Date.now(),
                        _dispatchState: dispatchState,
                        _emitState: emitState
                    });
                } catch (e) {
                    logger.warn(`[Webhook] Event emit error: ${e.message}`);
                }

                // -1 is the recursion guard refusing the emit: the event was
                // DROPPED, which used to be indistinguishable from "nobody is
                // subscribed" in the ack.
                const blocked = handlerCount === -1;
                const handlers = blocked ? 0 : handlerCount;
                // (2026-12-04) A route handler that catches its own subscriber's
                // throw (crew-bus's dispatcher) used to leave the ack claiming a
                // clean delivery. It records the failure in the dispatch
                // collector; fold it into the same count the wire reports.
                const handlersFailed = blocked ? 0 : emitState.failed + (dispatchState.failed || 0);
                const ackPayload = {
                    received: true,
                    event: eventType,
                    source: webhook.source,
                    handlers,
                    handlersFailed,
                    // honest delivery: at least one subscriber ran to completion
                    delivered: !blocked && handlers - handlersFailed > 0,
                    dispatched: dispatchState.dispatched
                };
                if (blocked) ackPayload.blocked = true;
                if (emitState.tapFailed > 0) ackPayload.tapFailed = emitState.tapFailed;
                // (r/2 relay) reply-capable routes: the AWAITED dispatch
                // hook's answer rides back in the SAME POST's ack. Absent
                // reply = the old crew shape.
                if (webhook.replyCapable && hookReply !== undefined) {
                    ackPayload.reply = hookReply;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(ackPayload));
                return;
            }

            if (webhooks.has(path)) {
                res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
                res.end(JSON.stringify({ error: 'Method not allowed' }));
                try { req.resume(); } catch (e) { /* already closed */ }
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));

        } catch (e) {
            // The log keeps the detail; the caller gets a fixed message. This
            // handler answers an UNAUTHENTICATED surface, so echoing an internal
            // error string hands a stranger the internals of a failed request.
            logger.error(`[Webhook] Server error: ${e.message}`);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal webhook error' }));
        }
    });

    server.listen(port, bind, () => {
        const addr = server.address();
        const shownHost = addr && typeof addr === 'object' ? addr.address : bind;
        const shownPort = addr && typeof addr === 'object' ? addr.port : port;
        logger.info(`[Webhook] Server listening on ${shownHost}:${shownPort}`);
    });

    // (delivery-truth) Closing the intake is the other moment a dedupe table
    // used to die unwritten: whatever was accepted since the last throttled
    // write has to reach the ledger before the listener goes away.
    server.on('close', () => {
        try { _replayFlush(true); } catch (e) { /* best-effort, as everywhere */ }
    });

    return server;
}

/**
 * Send outbound webhook
 * @param {string} url - Target URL
 * @param {object} payload - Event payload
 */
/**
 * Grade an outbound answer. (round 65) Both senders graded `!!data` and one
 * hardcoded `status: 200`, so a resolved non-2xx answer (`{ok:false,status:503}`
 * from a transport or an allowStatus caller, a Response object) read as a
 * delivered webhook. A resolved fetch is not a delivery: the answer carries
 * the remote's own status.
 */
function _gradeAnswer(data) {
    if (!data) return { delivered: false, status: null };
    let status = null;
    if (typeof data === 'object') {
        if (Number.isFinite(data.status)) status = data.status;
        else if (data.ok === false) status = 0;
    }
    const delivered = data !== false && data.ok !== false && (status === null || (status >= 200 && status < 300));
    return { delivered, status };
}

async function send(url, payload) {
    _checkNetwork();
    logger.info(`[Webhook] Sending to ${url}`);

    try {
        // Outbound delivery is the `webhooks` bulkhead surface: four slots,
        // a bounded queue, and a typed shed (docs/operations/bulkheads.md).
        const data = await bulkheads.run('webhooks', () => network.fetch(url, {
            method: 'POST',
            body: JSON.stringify(payload),
            circuit: true
        }));

        const grade = _gradeAnswer(data);
        if (!grade.delivered) {
            logger.warn(`[Webhook] Refused by remote: status ${grade.status === null ? 'unknown' : grade.status}`);
            return false;
        }
        return true;
    } catch (e) {
        // A shed is a refusal the producer can see and retry; reporting it as
        // a delivery failure would erase the one signal the cap exists to send.
        if (e && e.code === bulkheads.SHED_CODE) throw e;
        logger.error(`[Webhook] Send error: ${e.message}`);
        return false;
    }
}

module.exports = {
    register,
    rotate,
    verifySignature,
    addFilter,
    matchFilter,
    startServer,
    _replayCheck,
    send
};
// ========================================
// Generic Webhook Sender (Batch 5)
// ========================================

/**
 * Generic webhook sender
 * @param {string} url - Target URL
 * @param {string} method - HTTP method
 * @param {object} headers - Custom headers
 * @param {object} body - Request body
 */
async function sendWebhook(url, method = 'POST', headers = {}, body = {}) {
    // Run through unified pipeline
    return pipeline.run(
        { name: 'webhooks:send', url, method, operation: 'send' },
        async () => {
            _checkNetwork();
            logger.info(`[Webhook] ${method} ${url}`);

            try {
                const data = await bulkheads.run('webhooks', () => network.fetch(url, {
                    method,
                    body: JSON.stringify(body),
                    headers: { 'Content-Type': 'application/json', ...headers },
                    circuit: true
                }));

                const grade = _gradeAnswer(data);
                if (grade.delivered) {
                    logger.info(`[Webhook] Success`);
                    return { ok: true, status: grade.status === null ? 200 : grade.status };
                }
                logger.warn(`[Webhook] Refused by remote: status ${grade.status === null ? 'unknown' : grade.status}`);
                return {
                    ok: false,
                    status: grade.status === null ? 0 : grade.status,
                    error: 'remote refused the delivery'
                };
            } catch (e) {
                logger.error(`[Webhook] Error: ${e.message}`);
                // (vant#664) a refused header keeps its typed code: a caller
                // must be able to tell a malformed request from a dead network.
                return { ok: false, code: (e && e.code) || null, error: e.message };
            }
        },
        { mode: pipeline.REMOTE }
    );
}

// Extend exports
module.exports = {
    ...module.exports,
    register,
    rotate,
    verifySignature,
    addFilter,
    matchFilter,
    startServer,
    _replayCheck,
    _resetWebhookClockGuard,
    clockRefusals,
    send,
    sendWebhook
};
