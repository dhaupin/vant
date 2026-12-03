'use strict';

/**
 * Resolve a numeric option, treating 0 as a VALUE.
 *
 * `options.budget || 10000` turns an explicit `budget: 0` (a freeze) into the
 * permissive default: the knob exists to be tightened, and `||` loosens it.
 * Only undefined / null / '' mean "unset".
 *
 * @param {*} value - candidate value
 * @param {number} dflt - fallback when unset or non-numeric
 * @returns {number}
 */
function numOr(value, dflt) {
    if (value === undefined || value === null || value === '') return dflt;
    const n = Number(value);
    return Number.isFinite(n) ? n : dflt;
}

module.exports = { numOr };
