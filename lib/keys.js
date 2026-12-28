'use strict';
/**
 * Purpose-bound key hierarchy (vant#597).
 *
 * THE DEFECT. Every secret in this tree is "a string in config", and nothing
 * says which string is allowed to do which job. `VANT_TOKEN_SECRET` signs auth
 * tokens (HMAC-SHA256), the crew bus signs envelopes with its own HMAC secret,
 * `VANT_STORAGE_KEY` derives the at-rest key, and the ed25519/RSA keys sign
 * agent material. Reuse one string for two of those and the tree does not
 * notice - measured: `Encrypt.signToken(payload, S)` and
 * `Encrypt.hmacSign(body, S)` both succeed with the SAME `S`, so one leak is
 * both a token forgery and a bus envelope forgery.
 *
 * THE HIERARCHY this module gives an install:
 *
 *   root key            a secret the caller holds (optional, not an env var today)
 *     -> purpose keys    HKDF-SHA256(root, info="vant:purpose:<purpose>")
 *                          token | bus | storage | sign | audit-head
 *     -> key ids         `kid_<12 hex>` - a PUBLIC label for logs and audit
 *                          rows, derived from the purpose key, never the key
 *
 * A purpose key is either its OWN material (`VANT_TOKEN_SECRET`,
 * `VANT_STORAGE_KEY`, `VANT_AUDIT_HEAD_SECRET`, a bus secret handed to
 * `configure()`, a signing key file) or DERIVED from the root. Both are fine;
 * the same material under two purposes is not.
 *
 * The audit-head purpose is optional: when `VANT_AUDIT_HEAD_SECRET` is unset,
 * legacy installs keep MAC-ing the audit head and offsite anchor with
 * `VANT_TOKEN_SECRET` (see `resolveAuditHeadSecret`). That fallback is one
 * shared pair, reported as `shared: true` so doctor can warn; when the
 * dedicated variable is set, an explicit malformed or short value is
 * `invalid: true` and callers FAIL CLOSED instead of falling back.
 *
 * WHAT THIS MODULE DOES NOT DO (stated, not hidden):
 *   - it cannot see a runtime-configured secret by itself. `fromEnv()` reads
 *     the env-sourced purposes; a caller that holds a bus secret or a signing
 *     key passes it as a record. `audit()`/`assertSeparated()` grade whatever
 *     records they are given;
 *   - the boot call lives in `lib/config.js` (`assertKeySeparation()`) and is
 *     invoked by both boot doors, `lib/vant.js` init and `lib/boot.js` init,
 *     before any state moves. This module still does not call itself at boot:
 *     the wiring names the environment, and the module stays a pure rule;
 *   - it does not put a `kid` on a ciphertext record. Records carry the KDF
 *     parameters (vant#598); an algorithm/key id per record is #595's scope.
 *
 * No secret material is ever returned by `audit()`, logged, or put in an error
 * message. A `kid` is a one-way label.
 */

const crypto = require('crypto');
const errors = require('./error');
const hash = require('./hash');

/** The purposes the issue names, plus the dedicated audit-head MAC purpose. */
const PURPOSES = Object.freeze(['token', 'bus', 'storage', 'sign', 'audit-head']);

/**
 * The env vars that source a purpose key TODAY. A var that no code reads would
 * be a fiction, so this table lists only the real ones; `bus` and `sign` are
 * runtime values a caller passes as records.
 */
const ENV_SOURCES = Object.freeze({
    token: 'VANT_TOKEN_SECRET',
    storage: 'VANT_STORAGE_KEY',
    'audit-head': 'VANT_AUDIT_HEAD_SECRET'
});

const AUDIT_HEAD_ENV = 'VANT_AUDIT_HEAD_SECRET';
const AUDIT_HEAD_REQUIRE_DEDICATED_ENV = 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED';
const AUDIT_HEAD_MIN_LENGTH = 16;

