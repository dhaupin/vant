/**
 * Shamir secret sharing over GF(256) — the ONE implementation.
 *
 * Key escrow (vant#629) and horcrux shards (vant#592) each carried the same
 * polynomial split and Lagrange interpolation. Two copies of the field math
 * is two places for a carrying bug to hide, so this module owns the math and
 * the callers own their document formats.
 *
 * The field is parameterized because the two callers picked different
 * irreducible polynomials before this module existed: key shares use the AES
 * field (0x11b, generator 3) and horcrux shards use 0x11d (generator 2).
 * Changing either would invalidate shares already written, so both fields are
 * built here from one code path. Never mix shares across fields.
 *
 * A byte-wise split: every payload byte is the constant term of its own
 * random polynomial, and a share is that polynomial evaluated at x = index.
 * Fewer than `threshold` shares reveal nothing (information-theoretic).
 *
 * (round 353, T1075-VANT-KR4W2) The math refuses what it cannot represent.
 * Before this, `combineBytes` passed `x` straight into the log/exp tables, so
 * `x: 1.5` or `x: null` produced a WRONG secret silently and `x: '1'` produced
 * the RIGHT one (a string index works by accident); `splitBytes` coerced any
 * non-Buffer with `String()`, so `splitBytes({a:1})` happily split the literal
 * text `[object Object]`. Both are now typed `E_SHAMIR_SHAPE` refusals.
 *
 * This module carries NO integrity check of its own: a flipped share byte
 * yields a different secret with no error, because information-theoretic
 * secrecy and tamper detection are different problems. Callers verify -
 * `lib/key-escrow.js` checksums every share and pins the set id, and
 * `lib/horcrux-census.js` re-hashes the reconstructed payload. A new caller
 * must do the same.
 */

'use strict';

const crypto = require('crypto');
const errors = require('./error');

const MAX_SHARES = 255;

function createField(polynomial, generator) {
    if (!Number.isInteger(polynomial) || polynomial < 0x100 || polynomial > 0x1ff) {
        throw new errors.VantError('shamir: polynomial must be a 9-bit integer', {
            code: 'E_SHAMIR_FIELD', retryable: false
        });
    }
    if (!Number.isInteger(generator) || generator < 2 || generator > 255) {
        throw new errors.VantError('shamir: generator must be a byte', {
            code: 'E_SHAMIR_FIELD', retryable: false
        });
    }

    const exp = new Uint8Array(512);
    const log = new Uint8Array(256);

    const rawMul = (a, b) => {
        let p = 0;
        while (b) {
            if (b & 1) p ^= a;
            a <<= 1;
            if (a & 0x100) a ^= polynomial;
            b >>= 1;
        }
        return p & 0xff;
    };

    let v = 1;
    for (let i = 0; i < 255; i++) {
        exp[i] = v;
        log[v] = i;
        v = rawMul(v, generator);
    }
    for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];

    const mul = (a, b) => (!a || !b ? 0 : exp[log[a] + log[b]]);

    const div = (a, b) => {
        if (!b) {
            throw new errors.VantError('shamir: division by zero in the field', {
                code: 'E_SHAMIR_DIV_ZERO', retryable: false
            });
        }
        if (!a) return 0;
        return exp[(log[a] - log[b] + 255) % 255];
    };

    /** Horner evaluation; addition is XOR. */
    const evalPoly = (coeffs, x) => {
        let y = 0;
        for (let i = coeffs.length - 1; i >= 0; i--) y = mul(y, x) ^ coeffs[i];
        return y;
    };

    /** Lagrange interpolation at x = 0 over `{x, y}` points. */
    const interpolateAtZero = (points) => {
        let out = 0;
        for (let i = 0; i < points.length; i++) {
            let num = 1;
            let den = 1;
            for (let j = 0; j < points.length; j++) {
                if (i === j) continue;
                num = mul(num, points[j].x);
                den = mul(den, points[i].x ^ points[j].x);
            }
            out ^= mul(points[i].y, div(num, den));
        }
        return out;
    };

    return { polynomial, generator, mul, div, evalPoly, interpolateAtZero };
}

/** AES field: x^8 + x^4 + x^3 + x + 1, generator 3 (key shares). */
const FIELD_11B = createField(0x11b, 3);
/** x^8 + x^4 + x^3 + x^2 + 1, generator 2 (horcrux shards). */
const FIELD_11D = createField(0x11d, 2);

function _optionsError(message) {
    return new errors.VantError(message, { code: 'E_SHAMIR_OPTIONS', retryable: false });
}

