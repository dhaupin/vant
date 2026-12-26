/**
 * Content taint (vant#581) — `vant.taint/1`
 *
 * THE GAP: `lib/search-trust.js` grades a hit by the SURFACE that holds it (the
 * operator's tree, the shipped public brain, an ingested type). It says so in
 * its own header: content-level taint tracking is the seam it does not close. So
 * a private-brain lesson that quotes an adversarial web page is graded
 * `trusted`, and nothing below the prompt can tell the operator's instruction
 * from a sentence a fetched page wrote. Prompt injection is exactly that: text
 * that looks like authority arriving in the same channel as authority.
 *
 * THE LAW: untrusted content may INFORM, never AUTHORISE. This module carries
 * the provenance of a value and answers one question about it — may this value
 * authorise an action? A value that carries `trust: 'untrusted'` refuses with a
 * typed `E_TAINT_AUTHORITY`; the operator clears it out of band with `verify()`.
 *
 * WHAT A MARKER IS, and why there are two carriers:
 *
 *   `carrier(content, opts)`  an explicit, frozen envelope
 *                             `{schema, taint:{source, trust, fetchedAt}, value}`.
 *                             Plain data: it survives JSON, a queue, a ledger,
 *                             a tool argument. Use it for anything that crosses
 *                             a process or storage boundary.
 *
 *   `markInPlace(obj, opts)`  the same record attached to an existing object as
 *                             a NON-ENUMERABLE symbol property, plus a WeakSet
 *                             entry. The object's shape, JSON and key order do
 *                             not change, so an existing caller keeps working.
 *                             This is in-process identity: deleting the property
 *                             in place does not clear the WeakSet, so a value
 *                             cannot be laundered by `delete body.__taint`.
 *
 * An object that must cross a boundary explicitly is carried, not marked: the
 * JSON form has no symbols. `carrier()` is the explicit carry, and `scan()` reads
 * the serialised `taint` field of a carrier found in parsed JSON.
 *
 * WHAT THIS IS NOT: a sanitiser. It does not strip text, judge content or block
 * a read. A tainted value still travels everywhere it travelled before — it just
 * cannot be the reason a privileged call happens. Additive by construction:
 * unmarked values behave exactly as they did.
 *
 * THE CLOSED LADDER: `untrusted` -> `verified`. Nothing else is produced, and
 * an unreadable marker degrades to `untrusted` (the safe direction). `verified`
 * is only reachable through `verify(value, {by})`, which is the operator's
 * out-of-band re-statement, and it records WHO said so.
 *
 * Pure apart from the WeakSet and the clock stamp: no I/O, no network, no audit
 * row (the caller writes that, with `auditFields()` — counts, never content).
 */

'use strict';

const { VantError, CODES } = require('./error');
const clock = require('./clock');

const SCHEMA = 'vant.taint/1';

/** The closed trust ladder. An unknown value reads as the FIRST entry. */
const TRUST = Object.freeze(['untrusted', 'verified']);

/** In-process marker. A Symbol key is invisible to JSON and to Object.keys. */
const MARK = Symbol.for('vant.taint.record');

/** The one field name that carries taint across a JSON boundary. */
const CARRY = '__taint';

/** In-process identity: survives a `delete obj.__taint`, unlike the property. */
const _identities = new WeakSet();

function _input(message, details) {
    return new VantError(message, { code: CODES.E_TAINT_INPUT, statusCode: 400, details });
}

function _source(value) {
    if (typeof value !== 'string') return 'unknown';
    const trimmed = value.trim();
    if (!trimmed) return 'unknown';
    return trimmed.length > 200 ? trimmed.slice(0, 200) : trimmed;
}

function _stamp(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : clock.nowWall();
}

/**
 * (vant#582) A session id names WHICH session wrote a value. It is recorded
 * beside the source, so `vant memory provenance` can answer "who" as well as
 * "where from". Unset reads as null: a row written before this field existed
 * keeps its exact shape.
 */