const HKDF_HASH = 'sha256';
const KEY_LEN = 32;
const INFO_PREFIX = 'vant:purpose:';
const PURPOSE_PATTERN = /^[a-z][a-z0-9:_-]{0,63}$/;

function _refuse(message, details) {
    return new errors.VantError(message, {
        code: errors.CODES.ENCRYPT_KEY_INVALID,
        retryable: false,
        details
    });
}

/** A material is a non-empty string. Buffers are accepted and hex-encoded. */
function _material(value) {
    if (typeof value === 'string' && value.length > 0) return value;
    if (Buffer.isBuffer(value) && value.length > 0) return value.toString('hex');
    return null;
}

/**
 * Turn an array of `{purpose, material, source?}` or a `{purpose: material}`
 * map into normalised records. An absent/empty material is skipped, not an
 * error: an install without a storage key is not an install with a collision.
 */
function normalize(records) {
    const out = [];
    if (!records) return out;
    const list = Array.isArray(records)
        ? records
        : Object.keys(records).map((purpose) => ({ purpose, material: records[purpose] }));
    for (const record of list) {
        if (!record || typeof record !== 'object') continue;
        const purpose = String(record.purpose || '').trim();
        const material = _material(record.material);
        if (!purpose || !material) continue;
        if (!PURPOSE_PATTERN.test(purpose) && purpose !== 'root') {
            throw _refuse('keys: a purpose must match ' + PURPOSE_PATTERN.source + ', got ' +
                JSON.stringify(purpose.slice(0, 40)), { purpose: String(purpose).slice(0, 40) });
        }
        out.push({
            purpose,
            material,
            source: record.source ? String(record.source).slice(0, 80) : null
        });
    }
    return out;
}

/**
 * A public label for one purpose key: `kid_` + 12 hex of its sha256. Stable,
 * one-way, safe in a log line and an audit row.
 */
function kid(material) {
    const m = _material(material);
    if (!m) throw _refuse('keys.kid requires a non-empty material', {});
    return 'kid_' + hash.sha256(m).slice(0, 12);
}

/**
 * Derive one purpose key from a root secret. Deterministic for a given
 * (root, purpose, label); distinct per purpose and per label, which is the
 * whole point of the HKDF `info` field.
 *
 * @param {string} root - the operator's root secret (never used as a key itself)
 * @param {string} purpose - e.g. 'token' | 'storage'
 * @param {{label?:string, salt?:string|Buffer}} [opts]
 * @returns {string} 64 hex characters (32 bytes)
 */
function derive(root, purpose, opts = {}) {
    if (typeof root !== 'string' || root.length === 0) {
        throw _refuse('keys.derive requires a non-empty root secret', {});
    }
    if (typeof purpose !== 'string' || !PURPOSE_PATTERN.test(purpose)) {
        throw _refuse('keys.derive requires a purpose matching ' + PURPOSE_PATTERN.source, {
            purpose: String(purpose).slice(0, 40)
        });
    }
    const label = opts.label === undefined || opts.label === null ? '' : String(opts.label);
    if (label.length > 64) throw _refuse('keys.derive label is at most 64 characters', {});
    const info = INFO_PREFIX + purpose + (label ? ':' + label : '');
    const salt = opts.salt === undefined || opts.salt === null ? Buffer.alloc(0) : opts.salt;
    // node returns an ArrayBuffer; Buffer.from() normalises across runtimes.
    const out = crypto.hkdfSync(HKDF_HASH, Buffer.from(root, 'utf8'), Buffer.from(salt), Buffer.from(info, 'utf8'), KEY_LEN);
    return Buffer.from(out).toString('hex');
}

