/**
 * The operator's flat `config.ini` (KEY=VALUE), read once per process.
 *
 * Three surfaces ask this file a question and used to answer it three ways:
 * `bin/sync.js` parsed it for `GITHUB_REPO`, `lib/sync-readiness.js` parsed it
 * again to decide whether the advice could be followed, and `lib/config.js`
 * never read it at all - so `vant config get github.repo` answered "no such
 * key" for a repo the operator had just been told to set there. One parser,
 * one answer.
 *
 * Semantics are deliberately the sync door's, not an ini library's: flat
 * KEY=VALUE lines, `#` comments, blank lines skipped, the first `=` splits.
 * Sections are not part of this dialect and are not invented here.
 *
 * A value that is only a placeholder (`${VAR}`, or the example's own
 * `your-username/your-repo`) is NOT a configured value. `isPlaceholder()`
 * answers that question; the reader returns what the file says.
 */
const { readFileSync } = require('./primitives');

/** The file this install reads, honouring the documented CONFIG_PATH override. */
function iniPath(configPath) {
    return configPath || process.env.CONFIG_PATH || 'config.ini';
}

/** Parse the flat ini. Absent or unreadable answers `{}` (not configured). */
function readIniConfig(configPath) {
    // A null-prototype map: the file is untrusted input (a cloned repo can ship
    // its own config.ini), and `out['__proto__'] = …` on a plain object writes
    // the PROTOTYPE, not a key. Every reader here is an own-property read.
    const out = Object.create(null);
    let content;
    try {
        content = readFileSync(iniPath(configPath), 'utf8');
    } catch (e) {
        return out;
    }
    for (const line of String(content).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
        if (!trimmed.includes('=')) continue;
        const idx = trimmed.indexOf('=');
        const key = trimmed.slice(0, idx).trim();
        if (!key || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) continue;
        out[key] = trimmed.slice(idx + 1).trim();
    }
    return out;
}

const EXAMPLE_VALUES = new Set(['your-username/your-repo', 'your-repo', 'changeme', 'todo']);

/**
 * Is this a value the operator still has to replace? An unresolved `${VAR}`
 * reference, the shipped example's own text, or an empty string all read as
 * "not set" to a readiness check - while `vant config get` still reports the
 * literal, because that is what the file says.
 */
function isPlaceholder(value) {
    if (value === undefined || value === null) return true;
    const v = String(value).trim();
    if (!v) return true;
    if (/^\$\{[^}]*\}$/.test(v) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return true;
    return EXAMPLE_VALUES.has(v.toLowerCase());
}

module.exports = { readIniConfig, iniPath, isPlaceholder };
