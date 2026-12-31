/**
 * Log redaction and a bounded log sink (vant#658)
 *
 * THE GAP: modules log error messages and sometimes whole payloads -
 * `lib/crew-bus.js` printed `JSON.stringify(envelope).slice(0, 120)` on a
 * malformed drop - and `lib/audit.js` wrote the message and the data object to
 * stderr verbatim. Logs are the most-copied artifact in an incident: pasted in
 * chat, attached to a ticket, shipped to a vendor. A token in an envelope dump
 * leaves the machine with the log.
 *
 * THE RULE: every line the audit logger writes passes this module first, and so
 * does every payload it emits on the bus. Two mechanisms:
 *
 *   - known credential shapes, from `lib/egress-filter.js` (which copies the
 *     `scripts/scan-leaks.js` table, pinned together by `egress-filter`'s own
 *     test), replaced with `[REDACTED:<category>]`
 *   - secret-looking KEYS in a data object (`token`, `apiKey`, `secret`,
 *     `password`, `authorization`, ...) replaced whole, so a value that has no
 *     recognisable shape still does not leave the process
 *
 * FAIL CLOSED, unlike the egress filter: a filter that cannot scan a line
 * returns the raw text so the REQUEST is not lost, but a log line that cannot
 * be scanned is replaced with `[REDACTED:unscannable]`. Losing a log line is
 * cheaper than leaking it.
 *
 * WHAT THIS IS NOT: a guarantee that every secret is caught. It is a
 * known-shape filter plus a key-name rule. A short password pasted into prose
 * passes. The residual is named in `docs/operations/log-retention.md`.
 *
 * THE SINK: `createRotatingLog()` returns an object with `.write(text)` that
 * appends to one file, rotates to `<file>.1 ... <file>.N` when the byte ceiling
 * is reached, and deletes rotated files older than the retention age when it
 * opens. Every failure is counted and swallowed: a log sink that throws into
 * the caller turns a diagnostic into an outage.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const SCHEMA = 'vant.redact/1';

// The pattern table belongs to `lib/egress-filter.js` (a copy of the scanner's,
// pinned by tests/egress-filter.test.js). Requiring it lazily keeps this module
// loadable from `lib/audit.js` at the top of the graph without a cycle.
let _egress = null;
function _filter() {
    if (!_egress) _egress = require('./egress-filter');
    return _egress;
}

const UNSCANNABLE = '[REDACTED:unscannable]';

// One key-name rule, the same predicate family `lib/config.js maskIfSecret()`
// uses at the config door: a key that names a credential masks its value.
const SECRET_KEY = /token|apikey|api[-_]?key|secret|passwd|password|credential|authorization|cookie/i;

const MAX_DEPTH = 8;
const MAX_NODES = 5000;

const LOG_MAX_BYTES = 8 * 1024 * 1024;
const LOG_MAX_FILES = 5;
const LOG_RETENTION_DAYS = 14;

/**
 * Redact one string. Non-strings are stringified first, so a caller can pass an
 * Error message, a number or a path without a type check.
 * @param {*} value
 * @returns {string}
 */
function text(value) {
    const s = value === null || value === undefined ? '' : (typeof value === 'string' ? value : String(value));
    if (s.length === 0) return s;
    let res;
    try {
        res = _filter().filterText(s, { mode: 'redact', audit: false });
    } catch (e) {
        // A redactor bug must not leak the line it could not scan.
        return UNSCANNABLE;
    }
    if (!res || typeof res.text !== 'string') return UNSCANNABLE;
    if (res.filterError) return UNSCANNABLE;
    return res.text;
}

/**
 * Redact a data value deeply: strings go through `text()`, a secret-looking key
 * masks its whole value, Buffers are not dumped.
 * @param {*} value
 * @param {{depth?: number}} [opts]
 * @returns {*}
 */
function value(value, opts = {}) {
    const maxDepth = Number.isFinite(opts.depth) ? opts.depth : MAX_DEPTH;
    let nodes = 0;

    const walk = (v, depth) => {
        if (nodes++ >= MAX_NODES) return '[REDACTED:too-many-nodes]';
        if (typeof v === 'string') return text(v);
        if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined) return v;
        if (typeof v === 'bigint') return String(v);
        if (typeof v === 'function') return '[function]';
        if (Buffer.isBuffer(v)) return '[REDACTED:buffer]';
        if (depth >= maxDepth) return '[REDACTED:too-deep]';
        if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
        if (v instanceof Date) return v.toISOString();
        if (v instanceof Error) return { name: v.name, message: text(v.message) };
        if (typeof v === 'object') {
            const out = {};
            for (const key of Object.keys(v)) {
                if (SECRET_KEY.test(key)) out[key] = '[REDACTED:secret-key]';
                else out[key] = walk(v[key], depth + 1);
            }
            return out;
        }
        return text(v);
    };

    return walk(value, 0);
}

