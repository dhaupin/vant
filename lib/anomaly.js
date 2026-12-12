'use strict';
/**
 * Anomaly signals over the event stream (vant#608).
 *
 * THE FINDING. The audit chain records what happened and nothing computes
 * "this is unusual". A grant that widens authority, a burst of brain writes and
 * a first-ever outbound host all look like ordinary rows, so the three steps of
 * a real compromise - privilege, movement, exfiltration - pass every gate:
 * none of them is an ERROR a gate could refuse. Detection is the only surface
 * that can see the shape, and the tree had none.
 *
 * WHAT THIS IS. One detector that consumes the event bus (the same bus whose
 * `'*'` tap the SSE board already uses) and answers typed signals:
 *
 *   ANOMALY_GRANT_ESCALATION     an elevated scope granted, or a burst of
 *                                grants by one principal
 *   ANOMALY_WRITE_BURST          n writes by one brain inside the window
 *   ANOMALY_EGRESS_NEW_HOST      a host the baseline has never seen
 *   ANOMALY_AUTH_FAILURE_BURST   n door auth failures by one subject
 *   ANOMALY_TRAVELER_OFF_ROUTE   a traveler that lands off its route
 *
 * Each signal carries a code, a severity, the subject, the window and the
 * threshold it crossed, so an operator can argue with the verdict. Rows are
 * shaped like an audit row (`{timestamp, action, data}`) and `toAuditRow()` is
 * the one converter, so exporting a signal is `audit.log(row.action, row.data)`
 * for whoever owns the audit surface.
 *
 * THE BASELINE, and why a fresh install is quiet. Egress hosts are LEARNED
 * silently for `warmupMs` after `start()`: a new machine discovers its hosts
 * once and says nothing. Writes, grants and auth failures are counted per
 * SUBJECT (the brain name, the principal, the guest id), so one busy brain does
 * not stand for the whole process and a fresh brain starts at zero.
 *
 * BOUNDS, all of them stated because an unbounded detector is a leak with a
 * security story attached:
 *   - counters: at most `maxSubjects` keys, oldest dropped first
 *   - cooldowns: at most `maxSubjects` keys, oldest dropped first
 *   - learned hosts: at most `maxHosts`, oldest dropped first
 *   - signals: at most `maxSignals` rows, oldest dropped first
 *   - a signal detail keeps at most 12 scalar fields, each string sliced
 *   - no timers, no background work: state moves only when an event arrives
 *
 * HONEST LIMITS. (1) The detector is only as good as the bus: a write that
 * emits nothing is invisible, and `storage:saved` is one call site per store,
 * not one per byte. (2) It is in-process; a restart forgets the baseline and
 * the warmup repeats - persistence is the operator's call, not a hidden file.
 * (3) `ANOMALY_TRAVELER_OFF_ROUTE` is a rule with NO emitter today: no
 * `traveler:off-route` event exists, so it stays dormant until the traveler
 * lane emits one. It is written now so the shape is fixed, not pretended.
 * (4) Warmup is a trust decision: an attacker who lands during warmup is
 * learned as a baseline host. The window is documented, not hidden.
 *
 * WIRING (not this module's to do): `require('./anomaly').start()` at boot
 * attaches the default detector to the process bus; the CLI surface the issue
 * asks for (`vant security signals`) is a reader over `recent()`.
 *
 * Pins: `tests/anomaly.test.js`.
 */

const errors = require('./error');

/** The typed signal codes. A signal is data; these name it. */
const CODES = Object.freeze({
    GRANT_ESCALATION: 'ANOMALY_GRANT_ESCALATION',
    WRITE_BURST: 'ANOMALY_WRITE_BURST',
    EGRESS_NEW_HOST: 'ANOMALY_EGRESS_NEW_HOST',
    AUTH_FAILURE_BURST: 'ANOMALY_AUTH_FAILURE_BURST',
    TRAVELER_OFF_ROUTE: 'ANOMALY_TRAVELER_OFF_ROUTE'
});

/** Severities, weakest first. A caller ranks, it does not parse prose. */
const SEVERITIES = Object.freeze(['low', 'medium', 'high']);

/** The audit action each code exports as. One name per code, written down. */
const ACTIONS = Object.freeze({
    ANOMALY_GRANT_ESCALATION: 'anomaly:grant-escalation',
    ANOMALY_WRITE_BURST: 'anomaly:write-burst',
    ANOMALY_EGRESS_NEW_HOST: 'anomaly:egress-new-host',
    ANOMALY_AUTH_FAILURE_BURST: 'anomaly:auth-failure-burst',
    ANOMALY_TRAVELER_OFF_ROUTE: 'anomaly:traveler-off-route'
});

