/**
 * Vant Primitives (0.8.6)
 * Dependency-free building blocks.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * HARD CONTRACT: this module requires NODE BUILTINS ONLY — zero `./` Vant
 * requires, ever. That is its entire reason to exist: anything in lib/ —
 * including code inside the brain↔storage↔gate require cycle and boot-time
 * bootstrap windows — may require it at LOAD TIME without risk of a partial
 * module. Adding a single Vant require here reintroduces the partial-cache
 * bug class (see the 5b3ca91 gate/storage fix). Enforced by
 * tests/primitives.test.js.
 *
 * GATED vs UNGATED (read before "upgrading" callers):
 * primitives write WITHOUT the sandbox capability gate — that is the point,
 * the gate is unusable mid-cycle. Anything OUTSIDE a bootstrap window that
 * wants capability-gated writes uses storage.atomicWrite() instead. stego.js
 * and backup.js deliberately STAY on storage.atomicWrite (they are sandbox-
 * relevant artifact writers); do not migrate them here.
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Contents:
 *   atomicWriteFile(filePath, content) — crash-safe write: hidden same-dir
 *     temp file, fsync, atomic rename. A crash can leave the temp behind
 *     (harmless, swept by `vant clean cache`) but never a truncated FINAL
 *     file. (Audit P2 #27; briefly lived in error.js — moved here because
 *     error.js says nothing about file I/O.)
 *   readFileSync(filePath, encoding) — the matching read primitive for modules
 *     that own a file store without taking a direct `fs` require.
 *   readdirSync(dirPath, options) — directory listing with [] on ENOENT.
 *   lstatSync(filePath, options) / unlinkSync(filePath) — metadata and delete
 *     primitives for migration and audit sampling without new direct fs calls.
 *   isDirectoryPath(filePath) — true only for an existing directory.
 *   loadEnvFile(options) — safely load simple KEY=VALUE pairs from a cwd .env
 *     without overriding process.env, printing values, or following symlinks.
 *   sleep(ms) — timing primitive, not an error concern.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** Hint that turns a raw filesystem error into an action the operator can take. */
function fsErrorHint(code) {
    switch (code) {
        case 'ENOSPC': return 'free disk space (remove old backups or temp files), then retry';
        case 'EDQUOT': return 'free disk space or raise the disk quota, then retry';
        case 'EROFS': return 'the filesystem is read-only; mount it read-write or use a writable folder, then retry';
        case 'EACCES':
        case 'EPERM': return 'check file and folder permissions (for example: chmod u+rw <file> and chmod u+w <folder>), then retry';
        case 'ENOENT': return 'check that the parent folder exists, then retry';
        case 'EIO': return 'the disk reported an I/O error; check the disk and retry';
        case 'EMFILE':
        case 'ENFILE': return 'too many open files; close unused files or raise the open-file limit, then retry';
        default: return null;
    }
}

/** Add what-went-wrong + what-to-do guidance to an fs error, keeping its code. */
function annotateFsError(error, targetPath) {
    if (!error || typeof error !== 'object') return error;
    const hint = fsErrorHint(error.code);
    if (!hint) return error;
    const current = String(error.message || '');
    if (current.includes('What to do:')) return error;
    const where = targetPath ? ' [target: ' + targetPath + ']' : '';
    error.message = (current || String(error.code || 'I/O error')) + where + '. What to do: ' + hint + '.';
    try { error.hint = hint; } catch (e) { /* frozen error object */ }
    return error;
}

/** Refuse a write over an existing file the process cannot read and write.
 * Atomic rename would replace a chmod-000 target without ever opening it, so
 * the old bytes would be silently lost. Keep them and name the chmod fix. */
