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
 *   sleep(ms) — timing primitive, not an error concern.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = path.join(dir, `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
    let fd = null;
    try {
        // mode is opt-in: an evidence copy of a state file or a ledger can
        // carry secrets, and the default open mode (0666 & ~umask) would make
        // it world-readable on a multi-user host.
        fd = options && options.mode ? fs.openSync(tempPath, 'w', options.mode) : fs.openSync(tempPath, 'w');
        fs.writeFileSync(fd, content);
        try { fs.fsyncSync(fd); } catch (e) { /* some filesystems refuse fsync on files */ }
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* already closed */ } }
    }
    fs.renameSync(tempPath, target);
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
 * Ask whether a path exists WITHOUT consulting the capability gate.
 *
 * A gated read (`FileStorage.has`/`read`) prints the one-time "sandbox is not
 * configured" advisory and LATCHES it, so a caller that only needs to know
 * "absent or present" must not spend the operator's one advisory (round 355:
 * an audit ledger existence probe consumed it, and the gate suite that grades
 * the advisory then saw none).
 * @param {string} p
 * @returns {boolean}
 */
function existsSync(p) {
    return fs.existsSync(p);
}

/**
 * Sleep for `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
    atomicWriteFile,
    existsSync,
    readFileSync,
    readdirSync,
    sleep
};
