'use strict';

/**
 * Persistent Grants (#162) — targeted fix
 * ========================================
 *
 * Grants live in in-process capability state. Any operation in a NEW
 * process (cron, spawned agent, CLI one-shot) fails with E_SANDBOX even
 * after `vant org grant` ran in another shell — the fail-closed rule is
 * right, but the grant primitive is unusable for anything long-lived.
 *
 * Keep fail-closed, add a durable tier:
 *   1. persistent grant ledger: `org grant --persist` writes
 *      {capability, scope, grantor, granted_at, expires_at} into an
 *      append-only ledger, re-hydrated at boot into the in-process
 *      capability set,
 *   2. TTL + renewal: persistent grants expire (default 24h); renewal
 *      re-anchors the grantor's authority,
 *   3. audit: every grant/persist/renew/expire is a ledger entry — the
 *      revocation story stays as strong as today's,
 *   4. in-process grants keep working exactly as now (zero migration).
 *
 * Engine-parity series (targeted fixes).
 */

const fs = require('fs');
const path = require('path');
const { VantError } = require('./error');
const clock = require('./clock');

const DEFAULT_TTL_MS = 24 * 3600 * 1000;

function _ledgerPath(options = {}) {
    if (options.ledgerPath) return options.ledgerPath;
    // brain-scoped, gitignored, like all protocol state (state-store pattern)
    let brain = 'vant';
    try {
        const envBrain = process.env.VANT_BRAIN;
        if (envBrain && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(envBrain)) brain = envBrain;
        else {
            const b = require('./brain');
            const name = b.getCurrentBrain ? b.getCurrentBrain() : 'vant';
            if (name && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) brain = name;
        }
    } catch (e) { /* default brain */ }
    return path.join('models', 'private', brain, 'grants.jsonl');
}

function _audit(action, data) {
    try { require('./audit').log(action, data); } catch (e) { /* audit never blocks */ }
}

// ==================== THE CLOCK GUARD ON GRANT EXPIRY (vant#637) ===========
// `list({ activeOnly: true })` answers "is this grant still live?" with
// `expires_at > now`, and `allows()` is the capability decision built on it. A
// FORWARD clock step ends every grant early (a live capability is refused) and
// a BACKWARD step revives a grant that had expired - a revoked-by-time
// authority comes back. The guard samples wall against monotonic time and
// refuses while they disagree, instead of answering either way.
//
// One guard for the module, re-created when the clock SOURCE changes so a test
// that installs `clock.fake()` starts from a fresh baseline.
let _grantClockGuard = null;
let _grantClockGuardSource = null;
let _grantClockRefusals = 0;

// In-process monotonic deadlines for grants THIS process persisted. The
// ledger row keeps its wall `expires_at` (it must survive a restart); a live
// grant created in this process uses the monotonic deadline beside it so an
// NTP step cannot stretch or shorten it. A row loaded from disk without a
// deadline falls back to its wall stamp (guard-protected).
let _grantDeadlineSource = null;
const _grantMonoDeadlines = new Map();
const MAX_GRANT_MONO_DEADLINES = 8192;
const MONO_DEADLINE_KEY_SEP = '\u0000';

function _deadlineKey(ledgerPath, rec) {
    return path.resolve(ledgerPath) + MONO_DEADLINE_KEY_SEP + JSON.stringify(rec);
}

function _deadlineClockSource() { return clock.source(); }

function _rememberGrantDeadline(ledgerPath, rec, deadline, monoNow) {
    const src = _deadlineClockSource();
    if (src !== _grantDeadlineSource) {
        _grantMonoDeadlines.clear();
        _grantDeadlineSource = src;
    }
    for (const [k, d] of _grantMonoDeadlines) {
        if (typeof d !== 'number' || !Number.isFinite(d) || d <= monoNow) _grantMonoDeadlines.delete(k);
    }
    if (_grantMonoDeadlines.size >= MAX_GRANT_MONO_DEADLINES) {
        const oldest = _grantMonoDeadlines.keys().next().value;
        if (oldest !== undefined) _grantMonoDeadlines.delete(oldest);
    }
    _grantMonoDeadlines.set(_deadlineKey(ledgerPath, rec), deadline);
}

