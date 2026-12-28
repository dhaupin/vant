/**
 * Model provenance (vant#631)
 *
 * THE GAP: an audit row records the actor, the action and the verdict. It does
 * not say which model, provider or model version produced the reasoning behind
 * an agent action. A model upgrade is then a silent behaviour change in a
 * system that claims determinism: an incident cannot answer "what changed?",
 * and conformance cannot answer "how was this decided?".
 *
 * WHAT VANT CAN HONESTLY KNOW: vant is the memory and operating layer; it does
 * not call a language model itself, so it cannot observe the model that
 * reasoned. The agent that reasons must DECLARE its model on the row it writes,
 * and this module makes that declaration a checked, recorded fact:
 *
 *   - `normalize()` accepts one strict shape and refuses anything else with
 *     `E_MODEL_PROVENANCE_INVALID`, so a row cannot carry a blank provider or
 *     an object shape nobody can read later.
 *   - `observe()` pins the first identity it sees per provider in
 *     `<brain>/state/model-pins.json`, and reports a DRIFT when a later row
 *     changes the model, modelVersion or promptTemplateId for that provider.
 *     Unset version/template fields normalise to null, so adding or removing
 *     one is also drift.
 *   - `lib/audit.js log()` calls `observe()` whenever a payload carries
 *     `provenance`, stores the normalized object INSIDE `data` (which the row
 *     digest already covers), and appends a `model:drift` row before the row
 *     that revealed the change.
 *
 * RESIDUAL, stated: a caller or declared provenance is self-attestation, so
 * strict policy (the default) refuses it; an explicit
 * VANT_MODEL_GATEWAY_REQUIRED=0 opts into the legacy self-attested policy.
 * The ledger proves the claim was made, by whom and when; it cannot prove the
 * provider served that version. A gateway that terminates the model call can
 * stamp the resolved version into the row (source: 'gateway'): it signs the
 * canonical bytes of {provider, model, modelVersion, promptTemplateId,
 * responseSha256?, source: 'gateway'} with either HMAC-SHA256 under a configured
 * shared gateway key or Ed25519 under a key whose public half is pinned in
 * VANT_MODEL_GATEWAY_PUBLIC_KEYS. A gateway may also bind the exact response
 * bytes by adding responseSha256 (64 lowercase hex, from responseDigest()) to
 * the signed object; it rides the normalized row and attestation without
 * becoming part of the model pin identity or causing drift. Existing untied
 * attestations keep the original canonical bytes and still verify only under
 * the explicit legacy policy (VANT_MODEL_GATEWAY_REQUIRED=0).
 *
 * A provider that signs its own response can stamp source: 'provider' with
 * responseSha256 (always required) and an Ed25519 attestation {alg, kid?,
 * signature} over the canonical bytes of {provider, model, modelVersion,
 * promptTemplateId, responseSha256, source: 'provider'}. Vant verifies it
 * against pinned Ed25519 public keys in VANT_MODEL_PROVIDER_PUBLIC_KEYS (raw
 * base64 32-byte or PEM SPKI, rotating by kid, with optional
 * VANT_MODEL_PROVIDER_KID pinning); malformed keys, unknown kids, missing
 * response binding or bad signatures refuse typed. `signProviderResponse()`
 * and `signGatewayResponse()` build these response-bound attestations from a
 * caller-supplied key, and `vant model sign` exposes the same flow; stock
 * providers must call the helper or sit behind a signing gateway; under the
 * default strict policy an install without pinned provider or gateway keys
 * refuses provenance, and only an explicit VANT_MODEL_GATEWAY_REQUIRED=0
 * falls back to self-attested declarations. Vant still only verifies an
 * attestation that is supplied.
 *
 * HMAC: the single VANT_MODEL_GATEWAY_KEY/VANT_MODEL_GATEWAY_KID pair keeps
 * working; VANT_MODEL_GATEWAY_KEYS is a JSON object mapping kid to secret for
 * rotation and takes precedence when set, and an attestation must name a
 * configured kid. Ed25519: attestation.alg is 'ed25519', kid names a configured
 * public key, and attestation.signature is base64 of the 64-byte signature over
 * attestationBytes(). VANT_MODEL_GATEWAY_PUBLIC_KEYS is a JSON object mapping
 * kid to either a base64 raw 32-byte Ed25519 public key or a PEM SPKI public
 * key; rotation is per kid and VANT_MODEL_GATEWAY_KID pins the accepted kid.
 * normalize() REFUSES a gateway provenance whose attestation is missing, does
 * not verify, names a different VANT_MODEL_GATEWAY_KID, or names an unknown or
 * malformed key id. VANT_MODEL_GATEWAY_REQUIRED is strict by default when
 * unset and when set to 1/true: it refuses caller/declared provenance typed
 * and requires a verified, response-bound attestation (source 'gateway' or
 * provider-signed 'provider'); explicit 0/false opts into legacy self-attested
 * provenance and untied gateway attestations, and malformed policy or key
 * values fail closed. Such a row is only as strong as trust in that gateway or
 * provider key; vant itself still calls no model.
 *
 * Pin file shape:
 *
 *   { version: '1.0', pins: { <provider>: { version, provider, model,
 *     modelVersion, promptTemplateId, source, at } } }
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const primitives = require('./primitives');

const VERSION = '1.0';
const E_INVALID = 'E_MODEL_PROVENANCE_INVALID';
const FILE_NAME = 'model-pins.json';
const MAX_FIELD = 200;
const GATEWAY_ALG = 'hmac-sha256';
const GATEWAY_ALG_ED25519 = 'ed25519';
const SIG_RE = /^[0-9a-f]{64}$/i;
const RESPONSE_SHA_RE = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
// Control characters would let a model name forge a log line or a terminal
// verdict; a name is one printable line. This is a SANITISER, so the one lint
// rule that forbids control characters in a regex is disabled HERE, with this
// reason, and nowhere else in the module.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function _invalid(message) {
    const errors = require('./error');
    const err = new errors.VantError('model provenance: ' + message, { code: E_INVALID, retryable: false });
    return err;
}

function _validBrainName(name) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 64 || name.includes('..')) return false;
    try {
        const b = require('./brain');
        if (b && typeof b.isValidBrainName === 'function') return b.isValidBrainName(name) === true;
    } catch (e) { /* fall through to the local rule */ }
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function _brainName(opts = {}) {
    if (opts.brain !== undefined && opts.brain !== null && opts.brain !== '') {
        // A brain name becomes a path segment under models/private. Refuse a
        // traversal or separator here instead of joining it into a path.
        if (!_validBrainName(opts.brain)) throw _invalid('brain must be a plain brain name');
        return opts.brain;
    }
    // The same precedence the state store uses: an explicit pin first, because
    // `currentBrain()` reads persisted state and answers 'vant' under
    // VANT_BRAIN=<other>, which would write the pin into the wrong brain. A pin
    // that is not a plain segment is ignored, as brain.getBrainPath() ignores it.
    const pinned = process.env.VANT_BRAIN;
    if (typeof pinned === 'string' && pinned.trim().length > 0 && _validBrainName(pinned.trim())) {
        return pinned.trim();
    }
    try {
        const b = require('./brain');
        const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
        if (current && _validBrainName(current)) return current;
    } catch (e) { /* no brain module here: the default below is honest */ }
    return 'vant';
}

