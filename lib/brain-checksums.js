/**
 * Brain checksums (vant#594) — `vant.brain-checksums/1`
 *
 * THE GAP: a brain file has no digest of its own. `models/private/<brain>`
 * holds markdown and JSON that the runtime reads as truth; if a byte flips (a
 * torn write, a bad disk, a truncated copy) the loader parses whatever is left
 * and the agent believes it. The audit chain can prove a DECISION was recorded;
 * nothing proves the CONTENT it decided from is the content that was written.
 *
 * THE SHAPE: one manifest per tree, `{relpath, sha256, bytes}` per file,
 * computed in sorted order so two trees with the same content produce the same
 * manifest digest. The manifest names only files, never an absolute path, so
 * it can move with a backup and mean the same thing on another host.
 *
 * WHAT IT IS NOT: a signature. A manifest and a corrupt file can be rewritten
 * together, and this module cannot tell. It catches the failure it can see -
 * bytes that changed after the manifest was written - and says so plainly in
 * `docs/operations/brain-integrity.md` rather than implying more.
 *
 * The walk skips runtime residue on purpose (see SKIP_* below): `.locks/` is
 * lock files that come and go with every process, dot-files are state and
 * scratch markers, `node_modules` is not brain content. A manifest that
 * includes them would report churn on every run and train the reader to ignore
 * it, which is worse than not having the manifest.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { sha256 } = require('./hash');
const lock = require('./lock');
const { atomicWriteFile } = require('./primitives');
const { VantError } = require('./error');

const SCHEMA = 'vant.brain-checksums/1';
const MANIFEST_NAME = '.brain-checksums.json';

/** Directory names skipped at any depth, with the reason each one is skipped. */
const SKIP_DIRS = Object.freeze({
    // The name comes from lib/lock, never a literal: a caller classifies lock
    // paths, it does not build them (the lock audit returns a finding for a
    // hand-written one, and it did the first time this constant was a string).
    [lock.LOCK_DIR]: 'lock files, minted and removed by every process (not content)',
    'node_modules': 'dependencies, not brain content',
    '.git': 'version control, not brain content'
});

/**
 * File names skipped at any depth. A leading dot is a state or scratch marker
 * (`.vant-scratch`, `.audit.json`, the manifest itself): it changes without the
 * content changing, so it is not what this manifest witnesses.
 */
const SKIP_FILES = Object.freeze({
    [MANIFEST_NAME]: 'the manifest cannot list itself and stay stable'
});

/** True for a name the walk does not descend into. */
function isSkippedDir(name) {
    return Object.prototype.hasOwnProperty.call(SKIP_DIRS, name) || name.startsWith('.');
}

/** True for a file the walk does not hash. */
function isSkippedFile(name) {
    return Object.prototype.hasOwnProperty.call(SKIP_FILES, name) || name.startsWith('.');
}

/** POSIX-style relative path, so a manifest is host-independent. */
function toRel(tree, abs) {
    return path.relative(tree, abs).split(path.sep).join('/');
}

/**
 * Walk a tree. Returns relative paths in sorted order (`<` on the UTF-16 code
 * units, not `localeCompare`, so the order cannot vary with the host locale).
 */
function walk(tree) {
    const files = [];
    const skippedDirs = [];
    (function visit(dir) {
        let names;
        try {
            names = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
            throw new VantError('brain-checksums: cannot read ' + dir + ' (' + (e.code || e.message) + ')',
                { code: 'E_BRAIN_TREE_UNREADABLE', retryable: false });
        }
        for (const d of names) {
            const abs = path.join(dir, d.name);
            if (d.isDirectory()) {
                if (isSkippedDir(d.name)) {
                    skippedDirs.push(toRel(tree, abs));
                    continue;
                }
                visit(abs);
            } else if (d.isFile()) {
                if (isSkippedFile(d.name)) continue;
                files.push(toRel(tree, abs));
            }
            // Symlinks and sockets are neither followed nor hashed: a symlink
            // pointing outside the tree has no content of its own to witness,
            // and following it would let the walk leave the brain.
        }
    })(tree);
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    skippedDirs.sort();
    return { files, skippedDirs };
}

