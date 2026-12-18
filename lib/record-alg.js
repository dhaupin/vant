'use strict';

/**
 * Record algorithm identifiers and dispatch — vant#595, vant#578.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every signed record in the tree named its key (a principal) but not its
 * ALGORITHM. A verifier therefore had to assume "ed25519, today's choice".
 * That works until the day an algorithm must change: a deprecation, a break,
 * or post-quantum migration. On that day the tree holds one population of
 * records and one verifier that can only accept one of them, so the migration
 * is a flag day that invalidates history — unacceptable for evidence.
 *
 * This module is the one place that says WHICH algorithm a record carries and
 * HOW to check it:
 *
 *   - `seal(principal, body, { alg })` returns `{ alg, kid, sig }` for a
 *     record. The signature covers the body WITH `alg` and `kid` bound into
 *     it (`bindBody`), so neither field can be edited or stripped without
 *     breaking the signature — a downgrade is a failed verification.
 *   - `verifySealed({ record, body, pem })` DISPATCHES on `record.alg`:
 *       unknown id  -> `E_ALG_UNKNOWN`, nothing is verified (fail closed)
 *       unsupported -> `E_ALG_UNAVAILABLE` (no provider in this build)
 *       deprecated  -> accepted only inside the transition window
 *       no `alg`    -> accepted only inside the documented legacy window
 *                      (`E_ALG_REQUIRED` after it)
 *       `kid` present and not the pinned key's -> `E_ALG_KID_MISMATCH`
 *   - `registerAlgorithm(id, impl)` plugs an implementation in (the hybrid
 *     second half today; a real ML-DSA library when one is available).
 *
 * vant#578 (post-quantum readiness): `ml-dsa-65` is REGISTERED and has NO
 * provider in this build. A record that claims it is refused with
 * `E_ALG_UNAVAILABLE` — never silently verified as if it were ed25519. The
 * hybrid id `ed25519+ml-dsa-65` carries both signatures and verifies only
 * when BOTH verify; it cannot be signed unless `VANT_ALG_HYBRID=1` and a
 * provider is registered for the second half. That is honest availability:
 * the ids, the dispatch, the downgrade protection and the dual-verify path
 * are real today; the PQ primitive is the missing part, and the absence is
 * loud.
 *
 * LEGACY WINDOW: a record with no `alg` (every record written before this
 * module) is accepted until `VANT_ALG_LEGACY_UNTIL` (default 2027-06-30,
 * documented in docs/security/crypto-agility.md). After that date the same
 * record refuses `E_ALG_REQUIRED`. An unparseable date closes the window —
 * a typo must not reopen the past.
 */

const hash = require('./hash');
const errors = require('./error');
const agentKeys = require('./agent-keys');

const KIND = { SIGNATURE: 'signature', MAC: 'mac', AEAD: 'aead' };

const DEFAULT_LEGACY_UNTIL = '2027-06-30';

/**
 * The registry. `status` is the DEFAULT; a registered provider overrides
 * `unsupported` for the ids it implements. `DEPRECATED` names ids that are
 * still verifiable but must not be minted outside the transition window.
 */
const ALGORITHMS = {
    'ed25519': {
        kind: KIND.SIGNATURE,
        status: 'current',
        note: 'Ed25519 over the canonical encoder (lib/agent-keys.sign/verify)'
    },
    'ml-dsa-65': {
        kind: KIND.SIGNATURE,
        status: 'unsupported',
        note: 'ML-DSA-65 (FIPS 204). No provider ships in this build; a record claiming it is refused.'
    },
    'ed25519+ml-dsa-65': {
        kind: KIND.SIGNATURE,
        status: 'current',
        hybrid: true,
        note: 'Both halves must verify; needs a provider for the ML-DSA-65 half.'
    },
    'hs256': {
        kind: KIND.MAC,
        note: 'HMAC-SHA256 over the canonical encoder (lib/encrypt.hmacSign)',
        status: 'current'
    },
    'aes-256-gcm': {
        kind: KIND.AEAD,
        note: 'AES-256-GCM (lib/encrypt.Encrypt)',
        status: 'current'
    }
};