function assertExistingFileWritable(filePath) {
    let st;
    try { st = lstatSync(filePath); } catch (e) {
        if (e && e.code === 'ENOENT') return;
        throw annotateFsError(e, filePath);
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    try {
        fs.accessSync(filePath, fs.constants.R_OK | fs.constants.W_OK);
    } catch (e) {
        const code = (e && e.code) || 'EACCES';
        e.message = 'Existing file is not readable and writable (' + code + '): ' + filePath +
            '. What to do: fix permissions with chmod u+rw "' + filePath + '" (and chmod u+w on its folder), then retry.';
        try { e.hint = fsErrorHint(code) || e.message; } catch (e2) { /* frozen error */ }
        throw e;
    }
}

/**
 * Atomic file write — temp file + fsync + rename.
 * @param {string} filePath - final destination path
 * @param {string|Buffer} content
 */
function atomicWriteFile(filePath, content, options = {}) {
    if (typeof filePath !== 'string' || !filePath) {
        // (pass 169 CI-caught) primitives is the ZERO-VANT-REQUIRES bootstrap
        // module — requiring ./error here creates a cycle (error re-exports
        // primitives' helpers) that breaks error.js's compat surface when
        // primitives loads first. This is bootstrap-window validation, not
        // application logic: plain Error, message preserved (the house pin
        // pins the message, and error.js is unavailable by definition here).
        throw new Error('atomicWriteFile: filePath required');
    }
    // (deleted-cwd, 2026-12-05) A RELATIVE path resolves against the working
    // directory, and fs.mkdirSync(rel, { recursive: true }) SPINS instead of
    // refusing when that directory has been removed: measured at 100% CPU with
    // no return and no error, forever (the walk up to the cwd retries ENOENT).
    // Resolving first turns that spin into this named refusal, because
    // path.resolve itself throws ENOENT once the cwd is gone. For a live cwd
    // the resolved path is the same file, so nothing else changes.
    let target = filePath;
    try {
        target = path.resolve(filePath);
    } catch (e) {
        throw new Error(`atomicWriteFile: cannot resolve ${filePath} (working directory unavailable)`);
    }
    // Refuse to replace an unreadable/unwritable target: rename would discard
    // its bytes without the write ever opening it. Existing modes are preserved
    // unless the caller pins one, so a 0600 secret cannot be downgraded.
    assertExistingFileWritable(target);
    let fileMode = options && typeof options.mode === 'number' && Number.isFinite(options.mode) ? options.mode : null;
    if (fileMode === null) {
        try {
            const st = lstatSync(target);
            if (st && st.isFile() && !st.isSymbolicLink()) fileMode = st.mode & 0o777;
        } catch (e) { /* absent target: use default mode */ }
    }
    if (fileMode === null) fileMode = 0o666;
    const dir = path.dirname(target);
    const tempPath = path.join(dir, `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
    let fd = null;
    const closeQuietly = () => {
        if (fd === null) return;
        try { fs.closeSync(fd); } catch (e) { /* already closed */ }
        fd = null;
    };
    try {
        fs.mkdirSync(dir, { recursive: true });
        // mode is opt-in: an evidence copy of a state file or a ledger can
        // carry secrets, and the default open mode (0666 & ~umask) would make
        // it world-readable on a multi-user host.
        fd = fs.openSync(tempPath, 'w', fileMode);
        fs.writeFileSync(fd, content);
        try { fs.fsyncSync(fd); } catch (e) { /* some filesystems refuse fsync on files */ }
        closeQuietly();
        fs.renameSync(tempPath, target);
    } catch (e) {
        closeQuietly();
        try { unlinkSync(tempPath); } catch (e2) { /* nothing was created */ }
        throw annotateFsError(e, target);
    }
}

/**
 * Read a file synchronously. Errors (including ENOENT) keep their fs code.
 * @param {string} filePath
 * @param {string|BufferEncoding|null} [encoding]
 * @returns {string|Buffer}
 */
function readFileSync(filePath, encoding) {
    // No hand-rolled argument check: `fs` answers a non-path with its own coded
    // ERR_INVALID_ARG_TYPE, and this module's contract is that an fs error keeps
    // its code. A plain `throw new Error` here would be a raw throw in lib/.
    return fs.readFileSync(filePath, encoding);
}

/**
 * List a directory synchronously. Answers [] for a missing directory so a
 * caller can ask about a directory that may not exist yet (a fresh brain).
 * Any other error keeps its fs code.
 * @param {string} dirPath
 * @param {{withFileTypes?: boolean}} [options]
 * @returns {string[]|import('fs').Dirent[]}
 */
function readdirSync(dirPath, options) {
    try {
        return fs.readdirSync(dirPath, options);
    } catch (e) {
        if (e && e.code === 'ENOENT') return [];
        throw e;
    }
}

/**
 * True only when `filePath` resolves to an existing directory. Errors,
 * including ENOENT, answer false.
 * @param {string} filePath
 * @returns {boolean}
 */
function isDirectoryPath(filePath) {
    try { return fs.statSync(filePath).isDirectory(); } catch (e) { return false; }
}

/**
 * Stat a path without following symlinks. Errors keep their fs code; callers
 * that treat absence as a value pass { throwIfNoEntry: false }.
 * @param {string} filePath
 * @param {object} [options]
 * @returns {import('fs').Stats|undefined}
 */
function lstatSync(filePath, options) {
    return fs.lstatSync(filePath, options);
}

/**
 * Remove one file. Errors keep their fs code.
 * @param {string} filePath
 */
function unlinkSync(filePath) {
    return fs.unlinkSync(filePath);
}

/** Rename one path atomically. Errors keep their fs code. */
function renameSync(from, to) {
    return fs.renameSync(from, to);
}

/**
 * Sleep for `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Load simple KEY=VALUE pairs from a .env file into process.env (or options.env).
 *
 * - Existing variables always win; the file never overrides process.env.
 * - Only a regular, non-symlink file with mode 0600 (POSIX) is read. Missing
 *   files are silently absent; unsafe or unreadable files are skipped with a
 *   non-secret warning naming the reason, never a value.
 * - Parsing is intentionally simple: comments and blank lines are ignored,
 *   an optional leading `export ` is accepted, matching single/double quotes
 *   are stripped, and malformed/empty lines are skipped with a line-number
 *   warning. Values are never printed or returned.
 */
function loadEnvFile(options = {}) {
    const warnings = [];
    const warn = typeof options.warn === 'function'
        ? (msg) => { warnings.push(msg); options.warn(msg); }
        : (msg) => {
            warnings.push(msg);
            // eslint-disable-next-line no-console
            console.warn(msg);
        };
    const env = options.env && typeof options.env === 'object' ? options.env : process.env;
    const file = typeof options.file === 'string' && options.file ? options.file : '.env';
    const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : process.cwd();
    const base = { ok: false, path: null, loaded: [], existing: [], skipped: [], warnings, absent: false };
    let target;
    try {
        target = path.resolve(cwd, file);
    } catch (e) {
        warn('[env] cannot resolve .env path; skipped');
        return Object.assign(base, { reason: 'resolve' });
    }
    base.path = target;
    let stat;
    try {
        stat = lstatSync(target);
    } catch (e) {
        if (e && e.code === 'ENOENT') return Object.assign(base, { ok: true, absent: true });
        warn('[env] .env is unreadable (' + ((e && e.code) || 'read error') + '); skipped');
        return Object.assign(base, { reason: 'stat' });
    }
    if (stat.isSymbolicLink()) {
        warn('[env] .env is a symlink; refusing to load it');
        return Object.assign(base, { reason: 'symlink' });
    }
    if (!stat.isFile()) {
        warn('[env] .env is not a regular file; skipped');
        return Object.assign(base, { reason: 'not-file' });
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        const mode = (stat.mode & 0o777).toString(8).padStart(3, '0');
        warn('[env] .env mode ' + mode + ' is readable by group/other; run chmod 600 .env; refusing to load it');
        return Object.assign(base, { reason: 'mode' });
    }
    let text;
    try {
        text = readFileSync(target, 'utf8');
    } catch (e) {
        warn('[env] .env could not be read (' + ((e && e.code) || 'read error') + '); skipped');
        return Object.assign(base, { reason: 'read' });
    }
    const reserved = new Set(['__proto__', 'constructor', 'prototype']);
    const seenKeys = new Set();
    const lines = String(text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('export ')) line = line.slice(7).trim();
        const eq = line.indexOf('=');
        if (eq <= 0) {
            warn('[env] .env line ' + (i + 1) + ' is malformed; skipped');
            base.skipped.push({ line: i + 1, reason: 'malformed' });
            continue;
        }
        const key = line.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || reserved.has(key)) {
            warn('[env] .env line ' + (i + 1) + ' has an invalid key; skipped');
            base.skipped.push({ line: i + 1, reason: 'invalid-key' });
            continue;
        }
        let value = line.slice(eq + 1).trim();
        if (value.startsWith('"') || value.startsWith("'")) {
            const quote = value[0];
            if (value.length < 2 || value[value.length - 1] !== quote) {
                warn('[env] .env line ' + (i + 1) + ' has an unterminated quote; skipped');
                base.skipped.push({ line: i + 1, reason: 'quote' });
                continue;
            }
            value = value.slice(1, -1);
        }
        if (!value) {
            base.skipped.push({ line: i + 1, reason: 'empty' });
            continue;
        }
        if (seenKeys.has(key)) {
            base.skipped.push({ line: i + 1, reason: 'duplicate' });
            continue;
        }
        seenKeys.add(key);
        if (Object.prototype.hasOwnProperty.call(env, key)) {
            base.existing.push(key);
            continue;
        }
        env[key] = value;
        base.loaded.push(key);
    }
    base.ok = true;
    return base;
}

module.exports = {
    atomicWriteFile,
    readFileSync,
    readdirSync,
    isDirectoryPath,
    lstatSync,
    unlinkSync,
    renameSync,
    fsErrorHint,
    annotateFsError,
    assertExistingFileWritable,
    sleep,
    loadEnvFile
};
