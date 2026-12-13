/**
 * Key recovery escrow (vant#629) - `vant-key-share/1`
 *
 * THE GAP: at-rest encryption (lib/storage/file.js, and the brain writer since
 * #591) makes the key the single point of failure. Lose `VANT_STORAGE_KEY` and
 * every sealed byte is gone: there is no recovery share and no recovery
 * procedure, so an operator who values availability does not turn encryption
 * on. Encryption that can lose everything is encryption in name.
 *
 * THE FIX: a threshold split of the key material, with shares the operator
 * writes to separate places. Any `threshold` shares reconstruct the key; fewer
 * reveal nothing, and the refusal names only the counts. The split is Shamir
 * over GF(256) with no new dependency: each byte of the key is the constant
 * term of its own random polynomial, and a share is one evaluation point.
 *
 * THE SHARE IS A DOCUMENT, NOT A NUMBER. It carries a set id (so shares from
 * two different splits cannot be mixed), its index, the threshold and total,
 * and a checksum over all of them. A damaged share is refused by index - never
 * silently interpolated into plausible garbage, which is the same failure as
 * an empty backup with extra steps.
 *
 * WHAT THIS IS NOT: a share is not encrypted. `threshold - 1` shares and the
 * checksum leak nothing about the key (information-theoretic), but anyone who
 * holds `threshold` shares holds the key. The operator's job is to put them in
 * `threshold` different places, and `vant key split` says so.
 */

'use strict';

const crypto = require('crypto');
const errors = require('./error');

const SCHEMA = 'vant-key-share/1';
const MIN_KEY_BYTES = 16;
const MAX_KEY_BYTES = 128;
const MAX_SHARES = 255;
const CHECK_HEX = 16;

// ==================== GF(256) ====================
// The AES field: polynomial x^8 + x^4 + x^3 + x + 1 (0x11b), generator 3.
// Addition and subtraction are XOR. The tables are built once, at load.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);

function _rawMul(a, b) {
    let p = 0;
    while (b) {
        if (b & 1) p ^= a;
        a <<= 1;
        if (a & 0x100) a ^= 0x11b;
        b >>= 1;
    }
    return p & 0xff;
}