function _grantClockTrust(decision) {
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_grantClockGuard || src !== _grantClockGuardSource) {
        _grantClockGuard = clockGuard.createGuard();
        _grantClockGuardSource = src;
        if (src !== _grantDeadlineSource) {
            _grantMonoDeadlines.clear();
            _grantDeadlineSource = src;
        }
    }
    try {
        _grantClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, message: e.message, details: e.details || {} };
    }
}

function _grantClockRefusal(decision, verdict) {
    _grantClockRefusals++;
    return new VantError(
        verdict.message || ('persistent-grants: refusing ' + decision + ' - the wall clock moved'),
        { code: verdict.code || 'E_CLOCK_UNTRUSTED', retryable: false, details: verdict.details }
    );
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetGrantsClockGuard() {
    _grantClockGuard = null;
    _grantClockGuardSource = null;
    _grantMonoDeadlines.clear();
    _grantDeadlineSource = null;
}

/** How many grant-expiry decisions were refused because the clock was untrusted. */
function clockRefusals() {
    return _grantClockRefusals;
}

/** Normalise a scope string; a non-string (or blank) scope refuses typed. */
function _normalizeScope(scope) {
    if (scope === undefined || scope === null || scope === '') return '*';
    if (typeof scope !== 'string' || !scope.trim()) {
        throw new VantError('persistent-grants: scope must be a non-empty string (got ' + typeof scope + ')', { code: 'E_GRANTS_INPUT' });
    }
    return scope;
}

class PersistentGrants {
    constructor(options = {}) {
        this.ledgerPath = _ledgerPath(options);
        this.ttlMs = options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
        // (vant#637) The default decision clock is the ONE clock surface, so a
        // wall step is visible to the guard. An injected `now` still wins (the
        // pin's seam); a caller that injects one owns its reading (and its
        // expiry arithmetic, which keeps the legacy injected-clock pins intact).
        this._injectedNow = typeof options.now === 'function' ? options.now : null;
        this._now = this._injectedNow || (() => clock.nowWall());
    }

    /** Monotonic reading for in-process deadline checks; injected clocks own
     * their own expiry arithmetic so this is only called in default mode. */
    _monoNow() {
        return this._injectedNow ? this._injectedNow() : clock.nowMono();
    }

    _isActive(g, monoNow, wallNow) {
        if (this._injectedNow) return g.expires_at > wallNow;
        const src = clock.source();
        if (src !== _grantDeadlineSource) {
            _grantMonoDeadlines.clear();
            _grantDeadlineSource = src;
        }
        const deadline = _grantMonoDeadlines.get(_deadlineKey(this.ledgerPath, g));
        if (typeof deadline === 'number' && Number.isFinite(deadline)) return monoNow < deadline;
        // A row this process did not write (loaded from disk / peer) has only
        // its wall expiry; the guard protects that comparison.
        return g.expires_at > wallNow;
    }

    /**
     * (round 37) A TORN LINE IS NOT A SKIPPABLE LINE. This used to `catch` a
     * tail line that failed JSON.parse and carry on with the records before
     * it — which is fail-OPEN in the one direction that matters: a crash or a
     * short write during a REVOKE append left the revoke missing and the
     * capability still granted (measured: grant -> revoke -> truncate the
     * revoke line -> allows() answered {allowed:true}).
     *
     * A ledger we cannot replay exactly is DENIED, not approximated — the same
     * rule #163 already applied to an unreadable file. The torn bytes are
     * copied beside it once (best effort) so an operator can see corruption
     * rather than merely absence, and the refusal names the line.
     */
    _readAll() {
        let raw;
        try {
            if (!fs.existsSync(this.ledgerPath)) return [];
            raw = fs.readFileSync(this.ledgerPath, 'utf8');
        } catch (e) {
            // #163: unreadable ledger is DENIED, not empty — refuse to bless
            throw new VantError('persistent-grants: ledger unreadable: ' + e.message, { code: 'E_GRANTS_DENIED' });
        }
        const lines = raw.split('\n');
        const out = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line) continue;                       // trailing newline / blank line
            let rec;
            try {
                rec = JSON.parse(line);
            } catch (e) {
                throw this._corrupt(i + 1, 'unparseable');
            }
            // Valid JSON is not necessarily a replayable record: a null, a
            // number, an unknown op or a row with a malformed capability/
            // scope/expiry cannot be replayed, and guessing at it is the same
            // fail-open as skipping it (a string expires_at would compare
            // numerically and keep a grant alive).
            if (!rec || typeof rec !== 'object' || Array.isArray(rec) || typeof rec.op !== 'string') {
                throw this._corrupt(i + 1, 'malformed-record');
            }
            const badField =
                (rec.op !== 'persist' && rec.op !== 'revoke') ? 'unknown-op' :
                (typeof rec.capability !== 'string' || !rec.capability.trim()) ? 'capability' :
                (typeof rec.scope !== 'string' || !rec.scope.trim()) ? 'scope' :
                (rec.op === 'persist' && (typeof rec.expires_at !== 'number' || !Number.isFinite(rec.expires_at))) ? 'expires_at' :
                null;
            if (badField) throw this._corrupt(i + 1, 'malformed-' + badField);
            out.push(rec);
        }
        return out;
    }

    /** Preserve the torn bytes once, name the line, and refuse. */
    _corrupt(lineNo, kind) {
        let evidence = null;
        try {
            // Once per process per ledger: repeated reads must not spray copies.
            this._quarantined = this._quarantined || new Set();
            if (!this._quarantined.has(this.ledgerPath)) {
                this._quarantined.add(this.ledgerPath);
                const stamp = new Date().toISOString().replace(/[:.]/g, '-');
                evidence = this.ledgerPath + '.corrupt-' + stamp;
                fs.copyFileSync(this.ledgerPath, evidence);
            }
        } catch (e) { /* evidence is best effort — the denial is not */ }
        _audit('grant:ledger-corrupt', { line: lineNo, kind, evidence, ledger: this.ledgerPath });
        return new VantError(
            'persistent-grants: ledger is corrupt at line ' + lineNo + ' (' + kind + ')' +
            (evidence ? ' — original kept at ' + evidence : '') +
            '; every persistent grant is DENIED until the ledger is repaired or compacted',
            { code: 'E_GRANTS_DENIED' }
        );
    }

    _append(rec) {
        fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
        // (round 37) Never extend a torn ledger: a partial last line means a
        // previous append was cut short, and appending now would bury it under
        // fresh records that then replay as if the missing one never existed.
        let lastByte = null;
        try {
            if (fs.existsSync(this.ledgerPath)) {
                const size = fs.statSync(this.ledgerPath).size;
                if (size > 0) {
                    const fd0 = fs.openSync(this.ledgerPath, 'r');
                    try {
                        const b = Buffer.alloc(1);
                        fs.readSync(fd0, b, 0, 1, size - 1);
                        lastByte = b.toString('utf8');
                    } finally { try { fs.closeSync(fd0); } catch (e) { /* closed */ } }
                }
            }
        } catch (e) {
            throw new VantError('persistent-grants: ledger unreadable: ' + e.message, { code: 'E_GRANTS_DENIED' });
        }
        if (lastByte !== null && lastByte !== '\n') {
            throw this._corrupt('?', 'torn-tail');
        }
        const isNew = !fs.existsSync(this.ledgerPath);
        const body = JSON.stringify(rec) + '\n';
        let fd = null;
        try {
            fd = fs.openSync(this.ledgerPath, 'a', 0o600);
            fs.writeSync(fd, body);
            // A revoke that is not on disk is not a revoke: fsync before the
            // caller is told the append succeeded.
            fs.fsyncSync(fd);
        } catch (e) {
            _audit('grant:append-failed', { op: rec.op, capability: rec.capability, error: e.message });
            throw new VantError('persistent-grants: append failed: ' + e.message, { code: 'E_GRANTS_WRITE' });
        } finally {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        }
        if (isNew) {
            // The ledger is authorization state; only its owner may replay it.
            try { fs.chmodSync(this.ledgerPath, 0o600); } catch (e) { /* fs without modes */ }
        }
        _audit('grant:' + rec.op, { capability: rec.capability, grantor: rec.grantor });
    }

    /**
     * Persist a grant. `grantor` is mandatory (provenance, per #161 law).
     * @returns {{capability, scope, grantor, granted_at, expires_at}}
     */
    persist({ capability, scope, grantor, ttlMs }) {
        if (!capability || typeof capability !== 'string') {
            throw new VantError('persistent-grants: capability required', { code: 'E_GRANTS_INPUT' });
        }
        if (!grantor) {
            throw new VantError('persistent-grants: grantor is NOT optional — every grant carries provenance', { code: 'E_GRANTS_ACTOR' });
        }
        const now = this._now();
        const ttl = ttlMs > 0 ? ttlMs : this.ttlMs;
        const rec = {
            op: 'persist',
            capability,
            scope: _normalizeScope(scope),
            grantor: String(grantor),
            granted_at: now,
            expires_at: now + ttl
        };
        this._append(rec);
        if (!this._injectedNow) {
            const monoNow = this._monoNow();
            _rememberGrantDeadline(this.ledgerPath, rec, monoNow + ttl, monoNow);
        }
        return rec;
    }

    /** Renew: re-anchors the grantor's authority with a fresh TTL. */
    renew({ capability, scope, grantor, ttlMs }) {
        if (typeof capability !== 'string' || !capability.trim()) {
            throw new VantError('persistent-grants: renew requires a capability name', { code: 'E_GRANTS_INPUT' });
        }
        const wanted = _normalizeScope(scope);
        const active = this.list({ capability, activeOnly: true });
        let target;
        if (wanted !== '*') {
            target = active.find((g) => g.scope === wanted) || active.find((g) => g.scope === '*');
        } else {
            const scopes = [...new Set(active.map((g) => g.scope))];
            target = scopes.length === 1 ? active[0] : active.find((g) => g.scope === '*');
            if (!target && scopes.length > 1) {
                throw new VantError('persistent-grants: renew needs a scope when multiple scopes are active for ' + capability, { code: 'E_GRANTS_INPUT' });
            }
        }
        if (!target) {
            throw new VantError('persistent-grants: no active grant to renew for ' + capability, { code: 'E_GRANTS_NOT_FOUND' });
        }
        // Renew the matched grant's OWN scope: a renewal must not widen a
        // scoped grant to '*' just because the caller omitted scope.
        return this.persist({ capability, scope: target.scope, grantor, ttlMs });
    }

    /** Revoke: append a revoke record — honored by booted processes on next check. */
    revoke({ capability, scope, actor }) {
        if (!actor) {
            throw new VantError('persistent-grants: revoke actor is NOT optional', { code: 'E_GRANTS_ACTOR' });
        }
        // (round 69) A revoke with no capability used to be appended anyway:
        // JSON.stringify drops an undefined value, so the record landed without
        // a `capability` field, `covers()` compared undefined against every
        // grant, and the revoke tombstoned NOTHING - while the caller got a
        // record back that looked like a successful revoke. Measured: the
        // capability stayed allowed after the call. Refuse it instead.
        if (typeof capability !== 'string' || capability.trim() === '') {
            throw new VantError('persistent-grants: revoke requires a capability name', { code: 'E_GRANTS_INPUT' });
        }
        const rec = { op: 'revoke', capability, scope: _normalizeScope(scope), actor: String(actor), at: this._now() };
        this._append(rec);
        return rec;
    }

    /**
     * Active (non-expired, non-revoked) grants. Revocation is honored by
     * already-booted processes because every capability check re-reads the
     * ledger tail (cached for 2s — bounded staleness, still fail-closed:
     * an unreadable ledger DENIES rather than passing).
     *
     * (round 37) A TORN ledger denies the same way, and does NOT return the
     * records before the tear: a missing revoke must never be reconstructed as
     * "still granted". `allows()` therefore throws E_GRANTS_DENIED on a corrupt
     * ledger, exactly as it already did for an unreadable one.
     */
    list({ capability, scope, activeOnly = false } = {}, records = this._readAll()) {
        // (vant#637) ONLY the expiry answer needs the guard: inactiveness by
        // revocation is a ledger fact, not a clock reading.
        if (activeOnly) {
            const trust = _grantClockTrust('a persistent-grant expiry check');
            if (!trust.trusted) throw _grantClockRefusal('a persistent-grant expiry check', trust);
        }
        const now = this._now();
        const monoNow = this._injectedNow ? null : this._monoNow();
        // Sequential replay over the append-only ledger. A revoke tombstones
        // the capability it covers; a LATER persist for that capability is a
        // fresh, explicit grant (grantor is mandatory) that lifts the
        // tombstone — otherwise a revoked capability could never be restored,
        // which is a real operational need. Scope matching is fail-closed: a
        // wildcard revoke ('*') covers every grant, and a wildcard GRANT is
        // covered by any scoped revoke for the same capability. The old
        // exact-key compare let `revoke({capability:'canExec', scope:'exec'})`
        // leave a default `scope:'*'` grant live — the revoke silently did
        // nothing (pinned in tests/audit-round4.test.js).
        const covers = (t, g) => t.capability === g.capability &&
            (t.scope === '*' || t.scope == null || g.scope === '*' || g.scope == null || t.scope === g.scope);
        // (round 69) A LATER PERSIST LIFTS THE TOMBSTONE FOR ITSELF, NOT FOR
        // THE GRANTS THAT CAME BEFORE IT. The old replay removed a covering
        // tombstone from the list entirely when a later persist matched it, so
        // `persist(A) -> revoke(A, '*') -> persist(A, narrow)` brought the
        // PRE-REVOKE grant back to life: the ledger then listed two active
        // grants where only the new one was ever re-granted. Damage read as
        // absence in reverse - a revoke read as one grant instead of all.
        // Grading each grant against the tombstones that FOLLOW it is the
        // exact append-only reading: a re-grant is alive because nothing after
        // it revoked it, and everything before the revoke stays dead.
        let out = [];
        for (let i = 0; i < records.length; i++) {
            const r = records[i];
            if (r.op !== 'persist') continue;
            const revokedLater = records.slice(i + 1).some(t => t.op === 'revoke' && covers(t, r));
            if (!revokedLater) out.push(r);
        }
        if (activeOnly) out = out.filter(g => this._isActive(g, monoNow, now));
        if (capability) out = out.filter(g => g.capability === capability);
        if (scope) out = out.filter(g => g.scope === scope || g.scope === '*');
        return out;
    }

    /**
     * Hydration check used by the sandbox `can()` path: does a persistent
     * grant back this capability right now? Expired → typed refusal with
     * the expired reason (#162 acceptance #2); none → false (E_SANDBOX as
     * today — callers without a persistent grant see zero change).
     */
    allows(capability) {
        // ONE ledger read answers both questions (this runs inside every
        // sandbox.can() that misses the static caps — perf).
        const records = this._readAll();
        const active = this.list({ capability, activeOnly: true }, records);
        if (active.length > 0) return { allowed: true, via: 'persistent-grant' };
        const everGranted = this.list({ capability }, records).length > 0;
        if (everGranted) {
            return { allowed: false, reason: 'expired' };
        }
        return { allowed: false, reason: 'none' };
    }
}

module.exports = {
    PersistentGrants,
    DEFAULT_TTL_MS,
    // (vant#637) clock-guard seams
    _resetGrantsClockGuard,
    clockRefusals
};
