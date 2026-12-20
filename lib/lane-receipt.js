/**
 * Lane receipts (T1007-VANT-SNHZA).
 *
 * A measurement is only useful if it stays attached to the thing it measured.
 * mycelium ships `lane-receipt@1` for exactly this: a portable snapshot carries
 * its own conformance evidence (lane, space, fit, measured recall), so a rebuild
 * cannot silently invalidate a claim that was made about the old bytes.
 *
 * Vant had the two halves apart: the git lane knows what it loaded (`health()`
 * reports count/dim/codec/checksum), and nothing recorded what was ever
 * MEASURED about it. A receipt binds the claim to the artifact:
 *
 *   artifact  - the file's sha256 and byte count
 *   space     - dim, count, codec from the snapshot manifest
 *   reader    - the vendored reader commit that parsed it
 *   evidence  - probes and hits; `recall` is DERIVED, never declared
 *
 * Two laws make it a gate rather than a note:
 *
 *   - recall is recomputed from hits/probes, so a hand-written 0.99 that its
 *     own numbers do not support is refused (`E_RECEIPT_EVIDENCE_UNSOUND`);
 *   - a receipt whose artifact, space or reader no longer matches is refused
 *     BY NAME (`E_RECEIPT_ARTIFACT_CHANGED`, `..._SPACE_CHANGED`,
 *     `..._READER_CHANGED`) instead of quietly describing bytes nobody has.
 *
 * A missing receipt is not a failure - it is `present:false`. Only a receipt
 * that IS there and disagrees refuses.
 */

'use strict';

const path = require('path');
const { sha256 } = require('./hash');
const { atomicWriteFile, readFileSync } = require('./primitives');

const FORMAT = 'lane-receipt@1';
const RECEIPT_SUFFIX = '.receipt.json';

const CODES = {
    FORMAT: 'E_RECEIPT_FORMAT',
    NO_ARTIFACT: 'E_RECEIPT_NO_ARTIFACT',
    ARTIFACT_CHANGED: 'E_RECEIPT_ARTIFACT_CHANGED',
    SPACE_CHANGED: 'E_RECEIPT_SPACE_CHANGED',
    READER_CHANGED: 'E_RECEIPT_READER_CHANGED',
    EVIDENCE_UNSOUND: 'E_RECEIPT_EVIDENCE_UNSOUND',
    IO: 'E_RECEIPT_IO'
};

/** The receipt that belongs to a snapshot file. */
function receiptPath(file) {
    return String(file) + RECEIPT_SUFFIX;
}

function sha256Of(input) {
    return sha256(input);
}

/**
 * Recall from the raw counts. `probes` must be a positive integer and `hits`
 * must sit inside it; anything else is refused rather than clamped, because a
 * clamped number is a claim the evidence does not support.
 */
function deriveRecall(hits, probes) {
    const h = Number(hits);
    const p = Number(probes);
    if (!Number.isInteger(p) || p <= 0) {
        throw Object.assign(new Error('lane-receipt: evidence.probes must be a positive integer'), { code: CODES.EVIDENCE_UNSOUND });
    }
    if (!Number.isInteger(h) || h < 0 || h > p) {
        throw Object.assign(new Error('lane-receipt: evidence.hits must be an integer between 0 and probes'), { code: CODES.EVIDENCE_UNSOUND });
    }
    return Math.round((h / p) * 1e6) / 1e6;
}

/** The vendored reader commit, or null when the manifest is unreadable. */
function readerCommit(root) {
    const file = path.join(root || path.join(__dirname, 'vendor', 'mycelium'), 'VENDOR.json');
    try {
        const manifest = JSON.parse(readFileSync(file, 'utf8'));
        return manifest && manifest.commit ? String(manifest.commit) : null;
    } catch (e) {
        return null;
    }
}

/**
 * Build a receipt for one snapshot file.
 *
 * @param {{lane?:string, file:string, space:{dim:number,count:number,codec?:string},
 *          reader?:{commit?:string,contract?:string},
 *          evidence:{probes:number,hits:number,measuredAt?:string}}} input
 */
function build(input = {}) {
    const file = input.file;
    if (!file) throw Object.assign(new Error('lane-receipt: file is required'), { code: CODES.NO_ARTIFACT });
    let bytes;
    try { bytes = readFileSync(file); } catch (e) {
        throw Object.assign(new Error(`lane-receipt: cannot read ${file}: ${e.message}`), { code: CODES.NO_ARTIFACT });
    }
    const space = input.space || {};
    if (!Number.isInteger(space.dim) || !Number.isInteger(space.count)) {
        throw Object.assign(new Error('lane-receipt: space.dim and space.count must be integers'), { code: CODES.SPACE_CHANGED });
    }
    const evidence = input.evidence || {};
    const recall = deriveRecall(evidence.hits, evidence.probes);
    return {
        format: FORMAT,
        lane: input.lane || 'git',
        artifact: {
            file: path.basename(file),
            sha256: sha256Of(bytes),
            bytes: bytes.length
        },
        space: {
            dim: space.dim,
            count: space.count,
            codec: space.codec || null
        },
        reader: {
            commit: (input.reader && input.reader.commit) || readerCommit(input.root),
            contract: (input.reader && input.reader.contract) || null
        },
        evidence: {
            probes: evidence.probes,
            hits: evidence.hits,
            recall,
            measuredAt: evidence.measuredAt || new Date().toISOString()
        },
        createdAt: new Date().toISOString()
    };
}