/**
 * Split `secret` into `total` byte buffers, any `threshold` of which rebuild
 * it. Share `i` (1-based) is `shares[i - 1]`.
 *
 * @param {Buffer|string} secret
 * @param {{total?: number, threshold?: number, field?: object}} [opts]
 * @returns {Buffer[]}
 */
function splitBytes(secret, opts = {}) {
    if (!Buffer.isBuffer(secret) && typeof secret !== 'string') {
        throw new errors.VantError(
            'shamir: the secret must be a Buffer or a string, got ' +
            (secret === null ? 'null' : Array.isArray(secret) ? 'array' : typeof secret),
            { code: 'E_SHAMIR_SHAPE', retryable: false });
    }
    const buf = Buffer.isBuffer(secret) ? Buffer.from(secret) : Buffer.from(secret, 'utf8');
    if (buf.length === 0) {
        throw new errors.VantError('shamir: an empty secret has nothing to split',
            { code: 'E_SHAMIR_SHAPE', retryable: false });
    }
    const total = Number(opts.total === undefined ? 5 : opts.total);
    const threshold = Number(opts.threshold === undefined ? 3 : opts.threshold);
    const field = opts.field || FIELD_11B;

    if (!Number.isInteger(total) || total < 1 || total > MAX_SHARES) {
        throw _optionsError('shamir: total must be an integer from 1 to ' + MAX_SHARES);
    }
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > total) {
        throw _optionsError('shamir: threshold must be an integer from 1 to total (' + total + ')');
    }

    const shares = Array.from({ length: total }, () => Buffer.alloc(buf.length));
    for (let pos = 0; pos < buf.length; pos++) {
        const coeffs = new Uint8Array(threshold);
        coeffs[0] = buf[pos];
        if (threshold > 1) {
            const rnd = crypto.randomBytes(threshold - 1);
            for (let c = 1; c < threshold; c++) coeffs[c] = rnd[c - 1];
        }
        for (let x = 1; x <= total; x++) shares[x - 1][pos] = field.evalPoly(coeffs, x);
    }
    return shares;
}

/**
 * Rebuild a payload from `{x, y}` points. The caller owns the quorum rule;
 * this function only requires at least one point and equal lengths.
 *
 * @param {Array<{x: number, y: Buffer}>} points
 * @param {{field?: object}} [opts]
 * @returns {Buffer}
 */
function combineBytes(points, opts = {}) {
    const list = Array.isArray(points) ? points : [];
    const field = opts.field || FIELD_11B;
    if (list.length === 0) {
        throw new errors.VantError('shamir: no points to combine', {
            code: 'E_SHAMIR_NO_POINTS', retryable: false
        });
    }
    const len = list[0] && list[0].y && list[0].y.length;
    if (!Number.isInteger(len) || list.some((p) => !p || !Buffer.isBuffer(p.y) || p.y.length !== len)) {
        throw new errors.VantError('shamir: points must carry buffers of equal length', {
            code: 'E_SHAMIR_SHAPE', retryable: false
        });
    }
    // x is a field element and is used as a table index: an unrepresentable one
    // (a float, a numeric string, null, a value past 255) cannot be interpolated,
    // and before this check it silently produced a wrong secret. x = 0 is
    // refused too: the share at x = 0 IS the secret, so accepting one would let a
    // caller hand in the secret and call it a share.
    const seen = new Set();
    for (const p of list) {
        if (!Number.isInteger(p.x) || p.x < 0 || p.x > 255) {
            throw new errors.VantError(
                'shamir: every point needs an integer x from 0 to 255, got ' + JSON.stringify(p.x),
                { code: 'E_SHAMIR_SHAPE', retryable: false });
        }
        if (p.x === 0) {
            throw new errors.VantError('shamir: x = 0 is the secret itself, not a share',
                { code: 'E_SHAMIR_SHAPE', retryable: false });
        }
        if (seen.has(p.x)) {
            throw new errors.VantError('shamir: two points share x = ' + p.x + ' (a share index may appear once)',
                { code: 'E_SHAMIR_SHAPE', retryable: false });
        }
        seen.add(p.x);
    }
    const out = Buffer.alloc(len);
    for (let i = 0; i < len; i++) {
        out[i] = field.interpolateAtZero(list.map((p) => ({ x: p.x, y: p.y[i] })));
    }
    return out;
}

module.exports = {
    MAX_SHARES,
    createField,
    FIELD_11B,
    FIELD_11D,
    splitBytes,
    combineBytes
};
