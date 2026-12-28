/**
 * Vant Event Wiring (pass 179, prd-canonicalization Wave A3)
 *
 * BEFORE this module: 266 distinct event names were emitted on the shared
 * bus, 8 were heard anywhere, and the security/integrity events that
 * DESERVE reaction (denials, storage errors, failed syncs) lifted off
 * into the void. This module attaches the high-value listeners:
 *
 *   denied/error class  → audit (warn/error entries with payload context)
 *   sync:push/pull:failed → health (last-failure surfaced in runChecks)
 *   stego:*, secret:*   → audit info entries (names/paths only — no values)
 *
 * Idempotent (wire() keeps a registry so repeat calls don't stack
 * duplicate handlers) and lazy (require() inside handlers — the wiring
 * must not create a load-cycle with audit/health). Called from boot;
 * tests/event-observability.test.js pins every wire.
 *
 * (vant#606) THE WRITER GOES THROUGH THE SCHEMA. This module used to write
 * `audit.log('event-wiring:' + name, { event: name, ...payload })`: a durable row
 * with no severity, no outcome, no code, no actor and a detail of whatever shape
 * the emitter passed. A collector cannot alert on that, so every emitter in
 * `tests/security-event.test.js` was a GAP. Every durable write now builds a
 * `vant.security-event/1` row through `security-event.fromBusEvent()` and writes
 * `audit.log(security-event.auditName(row), security-event.auditData(row))`, so
 * the row a listener writes and the row a projection reads are the same shape.
 *
 * Three rules at this boundary, and each one is pinned:
 *
 *   ADDITIVE       the payload keys the schema does not own keep their
 *                  top-level place next to the row's fields, so a reader of
 *                  `data.path` or `data.error` still finds it.
 *   FLATTENED      a payload value that is not a scalar becomes a bounded
 *                  string here (an Error's message, else JSON, capped at 200
 *                  chars). The schema still refuses a nested `detail`; this is
 *                  the emitter boundary deciding what to hand it.
 *   REFUSED        a payload the schema still cannot take writes the REFUSAL
 *                  row (`SECURITY_EVENT_PAYLOAD_REFUSED`, with the schema's own
 *                  code in detail). It never writes a partial or unbounded row,
 *                  and it never drops the record.
 */

const bus = require('./event');

const _wired = [];
// ONE writer for the roster: a duplicate name is not a second subscription
// (wire() may run again on a re-boot), and the single push site is what
// scripts/scan-bounds.js reads as a registration function, not an open append.
function _wireRecord(name, note) {
    if (!_wired.some(w => w.name === name)) _wired.push({ name, note });
}
function _wire(name, fn, note) {
    bus.on(name, fn);
    _wireRecord(name, note);
}

function _audit() {
    try { return require('./audit'); } catch { return null; }
}

function _schema() {
    try { return require('./security-event'); } catch { return null; }
}

/** The code a row carries when its own payload could not be shipped. */
const PAYLOAD_REFUSED = 'SECURITY_EVENT_PAYLOAD_REFUSED';

/** A flattened payload value is capped here; the schema caps detail at 256. */
const FLAT_MAX = 200;

/**
 * Make one payload value shippable. A scalar passes through. An Error becomes
 * its message. Anything else becomes JSON text, capped, with the cut marked:
 * a truncated value says so rather than pretending to be whole.
 */
function _flat(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value;
    let text;
    if (value instanceof Error) text = value.message || value.name || 'error';
    else {
        try { text = JSON.stringify(value); } catch { text = String(value); }
    }
    if (typeof text !== 'string') text = String(text);
    return text.length > FLAT_MAX ? text.slice(0, FLAT_MAX) + '...' : text;
}

/** The payload as the schema may see it: no undefined keys, no rich values. */
function _clean(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { data: _flat(data) };
    const out = {};
    for (const [k, v] of Object.entries(data)) {
        if (v !== undefined) out[k] = _flat(v);
    }
    return out;
}