// Ids that may still verify during a transition but must not be minted after
// the window. Empty today: no algorithm has been retired yet.
const DEPRECATED = new Set();

/** Own-property lookup. `ALGORITHMS['__proto__']` answers Object.prototype (a
 *  TRUTHY non-entry), so a bare index turns a garbage id into a bogus
 *  descriptor: `statusOf` returned `undefined` (not 'unknown') and `seal` went
 *  on to MINT a record stamped with an id no verifier can ever accept —
 *  the opposite of this module's guarantee (vant#773). */
function _entry(id) {
    return typeof id === 'string' && Object.prototype.hasOwnProperty.call(ALGORITHMS, id)
        ? ALGORITHMS[id]
        : null;
}

// alg id -> { sign(body, principal), verify(pem, body, sig) }
const _providers = new Map();

function coded(code, message, details) {
    return new errors.VantError(message, { code, retryable: false, details });
}

/** Register (or replace) a provider for an algorithm id. */
function registerAlgorithm(id, impl) {
    if (typeof id !== 'string' || !id) return false;
    if (!impl || typeof impl.verify !== 'function') return false;
    _providers.set(id, impl);
    if (!_entry(id)) {
        ALGORITHMS[id] = { kind: KIND.SIGNATURE, status: 'current', note: 'registered provider' };
    }
    return true;
}

/** Test seam: drop providers registered at runtime. */
function unregisterAlgorithm(id) {
    return _providers.delete(id);
}

/**
 * Mark an id deprecated: still verifiable, never minted once the transition
 * window closes. The operator-facing transition control for a future
 * migration; no algorithm is deprecated today.
 */
function deprecate(id) {
    if (typeof id !== 'string' || !id || !_entry(id)) return false;
    DEPRECATED.add(id);
    return true;
}

/** Test seam: undo `deprecate`. */
function undeprecate(id) {
    return DEPRECATED.delete(id);
}

/** True when a provider answers for `id` (the hybrid's second half today). */
function hasProvider(id) {
    const impl = _providers.get(id);
    return !!(impl && typeof impl.verify === 'function');
}

/**
 * 'current' | 'deprecated' | 'unsupported' | 'unknown' for an id.
 * A hybrid is 'unsupported' until its second half has a provider: a verifier
 * that cannot check both halves must not report the record as sound.
 */
function statusOf(id) {
    if (typeof id !== 'string' || !id) return 'unknown';
    const entry = _entry(id);
    if (!entry) return 'unknown';
    if (DEPRECATED.has(id)) return 'deprecated';
    if (entry.hybrid) {
        // A hybrid is verifiable only when its SECOND half has a provider: the
        // first half (ed25519) is always here. Without it the id is
        // `unsupported`, and `verifySealed` refuses — never a one-half check
        // reported as a hybrid pass.
        return hasProvider('ml-dsa-65') ? 'current' : 'unsupported';
    }
    if (hasProvider(id)) return 'current';
    return entry.status;
}

/** Algorithm entry (copy), or null. */
function algorithm(id) {
    const entry = _entry(id);
    if (!entry) return null;
    return { id, kind: entry.kind, status: statusOf(id), hybrid: !!entry.hybrid, note: entry.note || null };
}

/** Every registered id with its default status (for docs and status pages). */
function describe() {
    return Object.keys(ALGORITHMS).sort().map((id) => algorithm(id));
}

/**
 * The documented legacy window. `open` is false when the date has passed OR
 * the configured date is unparseable: a typo must not reopen the past.
 */
function legacyWindow(nowMs) {
    const raw = process.env.VANT_ALG_LEGACY_UNTIL;
    const configured = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_LEGACY_UNTIL;
    const until = Date.parse(configured + 'T23:59:59.999Z');
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const valid = Number.isFinite(until);
    return {
        until: configured,
        default: configured === DEFAULT_LEGACY_UNTIL,
        valid,
        open: valid && now <= until,
        stale: valid ? now > until : true
    };
}

/** Key id for a PEM public key — a digest, never key material. */
function keyId(pem) {
    if (typeof pem !== 'string' || !pem) return null;
    try { return 'sha256:' + hash.sha256(pem).slice(0, 16); } catch (e) { return null; }
}