/**
 * The exact line the logger writes: level, redacted message, redacted data.
 * @param {string} level - DEBUG | INFO | WARN | ERROR
 * @param {*} msg
 * @param {*} [data] - printed only when truthy (the logger's existing rule)
 * @returns {string} one line, newline terminated
 */
/**
 * (vant#902 review) AN IDENTIFIER THE CALLER NAMES IS NOT A SECRET.
 *
 * The entropy heuristic is right for a line nobody can vouch for: a 32+
 * character blob in prose has no provenance. It is wrong for an identifier the
 * CALLING MODULE read from its own model and now has to print - an access
 * refusal is exactly that case. Measured: the traveler's landing refusal logged
 *
 *   [Traveler] RLS refused: [REDACTED:high-entropy-token] outside team:[REDACTED:high-entropy-token]
 *
 * so the operator's only line named neither the actor nor the container, while
 * the exception (which has both) was never logged. The refusal was unactionable
 * by construction.
 *
 * The mechanism is a SUBSTITUTION, not an exemption: the caller's identifiers
 * are swapped for low-entropy placeholders before the scan and put back after
 * it, so the identifier itself never reaches the scanner - which means a
 * credential pasted into that slot would bypass the mask. So each identifier is
 * SCANNED FIRST, and one that matches any shape (or the entropy heuristic) is
 * NOT restored: it stays masked and is reported as `withheld`. Fail closed,
 * and the caller cannot launder a token by calling it an id.
 *
 * The ledger row path already had this exception for payload fields (vant#667);
 * this is the same rule for a line, opt-in per call.
 */
const ID_SLOT = '\u0000id:';
function _identifierVerdict(v) {
    if (typeof v !== 'string' || v.length < 3) return { ok: false, why: 'not-a-string' };
    let scan;
    try { scan = _filter().scan(v); } catch (e) { return { ok: false, why: 'unscannable' }; }
    // The entropy heuristic alone does not disqualify an identifier: that is
    // exactly what a 32+ character team/agent id looks like, and the ledger row
    // path already made this call (vant#667 restores entropy runs and keeps
    // every exact credential shape). An identifier that matches a real SHAPE
    // (a token, a key, a secret assignment, a home path) is not restored.
    const shapes = ((scan && scan.matches) || []).filter((m) => m && m.id !== 'high-entropy-token');
    if (shapes.length > 0) return { ok: false, why: 'looks-like-a-credential' };
    return { ok: true };
}

/**
 * Redact one line, optionally restoring identifiers the caller vouches for.
 * @param {string} level
 * @param {*} msg
 * @param {object} [data]
 * @param {{identifiers?: string[]}} [opts]
 * @returns {string}
 */
function line(level, msg, data, opts) {
    const ids = (opts && Array.isArray(opts.identifiers)) ? opts.identifiers.filter((v) => typeof v === 'string' && v) : [];
    if (ids.length === 0) {
        return '[' + level + '] ' + text(msg)
            + (data ? ' ' + JSON.stringify(value(data)) : '') + '\n';
    }
    // Longest first so an identifier that CONTAINS another is restored whole.
    const ordered = ids.slice().sort((a, b) => b.length - a.length);
    const kept = [];
    const withheld = [];
    let staged = typeof msg === 'string' ? msg : String(msg === null || msg === undefined ? '' : msg);
    for (const id of ordered) {
        if (staged.indexOf(id) === -1) continue;
        const verdict = _identifierVerdict(id);
        if (!verdict.ok) { withheld.push(id); continue; }
        const slot = ID_SLOT + kept.length + '\u0000';
        kept.push(id);
        staged = staged.split(id).join(slot);
    }
    let out = text(staged);
    for (let i = 0; i < kept.length; i++) out = out.split(ID_SLOT + i + '\u0000').join(kept[i]);
    if (withheld.length) out += ' (identifier withheld: ' + withheld.length + ' value(s) matched a credential shape)';
    return '[' + level + '] ' + out
        + (data ? ' ' + JSON.stringify(value(data)) : '') + '\n';
}

/** What this module does, as data (docs and a census test read it). */
function describe() {
    return {
        schema: SCHEMA,
        secretKey: String(SECRET_KEY),
        maxDepth: MAX_DEPTH,
        maxNodes: MAX_NODES,
        unscannable: UNSCANNABLE,
        sink: { maxBytes: LOG_MAX_BYTES, maxFiles: LOG_MAX_FILES, retentionDays: LOG_RETENTION_DAYS }
    };
}

