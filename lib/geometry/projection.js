/**
 * Projection: Barcode → Icosahedral Coordinates (v0.8.6)
 * Maps System 1 barcodes to unique geometric positions
 *
 * Barcode format: 1-XXXXX-YYYYY-Z
 *   XXXXX = facility/habitat code (31814) → rotational axis
 *   YYYYY = internal sequence (04200) → projection depth
 *   Z    = checksum (ignored for addressing)
 *
 * Mathematical foundation: Cut-project from 5D hypercube
 */

const { PHI, GOLDEN_ANGLE: _GOLDEN_ANGLE, getSurfacePosition, getFingerprint } = require('./icosahedral');

// The format's own shape: an indicator digit, five facility digits, five
// sequence digits and one checksum digit. Separators (`-`, whitespace) are
// tolerated; nothing else is.
const BARCODE_RE = /^\d{12}$/;

function _invalidBarcode(message) {
    const { VantError, CODES } = require('../error');
    return new VantError(message, { code: CODES.VAF_INPUT_INVALID });
}

/**
 * Parse System 1 barcode: `<indicator>-<facility>-<sequence>-<checksum>`
 *
 * (round 352, T1074) The old cleaner stripped EVERY non-digit and then took
 * `substring(1, 6)` WITHOUT looking at the indicator digit, so the indicator
 * was silently discarded:
 *
 *   '1-31814-04200-8' and '2-31814-04200-8'  -> the same parse, the same _key,
 *                                               the same signature
 *   '1abc31814xyz04200z8'                    -> accepted (junk stripped)
 *   parseBarcode(12345)                      -> raw TypeError
 *
 * Two distinct barcodes sharing one address breaks this module's own
 * uniqueness claim, and a corrupted code addressed a valid cell silently. The
 * indicator is a real field of the format (`tests/geometry-parity.test.js`
 * mints `9-…` codes), so it is PARSED and carried into the identity rather
 * than assumed to be `1` or thrown away.
 */
function parseBarcode(barcode) {
    if (typeof barcode !== 'string') {
        throw _invalidBarcode('Invalid barcode: expected a string, got ' +
            (barcode === null ? 'null' : Array.isArray(barcode) ? 'array' : typeof barcode));
    }
    const cleaned = barcode.replace(/[-\s]/g, '');
    if (!BARCODE_RE.test(cleaned)) {
        throw _invalidBarcode(`Invalid barcode: ${barcode}. Expected I-XXXXX-YYYYY-Z (12 digits).`);
    }
    const indicator = parseInt(cleaned[0], 10);
    const facility = parseInt(cleaned.substring(1, 6), 10);
    const sequence = parseInt(cleaned.substring(6, 11), 10);
    const checksum = parseInt(cleaned[11], 10);
    return { indicator, facility, sequence, checksum };
}

function projectTheta(facility) {
    // Normalize to [0, 2π]
    const normalized = (facility % 100000) / 100000;
    return normalized * 2 * Math.PI;
}

/**
 * Project barcode to φ (phi) - elevation angle
 * Uses sequence code - deeper sequences = further from surface
 */
function projectPhi(sequence) {
    // Normalize to [0, π]
    const normalized = (sequence % 100000) / 100000;
    return normalized * Math.PI;
}

/**
 * Project barcode to depth (d) - how far into the icosahedron
 * Higher sequences penetrate deeper
 */
function projectDepth(sequence) {
    // Use golden ratio scaling for unique depths
    const normalized = (sequence % 100000) / 100000;

    // Depth between 0 (surface) and 1 (center)
    // Follows φ-scaling for aperiodic distribution
    return normalized / PHI;
}

/**
 * Full projection: barcode → icosahedral coordinates
 */
function project(barcode) {
    const parsed = parseBarcode(barcode);

    const theta = projectTheta(parsed.facility);
    const phi = projectPhi(parsed.sequence);
    const depth = projectDepth(parsed.sequence);

    // Get surface position (ignores depth for addressing surface)
    const surfacePos = getSurfacePosition(theta, phi);

    // Generate unique fingerprint - pass ALL 4 components
    const fingerprint = getFingerprint(theta, phi, depth, parsed.checksum);

    return {
        barcode,
        // Angular coordinates
        theta: Math.round(theta * 1000) / 1000,
        phi: Math.round(phi * 1000) / 1000,
        depth: Math.round(depth * 10000) / 10000,

        // Geometric representation
        position: surfacePos,
        fingerprint: fingerprint.signature,

        // Raw parsing
        _parsed: parsed,

        // String form for storage - use ORIGINAL values for uniqueness!
// This guarantees every unique barcode gets unique key
// Format: {facility}_{sequence}_{checksum}
// e.g. 00000_00001_1
        _key: `${parsed.indicator}_${parsed.facility.toString().padStart(5,'0')}_${parsed.sequence.toString().padStart(5,'0')}_${parsed.checksum}`
    };
}

/**
 * Inverse: reconstruct barcode from storage key
 */
function reconstruct(key) {
    if (typeof key !== 'string') return null;
    const parts = key.split('_');
    // (round 352) the key carries the indicator: `I_FACILITY_SEQUENCE_CHECKSUM`.
    // A key that is not four in-range digit groups cannot be reconstructed, and
    // `null` is the answer for that - the same answer a wrong part count always
    // got. The pre-fix version answered `{ isValid: true, barcode: '1-NaN-NaN-NaN' }`
    // for 'abc_def_ghi'.
    if (parts.length !== 4) return null;
    const [indicatorStr, facilityStr, sequenceStr, checksumStr] = parts;
    if (!/^\d$/.test(indicatorStr)) return null;
    if (!/^\d+$/.test(facilityStr) || !/^\d+$/.test(sequenceStr) || !/^\d+$/.test(checksumStr)) return null;
    const indicator = parseInt(indicatorStr, 10);
    const facility = parseInt(facilityStr, 10);
    const sequence = parseInt(sequenceStr, 10);
    const checksum = parseInt(checksumStr, 10);
    if (facility > 99999 || sequence > 99999 || checksum > 9) return null;

    return {
        indicator,
        facility,
        sequence,
        checksum,
        // Reconstruct valid barcode
        barcode: `${indicator}-${facility.toString().padStart(5,'0')}-${sequence.toString().padStart(5,'0')}-${checksum}`,
        isValid: true
    };
}

/**
 * Verify that two different barcodes produce different positions
 */
function verifyUniqueness(testCases) {
    const results = testCases.map(bc => ({
        barcode: bc,
        proj: project(bc),
        fp: project(bc).fingerprint
    }));

    const fingerprints = results.map(r => r.fp);
    const unique = new Set(fingerprints);
    // (round 352) Two claims live here and they are not the same claim: the
    // geometric signature is resolution-bounded, while the storage key is built
    // from the original integer components and is exact. Report both, so an
    // operator reading `allUnique: false` knows which one failed.
    const keys = results.map(r => r.proj && r.proj._key);
    const uniqueKeys = new Set(keys.filter((k) => typeof k === 'string'));

    return {
        total: results.length,
        unique: unique.size,
        allUnique: unique.size === results.length,
        uniqueKeys: uniqueKeys.size,
        keysUnique: uniqueKeys.size === results.length,
        collisions: results.length - unique.size,
        results
    };
}

module.exports = {
    parseBarcode,
    projectTheta,
    projectPhi,
    projectDepth,
    project,
    reconstruct,
    verifyUniqueness
};