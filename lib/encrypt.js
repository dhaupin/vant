/**
 * Vant Encrypt - Consolidated Crypto Handlers (v0.8.6)
 * WITH EVENT EMISSIONS - crypto operations emit globally
 *
 * Global pool of cryptographic functions for Vant
 * Consolidates all crypto operations from scattered modules
 *
 * Usage:
 *   const Encrypt = require('./encrypt');
 *   const id = Encrypt.generateId();
 *   const hash = Encrypt.hash(data);
 *   const encrypted = Encrypt.encrypt(data, key);
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

const crypto = require('crypto');
const errors = require('./error');

const _ALGORITHM = 'aes-256-gcm';
const KEY_LEN = 32;
const SALT_LEN = 16;
const SALT_MIN_BYTES = 8;
const SALT_MAX_BYTES = 64;
// (round 122) The wrong-key/corrupt-ciphertext fallback code, named and
// census-visible (a 500 fault in errors.CODES, allowlisted in status-census).
const E_DECRYPT_FAILED = 'E_DECRYPT_FAILED';
// (pass 178 stego-interop) IV length changes per record — the LENGTH is the
// version marker. New writes use the GCM-standard 96-bit nonce (12 bytes,
// matching Stegoframe so one hand-rolled packet format covers both systems);
// legacy 16-byte-IV records (every stone written before this pass) decode
// forever via width sniffing in decrypt() — no migration script, no break.
const IV_LEN_MODERN = 12;
const IV_LEN_LEGACY = 16;

// ==================== KDF POLICY (vant#598) ====================
/**
 * The passphrase KDF for message/storage encryption, and the floor under it.
 *
 * THE DEFECT this replaces: `pbkdf2Sync(key, salt, 100000, 32, 'sha256')` was
 * written twice, inline, with no name, no floor and no record of itself. The
 * ciphertext carried a salt but NOT the derivation parameters, so raising or
 * lowering the cost was an all-or-nothing edit: raise it and every record on
 * disk stops opening, lower it and nothing in the tree notices.
 *
 * THE RULE:
 *   - the WRITE parameters are `KDF` below (scrypt, N=2^14, r=8, p=1). They
 *     are deliberately not env-tunable: a knob that can weaken a cost floor is
 *     the defect wearing a configuration name;
 *   - the parameters RIDE THE RECORD (field 0, `vant-kdf-v2$scrypt$N$r$p$salt`),
 *     so a record written under an older policy still opens after a change;
 *   - a pre-v2 record (`<salthex>:iv:tag:ct`, PBKDF2-SHA256, 100000
 *     iterations) keeps the legacy read path forever - no migration script;
 *   - `KDF_FLOOR` is asserted by `tests/encrypt-kdf.test.js`, which hardcodes
 *     the floor rather than reading it, so lowering the constants fails a test.
 *
 * Cost measured on the 2026 runner class (this sandbox, 5-run mean):
 * PBKDF2-SHA256 100k = 15.2 ms, scrypt N=2^14 = 43.8 ms, N=2^15 = 103.4 ms.
 * scrypt is chosen because it is memory-hard: the GPU advantage PBKDF2 leaves
 * open is the difference between "encrypted" and "encrypted in name".
 */
const KDF = Object.freeze({
    name: 'scrypt',
    N: 16384,                     // cost: 2^14 blocks (~16 MiB/derivation)
    r: 8,                         // block size
    p: 1,                         // parallelism
    keyLen: KEY_LEN,
    maxmem: 64 * 1024 * 1024      // headroom over 128*N*r (= 16 MiB)
});
/** The floor a write parameter set may not go below. Tested, not tunable. */
const KDF_FLOOR = Object.freeze({ N: 16384, r: 8, p: 1 });
/** The pre-v2 read path. Kept so every record written before this pass opens. */
const LEGACY_KDF = Object.freeze({ name: 'pbkdf2-sha256', iterations: 100000, keyLen: KEY_LEN });
/** Field 0's version marker. A record without it is a legacy PBKDF2 record. */
const KDF_HEADER = 'vant-kdf-v2';

// ==================== CIPHER AGILITY (vant#595) ====================
/**
 * The AEAD this module writes, and every AEAD a reader may meet.
 *
 * THE DEFECT this replaces: the cipher was a string literal written inline at
 * BOTH ends (encrypt and decrypt), and no record named it. The KDF learned to ride the
 * record in vant#598; the cipher never did, so a record could not say which
 * AEAD opened it. Changing the cipher (or meeting a record from a build that
 * did) was undecidable from the data: the reader assumed, and a wrong
 * assumption surfaced as "wrong key or corrupted data".
 *
 * THE FIX this replaces: a new record appends the cipher id as the LAST field
 * of field 0, so field 0 is `vant-kdf-v2$scrypt$N$r$p$<salt>$<cipher>`.
 * A record with no trailing cipher (every record written before this pass) is
 * read as the only AEAD this code ever wrote, the default named below. An
 * unknown id is REFUSED with a typed code, never guessed at. The record shape
 * stays four `:` fields, so a reader that already splits on `:` needs no
 * change beyond field 0.
 */
const CIPHER_DEFAULT = _ALGORITHM;
/** The AEADs this build can open. A record naming anything else refuses. */
const CIPHERS = Object.freeze([CIPHER_DEFAULT]);

// ==================== FIELD-0 AUTHENTICATION ====================
/**
 * The AEAD tag covers the PLAINTEXT, not field 0. Field 0 names the KDF, the
 * salt, the AEAD and (on an ordered lane) the counter sequence, so a holder of
 * a ciphertext could rewrite the sequence: decryption still succeeded, and
 * `openLane()` reads that number and lets it move the durable high-water mark,
 * which is a denial of service on every later genuine row. It could also strip
 * the field and leave the record with no order at all.
 *
 * A record this build writes marks field 0 as AUTHENTICATED with the trailing
 * marker `aad-v1`, and the tag is computed over
 * `AAD_CONTEXT NUL <field 0 as written>` (cipher.setAAD / decipher.setAAD).
 * The marker lives INSIDE field 0, so the record keeps its four
 * `:`-separated fields and a reader that splits on `:` needs no change.
 *
 * COMPATIBILITY: a record with NO marker (every record written before this
 * pass) is read with no AAD, exactly as it was written, forever. That is the
 * only fallback, and it keys on the ABSENCE of a marker, never on an unknown
 * one: `aad-v2` or any future marker is REFUSED with a typed
 * `E_DECRYPT_FORMAT`, and so is a `vant-kdf-v<N>` header this build does not
 * read. Guessing "maybe it means no AAD" is how a downgrade becomes silent.
 */
