/**
 * Icosahedral Coordinates (v0.8.6)
 * Aperiodic 3D coordinate system for Vant memory addressing
 *
 * Mathematical basis:
 * - Icosahedron: 20 triangular faces, 30 edges, 12 vertices
 * - Dual: Dodecahedron with 12 pentagonal faces
 * - Golden ratio φ = (1+√5)/2 ≈ 1.618
 */

const PHI = (1 + Math.sqrt(5)) / 2;

// Golden angle (radians) - key to phyllotaxis!
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5)); // ≈ 2.399 radians ≈ 137.5°

// Icosahedron vertices (normalized)
const VERTICES = [
    [0, 1, PHI], [0, -1, PHI], [0, 1, -PHI], [0, -1, -PHI],
    [1, PHI, 0], [-1, PHI, 0], [1, -PHI, 0], [-1, -PHI, 0],
    [PHI, 0, 1], [-PHI, 0, 1], [PHI, 0, -1], [-PHI, 0, -1]
].map(normalize);

// Face normals (20 faces)
const FACE_NORMALS = [
    [0.527, 0, 0.851], [-0.527, 0, 0.851], [0.527, 0, -0.851], [-0.527, 0, -0.851],
    [0.851, 0.527, 0], [-0.851, 0.527, 0], [0.851, 0.527, 0], [-0.851, 0, 0.527],
    [0, 0.851, 0.527], [0, -0.851, 0.527], [0, 0.851, -0.527], [0, -0.851, -0.527],
    [0.809, 0.309, 0.5], [-0.809, 0.309, 0.5], [0.809, 0.309, -0.5], [-0.809, 0.309, -0.5],
    [0.309, 0.5, 0.809], [0.309, -0.5, 0.809], [0.309, 0.5, -0.809], [0.309, -0.5, -0.809]
];

/**
 * Normalize a 3D vector to unit length
 */
function normalize(v) {
    const len = Math.sqrt(v[0]**2 + v[1]**2 + v[2]**2);
    return len > 0 ? [v[0]/len, v[1]/len, v[2]/len] : [0, 0, 0];
}

/**
 * Convert spherical to cartesian
 */
function sphericalToCartesian(theta, phi, radius = 1) {
    return [
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.sin(theta)
    ];
}

/**
 * Convert cartesian to spherical
 */
function cartesianToSpherical(x, y, z) {
    const r = Math.sqrt(x*x + y*y + z*z);
    const phi = Math.acos(Math.max(-1, Math.min(1, y/r)));
    const theta = Math.atan2(z, x);
    return { theta, phi, r };
}

/**
 * Get surface position on dodecahedron from angular coordinates
 */
function getSurfacePosition(theta, phi) {
    // Use golden angle distribution for uniqueness
    const offset = theta * (PHI - 1); // Uses φ - 1 = 1/φ ≈ 0.618

    // Project onto closest face of icosahedron
    const point = sphericalToCartesian(theta + offset, phi, 1);

    // Find nearest vertex
    let minDist = Infinity;
    let nearest = VERTICES[0];

    for (const v of VERTICES) {
        const dist = Math.sqrt(
            (point[0]-v[0])**2 +
            (point[1]-v[1])**2 +
            (point[2]-v[2])**2
        );
        if (dist < minDist) {
            minDist = dist;
            nearest = v;
        }
    }

    return nearest;
}

/**
 * Generate the geometric signature for a position.
 *
 * (round 352, T1074) It does NOT "never repeat": the signature quantized depth
 * to 5 decimals, while one sequence step moves depth by 6.18e-6, so adjacent
 * barcodes collided - measured 124 unique signatures of 200 adjacent
 * sequences (and 1236 of 2000). Depth is now written at 8 decimals, which
 * resolves the full 100000-sequence range exactly (measured 100000/100000).
 * The signature is still a DISPLAY/verification string, not an identity: the
 * unique id for a barcode is `projection.project(bc)._key`, built from the
 * original integer components.
 */
function getFingerprint(theta, phi, depth, checksum = 0) {
    // Use actual theta/phi (scaled) as basis, not golden spiral independently
    // Include checksum for uniqueness

    // Quantize each coordinate separately for more precision
    const thetaQuant = Math.floor(theta * 1000);  // ~0.001 rad resolution
    const phiQuant = Math.floor(phi * 10000);     // ~0.0001 rad resolution
    const depthQuant = Math.floor(depth * 100000); // ~0.00001 depth resolution

    // Combined integer form (a coarse bucket: kept for compatibility, NOT the
    // uniqueness claim - see the header)
    const combined = thetaQuant + phiQuant * 1000 + depthQuant * 1000000 + checksum;

    // Get surface position based on ACTUAL coordinates, not recomputed
    const pos = getSurfacePosition(theta, phi);

    return {
        vertex: VERTICES.findIndex(v =>
            v[0] === pos[0] && v[1] === pos[1] && v[2] === pos[2]
        ),
        offsets: pos.map((p, _i) => Math.round(p * 1000) / 1000),
        depth: Math.round(depth * 10000) / 10000,
        // depth at 8 decimals resolves one sequence step (6.18e-6); at 5 it did not
        signature: `${pos[0].toFixed(3)},${pos[1].toFixed(3)},${depth.toFixed(8)},${checksum}`,
        _combined: combined,
        checksum  // Include for verification
    };
}

module.exports = {
    PHI,
    GOLDEN_ANGLE,
    VERTICES,
    FACE_NORMALS,
    normalize,
    sphericalToCartesian,
    cartesianToSpherical,
    getSurfacePosition,
    getFingerprint
};