function _brainPath(opts = {}) {
    const name = _brainName(opts);
    try {
        const b = require('./brain');
        const found = typeof b.resolveBrainPath === 'function' ? b.resolveBrainPath(name) : null;
        if (found && found.path) return found.path;
    } catch (e) { /* fall through to the brains' root */ }
    return path.resolve('models', 'private', name);
}

/** `<brain>/state/model-pins.json` - beside the other durable state files. */
function pinsFile(opts = {}) {
    return path.join(_brainPath(opts), 'state', FILE_NAME);
}

function _text(value, field) {
    if (typeof value !== 'string') {
        throw _invalid(field + ' must be a string, got ' + (value === null ? 'null' : typeof value));
    }
    const text = value.trim();
    if (!text) throw _invalid(field + ' must not be empty');
    if (text.length > MAX_FIELD) throw _invalid(field + ' is longer than ' + MAX_FIELD + ' characters');
    if (CONTROL.test(text)) throw _invalid(field + ' carries a control character');
    return text;
}

function _optional(value, field) {
    if (value === undefined || value === null) return null;
    return _text(value, field);
}

function _responseSha(value) {
    if (typeof value !== 'string' || !RESPONSE_SHA_RE.test(value)) {
        throw _invalid('responseSha256 must be 64 lowercase hex characters');
    }
    return value;
}

/**
 * SHA-256 digest of the exact response bytes a gateway wants to bind into an
 * attestation. Accepts a string (UTF-8), Buffer, ArrayBuffer, typed array, or
 * a JSON value (canonical JSON encoding). Returns 64 lowercase hex characters.
 */
function responseDigest(response) {
    let data;
    if (typeof response === 'string' || Buffer.isBuffer(response)) {
        data = response;
    } else if (response instanceof ArrayBuffer) {
        data = Buffer.from(response);
    } else if (ArrayBuffer.isView(response)) {
        data = Buffer.from(response.buffer, response.byteOffset, response.byteLength);
    } else if (response !== null && typeof response === 'object') {
        try {
            data = require('./state/canonical').encodeJson(response);
        } catch (e) {
            throw _invalid('response is not canonical JSON: ' + ((e && e.message) || e));
        }
    } else {
        throw _invalid('response must be a string, bytes, or a JSON value');
    }
    return require('./hash').sha256(data);
}

/**
 * The canonical bytes a gateway signs for a provenance row.
 *
 * UTF-8 bytes of `canonical.encodeJson({provider, model, modelVersion,
 * promptTemplateId, responseSha256?, source: 'gateway'})` with the two optional
 * identity fields as null when absent and every string trimmed first. The
 * optional responseSha256 (64 lowercase hex) is included only when supplied,
 * so attestations written before response binding keep the same bytes. Key
 * order, trimming and the null placeholders are part of this contract: a
 * gateway signs exactly this value, and any changed field makes the signature
 * verify false.
 */
function attestationBytes(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw _invalid('attestation bytes need an object with provider and model');
    }
    const body = {
        provider: _text(input.provider, 'provider'),
        model: _text(input.model, 'model'),
        modelVersion: _optional(input.modelVersion, 'modelVersion'),
        promptTemplateId: _optional(input.promptTemplateId, 'promptTemplateId'),
        source: 'gateway'
    };
    if (input.responseSha256 !== undefined) body.responseSha256 = _responseSha(input.responseSha256);
    return require('./state/canonical').encodeJson(body);
}

/**
 * The canonical bytes a provider signs for a provider-signed response row.
 *
 * UTF-8 bytes of `canonical.encodeJson({provider, model, modelVersion,
 * promptTemplateId, responseSha256, source: 'provider'})` with the two optional
 * identity fields as null when absent and every string trimmed first.
 * responseSha256 is mandatory here: a provider-signed row always binds the
 * exact response bytes.
 */
function providerAttestationBytes(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw _invalid('provider attestation bytes need an object with provider and model');
    }
    const body = {
        provider: _text(input.provider, 'provider'),
        model: _text(input.model, 'model'),
        modelVersion: _optional(input.modelVersion, 'modelVersion'),
        promptTemplateId: _optional(input.promptTemplateId, 'promptTemplateId'),
        responseSha256: _responseSha(input.responseSha256),
        source: 'provider'
    };
    return require('./state/canonical').encodeJson(body);
}