/**
 * Verify a receipt against the artifact on disk.
 *
 * @param {object} receipt
 * @param {{file:string, space?:object, reader?:{commit?:string}, root?:string}} input
 * @returns {{ok:boolean, code:string|null, reason:string|null, present:boolean}}
 */
function verify(receipt, input = {}) {
    if (!receipt || typeof receipt !== 'object') {
        return { ok: false, code: CODES.FORMAT, reason: 'no receipt', present: true };
    }
    if (receipt.format !== FORMAT) {
        return { ok: false, code: CODES.FORMAT, reason: `expected ${FORMAT}, got ${receipt.format}`, present: true };
    }
    const file = input.file;
    if (!file) {
        return { ok: false, code: CODES.NO_ARTIFACT, reason: 'no artifact path given', present: true };
    }
    let bytes;
    try { bytes = readFileSync(file); } catch (e) {
        return { ok: false, code: CODES.NO_ARTIFACT, reason: `cannot read ${file}: ${e.message}`, present: true };
    }
    if (receipt.artifact && receipt.artifact.sha256 && sha256Of(bytes) !== receipt.artifact.sha256) {
        return {
            ok: false,
            code: CODES.ARTIFACT_CHANGED,
            reason: `${path.basename(file)} no longer matches the bytes this receipt measured`,
            present: true
        };
    }
    if (receipt.artifact && Number.isInteger(receipt.artifact.bytes) && bytes.length !== receipt.artifact.bytes) {
        return {
            ok: false,
            code: CODES.ARTIFACT_CHANGED,
            reason: `${path.basename(file)} is ${bytes.length} bytes, the receipt measured ${receipt.artifact.bytes}`,
            present: true
        };
    }
    const space = input.space;
    if (space) {
        const declared = receipt.space || {};
        for (const key of ['dim', 'count', 'codec']) {
            if (space[key] !== undefined && declared[key] !== space[key]) {
                return {
                    ok: false,
                    code: CODES.SPACE_CHANGED,
                    reason: `receipt space.${key}=${declared[key]} but the snapshot reports ${space[key]}`,
                    present: true
                };
            }
        }
    }
    const commit = (input.reader && input.reader.commit) || readerCommit(input.root);
    if (commit && receipt.reader && receipt.reader.commit && receipt.reader.commit !== commit) {
        return {
            ok: false,
            code: CODES.READER_CHANGED,
            reason: `the receipt was measured by reader ${String(receipt.reader.commit).slice(0, 7)}, ` +
                `this install parses with ${String(commit).slice(0, 7)} - re-measure before trusting the claim`,
            present: true
        };
    }
    let recall;
    try {
        recall = deriveRecall(receipt.evidence && receipt.evidence.hits, receipt.evidence && receipt.evidence.probes);
    } catch (e) {
        return { ok: false, code: CODES.EVIDENCE_UNSOUND, reason: e.message, present: true };
    }
    if (receipt.evidence && typeof receipt.evidence.recall === 'number' && receipt.evidence.recall !== recall) {
        return {
            ok: false,
            code: CODES.EVIDENCE_UNSOUND,
            reason: `receipt claims recall ${receipt.evidence.recall} but ${receipt.evidence.hits}/${receipt.evidence.probes} is ${recall}`,
            present: true
        };
    }
    return { ok: true, code: null, reason: null, present: true };
}

/** Read the receipt beside a snapshot, if one is there. */
function readFor(file) {
    const receipt = receiptPath(file);
    let raw;
    try { raw = readFileSync(receipt, 'utf8'); } catch (e) { return { present: false, receipt: null, path: receipt }; }
    try { return { present: true, receipt: JSON.parse(raw), path: receipt }; } catch (e) {
        return { present: true, receipt: null, path: receipt, parseError: e.message };
    }
}

/** Verify whatever receipt sits beside a snapshot. Missing = `present:false`. */
function verifyFor(file, input = {}) {
    const found = readFor(file);
    if (!found.present) return { ok: true, present: false, code: null, reason: null, path: found.path };
    if (!found.receipt) {
        return { ok: false, present: true, code: CODES.FORMAT, reason: `unreadable receipt: ${found.parseError}`, path: found.path };
    }
    const verdict = verify(found.receipt, { ...input, file });
    return { ...verdict, path: found.path, receipt: found.receipt };
}

/** Write a receipt beside its snapshot. */
function write(receipt, file) {
    const target = receiptPath(file);
    atomicWriteFile(target, JSON.stringify(receipt, null, 2) + '\n');
    return target;
}

module.exports = {
    FORMAT,
    RECEIPT_SUFFIX,
    CODES,
    receiptPath,
    sha256Of,
    deriveRecall,
    readerCommit,
    build,
    verify,
    readFor,
    verifyFor,
    write
};