const AAD_MARK = 'aad-v1';
const AAD_CONTEXT = 'vant-field0-v1';
const AAD_MARK_PREFIX = 'aad-';

/** The bytes the AEAD authenticates besides the plaintext. */
function _aadBytes(field0) {
    return Buffer.from(AAD_CONTEXT + '\u0000' + String(field0), 'utf8');
}

function _kdfHeader(salt) {
    return [KDF_HEADER, KDF.name, KDF.N, KDF.r, KDF.p, salt.toString('hex'), CIPHER_DEFAULT].join('$');
}

// (T1250-VANT-0Z51Z) scrypt is deliberately expensive (~45ms), and every
// encrypted read/write needs the same derived key when the record names the
// same (key, salt, params) - a hot audit ledger is read and written by many
// processes. Cache the DERIVED KEY (never the raw key), bounded LRU-style, for
// the life of the process. A random-salt write is still a new key every
// message; pinned-salt callers reuse their one derived key safely under the
// existing GCM nonce budget. No envelope or on-disk format changes.
const _derivedKeyCache = new Map();
const DERIVED_KEY_CACHE_MAX = 64;
function _deriveScrypt(key, salt, params) {
    const saltHex = Buffer.isBuffer(salt) ? salt.toString('hex') : String(salt);
    const cacheKey = _nonceKeyId(key, saltHex) + ':' + params.N + ':' + params.r + ':' + params.p + ':' + (params.keyLen || KEY_LEN);
    const hit = _derivedKeyCache.get(cacheKey);
    if (hit) {
        _derivedKeyCache.delete(cacheKey);
        _derivedKeyCache.set(cacheKey, hit);
        return hit;
    }
    const derived = crypto.scryptSync(key, salt, params.keyLen || KEY_LEN, {
        N: params.N, r: params.r, p: params.p, maxmem: KDF.maxmem
    });
    if (_derivedKeyCache.size >= DERIVED_KEY_CACHE_MAX) {
        const oldest = _derivedKeyCache.keys().next().value;
        _derivedKeyCache.delete(oldest);
    }
    _derivedKeyCache.set(cacheKey, derived);
    return derived;
}

function _deriveLegacy(key, salt) {
    // The literal is deliberate: this is the pre-v2 read path, and the crypto
    // inventory cites these exact parameters (`docs/security/crypto-export.md`
    // rows 42/43) - they describe every record on disk written before the v2
    // header. New writes use `_deriveScrypt` above.
    return crypto.pbkdf2Sync(key, salt, 100000, KEY_LEN, 'sha256');
}

/**
 * One salt shape for write and read: a Buffer copy, or an even-length hex
 * string decoded to bytes. The v2 header stores the salt hex and the reader
 * requires 8..64 bytes, so every write path validates the same 8..64 byte
 * range and never passes a raw string into scrypt/pbkdf2 (a string was
 * derived as UTF-8 text while the header recorded its characters as hex, so
 * the record could never decrypt).
 */
function _normalizeSalt(salt) {
    let buf;
    if (Buffer.isBuffer(salt)) {
        buf = Buffer.from(salt);
    } else if (typeof salt === 'string') {
        if (!/^[0-9a-f]+$/i.test(salt) || salt.length % 2 !== 0) {
            throw new errors.VantError('Encryption salt must be an even-length hex string',
                { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false });
        }
        buf = Buffer.from(salt, 'hex');
    } else {
        throw new errors.VantError('Encryption salt must be a Buffer or a hex string',
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false });
    }
    if (buf.length < SALT_MIN_BYTES || buf.length > SALT_MAX_BYTES) {
        throw new errors.VantError('Encryption salt must be ' + SALT_MIN_BYTES + '..' + SALT_MAX_BYTES + ' bytes',
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false });
    }
    return buf;
}

/**
 * Read a v2 KDF header. Answers `{params, salt}` or throws a typed format
 * refusal - never a raw crash.
 *
 * A recorded parameter set below the write floor is HONOURED on read: that is
 * the point of carrying it (old data must open after a policy change). The
 * bounds here are sanity, not policy: a header that asks for a gigabyte of
 * scrypt memory or a non-power-of-two N is not a record this code wrote.
 */
function _parseKdfHeader(field) {
    let parts = String(field).split('$');
    const bad = (why) => new errors.VantError(
        'Unsupported encryption record header (' + why + ') - not a v2 Vant record',
        { code: 'E_DECRYPT_FORMAT', retryable: false, details: { why } });
    // (vant#699) The optional LAST field is the deterministic counter nonce
    // (`nonce-ctr-<n>`): the sequence the writer minted from the durable ledger
    // in lib/nonce-ledger.js. Absent means the record took a random nonce, which
    // is every record written before this pass - so both widths read forever.
    let seq = 0;
    const last = parts[parts.length - 1];
    if (typeof last === 'string' && last.startsWith('nonce-ctr-')) {
        const n = _parseSeqText(last.slice('nonce-ctr-'.length));
        if (!n) throw bad('nonce sequence must be a positive SAFE integer (digits only, at most 2^53-1)');
        seq = n;
        parts = parts.slice(0, -1);
    }
    // The AAD marker sits between the cipher id and the sequence. Its PRESENCE
    // is what says "this record's field 0 is authenticated"; an unknown
    // `aad-*` marker refuses rather than falling back to no AAD.
    let bindField0 = false;
    const markPart = parts[parts.length - 1];
    if (typeof markPart === 'string' && markPart.startsWith(AAD_MARK_PREFIX)) {
        if (markPart !== AAD_MARK) {
            throw bad('unknown field-0 authentication marker "' + String(markPart).slice(0, 20) + '"');
        }
        bindField0 = true;
        parts = parts.slice(0, -1);
    }
    if (parts.length !== 6 && parts.length !== 7) throw bad('expected 6 or 7 header fields, got ' + parts.length);
    const name = parts[1];
    if (name !== 'scrypt') throw bad('unknown KDF "' + String(name).slice(0, 20) + '"');
    const N = Number(parts[2]);
    const r = Number(parts[3]);
    const p = Number(parts[4]);
    if (!Number.isInteger(N) || N < 2 || N > (1 << 20) || (N & (N - 1)) !== 0) throw bad('N must be a power of two in 2..2^20');
    if (!Number.isInteger(r) || r < 1 || r > 32) throw bad('r must be an integer in 1..32');
    if (!Number.isInteger(p) || p < 1 || p > 16) throw bad('p must be an integer in 1..16');
    if (128 * N * r > 512 * 1024 * 1024) throw bad('scrypt memory cost over 512 MiB');
    const saltHex = parts[5];
    if (!/^[0-9a-f]+$/i.test(saltHex) || saltHex.length % 2 !== 0
        || saltHex.length < SALT_MIN_BYTES * 2 || saltHex.length > SALT_MAX_BYTES * 2) {
        throw bad('salt must be ' + SALT_MIN_BYTES + '..' + SALT_MAX_BYTES + ' bytes of hex');
    }
    // (vant#595) The AEAD id is the optional trailing field. Absent means the
    // record was written before ciphers were named, which can only have been
    // the default. Present and unknown is a REFUSAL, not a fallback: guessing
    // here is how a downgrade becomes silent.
    const cipher = parts.length === 7 ? parts[6] : CIPHER_DEFAULT;
    if (!CIPHERS.includes(cipher)) {
        throw new errors.VantError(
            'Unsupported encryption record cipher "' + String(cipher).slice(0, 32) + '" (this build opens: ' + CIPHERS.join(', ') + ')',
            { code: 'E_DECRYPT_ALGORITHM', retryable: false, details: { cipher, supported: CIPHERS.slice() } });
    }
    return { params: { N, r, p, keyLen: KEY_LEN }, salt: Buffer.from(saltHex, 'hex'), cipher, seq, bindField0 };
}