(function _tables() {
    let v = 1;
    for (let i = 0; i < 255; i++) {
        EXP[i] = v;
        LOG[v] = i;
        v = _rawMul(v, 3);
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function _mul(a, b) {
    if (!a || !b) return 0;
    return EXP[LOG[a] + LOG[b]];
}

function _div(a, b) {
    if (!b) {
        throw new errors.VantError('key share: division by zero in the field', {
            code: 'E_KEY_SHARE_INVALID', retryable: false
        });
    }
    if (!a) return 0;
    return EXP[(LOG[a] - LOG[b] + 255) % 255];
}

/** Lagrange interpolation at x = 0 over the given `{x, y}` points. */
function _interpolateAtZero(points) {
    let out = 0;
    for (let i = 0; i < points.length; i++) {
        let num = 1;
        let den = 1;
        for (let j = 0; j < points.length; j++) {
            if (i === j) continue;
            num = _mul(num, points[j].x);
            den = _mul(den, points[i].x ^ points[j].x);
        }
        out ^= _mul(points[i].y, _div(num, den));
    }
    return out;
}

// ==================== KEY MATERIAL ====================
/**
 * Normalize key material to a Buffer.
 *
 * Accepts a Buffer, a hex string (64 or 32-256 hex chars) or arbitrary text
 * (the storage key is a passphrase today, so text is the common case). The
 * value that is split is the value that must be recovered: this function never
 * hashes or re-encodes it, because a recovered key that differs from the one
 * the operator had opens nothing.
 */
function normalizeKey(value) {
    let buf;
    if (Buffer.isBuffer(value)) buf = Buffer.from(value);
    else if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            throw new errors.VantError('key escrow: key material is empty', {
                code: 'E_KEY_INVALID', retryable: false
            });
        }
        buf = /^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0
            ? Buffer.from(trimmed, 'hex')
            : Buffer.from(trimmed, 'utf8');
    } else {
        throw new errors.VantError('key escrow: key material must be a string or Buffer', {
            code: 'E_KEY_INVALID', retryable: false
        });
    }
    if (buf.length < MIN_KEY_BYTES || buf.length > MAX_KEY_BYTES) {
        throw new errors.VantError(
            'key escrow: key material must be ' + MIN_KEY_BYTES + '-' + MAX_KEY_BYTES + ' bytes, got ' + buf.length,
            { code: 'E_KEY_INVALID', retryable: false, details: { bytes: buf.length } });
    }
    return buf;
}

// ==================== SHARE FORMAT ====================
function _checksum(setId, index, threshold, total, payloadHex) {
    return crypto.createHash('sha256')
        .update([SCHEMA, setId, index, threshold, total, payloadHex].join('|'))
        .digest('hex')
        .slice(0, CHECK_HEX);
}

function _formatShare(setId, index, threshold, total, payload) {
    const payloadHex = payload.toString('hex');
    return [SCHEMA, setId, index, threshold, total, payloadHex,
        _checksum(setId, index, threshold, total, payloadHex)].join('$');
}

/**
 * Parse and verify one share. A bad shape or a checksum mismatch is a typed
 * refusal that names the INDEX (when it is readable) and never the payload.
 */
function parseShare(share) {
    const text = typeof share === 'string' ? share.trim() : '';
    const parts = text.split('$');
    const bad = (why, index) => new errors.VantError(
        'key share is not valid' + (index ? ' (share index ' + index + ')' : '') + ': ' + why,
        { code: 'E_KEY_SHARE_CORRUPT', retryable: false, details: { index: index || null, why } });

    if (parts.length !== 7) throw bad('expected 7 fields, got ' + parts.length, null);
    if (parts[0] !== SCHEMA) throw bad('unknown schema', null);
    const setId = parts[1];
    if (!/^[0-9a-f]{16}$/.test(setId)) throw bad('set id is not 16 hex chars', null);

    const index = Number(parts[2]);
    const threshold = Number(parts[3]);
    const total = Number(parts[4]);
    if (!Number.isInteger(index) || index < 1 || index > MAX_SHARES) throw bad('index out of range', null);
    if (!Number.isInteger(threshold) || threshold < 2 || threshold > MAX_SHARES) throw bad('threshold out of range', index);
    if (!Number.isInteger(total) || total < threshold || total > MAX_SHARES) throw bad('total out of range', index);

    const payloadHex = parts[5];
    if (!/^[0-9a-f]+$/.test(payloadHex) || payloadHex.length % 2 !== 0) throw bad('payload is not even-length hex', index);
    const payload = Buffer.from(payloadHex, 'hex');
    if (payload.length < MIN_KEY_BYTES || payload.length > MAX_KEY_BYTES) throw bad('payload length out of range', index);

    const check = parts[6];
    if (check !== _checksum(setId, index, threshold, total, payloadHex)) throw bad('checksum mismatch', index);

    return { schema: SCHEMA, setId, index, threshold, total, payload, payloadHex };
}

// ==================== SPLIT ====================
/**
 * Split key material into `shares` shares, any `threshold` of which rebuild it.
 *
 * @param {string|Buffer} secret
 * @param {{shares?: number, threshold?: number}} [opts]
 * @returns {{schema, setId, threshold, total, keyBytes, shares: string[]}}
 */
function split(secret, opts = {}) {
    const key = normalizeKey(secret);
    const total = opts.shares === undefined ? 5 : Number(opts.shares);
    const threshold = opts.threshold === undefined ? 3 : Number(opts.threshold);

    if (!Number.isInteger(total) || total < 2 || total > MAX_SHARES) {
        throw new errors.VantError('key split: shares must be an integer 2-' + MAX_SHARES, {
            code: 'E_KEY_SPLIT_OPTIONS', retryable: false, details: { shares: opts.shares }
        });
    }
    if (!Number.isInteger(threshold) || threshold < 2 || threshold > total) {
        throw new errors.VantError('key split: threshold must be an integer 2-' + total, {
            code: 'E_KEY_SPLIT_OPTIONS', retryable: false, details: { threshold: opts.threshold, shares: total }
        });
    }

    const setId = crypto.randomBytes(8).toString('hex');
    // One random polynomial per key byte; coefficient 0 is the secret byte.
    const polys = [];
    for (let i = 0; i < key.length; i++) {
        const coeffs = new Uint8Array(threshold);
        const random = crypto.randomBytes(threshold - 1);
        coeffs[0] = key[i];
        for (let c = 1; c < threshold; c++) coeffs[c] = random[c - 1];
        polys.push(coeffs);
    }

    const shares = [];
    for (let x = 1; x <= total; x++) {
        const payload = Buffer.alloc(key.length);
        for (let i = 0; i < key.length; i++) {
            const coeffs = polys[i];
            // Horner: y = c0 + x*(c1 + x*(c2 + ...)), XOR for addition.
            let y = 0;
            for (let c = coeffs.length - 1; c >= 0; c--) y = _mul(y, x) ^ coeffs[c];
            payload[i] = y;
        }
        shares.push(_formatShare(setId, x, threshold, total, payload));
    }

    return { schema: SCHEMA, setId, threshold, total, keyBytes: key.length, shares };
}

// ==================== VERIFY ====================
/**
 * Grade a set of shares without reconstructing anything.
 *
 * @returns {{ok, setId, threshold, total, have, valid: number[], corrupt: {index, reason}[]}}
 */
function verify(shares) {
    const list = Array.isArray(shares) ? shares : [];
    const valid = [];
    const corrupt = [];
    const seen = new Map();
    let setId = null;
    let threshold = null;
    let total = null;
    let usable = 0;

    for (const raw of list) {
        let parsed;
        try {
            parsed = parseShare(raw);
        } catch (e) {
            corrupt.push({ index: (e.details && e.details.index) || null, reason: e.code || 'E_KEY_SHARE_CORRUPT' });
            continue;
        }
        if (seen.has(parsed.index)) {
            if (seen.get(parsed.index) !== parsed.payloadHex) {
                corrupt.push({ index: parsed.index, reason: 'duplicate index with different content' });
            }
            continue;
        }
        seen.set(parsed.index, parsed.payloadHex);
        valid.push(parsed.index);
        if (setId === null) {
            setId = parsed.setId;
            threshold = parsed.threshold;
            total = parsed.total;
            usable = 1;
        } else if (parsed.setId !== setId || parsed.threshold !== threshold || parsed.total !== total) {
            corrupt.push({ index: parsed.index, reason: 'share belongs to a different split' });
        } else {
            usable += 1;
        }
    }

    return {
        ok: corrupt.length === 0 && usable >= (threshold || Infinity),
        setId,
        threshold,
        total,
        have: valid.length,
        valid,
        corrupt
    };
}

// ==================== RECOVER ====================
/**
 * Reconstruct key material from a quorum of shares.
 *
 * A below-threshold request answers `E_KEY_QUORUM` with the counts and nothing
 * else: no partial key, no share payload, no "close" guess. On success the
 * recovery is written to the audit chain as `key:recover`; if that row cannot
 * land the caller gets a typed refusal instead of an unlogged key, because a
 * recovery nobody can see is indistinguishable from an exfiltration.
 *
 * @param {string[]} shares
 * @param {{actor?: string, audit?: boolean}} [opts]
 * @returns {{key: Buffer, keyHex: string, setId, threshold, total, used: number[], audited: boolean}}
 */
function recover(shares, opts = {}) {
    const list = Array.isArray(shares) ? shares : [];
    if (list.length === 0) {
        throw new errors.VantError('key recover: no shares were given', {
            code: 'E_KEY_QUORUM', retryable: false, details: { have: 0, need: null }
        });
    }

    const parsed = [];
    for (const raw of list) {
        const share = parseShare(raw); // corrupt share: typed refusal, names the index
        const first = parsed[0];
        // A set mismatch is checked BEFORE duplicate indices: two splits both
        // number their shares 1..N, so the honest answer is "different split",
        // not "two shares claim index 1".
        if (first && share.setId !== first.setId) {
            throw new errors.VantError('key recover: shares come from different splits (set ids differ)', {
                code: 'E_KEY_SHARE_MISMATCH', retryable: false,
                details: { expected: first.setId, got: share.setId, index: share.index }
            });
        }
        if (first && (share.threshold !== first.threshold || share.total !== first.total)) {
            throw new errors.VantError('key recover: shares disagree on the threshold or total', {
                code: 'E_KEY_SHARE_MISMATCH', retryable: false, details: { index: share.index }
            });
        }
        if (parsed.some((p) => p.index === share.index)) {
            const other = parsed.find((p) => p.index === share.index);
            if (other.payloadHex !== share.payloadHex) {
                throw new errors.VantError('key recover: two shares claim index ' + share.index + ' with different content', {
                    code: 'E_KEY_SHARE_CORRUPT', retryable: false, details: { index: share.index }
                });
            }
            continue;
        }
        parsed.push(share);
    }

    const first = parsed[0];

    if (parsed.length < first.threshold) {
        throw new errors.VantError(
            'key recover: ' + first.threshold + ' shares are required, ' + parsed.length + ' were given',
            { code: 'E_KEY_QUORUM', retryable: false, details: { have: parsed.length, need: first.threshold } });
    }

    const quorum = parsed.slice(0, first.threshold);
    const key = Buffer.alloc(first.payload.length);
    for (let i = 0; i < key.length; i++) {
        key[i] = _interpolateAtZero(quorum.map((s) => ({ x: s.index, y: s.payload[i] })));
    }

    let audited = false;
    if (opts.audit !== false) {
        try {
            require('./audit').log('key:recover', {
                set: first.setId,
                threshold: first.threshold,
                total: first.total,
                shares: quorum.length,
                keyBytes: key.length,
                actor: opts.actor || 'cli'
            });
            audited = true;
        } catch (e) {
            key.fill(0);
            throw new errors.VantError('key recover: the recovery could not be audited, so the key was not released (' + (e.code || e.message) + ')', {
                code: 'E_KEY_AUDIT_REQUIRED', retryable: false, details: { cause: e.code || e.message }
            });
        }
    }

    return {
        key,
        keyHex: key.toString('hex'),
        setId: first.setId,
        threshold: first.threshold,
        total: first.total,
        used: quorum.map((s) => s.index),
        audited
    };
}

module.exports = {
    SCHEMA,
    MIN_KEY_BYTES,
    MAX_KEY_BYTES,
    normalizeKey,
    parseShare,
    split,
    verify,
    recover
};