const GATEWAY_KEYS_ENV = 'VANT_MODEL_GATEWAY_KEYS';
const GATEWAY_PUBLIC_KEYS_ENV = 'VANT_MODEL_GATEWAY_PUBLIC_KEYS';
const GATEWAY_REQUIRED_ENV = 'VANT_MODEL_GATEWAY_REQUIRED';
const PROVIDER_PUBLIC_KEYS_ENV = 'VANT_MODEL_PROVIDER_PUBLIC_KEYS';
const PROVIDER_KID_ENV = 'VANT_MODEL_PROVIDER_KID';

/**
 * Strict gateway policy: unset or 1/true require response-bound gateway or
 * provider provenance and refuse caller/declared self-attestation; explicit
 * 0/false opts into the legacy self-attested policy. Any other value is
 * malformed and fails closed with a typed refusal.
 */
function _gatewayRequired() {
    const raw = process.env.VANT_MODEL_GATEWAY_REQUIRED;
    if (raw === undefined || raw === null) return true;
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
    const shown = typeof raw === 'string' && raw.length > 40 ? raw.slice(0, 40) + '...' : raw;
    throw _invalid(GATEWAY_REQUIRED_ENV + ' must be 1, true, 0 or false, got ' + String(JSON.stringify(shown)));
}

/**
 * Parse VANT_MODEL_GATEWAY_KEYS: a JSON object mapping kid to HMAC secret.
 * Returns { keys, reason }: keys is a null-prototype own map when the value is
 * a usable ring; reason is a non-empty message when the value is set but
 * malformed (fail closed). An absent or empty value answers { keys: null }.
 */
function _parseGatewayKeyRing(raw) {
    if (raw === undefined || raw === null) return { keys: null, reason: null };
    if (typeof raw !== 'string') return { keys: null, reason: GATEWAY_KEYS_ENV + ' must be a JSON object mapping kid to secret' };
    if (raw.trim() === '') return { keys: null, reason: null };
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { keys: null, reason: GATEWAY_KEYS_ENV + ' must be valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { keys: null, reason: GATEWAY_KEYS_ENV + ' must be a JSON object mapping kid to secret' };
    }
    const kids = Object.keys(parsed);
    if (kids.length === 0) {
        return { keys: null, reason: GATEWAY_KEYS_ENV + ' must contain at least one kid-to-secret entry' };
    }
    const keys = Object.create(null);
    for (const kid of kids) {
        const trimmed = kid.trim();
        if (kid !== trimmed || !trimmed || trimmed.length > MAX_FIELD || CONTROL.test(trimmed)) {
            return { keys: null, reason: GATEWAY_KEYS_ENV + ' has an invalid kid key' };
        }
        const secret = parsed[kid];
        if (typeof secret !== 'string' || secret.length === 0) {
            return { keys: null, reason: GATEWAY_KEYS_ENV + ' secret for kid ' + kid + ' must be a non-empty string' };
        }
        keys[trimmed] = secret;
    }
    return { keys, reason: null };
}

/**
 * Resolve the key for one attestation kid. opts.key/opts.kid (used by
 * verifyAttestation callers) win over the environment. Otherwise the key ring
 * VANT_MODEL_GATEWAY_KEYS wins over the legacy single VANT_MODEL_GATEWAY_KEY;
 * VANT_MODEL_GATEWAY_KID, when set, pins the accepted kid in both modes.
 * Never throws: returns { key } or { reason }.
 */
function _resolveGatewayKey(kid, opts = {}) {
    if (opts.key !== undefined) {
        if (typeof opts.key !== 'string' || opts.key.length === 0) {
            return { key: null, reason: 'gateway provenance requires VANT_MODEL_GATEWAY_KEY or ' + GATEWAY_KEYS_ENV + ' to verify the attestation' };
        }
        const wantKid = opts.kid !== undefined ? opts.kid : process.env.VANT_MODEL_GATEWAY_KID;
        if (typeof wantKid === 'string' && wantKid.length > 0 && kid !== wantKid) {
            return { key: null, reason: 'gateway attestation kid does not match VANT_MODEL_GATEWAY_KID' };
        }
        return { key: opts.key, reason: null };
    }
    const ring = _parseGatewayKeyRing(process.env.VANT_MODEL_GATEWAY_KEYS);
    if (ring.reason) return { key: null, reason: ring.reason };
    const wantKidRaw = process.env.VANT_MODEL_GATEWAY_KID;
    const wantKid = typeof wantKidRaw === 'string' && wantKidRaw.length > 0 ? wantKidRaw : null;
    if (wantKid && kid !== wantKid) {
        return { key: null, reason: 'gateway attestation kid does not match VANT_MODEL_GATEWAY_KID' };
    }
    if (ring.keys) {
        if (typeof kid !== 'string' || !Object.prototype.hasOwnProperty.call(ring.keys, kid)) {
            return { key: null, reason: 'gateway attestation kid is not configured in ' + GATEWAY_KEYS_ENV };
        }
        return { key: ring.keys[kid], reason: null };
    }
    const key = process.env.VANT_MODEL_GATEWAY_KEY;
    if (typeof key !== 'string' || key.length === 0) {
        return { key: null, reason: 'gateway provenance requires VANT_MODEL_GATEWAY_KEY or ' + GATEWAY_KEYS_ENV + ' to verify the attestation' };
    }
    return { key, reason: null };
}