/**
 * Write one durable row for an emitter.
 *
 * Returns the ledger write, or null when there is nothing honest to write
 * (no ledger, no schema, or an event name the schema cannot classify). A
 * reaction must never become the new failure, so every path here is caught.
 */
function _emit(name, data) {
    try {
        const audit = _audit();
        if (!audit || typeof audit.log !== 'function') return null;
        const se = _schema();
        if (!se) return null;

        // A producer that already built a conforming row (the clock guard's
        // sampler) hands it over whole. Persist it as-is: flattening its
        // `detail` map would lose the jump size and direction the schema
        // requires. A malformed row falls through to the refusal path below.
        if (data && typeof data === 'object' && !Array.isArray(data)
            && data.schema === se.SCHEMA_VERSION && data.event === name) {
            try {
                const row = se.create(data);
                return audit.log(se.auditName(row), se.auditData(row));
            } catch { /* fall through: the ordinary payload path writes the refusal */ }
        }

        const payload = _clean(data);

        let row;
        try {
            row = se.fromBusEvent(name, payload);
        } catch (e) {
            // The payload cannot ship even after flattening. Keep the record and
            // name the reason: the schema's code is the evidence.
            const refused = (e && e.code) || 'E_SECURITY_EVENT_FIELD';
            try {
                row = se.create({ event: name, code: PAYLOAD_REFUSED, detail: { refused } });
            } catch {
                return null; // the name itself cannot be classified: no row to write
            }
            return audit.log(se.auditName(row), se.auditData(row));
        }

        // Additive: the keys the schema does not own keep their place. The
        // schema-owned ones come from the validated row, so a payload `detail`
        // cannot ride back in unbounded.
        const extra = {};
        for (const [k, v] of Object.entries(payload)) {
            if (!se.FIELDS.includes(k)) extra[k] = v;
        }
        return audit.log(se.auditName(row), { ...se.auditData(row), ...extra });
    } catch {
        /* reaction must never become the new failure */
        return null;
    }
}

// ── Category 1: denials → audit ledger. audit.log() is the PERSISTING
// writer (hash-chained ledger); warn/info/error are console-only (audit.js
// build: they emit + print, only log() appends). Security denials deserve
// the durable path.
const DENIAL_EVENTS = ['vaf:blocked', 'rls:denied', 'trust:blocked', 'market:blocked'];
for (const name of DENIAL_EVENTS) {
    _wire(name, (data) => { _emit(name, data); }, 'security denial → audit.log (ledger)');
}

// ── Category 2: storage errors → audit ledger (error class) ──────────────
_wire('storage:error', (data) => { _emit('storage:error', data); },
    'storage failure → audit.log (ledger)');

// ── Category 3: sync failures → health last-failure ─────────────────────
const _lastSyncFailure = { event: null, at: null, error: null };
for (const name of ['sync:push:failed', 'sync:pull:failed']) {
    _wire(name, (data) => {
        _lastSyncFailure.event = name;
        _lastSyncFailure.at = Date.now();
        _lastSyncFailure.error = typeof data === 'object' && data ? (data.error || data.reason || 'unknown') : 'unknown';
        // (vant#606) a sync failure is a durable security event too: it used to
        // surface in health only, so the ledger kept no record of it.
        _emit(name, data);
    }, 'sync failure → health.lastSyncFailure + audit.log (ledger)');
}

function lastSyncFailure() {
    return { ..._lastSyncFailure };
}