/**
 * The defaults. A threshold is a judgement, so each one says what it assumes:
 * 100 writes a minute is far above a working agent and far below a bulk copy;
 * 5 auth failures a minute is a typo, not a brute force; 3 grants a minute is
 * more authority handed out than any ordinary session needs.
 */
const DEFAULTS = Object.freeze({
    windowMs: 60 * 1000,
    warmupMs: 5 * 60 * 1000,
    cooldownMs: 60 * 1000,
    writeBurst: 100,
    authFailureBurst: 5,
    grantBurst: 3,
    maxSignals: 200,
    maxSubjects: 512,
    maxHosts: 512
});

/** Events that HAND authority to a subject. */
const GRANT_EVENTS = new Set(['sudo:escalation_granted', 'rules:granted', 'task:granted']);
/** Events that persist something. */
const WRITE_EVENTS = new Set([
    'storage:saved', 'storage:deleted',
    'memory:remembered', 'memory:stated', 'memory:learned', 'memory:forgotten'
]);
/** Events that open an outbound request. `network:request:start` is the one
 *  point every `network.fetch` passes before a socket is opened. */
const EGRESS_EVENTS = new Set(['network:request:start']);
/** Door auth failures. */
const AUTH_FAILURE_EVENTS = new Set(['mcp:auth:failed']);
/** Rules that wait for an emitter that does not exist yet (see the header). */
const TRAVELER_EVENTS = new Set(['traveler:off-route', 'traveler:drift']);
/** Scopes that are authority, not a capability to read something. */
const ELEVATED = new Set(['admin', 'exec', 'network', 'compute', 'compute:eval', 'write:critical', 'sudo', '*']);

/** A printable, bounded string. */
function _text(value, max) {
    if (value === undefined || value === null) return '';
    const s = String(value);
    return s.length > max ? s.slice(0, max) : s;
}

/** The principal an event is about, as an audit reader would name it. */
function _subjectOf(payload) {
    return _text(
        payload.taskId || payload.principal || payload.creator || payload.guestId ||
        payload.actor || payload.entityId || payload.id || payload.brain || 'process',
        120
    ) || 'process';
}

/** The host of a URL, lowercased, without userinfo or port. Null when absent. */
function _hostOf(url) {
    const s = typeof url === 'string' ? url : '';
    const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(s);
    if (!m) return null;
    const authority = m[1].split('@').pop();
    const host = authority.split(':')[0].toLowerCase();
    return host || null;
}

/**
 * A bounded copy of a detail object: at most 12 scalar fields, strings sliced.
 * A payload is written by someone else, so a signal must never carry an
 * unbounded or unserialisable copy of it (a cycle would break the audit row).
 */
function _detail(input) {
    const out = {};
    if (!input || typeof input !== 'object') return out;
    let kept = 0;
    for (const key of Object.keys(input)) {
        if (kept >= 12) break;
        const value = input[key];
        const kind = typeof value;
        if (kind === 'string') { out[_text(key, 40)] = _text(value, 200); kept++; }
        else if (kind === 'number' || kind === 'boolean') { out[_text(key, 40)] = value; kept++; }
    }
    return out;
}

class SignalDetector {
    /**
     * @param {object} [options] thresholds + bounds (see DEFAULTS), plus
     *   `now` (injectable clock, default `clock.nowWall()`) and `onSignal`
     *   (a callback that receives every audit-shaped row, for the audit owner).
     */
    constructor(options = {}) {
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new errors.VantError('anomaly: options must be an object', {
                code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false
            });
        }
        const merged = Object.assign({}, DEFAULTS, options);
        const num = (name) => {
            const v = Number(merged[name]);
            if (!Number.isFinite(v) || v < 1) {
                throw new errors.VantError('anomaly: ' + name + ' must be a positive number, got ' + String(merged[name]), {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false, details: { option: name }
                });
            }
            return Math.floor(v);
        };
        this.options = Object.freeze({
            windowMs: num('windowMs'),
            warmupMs: num('warmupMs'),
            cooldownMs: num('cooldownMs'),
            writeBurst: num('writeBurst'),
            authFailureBurst: num('authFailureBurst'),
            grantBurst: num('grantBurst'),
            maxSignals: num('maxSignals'),
            maxSubjects: num('maxSubjects'),
            maxHosts: num('maxHosts')
        });
        this._now = typeof options.now === 'function' ? options.now : () => require('./clock').nowWall();
        this._onSignal = typeof options.onSignal === 'function' ? options.onSignal : null;