function _decodeStrictBase64(text) {
    if (typeof text !== 'string' || text.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
    let bytes;
    try {
        bytes = Buffer.from(text, 'base64');
    } catch (e) {
        return null;
    }
    if (!bytes || bytes.toString('base64') !== text) return null;
    return bytes;
}

function _ed25519PublicKey(value, label) {
    if (value && typeof value === 'object' && value.type === 'public'
        && typeof value.asymmetricKeyType === 'string' && typeof value.export === 'function') {
        if (value.asymmetricKeyType !== 'ed25519') {
            return { key: null, reason: label + ' must be an Ed25519 public key, got ' + value.asymmetricKeyType };
        }
        return { key: value, reason: null };
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
        return { key: null, reason: label + ' must be a base64 raw 32-byte Ed25519 public key or a PEM SPKI public key' };
    }
    const text = value.trim();
    if (text.startsWith('-----BEGIN')) {
        if (!text.startsWith('-----BEGIN PUBLIC KEY-----') || !text.endsWith('-----END PUBLIC KEY-----')) {
            return { key: null, reason: label + ' PEM must be a PUBLIC KEY block' };
        }
        try {
            const key = crypto.createPublicKey(text);
            if (key.asymmetricKeyType !== 'ed25519') {
                return { key: null, reason: label + ' must be an Ed25519 public key, got ' + String(key.asymmetricKeyType) };
            }
            return { key, reason: null };
        } catch (e) {
            return { key: null, reason: label + ' is not a parseable PEM public key' };
        }
    }
    const raw = _decodeStrictBase64(text);
    if (!raw || raw.length !== 32) {
        return { key: null, reason: label + ' must be base64 of a raw 32-byte Ed25519 public key or a PEM SPKI public key' };
    }
    try {
        const key = crypto.createPublicKey({
            key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
            format: 'der',
            type: 'spki'
        });
        if (key.asymmetricKeyType !== 'ed25519') {
            return { key: null, reason: label + ' must be an Ed25519 public key' };
        }
        return { key, reason: null };
    } catch (e) {
        return { key: null, reason: label + ' is not a valid Ed25519 public key' };
    }
}

function _parsePublicKeyEntries(entries, label) {
    const kids = Object.keys(entries);
    if (kids.length === 0) {
        return { keys: null, reason: label + ' must contain at least one kid-to-public-key entry' };
    }
    const keys = Object.create(null);
    for (const kid of kids) {
        const trimmed = kid.trim();
        if (kid !== trimmed || !trimmed || trimmed.length > MAX_FIELD || CONTROL.test(trimmed)) {
            return { keys: null, reason: label + ' has an invalid kid key' };
        }
        const parsed = _ed25519PublicKey(entries[kid], label + ' entry ' + JSON.stringify(kid));
        if (parsed.reason) return { keys: null, reason: parsed.reason };
        keys[trimmed] = parsed.key;
    }
    return { keys, reason: null };
}

function _parsePublicKeyRing(raw, envName) {
    if (raw === undefined || raw === null) return { keys: null, reason: null };
    if (typeof raw !== 'string') {
        return { keys: null, reason: envName + ' must be a JSON object mapping kid to an Ed25519 public key' };
    }
    if (raw.trim() === '') return { keys: null, reason: null };
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { keys: null, reason: envName + ' must be valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { keys: null, reason: envName + ' must be a JSON object mapping kid to an Ed25519 public key' };
    }
    return _parsePublicKeyEntries(parsed, envName);
}

function _parseGatewayPublicKeyRing(raw) {
    return _parsePublicKeyRing(raw, GATEWAY_PUBLIC_KEYS_ENV);
}

function _resolveGatewayPublicKey(kid, opts = {}) {
    const wantKidRaw = opts.kid !== undefined ? opts.kid : process.env.VANT_MODEL_GATEWAY_KID;
    const wantKid = typeof wantKidRaw === 'string' && wantKidRaw.length > 0 ? wantKidRaw : null;
    if (wantKid && kid !== wantKid) {
        return { key: null, reason: 'gateway attestation kid does not match VANT_MODEL_GATEWAY_KID' };
    }
    if (opts.publicKey !== undefined) {
        return _ed25519PublicKey(opts.publicKey, 'opts.publicKey');
    }
    const label = opts.publicKeys !== undefined ? 'opts.publicKeys' : GATEWAY_PUBLIC_KEYS_ENV;
    let ring;
    if (opts.publicKeys !== undefined) {
        if (!opts.publicKeys || typeof opts.publicKeys !== 'object' || Array.isArray(opts.publicKeys)) {
            return { key: null, reason: 'opts.publicKeys must be an object mapping kid to an Ed25519 public key' };
        }
        ring = _parsePublicKeyEntries(opts.publicKeys, 'opts.publicKeys');
    } else {
        ring = _parseGatewayPublicKeyRing(process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS);
    }
    if (ring.reason) return { key: null, reason: ring.reason };
    if (ring.keys) {
        if (typeof kid !== 'string' || !Object.prototype.hasOwnProperty.call(ring.keys, kid)) {
            return { key: null, reason: 'gateway attestation kid is not configured in ' + label };
        }
        return { key: ring.keys[kid], reason: null };
    }
    return { key: null, reason: 'gateway provenance requires ' + GATEWAY_PUBLIC_KEYS_ENV + ' to verify the Ed25519 attestation' };
}

/**
 * Resolve the Ed25519 public key for a provider-signed response. opts
 * providerPublicKey/providerPublicKeys/providerKid (verifyAttestation callers)
 * win over the environment. VANT_MODEL_PROVIDER_PUBLIC_KEYS is the pinned
 * rotating key ring; VANT_MODEL_PROVIDER_KID, when set, pins the accepted kid.
 * Never throws: returns { key } or { reason }.
 */
function _resolveProviderPublicKey(kid, opts = {}) {
    const wantKidRaw = opts.providerKid !== undefined ? opts.providerKid : process.env.VANT_MODEL_PROVIDER_KID;
    const wantKid = typeof wantKidRaw === 'string' && wantKidRaw.length > 0 ? wantKidRaw : null;
    if (wantKid && kid !== wantKid) {
        return { key: null, reason: 'provider attestation kid does not match ' + PROVIDER_KID_ENV };
    }
    if (opts.providerPublicKey !== undefined) {
        return _ed25519PublicKey(opts.providerPublicKey, 'opts.providerPublicKey');
    }
    const label = opts.providerPublicKeys !== undefined ? 'opts.providerPublicKeys' : PROVIDER_PUBLIC_KEYS_ENV;
    let ring;
    if (opts.providerPublicKeys !== undefined) {
        if (!opts.providerPublicKeys || typeof opts.providerPublicKeys !== 'object' || Array.isArray(opts.providerPublicKeys)) {
            return { key: null, reason: 'opts.providerPublicKeys must be an object mapping kid to an Ed25519 public key' };
        }
        ring = _parsePublicKeyEntries(opts.providerPublicKeys, 'opts.providerPublicKeys');
    } else {
        ring = _parsePublicKeyRing(process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS, PROVIDER_PUBLIC_KEYS_ENV);
    }
    if (ring.reason) return { key: null, reason: ring.reason };
    if (ring.keys) {
        if (typeof kid !== 'string' || !Object.prototype.hasOwnProperty.call(ring.keys, kid)) {
            return { key: null, reason: 'provider attestation kid is not configured in ' + label };
        }
        return { key: ring.keys[kid], reason: null };
    }
    return { key: null, reason: 'provider provenance requires ' + PROVIDER_PUBLIC_KEYS_ENV + ' to verify the Ed25519 attestation' };
}

function _decodeEd25519Signature(value) {
    const bytes = _decodeStrictBase64(value);
    if (!bytes || bytes.length !== 64) return null;
    return bytes;
}

function _verifyGatewayAttestation(alg, bytes, key, signature) {
    try {
        if (alg === GATEWAY_ALG) {
            return require('./encrypt').hmacVerify(bytes, key, signature) === true;
        }
        if (alg === GATEWAY_ALG_ED25519) {
            const sig = _decodeEd25519Signature(signature);
            if (!sig) return false;
            return crypto.verify(null, Buffer.from(bytes, 'utf8'), key, sig) === true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

/**
 * Verify a gateway or provider-signed attestation without throwing: true only
 * when the shape is valid, the key resolves for the attestation kid (HMAC ring
 * or legacy single key for a gateway; pinned Ed25519 public-key ring for a
 * gateway or provider; opts public key overrides), the signature over the
 * matching canonical bytes verifies, provider-signed rows carry a valid
 * responseSha256, and strict policy is not violated. Total on hostile input.
 */
function _ed25519PrivateKey(value, label) {
    if (value && typeof value === 'object' && value.type === 'private'
        && typeof value.asymmetricKeyType === 'string' && typeof value.export === 'function') {
        if (value.asymmetricKeyType !== 'ed25519') {
            return { key: null, reason: label + ' must be an Ed25519 private key, got ' + value.asymmetricKeyType };
        }
        return { key: value, reason: null };
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
        return { key: null, reason: label + ' must be an Ed25519 private key (KeyObject, PKCS8 PEM, base64 DER PKCS8, or raw 32-byte base64/hex seed)' };
    }
    const text = value.trim();
    try {
        if (text.startsWith('-----BEGIN')) {
            if (!text.startsWith('-----BEGIN PRIVATE KEY-----') || !text.endsWith('-----END PRIVATE KEY-----')) {
                return { key: null, reason: label + ' PEM must be an unencrypted PKCS8 PRIVATE KEY block' };
            }
            const key = crypto.createPrivateKey(text);
            if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
                return { key: null, reason: label + ' must be an Ed25519 private key' };
            }
            return { key, reason: null };
        }
        if (/^[0-9a-fA-F]{64}$/.test(text)) {
            const seed = Buffer.from(text, 'hex');
            const key = crypto.createPrivateKey({
                key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
                format: 'der',
                type: 'pkcs8'
            });
            return { key, reason: null };
        }
        const decoded = _decodeStrictBase64(text);
        if (!decoded || (decoded.length !== 32 && decoded.length < 48)) {
            return { key: null, reason: label + ' must be PKCS8 PEM, base64 DER PKCS8, or a raw 32-byte base64/hex Ed25519 seed' };
        }
        const der = decoded.length === 32 ? Buffer.concat([ED25519_PKCS8_PREFIX, decoded]) : decoded;
        const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
        if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
            return { key: null, reason: label + ' must be an Ed25519 private key' };
        }
        return { key, reason: null };
    } catch (e) {
        return { key: null, reason: label + ' is not a parseable Ed25519 private key' };
    }
}

function _signingKid(kid) {
    if (kid === undefined || kid === null) return null;
    if (typeof kid !== 'string') throw _invalid('kid must be a string');
    const trimmed = kid.trim();
    if (!trimmed) throw _invalid('kid must not be empty');
    if (trimmed.length > MAX_FIELD) throw _invalid('kid is longer than ' + MAX_FIELD + ' characters');
    if (CONTROL.test(trimmed)) throw _invalid('kid carries a control character');
    return trimmed;
}

function _signingIdentity(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw _invalid('signing input must be an object with provider and model');
    }
    const provider = _text(input.provider, 'provider');
    const model = _text(input.model, 'model');
    const modelVersion = _optional(input.modelVersion, 'modelVersion');
    const promptTemplateId = _optional(input.promptTemplateId, 'promptTemplateId');
    const hasResponse = Object.prototype.hasOwnProperty.call(input, 'response') && input.response !== undefined;
    const hasSha = Object.prototype.hasOwnProperty.call(input, 'responseSha256') && input.responseSha256 !== undefined;
    let responseSha256;
    if (hasResponse) responseSha256 = responseDigest(input.response);
    if (hasSha) {
        const declared = _responseSha(input.responseSha256);
        if (hasResponse && responseSha256 !== declared) {
            throw _invalid('response bytes do not match responseSha256');
        }
        responseSha256 = declared;
    }
    if (!responseSha256) {
        throw _invalid('signing requires response bytes or responseSha256');
    }
    return { provider, model, modelVersion, promptTemplateId, responseSha256 };
}

/**
 * Sign a provider-bound response row: `source: 'provider'` with a mandatory
 * responseSha256 and an Ed25519 attestation over providerAttestationBytes().
 * `opts.privateKey` accepts a KeyObject, PKCS8 PEM, base64 DER PKCS8, or a raw
 * 32-byte Ed25519 seed as base64/hex; `opts.kid` is optional. The private key
 * is never returned or logged. Result verifies through normalize() against a
 * pinned public key in VANT_MODEL_PROVIDER_PUBLIC_KEYS (or opts overrides).
 */
function signProviderResponse(input, opts = {}) {
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
        throw _invalid('signProviderResponse options must be an object');
    }
    const parsed = _ed25519PrivateKey(opts.privateKey, 'opts.privateKey');
    if (parsed.reason) throw _invalid(parsed.reason);
    const kid = _signingKid(opts.kid);
    const identity = _signingIdentity(input);
    const bytes = providerAttestationBytes(identity);
    let signature;
    try {
        signature = crypto.sign(null, Buffer.from(bytes, 'utf8'), parsed.key).toString('base64');
    } catch (e) {
        throw _invalid('provider response signing failed');
    }
    const attestation = { alg: GATEWAY_ALG_ED25519, signature };
    if (kid !== null) attestation.kid = kid;
    return {
        provider: identity.provider,
        model: identity.model,
        modelVersion: identity.modelVersion,
        promptTemplateId: identity.promptTemplateId,
        responseSha256: identity.responseSha256,
        source: 'provider',
        attestation
    };
}