/** Digest one file. Throws a typed refusal when the bytes cannot be read.
 * An optional `decode` hook maps the raw bytes to logical content (the drill
 * uses it to hash the plaintext of at-rest sealed files). */
function digestFile(tree, rel, opts = {}) {
    const abs = path.join(tree, rel.split('/').join(path.sep));
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
        throw new VantError('brain-checksums: not a regular file: ' + rel,
            { code: 'E_BRAIN_NOT_A_FILE', retryable: false });
    }
    let bytes = fs.readFileSync(abs);
    if (typeof opts.decode === 'function') {
        const decoded = opts.decode(bytes, rel);
        if (decoded !== undefined && decoded !== null) bytes = decoded;
    }
    return {
        sha256: sha256(bytes),
        bytes: Buffer.isBuffer(bytes) ? bytes.length : Buffer.byteLength(String(bytes), 'utf8')
    };
}

/**
 * Compute a manifest for a tree.
 *
 * @param {string} tree - directory to walk
 * @returns {{schema: string, files: Array<{relpath: string, sha256: string, bytes: number}>, skippedDirs: string[]}}
 */
function compute(tree, opts = {}) {
    const abs = path.resolve(tree);
    const { files, skippedDirs } = walk(abs);
    const rows = files.map((rel) => Object.assign({ relpath: rel }, digestFile(abs, rel, opts)));
    return { schema: SCHEMA, files: rows, skippedDirs };
}

/**
 * One digest over the file list alone. Two trees with the same content produce
 * the same value, and the read order cannot change it (the list is sorted).
 */
function manifestDigest(manifest) {
    const rows = (manifest && manifest.files) || [];
    const canonical = JSON.stringify(rows.map((r) => [r.relpath, r.sha256, r.bytes]));
    return sha256(canonical);
}

/** The skip rules, as data, for the report and for the docs page. */
function skipList() {
    return {
        dirs: Object.keys(SKIP_DIRS).map((name) => ({ name, reason: SKIP_DIRS[name] })),
        files: Object.keys(SKIP_FILES).map((name) => ({ name, reason: SKIP_FILES[name] })),
        dotRule: 'any name starting with a dot is skipped (state and scratch markers)'
    };
}