/**
 * Encrypt - Consolidated crypto handlers
 */
// (#596) nonce-budget bookkeeping: one counter per (key, PINNED salt) pair.
const _nonceUsage = new Map();
const NONCE_BUDGET_DEFAULT = 1 << 20;   // 1,048,576 - 4096x under the 2^32 bound

// (T1029) THE TRACKING TABLE IS BOUNDED, AND IT REFUSES RATHER THAN FORGETS.
// One entry per distinct (key, pinned-salt) pair, never evicted, so a caller
// that pins a NEW salt per message grew the map without ever approaching the
// per-key budget. Evicting the oldest would be worse than the leak: a dropped
// counter reads as 0 on the next message, which is exactly the nonce reuse the
// budget exists to prevent (the round-101 law - a ledger's cap is a correctness
// rule, not a tuning knob). So past the cap a NEW pair is refused with a typed
// code and the install is told to rekey differently or restart.
const NONCE_TRACK_MAX = 4096;
/** The cap, overridable so a suite can prove the refusal without 4096 keys. */
function _nonceTrackMax() {
    const v = parseInt(process.env.VANT_GCM_NONCE_TRACK_MAX || '0', 10);
    return Number.isFinite(v) && v > 0 ? v : NONCE_TRACK_MAX;
}

function _nonceBudget() {
    const v = parseInt(process.env.VANT_GCM_NONCE_BUDGET || '0', 10);
    return Number.isFinite(v) && v > 0 ? v : NONCE_BUDGET_DEFAULT;
}

// (vant#699) The lanes that have a real order, and so may take a counter nonce.
// Traveler packets carry steps in sequence; audit rows carry seq. Nothing else
// in this tree can prove a non-repeating order, so nothing else may ask.
const ORDERED_LANES = Object.freeze(['traveler', 'audit']);
const SEQ_MARK = 'nonce-ctr-';

// (vant#699) THE SEQUENCE TEXT RULE. Digits only, 1..16 characters, and the
// value must be a SAFE integer. `Number.isInteger` alone accepts 1e21 and a
// 20-digit literal, and a value past 2^53 loses precision - `observe()` would
// store a number the writer can never mint above, which is a permanent denial
// of the lane (the audit's find). The tag covers field 0 for every record
// that carries the `aad-v1` marker (see FIELD-0 AUTHENTICATION above); a
// record without it is the pre-pass format, which the crew-bus envelope HMAC
// authenticates on the wire. This rule bounds the damage either way.
const SEQ_TEXT_RE = /^[1-9][0-9]{0,15}$/;

