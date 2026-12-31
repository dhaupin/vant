'use strict';

/**
 * Horcrux stone verification (vant#792 requirement 2).
 *
 * A carrier digest proves the FILE is the file. It says nothing about whether
 * the brain inside is the brain that was captured - a re-encoded carrier with
 * a different payload hashes differently, but so does a single flipped pixel,
 * and neither tells an operator which claim broke.
 *
 * So a stone carries two claims, and this module recomputes both:
 *   - `carrier` - sha256 of the bytes on disk (what a README pins);
 *   - `content` - sha256 over the PLAINTEXT brain, one line per record
 *                 (`<brain>|<path>|<sha256 of content>`), sorted and stable.
 *
 * A stone minted before the claim existed answers `unclaimed`: the digest is
 * recomputed and reported, but there is nothing to compare it with, and that
 * is not a pass.
 */

const path = require('path');
const hash = require('./hash');
const primitives = require('./primitives');
const stego = require('./stego');
const Encrypt = require('./encrypt');
const errors = require('./error');

const ENCRYPTED_JSON_TYPE = 'vant-horcrux-encrypted';

/** Every held record, in a stable order. Chunked files sort by chunk index. */
function records(payload) {
    const brains = (payload && payload.brainStorage && payload.brainStorage.brains) || {};
    const out = [];
    for (const brain of Object.keys(brains).sort()) {
        const files = ((brains[brain] && brains[brain].files) || []).slice().sort((a, b) => {
            const pa = String((a && a.path) || '');
            const pb = String((b && b.path) || '');
            if (pa !== pb) return pa < pb ? -1 : 1;
            return (((a && a.chunk && a.chunk.index) || 0) - ((b && b.chunk && b.chunk.index) || 0));
        });
        for (const file of files) {
            out.push({
                brain,
                path: String((file && file.path) || ''),
                content: String(file && file.content != null ? file.content : '')
            });
        }
    }
    return out;
}

/** sha256 over the plaintext brain - the claim a carrier digest cannot make. */
function contentDigest(payload) {
    return hash.sha256(records(payload).map((r) => `${r.brain}|${r.path}|${hash.sha256(r.content)}`).join('\n'));
}

function brainCount(payload) {
    const brains = (payload && payload.brainStorage && payload.brainStorage.brains) || {};
    return Object.keys(brains).length;
}

function carrierDigest(stonePath) {
    return hash.sha256(primitives.readFileSync(stonePath));
}

/** True when a parsed JSON value is the encrypted JSON-stone envelope. */
function isEncryptedJsonStone(parsed) {
    return !!(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.type === ENCRYPTED_JSON_TYPE
        && typeof parsed.ciphertext === 'string' && parsed.ciphertext.length > 0);
}

/** Seal a wrapper as an encrypted JSON stone (AES-256-GCM). */
function sealJsonStone(wrapper, password) {
    if (typeof password !== 'string' || !password) {
        throw new errors.VantError('Password required for a JSON horcrux', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    const envelope = {
        type: ENCRYPTED_JSON_TYPE,
        format: 'json',
        algorithm: 'aes-256-gcm',
        ciphertext: Encrypt.encrypt(JSON.stringify(wrapper), password, { algorithm: 'aes-256-gcm' })
    };
    return JSON.stringify(envelope, null, 2);
}

/**
 * Open a JSON stone (string or parsed object). Legacy plaintext JSON stones
 * stay readable; an encrypted envelope needs the right password.
 * Answers `{ ok:true, wrapper, encrypted }` or `{ ok:false, code, error }`.
 */
function openJsonStone(parsedOrRaw, password) {
    let parsed = parsedOrRaw;
    if (typeof parsedOrRaw === 'string') {
        try {
            parsed = JSON.parse(parsedOrRaw);
        } catch (e) {
            return { ok: false, code: 'HORCRUX_NOT_JSON', error: 'payload is not valid JSON: ' + e.message };
        }
    }
    if (!isEncryptedJsonStone(parsed)) return { ok: true, wrapper: parsed, encrypted: false };
    if (typeof password !== 'string' || !password) {
        return {
            ok: false,
            code: 'HORCRUX_NO_PAYLOAD',
            error: 'Password required for this encrypted JSON horcrux (set VANT_BRAIN_PASSWORD or pass the password)'
        };
    }
    let text;
    try {
        text = Encrypt.decrypt(parsed.ciphertext, password);
    } catch (e) {
        return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: 'Invalid password or corrupted encrypted horcrux' };
    }
    let wrapper;
    try {
        wrapper = JSON.parse(text);
    } catch (e) {
        return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: 'encrypted horcrux payload is not valid JSON' };
    }
    if (!wrapper || typeof wrapper !== 'object') {
        return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: 'encrypted horcrux payload is not an object' };
    }
    return { ok: true, wrapper, encrypted: true };
}

/** Capability gate for stone reads. Answers a refusal or null. */
function _readDenied() {
    let verdict = null;
    try {
        verdict = require('./gate').checkCapability('canRead', { scope: 'horcrux-verify' });
    } catch (_e) {
        verdict = null;
    }
    if (!verdict || verdict.allowed === true) return null;
    const why = verdict.error || verdict.reason || verdict.code || 'sandbox denied read';
    return { code: 'CAPABILITY_NOT_ALLOWED', error: 'Read permission required for horcrux verification: ' + why };
}

/**
 * Decode a stone into its wrapper. Returns `{ ok:false, error }` rather than
 * throwing: a verifier answers, it never crashes on a hostile file.
 */