/** Read and validate a manifest. Throws `E_BRAIN_MANIFEST_INVALID` on junk. */
function readManifest(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        throw new VantError('brain-checksums: cannot read manifest ' + file + ' (' + (e.code || e.message) + ')',
            { code: 'E_BRAIN_MANIFEST_UNREADABLE', retryable: false });
    }
    let manifest;
    try {
        manifest = JSON.parse(raw);
    } catch (e) {
        throw new VantError('brain-checksums: manifest is not JSON: ' + file,
            { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
    }
    if (!manifest || manifest.schema !== SCHEMA) {
        throw new VantError('brain-checksums: manifest schema is not ' + SCHEMA,
            { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
    }
    if (!Array.isArray(manifest.files)) {
        throw new VantError('brain-checksums: manifest has no files array',
            { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
    }
    for (const row of manifest.files) {
        if (!row || typeof row.relpath !== 'string' || typeof row.sha256 !== 'string') {
            throw new VantError('brain-checksums: manifest row is not {relpath, sha256}',
                { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
        }
        if (!isSafeManifestRelpath(row.relpath)) {
            throw new VantError('brain-checksums: manifest row has an unsafe relpath: ' + JSON.stringify(row.relpath),
                { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
        }
    }
    return manifest;
}

/** A manifest row path must be a plain relative POSIX path inside the tree. */
function isSafeManifestRelpath(rel) {
    if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0') || rel.includes('\\')) return false;
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
    return rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Default manifest path inside a tree. */
function manifestPath(tree) {
    return path.join(path.resolve(tree), MANIFEST_NAME);
}

/**
 * Write a manifest, atomically: a torn manifest is a false alarm on every run,
 * so the real file only ever appears complete.
 *
 * @param {string} tree
 * @param {object} [opts]
 * @param {string} [opts.generatedAt] - ISO stamp, recorded but NOT part of the digest
 * @returns {{path: string, manifest: object}}
 */
function writeManifest(tree, opts = {}) {
    const abs = path.resolve(tree);
    const computed = compute(abs);
    const manifest = {
        schema: SCHEMA,
        generatedAt: opts.generatedAt || new Date().toISOString(),
        files: computed.files
    };
    const target = opts.file || manifestPath(abs);
    // Atomic write through the one helper: a crash mid-write must not leave a
    // half-written manifest that the next verify reads as corruption.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    atomicWriteFile(target, JSON.stringify(manifest, null, 2) + '\n');
    return { path: target, manifest };
}

/**
 * Verify a tree against a manifest.
 *
 * Five answers, and they do not get to be one:
 *   ok        every manifest row matches on disk, and no extra file exists
 *   missing   a manifest row whose file is gone (NOT "extra" - the direction
 *             matters: after a lossy restore the manifest is the witness)
 *   changed   a digest that moved, with both digests
 *   extra     a file on disk the manifest never saw
 *   unchecked a file that could not be read, named with the reason
 *
 * @param {string} tree
 * @param {object|string} manifest - object or path to a manifest file
 */
function verify(tree, manifest) {
    const abs = path.resolve(tree);
    const m = typeof manifest === 'string' ? readManifest(manifest) : manifest;
    if (!m || m.schema !== SCHEMA || !Array.isArray(m.files)) {
        throw new VantError('brain-checksums: verify needs a ' + SCHEMA + ' manifest',
            { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
    }
    for (const row of m.files) {
        if (!row || typeof row.relpath !== 'string' || typeof row.sha256 !== 'string' || !isSafeManifestRelpath(row.relpath)) {
            throw new VantError('brain-checksums: manifest row has an unsafe or malformed relpath',
                { code: 'E_BRAIN_MANIFEST_INVALID', retryable: false });
        }
    }
    const known = new Set();
    const missing = [];
    const changed = [];
    const unchecked = [];
    for (const row of m.files) {
        known.add(row.relpath);
        let got;
        try {
            got = digestFile(abs, row.relpath);
        } catch (e) {
            if (e instanceof VantError && e.code === 'E_BRAIN_NOT_A_FILE') {
                unchecked.push({ relpath: row.relpath, reason: 'not a regular file on disk' });
            } else if (e && (e.code === 'ENOENT' || (e.message || '').includes('ENOENT'))) {
                missing.push(row.relpath);
            } else {
                unchecked.push({ relpath: row.relpath, reason: (e && (e.code || e.message)) || 'unreadable' });
            }
            continue;
        }
        if (got.sha256 !== row.sha256) {
            changed.push({ relpath: row.relpath, expected: row.sha256, actual: got.sha256, bytes: got.bytes });
        }
    }
    const extra = [];
    const { files } = walk(abs);
    for (const rel of files) {
        if (!known.has(rel)) extra.push(rel);
    }
    const counts = {
        rows: m.files.length,
        missing: missing.length,
        changed: changed.length,
        extra: extra.length,
        unchecked: unchecked.length
    };
    const ok = counts.missing === 0 && counts.changed === 0 &&
        counts.extra === 0 && counts.unchecked === 0;
    return { schema: SCHEMA, ok, counts, missing, changed, extra, unchecked };
}

module.exports = {
    SCHEMA,
    MANIFEST_NAME,
    SKIP_DIRS,
    SKIP_FILES,
    isSkippedDir,
    isSkippedFile,
    walk,
    compute,
    manifestDigest,
    skipList,
    readManifest,
    manifestPath,
    writeManifest,
    verify
};