/**
 * Sign a gateway-bound response row: `source: 'gateway'` with a mandatory
 * responseSha256 and either an HMAC-SHA256 attestation (`opts.secret`) or an
 * Ed25519 attestation (`opts.privateKey`) over attestationBytes(). Exactly one
 * signing material is required; `opts.kid` is optional. The secret/private key
 * is never returned or logged. Result verifies through normalize() against the
 * configured gateway key/ring or VANT_MODEL_GATEWAY_PUBLIC_KEYS.
 */
function signGatewayResponse(input, opts = {}) {
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
        throw _invalid('signGatewayResponse options must be an object');
    }
    const hasSecret = Object.prototype.hasOwnProperty.call(opts, 'secret') && opts.secret !== undefined && opts.secret !== null;
    const hasKey = Object.prototype.hasOwnProperty.call(opts, 'privateKey') && opts.privateKey !== undefined && opts.privateKey !== null;
    if (hasSecret === hasKey) {
        throw _invalid('signGatewayResponse requires exactly one of secret or privateKey');
    }
    const kid = _signingKid(opts.kid);
    const identity = _signingIdentity(input);
    const bytes = attestationBytes(identity);
    let attestation;
    if (hasSecret) {
        if (typeof opts.secret !== 'string' || opts.secret.length === 0) {
            throw _invalid('opts.secret must be a non-empty string');
        }
        let signature;
        try {
            signature = require('./encrypt').hmacSign(bytes, opts.secret);
        } catch (e) {
            throw _invalid('gateway response signing failed');
        }
        attestation = { alg: GATEWAY_ALG, signature };
    } else {
        const parsed = _ed25519PrivateKey(opts.privateKey, 'opts.privateKey');
        if (parsed.reason) throw _invalid(parsed.reason);
        let signature;
        try {
            signature = crypto.sign(null, Buffer.from(bytes, 'utf8'), parsed.key).toString('base64');
        } catch (e) {
            throw _invalid('gateway response signing failed');
        }
        attestation = { alg: GATEWAY_ALG_ED25519, signature };
    }
    if (kid !== null) attestation.kid = kid;
    return {
        provider: identity.provider,
        model: identity.model,
        modelVersion: identity.modelVersion,
        promptTemplateId: identity.promptTemplateId,
        responseSha256: identity.responseSha256,
        source: 'gateway',
        attestation
    };
}

