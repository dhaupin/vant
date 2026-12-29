/**
 * Collision-free category/key mapping for BrainStorage (wave v15).
 *
 * THE DEFECT. `lib/storage/brain.js` used to map a category/key to a file name
 * by stripping every character outside `[a-zA-Z0-9._-]` and cutting category
 * at 50 chars and key at 100. Two distinct keys that differed only in stripped
 * characters or past the cut landed on ONE file, so the second write
 * overwrote the first with no warning (`st:key` vs `st*key`, `red/key` vs
 * `red/key?`, `k.repeat(100)+'A'` vs `k.repeat(100)+'B'`).
 *
 * THE RULE. A plain name inside the cap is used unchanged, so every file
 * written before this change stays where it is. Any other input keeps its
 * readable sanitized prefix and gets a `~<sha256>` suffix hashed from the RAW
 * input. `~` never appears in a plain name, so the two namespaces cannot meet,
 * and two different raw inputs cannot share a name. The legacy sanitized name
 * is returned beside the new one so read paths can still open an old row.
 */
'use strict';

const CATEGORY_MAX = 50;
const KEY_MAX = 100;
const HASH_LEN = 32;

function _hash(raw) {
    return require('../hash').sha256(raw).slice(0, HASH_LEN);
}

/** Split a trailing extension so the `~hash` lands before it (keeps .md files listable). */
function _splitExtension(clean) {
    const m = /^(.*?)(\.[A-Za-z0-9]{1,12})$/.exec(clean);
    if (!m) return { base: clean, ext: '' };
    if (!m[1]) return { base: 'x', ext: m[2] };
    return { base: m[1], ext: m[2] };
}

function _mapSegment(raw, maxLen, preserveExtension) {
    const s = String(raw);
    const clean = s.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!clean) return { name: '', legacy: '', empty: true };
    if (s === clean && s.length <= maxLen) {
        return { name: s, legacy: null, empty: false };
    }
    const legacy = clean.slice(0, maxLen);
    let base = clean;
    let ext = '';
    if (preserveExtension) {
        const parts = _splitExtension(clean);
        base = parts.base;
        ext = parts.ext;
    }
    const budget = Math.max(1, maxLen - HASH_LEN - 1 - ext.length);
    const prefix = base.slice(0, budget) || 'x';
    const name = prefix + '~' + _hash(s) + ext;
    return { name, legacy: legacy !== name ? legacy : null, empty: false };
}

/** Category segment (a directory): capped at 50 chars, no extension handling. */
function mapCategory(raw) {
    return _mapSegment(raw, CATEGORY_MAX, false);
}

/** File key segment: capped at 100 chars, trailing extension kept at the end. */
function mapKey(raw) {
    return _mapSegment(raw, KEY_MAX, true);
}

module.exports = { mapCategory, mapKey, CATEGORY_MAX, KEY_MAX };