/**
 * Resolve the secret used to MAC the audit chain head and offsite anchor.
 *
 * `VANT_AUDIT_HEAD_SECRET` is the dedicated key. If it is PRESENT it must be a
 * non-empty string of at least 16 characters; a short, empty or non-string
 * explicit value is `invalid: true` with `secret: null`, and callers must fail
 * closed rather than silently fall back to the bearer-token secret. If it is
 * ABSENT, legacy installs fall back to a valid `VANT_TOKEN_SECRET` (`shared:
 * true`); with neither valid secret the answer is `secret: null` (unverifiable
 * anchors, the pre-round-59 posture). Never returns secret material in an error.
 */
/**
 * T1195-VANT-7G5NQ: opt-in strict policy for the audit-head key. 1/true
 * requires a dedicated VANT_AUDIT_HEAD_SECRET and refuses the shared token
 * fallback; 0/false/unset keeps the legacy fallback; anything else fails
 * closed. Read literally so the env inventory can see it.
 */
function auditHeadRequireDedicated(env) {
    const e = (env === undefined || env === null)
        ? { VANT_AUDIT_HEAD_REQUIRE_DEDICATED: process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED }
        : env;
    const raw = e[AUDIT_HEAD_REQUIRE_DEDICATED_ENV];
    if (raw === undefined || raw === null) return { required: false, invalid: false, reason: null };
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (value === '1' || value === 'true') return { required: true, invalid: false, reason: null };
    if (value === '0' || value === 'false') return { required: false, invalid: false, reason: null };
    const shown = typeof raw === 'string' && raw.length > 40 ? raw.slice(0, 40) + '...' : raw;
    return {
        required: false,
        invalid: true,
        reason: AUDIT_HEAD_REQUIRE_DEDICATED_ENV + ' must be 1, true, 0 or false, got ' + String(JSON.stringify(shown))
    };
}

function resolveAuditHeadSecret(env) {
    // Literal reads keep the env inventory truthful; callers may pass an
    // explicit env object (tests and helpers) without touching process.env.
    const e = (env === undefined || env === null)
        ? {
            VANT_AUDIT_HEAD_SECRET: process.env.VANT_AUDIT_HEAD_SECRET,
            VANT_TOKEN_SECRET: process.env.VANT_TOKEN_SECRET,
            VANT_AUDIT_HEAD_REQUIRE_DEDICATED: process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED
        }
        : env;
    const policy = auditHeadRequireDedicated(e);
    if (policy.invalid) {
        return {
            secret: null,
            source: 'audit-head',
            shared: false,
            invalid: true,
            strict: true,
            reason: policy.reason
        };
    }
    const explicit = Object.prototype.hasOwnProperty.call(e, AUDIT_HEAD_ENV) && e[AUDIT_HEAD_ENV] !== undefined;
    if (explicit) {
        const raw = e[AUDIT_HEAD_ENV];
        if (typeof raw !== 'string' || raw.length < AUDIT_HEAD_MIN_LENGTH || raw.trim().length === 0) {
            return {
                secret: null,
                source: 'audit-head',
                shared: false,
                invalid: true,
                strict: policy.required,
                reason: AUDIT_HEAD_ENV + ' must be a non-empty string of at least ' + AUDIT_HEAD_MIN_LENGTH + ' characters'
            };
        }
        return { secret: raw, source: 'audit-head', shared: false, invalid: false, strict: policy.required, reason: null };
    }
    if (policy.required) {
        return {
            secret: null,
            source: 'required',
            shared: false,
            invalid: true,
            strict: true,
            reason: AUDIT_HEAD_REQUIRE_DEDICATED_ENV + ' requires a dedicated ' + AUDIT_HEAD_ENV + '; refusing the shared VANT_TOKEN_SECRET fallback'
        };
    }
    const token = e.VANT_TOKEN_SECRET;
    if (typeof token === 'string' && token.length >= AUDIT_HEAD_MIN_LENGTH) {
        return { secret: token, source: 'token', shared: true, invalid: false, strict: false, reason: null };
    }
    return { secret: null, source: null, shared: false, invalid: false, strict: false, reason: null };
}