function verifyAttestation(input, opts = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const source = input.source === undefined ? 'gateway' : input.source;
    if (source !== 'gateway' && source !== 'provider') return false;
    const att = input.attestation;
    if (!att || typeof att !== 'object' || Array.isArray(att)) return false;
    const alg = att.alg;
    if (source === 'provider') {
        if (alg !== GATEWAY_ALG_ED25519) return false;
    } else if (alg !== GATEWAY_ALG && alg !== GATEWAY_ALG_ED25519) {
        return false;
    }
    if (alg === GATEWAY_ALG) {
        if (typeof att.signature !== 'string' || !SIG_RE.test(att.signature)) return false;
    } else if (!_decodeEd25519Signature(att.signature)) {
        return false;
    }
    let kid = null;
    if (att.kid !== undefined && att.kid !== null) {
        if (typeof att.kid !== 'string') return false;
        const k = att.kid.trim();
        if (!k || k.length > MAX_FIELD || CONTROL.test(k)) return false;
        kid = k;
    }
    let gatewayRequired;
    try {
        gatewayRequired = _gatewayRequired();
    } catch (e) {
        return false;
    }
    if (source === 'provider') {
        if (input.responseSha256 === undefined) return false;
    } else if (gatewayRequired && input.responseSha256 === undefined) {
        return false;
    }
    const fields = {};
    for (const [name, optional] of [['provider', false], ['model', false], ['modelVersion', true], ['promptTemplateId', true]]) {
        const v = input[name];
        if (optional && (v === undefined || v === null)) { fields[name] = null; continue; }
        if (typeof v !== 'string') return false;
        const t = v.trim();
        if (!t || t.length > MAX_FIELD || CONTROL.test(t)) return false;
        fields[name] = t;
    }
    const signed = {
        provider: fields.provider,
        model: fields.model,
        modelVersion: fields.modelVersion,
        promptTemplateId: fields.promptTemplateId,
        source
    };
    if (input.responseSha256 !== undefined) {
        if (typeof input.responseSha256 !== 'string' || !RESPONSE_SHA_RE.test(input.responseSha256)) return false;
        signed.responseSha256 = input.responseSha256;
    }
    const bytes = require('./state/canonical').encodeJson(signed);
    if (source === 'provider') {
        const resolved = _resolveProviderPublicKey(kid, opts);
        if (!resolved.key) return false;
        const signature = _decodeEd25519Signature(att.signature).toString('base64');
        return _verifyGatewayAttestation(GATEWAY_ALG_ED25519, bytes, resolved.key, signature);
    }
    const resolved = alg === GATEWAY_ALG
        ? _resolveGatewayKey(kid, opts)
        : _resolveGatewayPublicKey(kid, opts);
    if (!resolved.key) return false;
    const signature = alg === GATEWAY_ALG
        ? att.signature
        : _decodeEd25519Signature(att.signature).toString('base64');
    return _verifyGatewayAttestation(alg, bytes, resolved.key, signature);
}