// ── Category 4: stego + secret access → audit ledger (names only) ──────
_wire('stego:encoded', (data) => {
    _emit('stego:encoded', { inputPath: data?.inputPath, outputPath: data?.outputPath, encrypted: !!data?.hasPassword });
}, 'stego op → audit.log (paths only)');
_wire('stego:decoded', (data) => {
    _emit('stego:decoded', { imagePath: data?.imagePath, length: data?.length });
}, 'stego op → audit.log (paths only)');
const SECRET_EVENTS = ['secret:accessed', 'secret:denied', 'secret:set', 'secret:cleared'];
for (const name of SECRET_EVENTS) {
    _wire(name, (data) => {
        // Payloads hold TYPE names, never values (secret.js contract) — the
        // boundary flattens rather than blind-spreads, so a leak shows here.
        _emit(name, data);
    }, 'secret lifecycle → audit.log (names only)');
}

// ── Category 4b: clock guard trips and sampling failures → audit ledger ──
// The shared guard is sampled by a periodic unref'd timer attached in wire().
// A conforming security:clock row goes to audit.log (ledger) and the bus; a
// healthy sample writes nothing.
_wire('security:clock', (data) => { _emit('security:clock', data); },
    'clock guard trip/failure → audit.log (ledger)');

// ── Health surfacing: sync last-failure appears in runChecks ──────────
function _attachHealthCheck() {
    try {
        const health = require('./health');
        const orig = health.runChecks;
        if (orig._eventWired) return; // idempotent
        const wrapped = async () => {
            const checks = await orig.call(health);
            if (_lastSyncFailure.event) {
                checks.push({
                    name: 'sync',
                    status: Date.now() - _lastSyncFailure.at < 30 * 60 * 1000 ? 'warn' : 'ok',
                    last_failure: _lastSyncFailure.event,
                    when: new Date(_lastSyncFailure.at).toISOString(),
                    message: _lastSyncFailure.error
                });
            } else {
                checks.push({ name: 'sync', status: 'ok' });
            }
            return checks;
        };
        wrapped._eventWired = true;
        try { health.runChecks = wrapped; } catch { /* read-only export: skip surfacing */ }
    } catch { /* health optional */ }
}

// ── Category 5: anomaly detection → audit ledger (vant#608) ───────────────
// The detector consumes this same bus through its own '*' tap. Attaching it
// here is the boot seam: lib/boot.js calls wire() once the layers exist, and
// anomaly.wire() is idempotent, so a second call is a no-op. Its audit export
// is its own (lib/anomaly.js names the row), not the security-event schema:
// an anomaly signal is a derived VERDICT over events, not one of them.
function _wireAnomaly(anomaly) {
    anomaly.wire();
    _wireRecord('anomaly:signal', 'anomaly detector over the wildcard tap → audit.log (anomaly:*)');
}

function _attachAnomaly() {
    try {
        const anomaly = require('./anomaly');
        if (typeof anomaly.wire !== 'function') return;
        _wireAnomaly(anomaly);
    } catch { /* detection is additive; it never blocks boot */ }
}

// ── Clock sampler lifecycle ───────────────────────────────────────────────
function startClockSampler(opts = {}) {
    const clockGuard = require('./clock-guard');
    const emit = typeof opts.emit === 'function'
        ? opts.emit
        : (row) => { try { bus.emit(row.event, row); } catch { /* reaction never breaks sampling */ } };
    return clockGuard.startSharedSampler({ ...opts, emit });
}

function stopClockSampler() {
    try {
        const clockGuard = require('./clock-guard');
        return typeof clockGuard.stopSharedSampler === 'function' ? clockGuard.stopSharedSampler() : false;
    } catch { return false; }
}

function _attachClockSampler() {
    try {
        startClockSampler();
    } catch { /* clock sampling is additive; boot never fails on it */ }
}

// ── Public surface ────────────────────────────────────────────────────────
function wire() {
    _attachHealthCheck();
    _attachAnomaly();
    _attachClockSampler();
    return listWired();
}

function listWired() {
    return _wired.map(w => ({ event: w.name, note: w.note }));
}

function isWired(name) {
    return _wired.some(w => w.name === name);
}

module.exports = { wire, listWired, isWired, lastSyncFailure, startClockSampler, stopClockSampler };