/** The exact bytes a seal covers: the body WITH `alg` and `kid` bound in. */
function bindBody(body, alg, kid) {
    const out = Object.assign({}, body);
    out.alg = alg;
    if (kid) out.kid = kid;
    return out;
}

function _hybridOn() {
    return process.env.VANT_ALG_HYBRID === '1';
}

/**
 * Sign a record body. Returns `{ alg, kid, sig }` — sig is a string for a
 * single algorithm and `{ ed25519, 'ml-dsa-65' }` for the hybrid.
 * Throws typed: an unknown, unsupported or deprecated-outside-window
 * algorithm is never minted, and a missing local key is a refusal (never a
 * silently unsigned record).
 */
function seal(principal, body, opts = {}) {
    const alg = opts.alg === undefined ? 'ed25519' : opts.alg;
    const status = statusOf(alg);
    if (status === 'unknown') {
        throw coded('E_ALG_UNKNOWN', 'record-alg: refusing to sign with unknown algorithm ' + JSON.stringify(String(alg).slice(0, 40)));
    }
    if (status === 'unsupported') {
        throw coded('E_ALG_UNAVAILABLE', 'record-alg: algorithm ' + alg + ' has no provider in this build — refusing to mint a record a verifier cannot check');
    }
    if (status === 'deprecated' && !legacyWindow().open) {
        throw coded('E_ALG_DEPRECATED', 'record-alg: algorithm ' + alg + ' is deprecated and the transition window is closed');
    }
    const hybrid = !!(_entry(alg) && _entry(alg).hybrid);
    if (hybrid && !_hybridOn()) {
        throw coded('E_ALG_DISABLED', 'record-alg: hybrid signing needs VANT_ALG_HYBRID=1 (a hybrid record cannot be produced by accident)');
    }
    let pem = null;
    try {
        const kp = agentKeys.getKeyPair(principal);
        pem = kp ? kp.publicKey : null;
        if (!pem) {
            const made = agentKeys.ensure(principal);
            pem = made ? made.publicKey : null;
        }
    } catch (e) {
        throw coded('E_ALG_NO_KEY', 'record-alg: no usable local key for ' + JSON.stringify(String(principal).slice(0, 64)) + ' (' + e.code + ')');
    }
    if (!pem) {
        throw coded('E_ALG_NO_KEY', 'record-alg: no usable local key for ' + JSON.stringify(String(principal).slice(0, 64)));
    }
    const kid = keyId(pem);
    const bytes = bindBody(body, alg, kid);
    if (hybrid) {
        const sig = { ed25519: null, 'ml-dsa-65': null };
        sig.ed25519 = agentKeys.sign(principal, bytes);
        const impl = _providers.get('ml-dsa-65');
        if (impl && typeof impl.sign === 'function') {
            try { sig['ml-dsa-65'] = impl.sign({ body: bytes, principal, pem }); } catch (e) { sig['ml-dsa-65'] = null; }
        }
        if (typeof sig.ed25519 !== 'string' || !sig.ed25519 || typeof sig['ml-dsa-65'] !== 'string' || !sig['ml-dsa-65']) {
            throw coded('E_ALG_UNAVAILABLE', 'record-alg: hybrid signing needs BOTH halves; the ML-DSA-65 half is unavailable');
        }
        return { alg, kid, sig };
    }
    const simple = agentKeys.sign(principal, bytes);
    if (typeof simple !== 'string' || !simple) {
        throw coded('E_ALG_NO_KEY', 'record-alg: the signing lane answered nothing for ' + JSON.stringify(String(principal).slice(0, 64)));
    }
    return { alg, kid, sig: simple };
}

/**
 * Verify a sealed record.
 * @param {object} args
 * @param {object} args.record the wire record (carries alg / kid / sig)
 * @param {object} args.body the body the caller reconstructs from the record
 * @param {string} args.pem the pinned public key to check against
 * @param {boolean} [args.allowLegacy] false refuses a record with no `alg`
 * @returns {{ok:boolean, alg:(string|null), kid:(string|null), legacy:boolean, reason:string|null, code:(string|null)}}
 */