/** Strict parse of the sequence text; 0 means "not a sequence this build wrote". */
function _parseSeqText(text) {
    if (typeof text !== 'string' || !SEQ_TEXT_RE.test(text)) return 0;
    const n = Number(text);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Read the nonce sequence out of a record (0 when it took a random nonce). */
function _recordSeq(record) {
    const field0 = String(String(record || '').split(':')[0] || '');
    if (!field0.startsWith(KDF_HEADER + '$')) return 0;
    const parts = field0.split('$');
    const last = parts[parts.length - 1];
    if (!last.startsWith(SEQ_MARK)) return 0;
    return _parseSeqText(last.slice(SEQ_MARK.length));
}

/** Recover the ledger keyId of a record: hash(key + the salt in field 0). */
function _recordKeyId(record, key) {
    const field0 = String(String(record || '').split(':')[0] || '');
    if (!field0.startsWith(KDF_HEADER + '$')) return null;
    let parts = field0.split('$');
    if (parts[parts.length - 1].startsWith(SEQ_MARK)) parts = parts.slice(0, -1);
    const saltHex = String(parts[5] || '').toLowerCase();
    if (!/^[0-9a-f]+$/.test(saltHex) || saltHex.length % 2 !== 0) return null;
    return { keyId: _nonceKeyId(key, saltHex), saltHex };
}

function _nonceKeyId(key, saltHex) {
    // lib/hash is the ONE sha256 surface (hash-canon gate) - a direct
    // crypto.createHash here is the shape that gate exists to refuse.
    return require('./hash').sha256(key + '\u0000' + saltHex).slice(0, 32);
}

class Encrypt {
    // ============================================
    // CATEGORY A: Stateless ID Generation
    // ============================================

    /**
     * Generate unique ID (replaces scattered crypto.randomUUID)
     * @returns {string} UUID-style ID
     */
    static generateId() {
        return crypto.randomUUID();
    }

    /**
     * Generate short ID for internal use
     * (Wave 3 canon pin, #189) This is the NON-SECRET ID generator: lock ids,
     * session ids, cache keys. It is NOT secret-material — anything used as a
     * cryptographic key MUST come from Encrypt.key() (32 bytes hex, the one
     * secret-material generator; #186 bug 3 retired the UUID-as-key path).
     * Renaming generateShortId is out of scope for this pass (call-surface
     * churn); this block pins the intent so a future key-typed use of it is
     * caught as a canon violation in review.
     * @param {number} length - Length of ID
     * @returns {string} Short ID (non-secret)
     */
    static generateShortId(length = 8) {
        return crypto.randomBytes(length).toString('hex');
    }

    /**
     * Generate token (for locks, sessions)
     * @returns {string} Opaque token
     */
    static generateToken() {
        return crypto.randomBytes(32).toString('hex');
    }

    /**
     * Generate UUID v4
     * @returns {string} UUID
     */
    static uuid() {
        const bytes = crypto.randomBytes(16);
        // Set version (4) and variant (RFC 4122)
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = bytes.toString('hex');
        return hex.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    }

    /**
     * Generate key
     * @param {number} len - Key length in bytes (default: 32)
     * @returns {string} Hex key
     */
    static key(len = 32) {
        return crypto.randomBytes(len).toString('hex');
    }

    /**
     * Generate signed token with expiry
     * (F7, #189/A4) The plain 2-part Vant token format: "base64(json-payload).base64(hmac-sha256)".
     * NOT a JWT — the old {alg:'HS256',typ:'JWT'} header object was dead code
     * that never reached the wire (the token has no 3-part form), so the
     * device's comment lied about the format. Doc pin: if real 3-part JWT
     * interop is ever needed (dashboard federation), add an explicit
     * format:'jwt' opt-in — do not relabel this one.
     * @param {object} payload - Data to encode (userId, role, etc)
     * @param {string} secret - Secret key for signing
     * @param {number} expiresIn - Expiry in ms (default: 1 hour, clamped 1s-7d)
     * @returns {string} Signed token (2 parts: payload.signature)
     */
    static signToken(payload, secret, expiresIn = 3600000) {
        // (round-4b, R4-9) Fail closed on an absent/empty secret. The old code
        // passed the key straight to createHmac, which accepts '' and
        // undefined-keyed sign/verify pairs happily — so a token minted and
        // verified under the SAME missing secret validated, and any caller
        // that failed to thread the real secret both signed and accepted
        // tokens under a predictable key. A signing secret is mandatory.
        if (typeof secret !== 'string' || secret.length === 0) {
            throw new errors.VantError('signToken requires a non-empty secret', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        const now = Date.now();
        // Bounds check: min 1 sec, max 7 days
        // A non-numeric expiresIn ('1h', null, NaN) made the clamp NaN, the
        // exp field serialized as null, and verifyToken's `data.exp &&`
        // guard then accepted the token FOREVER. Non-finite = the default.
        const _exp = Number(expiresIn);
        const safeExpiry = Math.max(1000, Math.min(7 * 24 * 60 * 60 * 1000, Number.isFinite(_exp) ? _exp : 3600000));
        const data = {
            ...payload,
            iat: now,
            exp: now + safeExpiry
        };
        const encoded = Buffer.from(JSON.stringify(data)).toString('base64');
        const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64');
        return `${encoded}.${signature}`;
    }

    /**
     * Verify signed token
     * @param {string} token - Signed token
     * @param {string} secret - Secret key
     * @returns {object|null} Payload or null if invalid/expired
     */
    static verifyToken(token, secret) {
        // (round-4b, R4-9) An absent/empty secret must never validate. Under
        // the old code a token signed with '' (or undefined) verified with the
        // same missing secret — an attacker who knows a caller forgot the
        // secret can mint tokens. Refuse before any comparison.
        if (typeof secret !== 'string' || secret.length === 0) return null;
        if (typeof token !== 'string' || !token) return null;
        try {
            // Timing-safe comparison: raw string === leaks a prefix oracle on
            // signature bytes (A2's same lesson for validateApiKey). Same-code
            // canon: reuse hmacVerify's Buffer-based timingSafeEqual path.
            const [encoded, signature] = token.split('.');
            if (!encoded || !signature) return null;
            const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64');
            const a = Buffer.from(String(signature || ''));
            const b = Buffer.from(expected);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
            const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
            // Every minted token carries a numeric exp; one without it (or
            // with exp:null from the pre-fix NaN clamp) never expires - refuse.
            if (!data || typeof data.exp !== 'number' || !(data.exp >= Date.now())) return null;
            return data;
        } catch {
            return null;
        }
    }

    // ============================================
    // CATEGORY B: Encryption/Decryption
    // ============================================

    /**
     * Encrypt data with password/key
     * @param {string} data - Data to encrypt
     * @param {string} key - Encryption key
     * @param {object} opts - Options {algorithm, salt, ivLen}
     * @returns {string} Encrypted data (hex fields, salt:iv:authTag:encrypted)
     */
    /**
     * THE GCM NONCE BUDGET (#596).
     *
     * A random 96-bit nonce is safe for about 2^32 messages under ONE key
     * (birthday bound on a 2^96 space: at 2^32 messages the collision
     * probability is ~2^-32, and a single collision leaks the XOR of two
     * plaintexts and forges with the recovered keystream).
     *
     * The DEFAULT path never reaches that bound: `opts.salt` is random per
     * message, so PBKDF2 derives a FRESH key for every message and the budget
     * is per-message. The bound only becomes real when a caller PINS the salt
     * (to derive a stable key), which puts every message under one key - and
     * that path had no counter, no warning, and no documentation.
     *
     * So: a pinned-salt key is counted, and at the budget this module REFUSES
     * with a typed error rather than reuse a nonce into the birthday bound.
     * Rekeying means a NEW salt - that is what changes the derived key.
     *
     * The counter is per PROCESS. It bounds one long-lived runtime; a durable
     * install should rotate its pinned salt on a schedule (see
     * docs/security/encryption.md). A durable counter would need a store and
     * would still race across processes, so the honest contract is "count
     * what this process did, document the rest".
     */
    static nonceUsage(key, salt) {
        if (typeof key !== 'string' || !key) return null;
        if (!salt) return null;
        let saltHex;
        try { saltHex = _normalizeSalt(salt).toString('hex'); } catch (_e) { return null; }
        const id = _nonceKeyId(key, saltHex);
        const used = _nonceUsage.get(id) || 0;
        const budget = _nonceBudget();
        // (vant#699) The durable half: what the ledger in state/ has handed out
        // and what it has accepted. `durable: null` means the store could not
        // be read, not "no sequences issued".
        let durable = null;
        try { durable = require('./nonce-ledger').peek(id); } catch (e) { durable = null; }
        return { used, budget, remaining: Math.max(0, budget - used), pinned: true, durable };
    }

    /** The AEADs this build can open, named as a record names them. */
    static ciphers() {
        return CIPHERS.slice();
    }

    /** (vant#699) The only lanes allowed to take a deterministic counter nonce. */
    static orderedLanes() {
        return ORDERED_LANES.slice();
    }

    /**
     * (vant#699) Seal data on an ORDERED lane with a durable counter nonce.
     *
     * A counter nonce is only safe when the sequence is guaranteed unique per
     * key, so it is allowed on exactly the two lanes that have an order -
     * traveler packets and audit rows - and nowhere else. Every other caller
     * keeps the random nonce (`encrypt`), where the budget in #596 bounds it.
     *
     * The sequence comes from lib/nonce-ledger.js: durable, single-writer, and
     * bound to `keyId = sha256(key + salt)`. A PINNED salt is required, because
     * the keyId is what the ledger counts against - an unpinned salt derives a
     * fresh key per message, where a counter would mean nothing.
     *
     * opts.floor is the highest sequence the caller has already seen (from a
     * peer, a restored packet, an inbound row). A ledger behind that floor is a
     * restored or cloned brain and REFUSES with ENCRYPT_NONCE_ROLLBACK: it never
     * replays a number that was already minted elsewhere.
     */
    static async sealLane(lane, data, key, opts = {}) {
        if (!ORDERED_LANES.includes(lane)) {
            throw new errors.VantError(
                'A counter nonce is only for the ordered lanes (' + ORDERED_LANES.join(', ') + '), not ' + JSON.stringify(String(lane)),
                { code: 'ENCRYPT_NONCE_LANE', retryable: false, details: { lane, allowed: ORDERED_LANES.slice() } });
        }
        if (!key || typeof key !== 'string') {
            throw new errors.VantError('Encryption key/password required', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        if (opts.salt === undefined || opts.salt === null || opts.salt === '') {
            throw new errors.VantError(
                'An ordered lane needs a pinned salt: the durable sequence is counted per keyId = hash(key + salt)',
                { code: 'ENCRYPT_NONCE_LANE', retryable: false, details: { lane, salt: null } });
        }
        const salt = _normalizeSalt(opts.salt);
        const keyId = _nonceKeyId(key, salt.toString('hex'));
        const seq = await require('./nonce-ledger').allocate(keyId, { floor: opts.floor });
        return this.encrypt(data, key, { ...opts, salt, seq });
    }

    /**
     * (vant#699) Open a record sealed by `sealLane` and take its sequence.
     *
     * Order matters: the AEAD tag is verified FIRST, and only a record that
     * authenticated may move the ledger's high-water mark. A forged record that
     * could advance the counter would deny every later genuine one - that is a
     * denial of service dressed as a replay check.
     *
     * A sequence at or below the recorded high-water is a REPLAY and refuses
     * (ENCRYPT_NONCE_REPLAY). A record with no sequence is a random-nonce record
     * and has no order to check; ask `decrypt()` for it instead.
     */
    static async openLane(lane, record, key, opts = {}) {
        if (!ORDERED_LANES.includes(lane)) {
            throw new errors.VantError(
                'A counter nonce is only for the ordered lanes (' + ORDERED_LANES.join(', ') + '), not ' + JSON.stringify(String(lane)),
                { code: 'ENCRYPT_NONCE_LANE', retryable: false, details: { lane, allowed: ORDERED_LANES.slice() } });
        }
        if (!key || typeof key !== 'string') {
            throw new errors.VantError('Decryption key required', { code: 'E_DECRYPT_FORMAT', retryable: false });
        }
        const seq = _recordSeq(record);
        if (!seq) {
            throw new errors.VantError(
                'This record carries no nonce sequence (it took a random nonce): there is no order to check',
                { code: 'ENCRYPT_NONCE_LANE', retryable: false, details: { lane, seq: null } });
        }
        const ident = _recordKeyId(record, key);
        if (!ident) {
            throw new errors.VantError('Not a v2 Vant record (field 0 names no KDF and salt)',
                { code: 'E_DECRYPT_FORMAT', retryable: false });
        }
        const plaintext = this.decrypt(record, key, opts);
        await require('./nonce-ledger').observe(ident.keyId, seq, { floor: opts.floor });
        return { plaintext, seq, keyId: ident.keyId };
    }

    static encrypt(data, key, opts = {}) {
        // Use default key if not provided
        if (!key || typeof key !== 'string') {
            throw new errors.VantError('Encryption key/password required', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }

        const algorithm = 'aes-256-gcm';
        const hasPinnedSalt = opts.salt !== undefined && opts.salt !== null;
        const salt = hasPinnedSalt ? _normalizeSalt(opts.salt) : crypto.randomBytes(SALT_LEN);
        // (pass 178 stego-interop) default 12-byte GCM nonce; ivLen=16 opt-in
        // for byte-compat with pre-178 stones if a caller ever needs to
        // synthesize one (decrypt handles both by width sniffing).
        const ivLen = (opts.ivLen === 16) ? IV_LEN_LEGACY : IV_LEN_MODERN;
        const iv = crypto.randomBytes(ivLen);

        // (#596) A PINNED salt means ONE key across every message, which is
        // the only way this API can exhaust a 96-bit nonce. Count it, and
        // refuse at the budget instead of walking into the birthday bound.
        if (hasPinnedSalt) {
            const saltHex = salt.toString('hex');
            const id = _nonceKeyId(key, saltHex);
            const trackMax = _nonceTrackMax();
            if (!_nonceUsage.has(id) && _nonceUsage.size >= trackMax) {
                throw new errors.VantError(
                    'GCM nonce tracking is full (' + trackMax + ' distinct pinned-salt keys in this process): rekey with an existing salt, or restart to reset the per-process counters',
                    { code: errors.CODES.ENCRYPT_NONCE_TRACKING_FULL, retryable: false,
                      details: { tracked: _nonceUsage.size, max: trackMax } });
            }
            const used = (_nonceUsage.get(id) || 0) + 1;
            const budget = _nonceBudget();
            if (used > budget) {
                throw new errors.VantError(
                    'GCM nonce budget exhausted for this pinned-salt key (' + budget + ' messages): rekey with a new salt before encrypting more',
                    { code: errors.CODES.ENCRYPT_NONCE_BUDGET, retryable: false });
            }
            _nonceUsage.set(id, used);
        }

        // (vant#598) ONE exception to the v2 record, and it is a wire, not a
        // store: the r/2 relay envelope has a FROZEN shape (`web/kit` contract:
        // 32-hex salt first, 4 colon fields). A hop must keep it, so the relay
        // seal asks for the legacy record by name. At-rest records carry the
        // v2 header; a decrypt reads either.
        const wireEnvelope = opts.envelope === 'legacy';
        let derivedKey = _deriveScrypt(key, salt, KDF);
        if (wireEnvelope) derivedKey = _deriveLegacy(key, salt);

        // (vant#699) A counter-nonce record names its sequence in field 0, last:
        // `<header>$<aad marker>$nonce-ctr-<n>`. Only the ordered lanes ask for
        // one, and only through `sealLane()` below; a caller that passes `seq`
        // by hand still has to have gotten it from the durable ledger, and the
        // reader treats a repeated one as a replay.
        const seq = Number.isInteger(opts.seq) && opts.seq > 0 ? opts.seq : 0;
        // Format: <kdf header incl. salt>:iv:authTag:encrypted  (four fields;
        // field 0 names the KDF and its parameters - vant#598). A legacy
        // record's field 0 is the bare salt hex (the relay wire's frozen shape).
        // An at-rest record names `aad-v1` in field 0 and binds that exact
        // field into the tag, so the sequence and the cipher id cannot be
        // rewritten under a valid tag.
        const field0 = wireEnvelope
            ? salt.toString('hex')
            : (_kdfHeader(salt) + '$' + AAD_MARK + (seq ? '$nonce-ctr-' + seq : ''));
        const cipher = crypto.createCipheriv(algorithm, derivedKey, iv);
        if (!wireEnvelope) cipher.setAAD(_aadBytes(field0));

        let encrypted = cipher.update(data, 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const authTag = cipher.getAuthTag().toString('hex');
        const result = field0 + ':' + iv.toString('hex') + ':' + authTag + ':' + encrypted;

        // EVENT: encrypt complete
        _emit('encrypt:encrypted', { algorithm, cipher: CIPHER_DEFAULT, timestamp: Date.now() });

        return result;
    }

    /**
     * Decrypt data
     * @param {string} cipher - Encrypted data
     * @param {string} key - Decryption key
     * @param {object} opts - Options
     * @returns {string} Decrypted data
     */
    static decrypt(cipher, key, _opts = {}) {
        // (vant#595) A legacy record never named its AEAD, because this module
        // wrote nothing else. A tagged record names one in field 0 and that
        // name is what opens it - see `recordCipher` below.
        const algorithm = 'aes-256-gcm';
        let recordCipher = algorithm;
        // (F8, #189/A5) ONE return shape: decrypt() either RETURNS the
        // plaintext string or THROWS a typed error. The old split shape
        // (string on success, {error} on failure) made `${result}`/JSON.parse
        // callers stringify the error object or throw anyway; every
        // enumerated caller (stego, quasicrystal, storage/file, consensus,
        // msg) either already runs inside try/catch that maps to a typed
        // refusal, or was WRAPPING the {error} object transparently
        // (msg.js put the failure object into {content}). error-kin: encrypt()
        // throws, which is the same contract. Single-envelope holds.
        const _fail = (msg, code) => {
            const err = require('./error');
            if (code) throw new err.VantError(msg, { code, retryable: false });
            throw new err.VantError(msg, { code: E_DECRYPT_FAILED, retryable: false });
        };

        // (round-4b, R4-11) A non-string cipher (`decrypt(12345)` /
        // `decrypt(null)`) hit `cipher.split` and threw a raw TypeError out of
        // the caller — same untyped-crash class as the token/hmac edges. The
        // decrypt contract is "plaintext or typed VantError"; a bad argument
        // is the typed format refusal.
        if (typeof cipher !== 'string') {
            _fail('Invalid cipher format (expected salt:iv:authTag:encrypted)', 'E_DECRYPT_FORMAT');
        }
        if (typeof key !== 'string' || key.length === 0) {
            _fail('Decryption key required', 'E_DECRYPT_FORMAT');
        }

        const parts = cipher.split(':');
        if (parts.length !== 4) {
            _fail('Invalid cipher format (expected salt:iv:authTag:encrypted)', 'E_DECRYPT_FORMAT');
        }

        // (fix, pass-190 sweep) Decode + width-validate the IV HERE, before
        // the try, so the typed E_DECRYPT_FORMAT refusal isn't caught by
        // decrypt's own catch and re-wrapped as the generic
        // "Decryption failed - wrong key or corrupted data" message. The
        // stego-interop pin requires the honest IV-length complaint to reach
        // the caller intact (labs/STEGO-INTEROP-AUDIT.md §5).
        // (vant#598) Field 0 is either the v2 KDF header or a legacy bare salt.
        // The header is parsed OUTSIDE the try below so its typed format
        // refusal reaches the caller intact (same rule as the IV width check).
        let salt;
        let derive;
        let bindField0 = false;
        const field0Text = String(parts[0]);
        if (/^vant-kdf-[a-z0-9]+/i.test(field0Text) && !field0Text.startsWith(KDF_HEADER + '$')) {
            // A future/unknown record version is a typed refusal, never a fall
            // through to the bare-salt read path (which would guess).
            _fail('Unsupported encryption record version ("' + field0Text.slice(0, 24) + '") - this build reads ' + KDF_HEADER,
                'E_DECRYPT_FORMAT');
        }
        if (field0Text.startsWith(KDF_HEADER + '$')) {
            const parsed = _parseKdfHeader(field0Text);
            salt = parsed.salt;
            recordCipher = parsed.cipher;
            bindField0 = parsed.bindField0 === true;
            derive = (k, s) => _deriveScrypt(k, s, parsed.params);
        } else {
            salt = Buffer.from(field0Text, 'hex');
            derive = _deriveLegacy;
        }
        const iv = Buffer.from(parts[1], 'hex');
        const authTag = Buffer.from(parts[2], 'hex');
        const encrypted = parts[3];

        // (pass 178 stego-interop) IV width is the version marker: 32 hex
        // chars = legacy 16-byte record, 24 = modern 12-byte (and
        // Stegoframe-compatible) GCM nonce. No other sniffing needed.
        if (iv.length !== IV_LEN_MODERN && iv.length !== IV_LEN_LEGACY) {
            _fail('Unsupported IV length (' + iv.length + 'B) — not a Vant/stegoframe record', 'E_DECRYPT_FORMAT');
        }

        try {
            const derivedKey = derive(key, salt);
            const decipher = crypto.createDecipheriv(recordCipher, derivedKey, iv);
            // A marked record authenticates field 0; an unmarked one (written
            // before this pass) is read exactly as it was written - no AAD.
            if (bindField0) decipher.setAAD(_aadBytes(field0Text));
            decipher.setAuthTag(authTag);

            let decrypted = decipher.update(encrypted, 'hex', 'utf8');
            decrypted += decipher.final('utf8');

            // EVENT: decrypt complete
            _emit('encrypt:decrypted', { algorithm, timestamp: Date.now() });

            return decrypted;
        } catch (e) {
            // Wrong key or corrupted data — typed single-shape refusal (F8)
            _fail('Decryption failed - wrong key or corrupted data' +
                (e.code ? '' : ' (' + (e.message || e).slice(0, 80) + ')'), 'E_DECRYPT_FAILED');
        }
    }

    // ============================================
    // CATEGORY C: Hashing
    // ============================================

    /**
     * Hash a PASSWORD with optional salt. This is the password-hash lane
     * (PBKDF2-SHA256, 100000 iterations, 64-byte digest) - NOT the
     * message-encryption KDF, which is scrypt and lives in `encrypt()`
     * (vant#598). The docstring said "scrypt" while the code hashed with
     * PBKDF2; the comment lied, not the code.
     * @param {string} data - Data to hash
     * @param {string} salt - Salt (optional, auto-generated)
     * @returns {string} Hash (format: salt:hash)
     */
    static hash(data, salt = null) {
        // (round-12 keys) The module's contract is "a value or a coded
        // VantError"; a non-string password reached pbkdf2 and threw a raw
        // ERR_INVALID_ARG_TYPE out of the exported hashPassword().
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) {
            throw new errors.VantError('hash requires a string or Buffer password', { code: 'ENCRYPT_INPUT_INVALID', retryable: false });
        }
        if (!salt) {
            salt = crypto.randomBytes(SALT_LEN).toString('hex');
        }
        const hash = crypto.pbkdf2Sync(data, salt, 100000, 64, 'sha256').toString('hex');
        return salt + ':' + hash;
    }

    /**
     * Verify hash
     * @param {string} data - Data to verify
     * @param {string} hash - Stored hash
     * @returns {boolean} Match
     */
    static verify(data, hash) {
        // (pass 206, issue #188-A1) A malformed stored hash crashed the CALLER:
        // the shape guard passed 'ab:cd' (parts.length === 2) but the expected
        // half was non-hex/short, and timingSafeEqual THROWS on unequal buffer
        // lengths ('Input buffers must have the same byte length').
        // verify() answers "no match", never throws on bad input.
        const parts = typeof hash === 'string' ? hash.split(':') : [];
        if (parts.length !== 2) {
            return false;
        }
        const salt = parts[0];
        const expectedHex = parts[1];
        // Hex-validity + length guard BEFORE the buffer compare: invalid hex
        // or any length != computed digest length is a non-match (some pbkdf2
        // hash stocks use different digest sizes; anything unequal rejects).
        if (!/^[0-9a-f]+$/i.test(expectedHex)) return false;
        const computed = crypto.pbkdf2Sync(data, salt, 100000, 64, 'sha256').toString('hex');
        if (expectedHex.length !== computed.length) return false;
        const expected = Buffer.from(expectedHex, 'hex');
        return crypto.timingSafeEqual(expected, Buffer.from(computed, 'hex'));
    }

    /**
     * Quick sha256 hash (for logging, caching, cache keys)
     * @param {string} data - Data to hash
     * @returns {string} SHA256 hash
     */
    static sha256(data) {
        // (round-12 keys) Typed refusal for a shape the digest cannot take:
        // crypto.update() threw a raw TypeError out of the consensus ledger
        // builders (createdHash, checksum) when a caller passed an object.
        if (typeof data !== 'string' && !Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
            throw new errors.VantError('sha256 requires a string, Buffer or Uint8Array', { code: 'ENCRYPT_INPUT_INVALID', retryable: false });
        }
        // (Wave C) delegate to the canonical hashing module
        return require('./hash').sha256(data);
    }

    // ============================================
    // CATEGORY D: HMAC
    // ============================================

    // (Wave 3, #189/R4) The hmac()/verifyHmac() pair is DELETED: zero callers
    // repo-wide (grep), and verifyHmac was the module's second raw
    // timingSafeEqual site — the one HMAC canon is hmacSign/hmacVerify
    // (CATEGORY F), which crew-bus/messaging/webhooks all use.

    // ============================================
    // CATEGORY F: HMAC (for webhooks)
    // ============================================

    /**
     * Sign data with HMAC (for webhooks)
     * @param {string} data - Data to sign
     * @param {string} key - Secret key
     * @returns {string} HMAC signature (hex)
     */
    static hmacSign(data, key) {
        // (round-5, R5-1) A missing/non-string key used to throw a raw
        // ERR_INVALID_ARG_TYPE out of every caller (crew-bus send, messaging
        // signEnvelope, relay seal). Refuse typed so the failure names itself
        // and the module keeps its "coded VantError" contract.
        if (typeof key !== 'string' || key.length === 0) {
            throw new errors.VantError('hmacSign requires a non-empty string key', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
    }

    /**
     * Verify HMAC signature (timing-safe)
     * @param {string} data - Data to verify
     * @param {string} key - Secret key
     * @param {string} signature - Expected signature
     * @returns {boolean} Valid
     */
    static hmacVerify(data, key, signature) {
        // (round-4b, R4-10) Hostile signatures crashed the CALLER: a
        // non-string `signature` (undefined/object) hit Buffer.from(..., 'hex')
        // and threw ERR_INVALID_ARG_TYPE out of every verify path (webhook
        // intake, messaging, crew-bus). A verifier answers "invalid", never
        // throws on bad input. Non-string key/signature = no valid signature.
        if (typeof key !== 'string' || key.length === 0) return false;
        if (typeof signature !== 'string' || signature.length === 0) return false;
        if (!/^[0-9a-f]+$/i.test(signature)) return false;
        // (round-5, R5-1) A non-string `data` (object/Buffer/number) used to
        // throw a raw ERR_INVALID_ARG_TYPE out of hmacSign's update(). Verify
        // is TOTAL: if the data cannot be signed, it cannot match — false.
        let expected;
        try { expected = this.hmacSign(data, key); } catch (e) { return false; }
        // Exact digest width: Buffer.from(hex) silently drops a trailing odd
        // nibble, so `sig + '0'` decoded to the same bytes and verified - a
        // second wire spelling of one signature (replay dedupe keys on it).
        if (signature.length !== expected.length) return false;
        const sigBuf = Buffer.from(signature, 'hex');
        const expBuf = Buffer.from(expected, 'hex');
        if (sigBuf.length !== expBuf.length) return false;
        return crypto.timingSafeEqual(sigBuf, expBuf);
    }

    // ============================================
    // (F1, #189) CATEGORY G REMOVED. The aesGcmEncrypt/aesGcmDecrypt pair
    // referenced IV_LEN — a name that never existed in this module (the
    // real constants are IV_LEN_MODERN/IV_LEN_LEGACY) — so BOTH functions
    // crashed at call time with `IV_LEN is not defined`. Zero callers
    // verified (grep across lib/, bin/, tests/), and stego/horcrux use the
    // canonical Encrypt.encrypt(..., {ivLen:16}) path instead. R3 says delete
    // the category rather than resurrect a parallel raw-Buffer AES interface
    // next to encrypt() — one crypto canon.
    // ============================================

// ============================================
// CATEGORY H: RSA (Asymmetric)
// ============================================

    /**
     * Generate RSA key pair
     * @param {number} bits - Key size (default: 2048, min: 2048)
     * @returns {object} { publicKey, privateKey }
     */
    static rsaKeyPair(bits = 2048) {
        if (bits < 2048) throw new errors.VantError('RSA key size must be at least 2048 bits', { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false });
        return crypto.generateKeyPairSync('rsa', {
            modulusLength: bits,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        });
    }

    /**
     * Encrypt with RSA public key (OAEP)
     * @param {string} data - Data to encrypt
     * @param {string} publicKey - PEM public key
     * @returns {string} Base64 encrypted data
     */
    static rsaEncrypt(data, publicKey) {
        // (round-12 keys) typed argument refusals — see rsaVerify's note.
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) {
            throw new errors.VantError('rsaEncrypt requires string or Buffer data', { code: 'ENCRYPT_INPUT_INVALID', retryable: false });
        }
        if (typeof publicKey !== 'string' || publicKey.length === 0) {
            throw new errors.VantError('rsaEncrypt requires a PEM public key', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        const encrypted = crypto.publicEncrypt({
            key: publicKey,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        }, Buffer.from(data));
        return encrypted.toString('base64');
    }

    /**
     * Decrypt with RSA private key (OAEP)
     * @param {string} cipher - Base64 encrypted data
     * @param {string} privateKey - PEM private key
     * @returns {string} Decrypted data
     */
    static rsaDecrypt(cipher, privateKey) {
        if (typeof cipher !== 'string' || cipher.length === 0) {
            throw new errors.VantError('rsaDecrypt requires a base64 cipher string', { code: 'ENCRYPT_INPUT_INVALID', retryable: false });
        }
        if (typeof privateKey !== 'string' || privateKey.length === 0) {
            throw new errors.VantError('rsaDecrypt requires a PEM private key', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        const decrypted = crypto.privateDecrypt({
            key: privateKey,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        }, Buffer.from(cipher, 'base64'));
        return decrypted.toString('utf8');
    }

    /**
     * Sign with RSA private key
     * @param {string} data - Data to sign
     * @param {string} privateKey - PEM private key
     * @returns {string} Base64 signature
     */
    static rsaSign(data, privateKey) {
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) {
            throw new errors.VantError('rsaSign requires string or Buffer data', { code: 'ENCRYPT_INPUT_INVALID', retryable: false });
        }
        if (typeof privateKey !== 'string' || privateKey.length === 0) {
            throw new errors.VantError('rsaSign requires a PEM private key', { code: errors.CODES.ENCRYPT_KEY_REQUIRED, retryable: false });
        }
        const sign = crypto.createSign('SHA256');
        sign.update(data);
        sign.end();
        return sign.sign(privateKey, 'base64');
    }

    /**
     * Verify RSA signature
     * @param {string} data - Original data
     * @param {string} signature - Base64 signature
     * @param {string} publicKey - PEM public key
     * @returns {boolean} Valid or not
     */
    static rsaVerify(data, signature, publicKey) {
        // (round-12 keys) A VERIFIER answers false, never throws. A hostile
        // signature (undefined, non-base64) reached createVerify.verify and
        // threw ERR_INVALID_ARG_TYPE, and a garbage publicKey threw
        // DECODER::unsupported out of the caller — the same untyped-crash
        // class hmacVerify (R4-10) and verifyToken (R4-9) already closed on
        // their own surfaces. crypto work stays inside the try: a key that
        // will not parse is simply not a key that signed this data.
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) return false;
        if (typeof signature !== 'string' || signature.length === 0) return false;
        if (typeof publicKey !== 'string' || publicKey.length === 0) return false;
        try {
            const verify = crypto.createVerify('SHA256');
            verify.update(data);
            verify.end();
            return verify.verify(publicKey, signature, 'base64');
        } catch (e) {
            return false;
        }
    }
}

// (vant#598) The KDF policy is DATA, exported so a test can compare it to a
// floor it hardcodes, and so the docs can be checked against the code.
Encrypt.KDF = KDF;
Encrypt.KDF_FLOOR = KDF_FLOOR;
Encrypt.LEGACY_KDF = LEGACY_KDF;
Encrypt.KDF_HEADER = KDF_HEADER;
Encrypt.CIPHERS = CIPHERS;

module.exports = Encrypt;
module.exports.default = Encrypt;