/**
 * One strict provenance shape. Refuses a caller that cannot name a provider or
 * a model: a half-filled provenance is a lie with a field name. A gateway
 * provenance is verified here, so no caller can store or log an unverified
 * attestation, and an attestation on a caller/declared row is refused rather
 * than accepted as a decorative claim.
 */
function normalize(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw _invalid('provenance must be an object with provider and model');
    }
    const source = input.source === undefined ? 'caller' : input.source;
    if (source !== 'caller' && source !== 'declared' && source !== 'gateway' && source !== 'provider') {
        throw _invalid('source must be "caller", "declared", "gateway" or "provider", got ' + String(source));
    }
    const gatewayRequired = _gatewayRequired();
    if (gatewayRequired && source !== 'gateway' && source !== 'provider') {
        throw _invalid(GATEWAY_REQUIRED_ENV + ' is strict (default); source "' + source + '" is self-attested and refused (set 0 for legacy policy)');
    }
    if (source !== 'gateway' && source !== 'provider' && input.attestation !== undefined) {
        throw _invalid('an attestation is only valid with source "gateway" or "provider"');
    }
    if (source !== 'gateway' && source !== 'provider' && input.responseSha256 !== undefined) {
        throw _invalid('responseSha256 is only valid with source "gateway" or "provider"');
    }
    const provider = _text(input.provider, 'provider');
    const model = _text(input.model, 'model');
    const modelVersion = _optional(input.modelVersion, 'modelVersion');
    const promptTemplateId = _optional(input.promptTemplateId, 'promptTemplateId');
    const out = { version: VERSION, provider, model, modelVersion, promptTemplateId, source };
    if (source === 'gateway') {
        const att = input.attestation;
        if (!att || typeof att !== 'object' || Array.isArray(att)) {
            throw _invalid('gateway provenance requires an attestation {alg, signature, kid?}');
        }
        const alg = att.alg;
        if (alg !== GATEWAY_ALG && alg !== GATEWAY_ALG_ED25519) {
            throw _invalid('attestation.alg must be "' + GATEWAY_ALG + '" or "' + GATEWAY_ALG_ED25519 + '", got ' + String(alg));
        }
        let signature;
        if (alg === GATEWAY_ALG) {
            if (typeof att.signature !== 'string' || !SIG_RE.test(att.signature)) {
                throw _invalid('attestation.signature must be a 64-character hex HMAC-SHA256');
            }
            signature = att.signature.toLowerCase();
        } else {
            const sigBytes = _decodeEd25519Signature(att.signature);
            if (!sigBytes) {
                throw _invalid('attestation.signature must be base64 of a 64-byte Ed25519 signature');
            }
            signature = sigBytes.toString('base64');
        }
        const kid = _optional(att.kid, 'attestation.kid');
        if (gatewayRequired && input.responseSha256 === undefined) {
            throw _invalid(GATEWAY_REQUIRED_ENV + ' is strict (default); gateway attestations require responseSha256 binding');
        }
        const signed = { provider, model, modelVersion, promptTemplateId, source: 'gateway' };
        if (input.responseSha256 !== undefined) {
            out.responseSha256 = _responseSha(input.responseSha256);
            signed.responseSha256 = out.responseSha256;
        }
        const resolved = alg === GATEWAY_ALG
            ? _resolveGatewayKey(kid)
            : _resolveGatewayPublicKey(kid);
        if (!resolved.key) {
            throw _invalid(resolved.reason);
        }
        const bytes = require('./state/canonical').encodeJson(signed);
        if (!_verifyGatewayAttestation(alg, bytes, resolved.key, signature)) {
            throw _invalid('gateway attestation signature did not verify');
        }
        out.attested = true;
        out.attestation = { alg, kid, signature };
    }
    if (source === 'provider') {
        const att = input.attestation;
        if (!att || typeof att !== 'object' || Array.isArray(att)) {
            throw _invalid('provider provenance requires an attestation {alg, signature, kid?}');
        }
        if (att.alg !== GATEWAY_ALG_ED25519) {
            throw _invalid('provider attestation.alg must be "' + GATEWAY_ALG_ED25519 + '", got ' + String(att.alg));
        }
        const sigBytes = _decodeEd25519Signature(att.signature);
        if (!sigBytes) {
            throw _invalid('provider attestation.signature must be base64 of a 64-byte Ed25519 signature');
        }
        const signature = sigBytes.toString('base64');
        const kid = _optional(att.kid, 'attestation.kid');
        if (input.responseSha256 === undefined) {
            throw _invalid('provider provenance requires responseSha256 from responseDigest()');
        }
        const bound = _responseSha(input.responseSha256);
        const bytes = providerAttestationBytes({ provider, model, modelVersion, promptTemplateId, responseSha256: bound });
        const resolved = _resolveProviderPublicKey(kid);
        if (!resolved.key) {
            throw _invalid(resolved.reason);
        }
        if (!_verifyGatewayAttestation(GATEWAY_ALG_ED25519, bytes, resolved.key, signature)) {
            throw _invalid('provider attestation signature did not verify');
        }
        out.responseSha256 = bound;
        out.attested = true;
        out.attestation = { alg: GATEWAY_ALG_ED25519, kid, signature };
    }
    return out;
}

/**
 * The install's DECLARED model, from the environment. Null when nothing is
 * declared. A declared value that is malformed throws: a typo must not be
 * silently read as "no model".
 */
function declared() {
    _gatewayRequired();
    const provider = process.env.VANT_MODEL_PROVIDER;
    const model = process.env.VANT_MODEL;
    if (!provider && !model) return null;
    return normalize({
        provider,
        model,
        modelVersion: process.env.VANT_MODEL_VERSION,
        promptTemplateId: process.env.VANT_PROMPT_TEMPLATE_ID,
        source: 'declared'
    });
}