function verifySealed({ record, body, pem, allowLegacy } = {}) {
    const out = { ok: false, alg: null, kid: null, legacy: false, reason: null, code: null };
    if (!record || typeof record !== 'object') { out.reason = 'no-record'; return out; }
    if (typeof pem !== 'string' || !pem) { out.reason = 'no-key'; out.code = 'E_ALG_NO_KEY'; return out; }
    const alg = record.alg;
    if (alg === undefined || alg === null || alg === '') {
        const window = legacyWindow();
        if (allowLegacy === false || !window.open) {
            out.reason = window.open ? 'legacy-refused' : 'alg-missing-window-closed';
            out.code = 'E_ALG_REQUIRED';
            return out;
        }
        if (typeof record.sig !== 'string' || !record.sig) { out.reason = 'unsigned'; return out; }
        out.legacy = true;
        out.ok = agentKeys.verify(pem, body, record.sig) === true;
        out.reason = out.ok ? null : 'bad-signature';
        return out;
    }
    const status = statusOf(alg);
    out.alg = alg;
    if (status === 'unknown') {
        out.reason = 'unknown-alg';
        out.code = 'E_ALG_UNKNOWN';
        return out;
    }
    if (status === 'unsupported') {
        out.reason = 'alg-unavailable';
        out.code = 'E_ALG_UNAVAILABLE';
        return out;
    }
    if (status === 'deprecated' && !legacyWindow().open) {
        out.reason = 'alg-deprecated';
        out.code = 'E_ALG_DEPRECATED';
        return out;
    }
    const expected = keyId(pem);
    if (record.kid !== undefined && record.kid !== null && record.kid !== '') {
        out.kid = record.kid;
        if (record.kid !== expected) {
            out.reason = 'bad-kid';
            out.code = 'E_ALG_KID_MISMATCH';
            return out;
        }
    }
    const bytes = bindBody(body, alg, record.kid === undefined ? null : record.kid);
    if (_entry(alg) && _entry(alg).hybrid) {
        const sig = record.sig;
        if (!sig || typeof sig !== 'object' || typeof sig.ed25519 !== 'string' || typeof sig['ml-dsa-65'] !== 'string') {
            out.reason = 'hybrid-half-missing';
            out.code = 'E_ALG_UNAVAILABLE';
            return out;
        }
        const impl = _providers.get('ml-dsa-65');
        if (!impl || typeof impl.verify !== 'function') {
            out.reason = 'alg-unavailable';
            out.code = 'E_ALG_UNAVAILABLE';
            return out;
        }
        const first = agentKeys.verify(pem, bytes, sig.ed25519) === true;
        let second = false;
        try { second = impl.verify({ body: bytes, sig: sig['ml-dsa-65'], pem }) === true; } catch (e) { second = false; }
        if (!first || !second) {
            out.reason = !first ? 'bad-signature' : 'bad-signature-pq';
            return out;
        }
        out.ok = true;
        return out;
    }
    if (_entry(alg) && _entry(alg).kind !== KIND.SIGNATURE) {
        out.reason = 'not-a-signature-record';
        out.code = 'E_ALG_KIND';
        return out;
    }
    const impl = _providers.get(alg);
    if (impl && typeof impl.verify === 'function') {
        let ok = false;
        try { ok = impl.verify({ body: bytes, sig: record.sig, pem }) === true; } catch (e) { ok = false; }
        out.ok = ok;
        out.reason = ok ? null : 'bad-signature';
        return out;
    }
    if (alg === 'ed25519') {
        if (typeof record.sig !== 'string' || !record.sig) { out.reason = 'unsigned'; return out; }
        out.ok = agentKeys.verify(pem, bytes, record.sig) === true;
        out.reason = out.ok ? null : 'bad-signature';
        return out;
    }
    out.reason = 'alg-unavailable';
    out.code = 'E_ALG_UNAVAILABLE';
    return out;
}

module.exports = {
    KIND,
    ALGORITHMS,
    DEFAULT_LEGACY_UNTIL,
    registerAlgorithm,
    unregisterAlgorithm,
    deprecate,
    undeprecate,
    hasProvider,
    statusOf,
    algorithm,
    describe,
    legacyWindow,
    keyId,
    bindBody,
    seal,
    verifySealed
};