function _count(value, fallback, min) {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * A bounded, rotating log file.
 *
 * @param {{file: string, maxBytes?: number, maxFiles?: number, maxAgeDays?: number}} opts
 *        `file` is the live file; rotated copies are `<file>.1 ... <file>.maxFiles`
 *        (so the family is at most `maxFiles + 1` files)
 * @returns {{write: (chunk: *) => boolean, end: () => void, bounds: () => object,
 *            file: string}}
 */
function createRotatingLog(opts = {}) {
    const file = path.resolve(typeof opts.file === 'string' && opts.file ? opts.file : 'vant.log');
    const dir = path.dirname(file);
    const maxBytes = _count(opts.maxBytes, LOG_MAX_BYTES, 1);
    const maxFiles = Math.floor(_count(opts.maxFiles, LOG_MAX_FILES, 0));
    const maxAgeDays = _count(opts.maxAgeDays !== undefined ? opts.maxAgeDays : opts.retentionDays,
        LOG_RETENTION_DAYS, 0);
    const state = { bytes: 0, rotations: 0, droppedFiles: 0, errors: 0, expired: 0 };
    let fd = null;
    let lastError = null;

    const rotated = (i) => file + '.' + i;

    function close() {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (e) { /* already closed */ }
            fd = null;
        }
    }

    /** Delete rotated copies past the count, and any copy past its age. */
    function enforceRetention() {
        const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 24 * 60 * 60 * 1000 : null;
        for (let i = 1; i <= maxFiles + 1; i++) {
            const f = rotated(i);
            let st;
            try { st = fs.statSync(f); } catch (e) { continue; }
            const pastCount = i > maxFiles;
            const pastAge = cutoff !== null && st.mtimeMs < cutoff;
            if (pastCount || pastAge) {
                try { fs.unlinkSync(f); state.expired++; } catch (e) { state.errors++; lastError = e; }
            }
        }
        if (cutoff !== null) {
            let st;
            try { st = fs.statSync(file); } catch (e) { st = null; }
            if (st && st.mtimeMs < cutoff) {
                // The live file is past retention: rotate it out of the way and
                // let the ceiling remove it, rather than deleting the newest line.
                try { fs.renameSync(file, rotated(1)); state.rotations++; state.expired++; }
                catch (e) { state.errors++; lastError = e; }
            }
        }
    }

    function rotate() {
        close();
        for (let i = maxFiles; i >= 1; i--) {
            const from = rotated(i);
            if (!fs.existsSync(from)) continue;
            try {
                if (i === maxFiles) { fs.unlinkSync(from); state.droppedFiles++; }
                else fs.renameSync(from, rotated(i + 1));
            } catch (e) { state.errors++; lastError = e; }
        }
        try { fs.renameSync(file, rotated(1)); state.rotations++; }
        catch (e) { state.errors++; lastError = e; }
    }

    function open() {
        fs.mkdirSync(dir, { recursive: true });
        enforceRetention();
        fd = fs.openSync(file, 'a');
        try { state.bytes = fs.fstatSync(fd).size; } catch (e) { state.bytes = 0; }
    }

    function write(chunk) {
        const body = typeof chunk === 'string' ? chunk : String(chunk);
        try {
            if (fd === null) open();
            const bytes = Buffer.byteLength(body);
            // Rotate BEFORE a write that would cross the ceiling, so the live
            // file stays under it (a single line larger than the ceiling still
            // lands, and the next write rotates it away).
            if (state.bytes > 0 && state.bytes + bytes > maxBytes) {
                rotate();
                open();
            }
            fs.writeSync(fd, body);
            state.bytes += bytes;
        } catch (e) {
            state.errors++;
            lastError = e;
            close();
        }
        return true;
    }

    return {
        file,
        write,
        end: close,
        bounds: () => ({
            file,
            maxBytes,
            maxFiles,
            maxAgeDays,
            bytes: state.bytes,
            rotations: state.rotations,
            expired: state.expired,
            droppedFiles: state.droppedFiles,
            errors: state.errors,
            lastError: lastError ? lastError.message : null
        })
    };
}

module.exports = {
    SCHEMA,
    SECRET_KEY,
    UNSCANNABLE,
    LOG_MAX_BYTES,
    LOG_MAX_FILES,
    LOG_RETENTION_DAYS,
    text,
    value,
    line,
    describe,
    createRotatingLog
};