function readStone(stonePath, options = {}) {
    const denied = _readDenied();
    if (denied) return { ok: false, code: denied.code, error: denied.error };
    const password = options.password || process.env.VANT_BRAIN_PASSWORD || null;
    let raw;
    try {
        raw = primitives.readFileSync(stonePath, 'utf8');
    } catch (e) {
        return { ok: false, code: 'HORCRUX_UNREADABLE', error: 'Cannot read file: ' + e.message };
    }

    const ext = path.extname(stonePath).toLowerCase();
    let text = null;
    if (ext === '.svg') {
        const decoded = stego.decodeSvg(raw, password);
        if (!decoded || decoded.error) {
            const why = (decoded && decoded.error) || 'no payload in the carrier';
            const hint = /password|decrypt/i.test(String(why))
                ? ' Check the password (VANT_BRAIN_PASSWORD or the p_<password> filename), then retry.'
                : ' Check that this is a Vant horcrux stone, then retry.';
            return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: why + hint };
        }
        text = decoded.message;
    } else {
        // A JSON stone is read as written; anything else (png, an extension we
        // do not know) goes through the stego decoder, which refuses a file
        // that carries no payload.
        let parsed = null;
        let isJson = true;
        try { parsed = JSON.parse(raw); } catch (_e) { isJson = false; }
        if (!isJson) {
            let decoded = null;
            try { decoded = stego.decode(stonePath, { password }); } catch (_e2) { decoded = null; }
            if (!decoded) return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: 'not a horcrux (no JSON, no stego payload)' };
            text = typeof decoded === 'string' ? decoded : (decoded.message || null);
            if (!text) return { ok: false, code: 'HORCRUX_NO_PAYLOAD', error: 'stego payload is not text' };
        }
        if (isJson) {
            const opened = openJsonStone(parsed, password);
            if (!opened.ok) {
                const hint = opened.code === 'HORCRUX_NO_PAYLOAD'
                    ? ' Check the password (VANT_BRAIN_PASSWORD or the p_<password> filename), then retry.'
                    : '';
                return { ok: false, code: opened.code, error: opened.error + hint };
            }
            const wrapper = opened.wrapper;
            if (!wrapper || typeof wrapper !== 'object') return { ok: false, code: 'HORCRUX_NOT_JSON', error: 'payload is not an object' };
            return { ok: true, wrapper, payload: wrapper.payload || wrapper, encrypted: opened.encrypted };
        }
    }

    let wrapper;
    try {
        wrapper = JSON.parse(text);
    } catch (e) {
        return { ok: false, code: 'HORCRUX_NOT_JSON', error: 'payload is not valid JSON: ' + e.message };
    }
    if (!wrapper || typeof wrapper !== 'object') return { ok: false, code: 'HORCRUX_NOT_JSON', error: 'payload is not an object' };

    return { ok: true, wrapper, payload: wrapper.payload || wrapper, encrypted: ext === '.svg' || !!password };
}

/**
 * Verify a stone: carrier digest, plaintext brain digest, brain count.
 *
 * status:
 *   'verified'   - the recorded claim matches what the stone holds
 *   'mismatch'   - the claim does not match (the stone moved under its claim)
 *   'unclaimed'  - minted before the claim existed; digests reported, not graded
 *   'unreadable' - not a stone, wrong password, or absent
 */
function verifyStone(stonePath, options = {}) {
    if (!stonePath) return { status: 'unreadable', code: 'HORCRUX_UNREADABLE', error: 'File not found: ' + stonePath + '. Check the path and try again.' };
    const denied = _readDenied();
    if (denied) return { status: 'unreadable', code: denied.code, error: denied.error };

    // The read IS the existence check: an absent path answers `unreadable`.
    let carrier;
    try {
        carrier = carrierDigest(stonePath);
    } catch (e) {
        return { status: 'unreadable', code: 'HORCRUX_UNREADABLE', error: 'Cannot read file: ' + e.message };
    }

    const read = readStone(stonePath, options);
    if (!read.ok) return { status: 'unreadable', code: read.code || 'HORCRUX_UNREADABLE', carrier, error: read.error };

    const digest = contentDigest(read.payload);
    const brains = brainCount(read.payload);
    const files = records(read.payload).length;
    const claim = typeof read.wrapper.contentDigest === 'string' ? read.wrapper.contentDigest : null;
    const claimBrains = Number.isInteger(read.wrapper.brainCount) ? read.wrapper.brainCount : null;

    const base = { carrier, digest, brains, files, claim, claimBrains, timestamp: read.wrapper.timestamp || null };

    if (!claim) {
        return Object.assign(base, {
            status: 'unclaimed',
            code: 'HORCRUX_UNCLAIMED',
            error: 'no plaintext digest recorded at create (the stone predates the claim)'
        });
    }

    if (claim !== digest) {
        return Object.assign(base, {
            status: 'mismatch',
            code: 'HORCRUX_MISMATCH',
            error: 'the plaintext brain does not match the digest recorded at create'
        });
    }
    if (claimBrains !== null && claimBrains !== brains) {
        return Object.assign(base, {
            status: 'mismatch',
            code: 'HORCRUX_MISMATCH',
            error: `the brain count does not match the claim (${claimBrains} claimed, ${brains} held)`
        });
    }
    return Object.assign(base, { status: 'verified', code: null, error: null });
}

module.exports = {
    records,
    contentDigest,
    brainCount,
    carrierDigest,
    readStone,
    verifyStone,
    sealJsonStone,
    openJsonStone,
    isEncryptedJsonStone,
    ENCRYPTED_JSON_TYPE
};