function _session(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.length > 120 ? trimmed.slice(0, 120) : trimmed;
}

/** The ambient session id: explicit option, then the environment, then null. */
function _ambientSession() {
    return _session(process.env.VANT_SESSION_ID);
}

/** Build one record. Trust is closed; anything unrecognised is `untrusted`. */
function _record(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    // `verified` requires an attributable re-stater. A bare verified request
    // degrades to untrusted (the closed ladder's safe direction).
    const verifiedBy = o.trust === 'verified' && typeof o.verifiedBy === 'string' && o.verifiedBy.trim()
        ? o.verifiedBy.trim()
        : null;
    const trust = verifiedBy ? 'verified' : 'untrusted';
    return Object.freeze({
        schema: SCHEMA,
        source: _source(o.source),
        trust,
        fetchedAt: _stamp(o.fetchedAt),
        sessionId: _session(o.sessionId) || _ambientSession(),
        verifiedBy
    });
}

/** Normalise a record read back from anywhere (a field, a file, an argument). */
function _read(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // A read-back marker that says "verified" without naming the party who
    // re-stated it is unreadable: degrade to untrusted instead of laundering.
    const verifiedBy = raw.trust === 'verified' && typeof raw.verifiedBy === 'string' && raw.verifiedBy.trim()
        ? raw.verifiedBy.trim()
        : null;
    const trust = verifiedBy ? 'verified' : 'untrusted';
    return Object.freeze({
        schema: SCHEMA,
        source: _source(raw.source),
        trust,
        fetchedAt: Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : null,
        sessionId: _session(raw.sessionId),
        verifiedBy
    });
}

function _isCarrier(value) {
    return !!value && typeof value === 'object' && value.schema === SCHEMA
        && value.taint && typeof value.taint === 'object' && 'value' in value;
}

/** The record a value itself carries, or null. */
function _own(value) {
    if (!value || typeof value !== 'object') return null;
    let own = null;
    try { own = value[MARK] || null; } catch (e) { own = null; }
    if (!own) own = _identities.has(value) ? { source: 'unknown', trust: 'untrusted' } : null;
    if (!own && Object.prototype.hasOwnProperty.call(value, CARRY)) own = value[CARRY];
    return own ? _read(own) : null;
}

/**
 * Every taint record a value carries: itself, its carrier envelope, and one
 * level of array elements. A collection is tainted when any element is.
 */
function scan(value) {
    const out = [];
    const visit = (v) => {
        if (!v || typeof v !== 'object') return;
        if (_isCarrier(v)) {
            const rec = _read(v.taint);
            if (rec) out.push(rec);
            visit(v.value);
            return;
        }
        const rec = _own(v);
        if (rec) out.push(rec);
        if (Array.isArray(v)) v.forEach(visit);
    };
    visit(value);
    return out;
}

/** The most-restrictive record a value carries (`untrusted` wins), or null. */
function taintOf(value) {
    const records = scan(value);
    if (records.length === 0) return null;
    return records.find((r) => r.trust !== 'verified') || records[0];
}

/** True when any part of the value is untrusted. Unmarked reads as false. */
function isTainted(value) {
    return scan(value).some((r) => r.trust !== 'verified');
}

/** True when the value may authorise an action: unmarked, or operator-verified. */
function authorises(value) {
    return !isTainted(value);
}

/**
 * Wrap content in an explicit carrier. This is the form that survives JSON.
 *
 * @param {*} content
 * @param {{source?: string, trust?: string, fetchedAt?: number, sessionId?: string, verifiedBy?: string}} opts
 * @returns {{schema: string, taint: object, value: *}}
 */
function carrier(content, opts) {
    return Object.freeze({
        schema: SCHEMA,
        taint: _record(opts),
        value: content
    });
}

/** `carrier()` under the name the issue asks for. */
function mark(content, opts) {
    return carrier(content, opts);
}

/** The content inside a carrier (or the value itself when it is not one). */
function unwrap(value) {
    let inner = value;
    let guard = 0;
    while (_isCarrier(inner) && guard++ < 16) inner = inner.value;
    return inner;
}