        this._bus = null;
        this._handler = null;
        this._startedAt = null;

        this._recent = [];
        this._counters = new Map();
        this._cooldown = new Map();
        this._hosts = new Set();

        this._fed = 0;
        this._signals = 0;
        this._ignored = 0;
        this._learnedHosts = 0;
    }

    /**
     * Attach to a bus. Default is the process event bus; any object with
     * `on(type, fn)` / `off(type, fn)` works, which is how a test drives it
     * without touching the singleton.
     */
    start(bus) {
        const target = bus || require('./event');
        if (!target || typeof target.on !== 'function' || typeof target.off !== 'function') {
            throw new errors.VantError('anomaly: start() needs a bus with on() and off()', {
                code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false
            });
        }
        if (this._bus) this.stop();
        this._handler = (data, type) => this.feed(type, data);
        this._bus = target;
        this._startedAt = this._now();
        target.on('*', this._handler);
        return this;
    }

    /** Detach. State is kept: a caller may resume the same baseline. */
    stop() {
        if (this._bus && this._handler) this._bus.off('*', this._handler);
        this._bus = null;
        this._handler = null;
        return this;
    }

    /**
     * Grade one event. The bus wildcard handler calls this with (type, data);
     * a direct caller may too. Returns the audit-shaped row when the event
     * raised a signal, otherwise null.
     */
    feed(type, data) {
        if (typeof type !== 'string' || !type) return null;
        this._fed++;
        const payload = (data && typeof data === 'object') ? data : {};
        if (GRANT_EVENTS.has(type)) return this._grant(type, payload);
        if (WRITE_EVENTS.has(type)) {
            const subject = _text(payload.brain || payload.brainName || payload.workspace || 'process', 120);
            return this._count('write', CODES.WRITE_BURST, subject || 'process', this.options.writeBurst, 'medium',
                { lastEvent: type, subject });
        }
        if (EGRESS_EVENTS.has(type)) return this._egress(type, payload);
        if (AUTH_FAILURE_EVENTS.has(type)) {
            const subject = _subjectOf(payload);
            return this._count('auth', CODES.AUTH_FAILURE_BURST, subject, this.options.authFailureBurst, 'medium',
                { lastEvent: type, reason: _text(payload.reason || payload.reasonCode, 80) });
        }
        if (TRAVELER_EVENTS.has(type)) {
            return this._raise(CODES.TRAVELER_OFF_ROUTE, 'medium', _subjectOf(payload),
                { lastEvent: type, why: _text(payload.why || payload.reason, 80) });
        }
        this._ignored++;
        return null;
    }

    /** An authority event: an elevated scope signals alone; the rest burst. */
    _grant(type, payload) {
        const subject = _subjectOf(payload);
        const scope = _text(payload.scope || payload.capability || payload.service || payload.role, 64);
        const denied = payload.permit === false;
        if (!denied && ELEVATED.has(scope)) {
            return this._raise(CODES.GRANT_ESCALATION, 'high', subject, { lastEvent: type, scope });
        }
        if (denied) { this._ignored++; return null; }
        return this._count('grant', CODES.GRANT_ESCALATION, subject, this.options.grantBurst, 'medium',
            { lastEvent: type, scope, reason: 'burst' });
    }

    /** An outbound request: a host the baseline has never seen. */
    _egress(type, payload) {
        const host = _hostOf(payload.url || payload.host);
        if (!host) { this._ignored++; return null; }
        const warm = this._startedAt !== null && (this._now() - this._startedAt) < this.options.warmupMs;
        if (warm) {
            if (!this._hosts.has(host)) {
                this._hosts.add(host);
                this._trimSet(this._hosts, this.options.maxHosts);
                this._learnedHosts++;
            }
            return null;
        }
        if (this._hosts.has(host)) return null;
        this._hosts.add(host);
        this._trimSet(this._hosts, this.options.maxHosts);
        return this._raise(CODES.EGRESS_NEW_HOST, 'medium', host,
            { lastEvent: type, host, method: _text(payload.method, 10) });
    }

    /**
     * A fixed-window counter. It raises ONCE per (subject, window) - at the
     * threshold - so a burst is one signal, not one per event.
     */
    _count(kind, code, subject, threshold, severity, detail) {
        const now = this._now();
        const key = kind + ':' + subject;
        let entry = this._counters.get(key);
        if (!entry || (now - entry.start) >= this.options.windowMs) {
            entry = { start: now, count: 0 };
            this._counters.set(key, entry);
            this._trim(this._counters, this.options.maxSubjects);
        }
        entry.count++;
        if (entry.count !== threshold) return null;
        return this._raise(code, severity, subject, Object.assign({
            kind, count: entry.count, windowMs: this.options.windowMs, threshold
        }, detail || {}));
    }

    /** Record, bound, and hand over one signal. `cooldownMs` collapses repeats. */
    _raise(code, severity, subject, detail) {
        const now = this._now();
        const name = _text(subject, 120) || 'process';
        const key = code + ':' + name;
        const last = this._cooldown.get(key);
        if (last !== undefined && (now - last) < this.options.cooldownMs) return null;
        this._cooldown.set(key, now);
        this._trim(this._cooldown, this.options.maxSubjects);

        const info = detail && typeof detail === 'object' ? detail : {};
        const row = this.toAuditRow({
            code,
            severity: SEVERITIES.includes(severity) ? severity : 'low',
            at: now,
            subject: name,
            brain: _text(info.brain, 100) || null,
            count: Number.isFinite(info.count) ? info.count : 1,
            windowMs: Number.isFinite(info.windowMs) ? info.windowMs : null,
            threshold: Number.isFinite(info.threshold) ? info.threshold : null,
            detail: _detail(info)
        });

        this._recent.push(row);
        while (this._recent.length > this.options.maxSignals) this._recent.shift();
        this._signals++;
        if (this._onSignal) this._onSignal(row);
        if (this._bus) this._bus.emit('anomaly:signal', row);
        return row;
    }

    /**
     * The audit-schema form of one signal: `{timestamp, action, data}` is the
     * row shape `lib/audit.js` hashes, so the audit owner can log it unchanged.
     */
    toAuditRow(signal) {
        const s = signal && typeof signal === 'object' ? signal : {};
        const code = _text(s.code, 64) || 'ANOMALY_UNKNOWN';
        return {
            timestamp: Number.isFinite(s.at) ? s.at : this._now(),
            action: ACTIONS[code] || 'anomaly:unknown',
            data: {
                code,
                severity: SEVERITIES.includes(s.severity) ? s.severity : 'low',
                subject: _text(s.subject, 120),
                brain: s.brain ? _text(s.brain, 100) : null,
                count: Number.isFinite(s.count) ? s.count : 1,
                windowMs: Number.isFinite(s.windowMs) ? s.windowMs : null,
                threshold: Number.isFinite(s.threshold) ? s.threshold : null,
                detail: _detail(s.detail)
            }
        };
    }

    /** The newest rows, oldest first. A filter is a reader convenience. */
    recent(options = {}) {
        const limit = Math.min(this.options.maxSignals, Math.max(1, Math.floor(Number(options.limit) || this._recent.length || 1)));
        let rows = this._recent;
        if (options.code) rows = rows.filter((r) => r.data.code === options.code);
        if (options.subject) rows = rows.filter((r) => r.data.subject === options.subject);
        return rows.slice(Math.max(0, rows.length - limit));
    }

    /** Bounded state, as numbers. A detector that cannot be inspected is a rumour. */
    snapshot() {
        return {
            started: this._startedAt !== null,
            startedAt: this._startedAt,
            warmupMs: this.options.warmupMs,
            fed: this._fed,
            signals: this._signals,
            ignored: this._ignored,
            learnedHosts: this._learnedHosts,
            counters: this._counters.size,
            cooldowns: this._cooldown.size,
            hosts: this._hosts.size,
            recent: this._recent.length,
            bounds: {
                maxSignals: this.options.maxSignals,
                maxSubjects: this.options.maxSubjects,
                maxHosts: this.options.maxHosts
            }
        };
    }

    _trim(map, max) {
        while (map.size > max) {
            const oldest = map.keys().next();
            if (oldest.done) return;
            map.delete(oldest.value);
        }
    }

    _trimSet(set, max) {
        while (set.size > max) {
            const oldest = set.values().next();
            if (oldest.done) return;
            set.delete(oldest.value);
        }
    }
}

const defaultDetector = new SignalDetector();

module.exports = {
    CODES,
    SEVERITIES,
    ACTIONS,
    DEFAULTS,
    SignalDetector,
    defaultDetector,
    start: (bus) => defaultDetector.start(bus),
    stop: () => defaultDetector.stop(),
    feed: (type, data) => defaultDetector.feed(type, data),
    recent: (options) => defaultDetector.recent(options),
    snapshot: () => defaultDetector.snapshot(),
    toAuditRow: (signal) => defaultDetector.toAuditRow(signal)
};