/**
 * The records an install's ENVIRONMENT declares: the purpose keys with a real
 * env source. A runtime secret (the crew bus, a signing key file) and a root
 * are the caller's to add as records. `VANT_AUDIT_HEAD_SECRET` is included only
 * when it is set; when unset the legacy token fallback is deliberately not a
 * second purpose record (it is the same material, reported by
 * `resolveAuditHeadSecret().shared`).
 *
 * There is deliberately NO env name for the root: an env var that no code
 * registers and no boot path reads would be a fiction, and `lib/config.js` is
 * the place that would have to declare it. When the boot wiring lands, the root
 * gets its name there and this function grows one line.
 */
function fromEnv(env = process.env) {
    const e = env || {};
    const records = [];
    for (const purpose of Object.keys(ENV_SOURCES)) {
        const name = ENV_SOURCES[purpose];
        if (_material(e[name])) records.push({ purpose, material: e[name], source: name });
    }
    return records;
}

/**
 * Grade a set of key records. `ok` is false when one material serves more than
 * one purpose, or when the root material is also used as a purpose key (a root
 * that doubles as a working key is not a root).
 *
 * @param {Array|object} records
 * @returns {{ok:boolean, checked:number, keys:Array, collisions:Array}}
 */
function audit(records) {
    const rows = normalize(records);
    const byMaterial = new Map();
    for (const row of rows) {
        const id = hash.sha256(row.material);
        if (!byMaterial.has(id)) byMaterial.set(id, []);
        byMaterial.get(id).push(row);
    }
    const collisions = [];
    for (const [, group] of byMaterial) {
        if (group.length < 2) continue;
        collisions.push({
            kid: kid(group[0].material),
            purposes: group.map((r) => r.purpose),
            sources: group.map((r) => r.source)
        });
    }
    const root = rows.find((r) => r.purpose === 'root');
    if (root) {
        for (const row of rows) {
            if (row.purpose === 'root') continue;
            if (hash.sha256(row.material) === hash.sha256(root.material)) {
                // A root that equals a purpose key is already in `collisions`
                // above; this entry names WHY it is refused.
                const known = collisions.some((c) => c.purposes.indexOf('root') !== -1);
                if (!known) {
                    collisions.push({ kid: kid(root.material), purposes: ['root', row.purpose], sources: [root.source, row.source] });
                }
            }
        }
    }
    return {
        ok: collisions.length === 0,
        checked: rows.length,
        keys: rows.map((r) => ({ purpose: r.purpose, source: r.source, kid: kid(r.material) })),
        collisions
    };
}

/**
 * The config-validation form: audit, then REFUSE typed when two purposes share
 * one material. Intended to be called once on the resolved config (the one-line
 * wiring in `lib/config.js` that #597 still tracks); also safe to call from a
 * health probe or a test.
 *
 * @param {Array|object} records
 * @returns {object} the audit verdict when ok
 * @throws {VantError} ENCRYPT_KEY_INVALID, with the colliding purposes named
 *                     and no secret material in the message or details
 */
function assertSeparated(records) {
    const verdict = audit(records);
    if (!verdict.ok) {
        const named = verdict.collisions
            .map((c) => c.purposes.join(' = ') + (c.sources.some(Boolean) ? ' (' + c.sources.filter(Boolean).join(', ') + ')' : ''))
            .join('; ');
        throw new errors.VantError(
            'keys: one secret is used for more than one purpose (' + named + ')' +
            ' - use distinct keys, or derive a purpose key with keys.derive(root, purpose)',
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { collisions: verdict.collisions } });
    }
    return verdict;
}

module.exports = {
    PURPOSES,
    ENV_SOURCES,
    AUDIT_HEAD_ENV,
    AUDIT_HEAD_REQUIRE_DEDICATED_ENV,
    AUDIT_HEAD_MIN_LENGTH,
    auditHeadRequireDedicated,
    normalize,
    kid,
    derive,
    fromEnv,
    resolveAuditHeadSecret,
    audit,
    assertSeparated
};