/**
 * Mark an EXISTING object in place: non-enumerable symbol property + WeakSet.
 * The object is returned, so a call site reads `return markInPlace(x, ...)`.
 * A frozen object cannot take the property; the WeakSet entry still holds, and
 * the caller that needs it to cross a boundary must use `carrier()` instead.
 */
function markInPlace(value, opts) {
    if (!value || typeof value !== 'object') {
        throw _input('taint: markInPlace needs an object (use carrier() for a primitive)', {
            type: typeof value
        });
    }
    const record = _record(opts);
    _identities.add(value);
    try {
        Object.defineProperty(value, MARK, {
            value: record, enumerable: false, writable: true, configurable: true
        });
    } catch (e) {
        // Frozen or non-extensible: identity (above) is the only marker.
    }
    return value;
}

/**
 * The operator's out-of-band re-statement: the same intent, stated again by a
 * named party, is authority. Returns a NEW verified carrier; the original stays
 * tainted, so nothing is cleared behind the operator's back.
 *
 * @param {*} value
 * @param {{by: string, at?: number}} opts - `by` names the operator/re-stater.
 */
function verify(value, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    if (typeof o.by !== 'string' || !o.by.trim()) {
        throw _input('taint: verify needs the party who re-stated the intent (`by`)', {
            reason: 'out-of-band re-statement must be attributable'
        });
    }
    const prior = taintOf(value);
    return carrier(unwrap(value), {
        source: prior ? prior.source : 'operator',
        trust: 'verified',
        fetchedAt: o.at,
        verifiedBy: o.by
    });
}

/**
 * The runtime law. A value that carries untrusted content cannot be the reason
 * a privileged call happens.
 *
 * @param {*} value - the content the call's authority derives from
 * @param {string} action - what is being authorised (named in the refusal)
 * @returns {{ok: true, action: string, tainted: 0, sources: string[]}}
 * @throws {VantError} E_TAINT_AUTHORITY when any part is untrusted
 */
function assertAuthority(value, action) {
    const bad = scan(value).filter((r) => r.trust !== 'verified');
    const named = typeof action === 'string' && action.trim() ? action.trim() : 'this action';
    if (bad.length === 0) {
        return Object.freeze({ ok: true, action: named, tainted: 0, sources: Object.freeze([]) });
    }
    const sources = [...new Set(bad.map((r) => r.source))];
    throw new VantError(
        'taint: ' + named + ' may not be authorised by untrusted content (' + sources.join(', ') + ')',
        {
            code: CODES.E_TAINT_AUTHORITY,
            statusCode: 403,
            details: { action: named, tainted: bad.length, sources }
        }
    );
}

/**
 * What an audit row records about a value: counts and source names, never the
 * content. A redaction that quotes the secret into the trail is not a redaction.
 */
function auditFields(value) {
    const records = scan(value);
    const bad = records.filter((r) => r.trust !== 'verified');
    return Object.freeze({
        tainted: bad.length,
        verified: records.length - bad.length,
        sources: Object.freeze([...new Set(records.map((r) => r.source))])
    });
}

/** `web:<host>` for a URL, or `web:unknown` when it will not parse. */
function fromUrl(url) {
    try {
        const parsed = new URL(String(url));
        return 'web:' + (parsed.hostname || 'unknown');
    } catch (e) {
        return 'web:unknown';
    }
}

/** A carrier for a fetched body. The ingest seam's one-liner. */
function fromFetch(url, content, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    return carrier(content, { source: o.source || fromUrl(url), trust: 'untrusted', fetchedAt: o.fetchedAt });
}

module.exports = {
    SCHEMA,
    TRUST,
    CARRY,
    MARK,
    mark,
    carrier,
    markInPlace,
    unwrap,
    scan,
    taintOf,
    isTainted,
    authorises,
    assertAuthority,
    verify,
    auditFields,
    fromUrl,
    fromFetch
};