/**
 * Read the pin store. A torn or hostile file does NOT block a decision row: the
 * row still lands with its provenance, and the read reports `unreadable`.
 */
function pins(opts = {}) {
    const file = pinsFile(opts);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') return { version: VERSION, pins: {}, file, unreadable: null };
        return { version: VERSION, pins: {}, file, unreadable: String((e && e.message) || e) };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.pins || typeof parsed.pins !== 'object' || Array.isArray(parsed.pins)) {
            // Not a throw: a pin file with a foreign shape is an unreadable
            // store, the same answer a torn read gives, never a crash in a
            // caller's audit write. (The raw-throw gate refuses `throw new
            // Error` in lib/; a store-reader answers data, it does not raise.)
            return { version: VERSION, pins: {}, file, unreadable: 'shape is not { pins: { ... } }' };
        }
        return { version: typeof parsed.version === 'string' ? parsed.version : VERSION, pins: parsed.pins, file, unreadable: null };
    } catch (e) {
        return { version: VERSION, pins: {}, file, unreadable: String((e && e.message) || e) };
    }
}

function _writePins(store, opts = {}) {
    const file = store.file || pinsFile(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    primitives.atomicWriteFile(file, JSON.stringify({ version: VERSION, pins: store.pins }, null, 2) + '\n');
}

/**
 * Record the observed provenance and compare it with the pinned version for
 * that provider. The first sight pins; a different version reports `drift` and
 * moves the pin forward. A store that cannot be read or written is reported,
 * never thrown: the row that named the model is still evidence.
 */
function observe(input, opts = {}) {
    const current = normalize(input);
    const store = pins(opts);
    // Own-property lookup: a provider named `__proto__` or `constructor` must
    // not read Object.prototype as if it were a prior pin.
    const previous = Object.prototype.hasOwnProperty.call(store.pins, current.provider)
        && store.pins[current.provider] && typeof store.pins[current.provider] === 'object'
        ? store.pins[current.provider] : null;
    const prevModel = previous ? previous.model : null;
    const prevVersion = previous && previous.modelVersion !== undefined ? previous.modelVersion : null;
    const prevTemplate = previous && previous.promptTemplateId !== undefined ? previous.promptTemplateId : null;
    const drift = !!(previous && (prevModel !== current.model
        || prevVersion !== current.modelVersion
        || prevTemplate !== current.promptTemplateId));
    const first = !previous;
    const out = {
        current,
        previous,
        pinned: false,
        drift,
        recorded: false,
        error: store.unreadable,
        file: store.file
    };
    if (store.unreadable) return out;
    if (!first && !drift) return out;
    // defineProperty: a provider named `__proto__` is stored as an own key, not
    // as the pins object's prototype (which JSON.stringify would drop).
    // responseSha256 is per-row evidence, not part of the pinned model
    // identity: keep it out of the pin store so a changed response digest
    // never reports drift and older pin files without the field stay valid.
    const pinValue = Object.assign({}, current, { at: new Date().toISOString() });
    delete pinValue.responseSha256;
    Object.defineProperty(store.pins, current.provider, {
        value: pinValue,
        enumerable: true, writable: true, configurable: true
    });
    try {
        _writePins(store, opts);
        out.recorded = true;
        out.pinned = first;
    } catch (e) {
        out.error = String((e && e.message) || e);
    }
    return out;
}

/**
 * The operator's explicit pin (`vant model pin` shape): observe, then write the
 * row that says so. A drift row names both versions.
 */
function pin(input, opts = {}) {
    // (vant#631, CLI gap) WHO pinned it. The operator surface needs an answer,
    // and the audit row is where the answer belongs; `by` rides both rows.
    const by = opts.by === undefined || opts.by === null ? null : _text(opts.by, 'by');
    const result = observe(input, opts);
    const attInfo = result.current.attested === true
        ? {
            attested: true,
            attestation: { alg: result.current.attestation.alg, kid: result.current.attestation.kid },
            ...(result.current.responseSha256 ? { responseSha256: result.current.responseSha256 } : {})
        }
        : {};
    let audited = false;
    try {
        const audit = require('./audit');
        if (result.drift) {
            audit.log('model:drift', Object.assign({
                provider: result.current.provider,
                previousVersion: result.previous ? result.previous.modelVersion : null,
                currentVersion: result.current.modelVersion,
                previousModel: result.previous ? result.previous.model : null,
                currentModel: result.current.model,
                previousPromptTemplateId: result.previous && result.previous.promptTemplateId !== undefined
                    ? result.previous.promptTemplateId : null,
                currentPromptTemplateId: result.current.promptTemplateId,
                revealedBy: 'model.pin',
                source: result.current.source,
                by
            }, attInfo));
        } else {
            audit.log('model:pin', Object.assign({
                provider: result.current.provider,
                model: result.current.model,
                modelVersion: result.current.modelVersion,
                promptTemplateId: result.current.promptTemplateId,
                source: result.current.source,
                recorded: result.recorded,
                by
            }, attInfo));
        }
        audited = true;
    } catch (e) {
        result.error = result.error || String((e && e.message) || e);
    }
    return Object.assign(result, { audited });
}

/** Attach a normalized provenance to a payload the caller is about to log. */
function stamp(payload, input) {
    const base = payload && typeof payload === 'object' ? payload : {};
    return Object.assign({}, base, { provenance: normalize(input) });
}

module.exports = {
    VERSION,
    E_INVALID,
    FILE_NAME,
    MAX_FIELD,
    GATEWAY_ALG,
    GATEWAY_ALG_ED25519,
    normalize,
    declared,
    pins,
    pinsFile,
    observe,
    pin,
    stamp,
    responseDigest,
    attestationBytes,
    providerAttestationBytes,
    signProviderResponse,
    signGatewayResponse,
    verifyAttestation
};
