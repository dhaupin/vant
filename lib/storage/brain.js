// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { fs, path, errors, _emit, _getSandbox, _getFormat, STORAGE_VERSION, MODELS_PATH, atomicWrite, _checkReadSafe } = require('./shared');
const _keymap = require('./keymap');
const primitives = require('../primitives');

/** Preserve corrupt semantic-memory bytes before a fresh write replaces them.
 * A chmod-000 target is refused before this runs by assertExistingFileWritable;
 * a sealed file is left to the key-aware health check. */
function _quarantineCorruptMemory(filePath, encryptKey) {
    try {
        const st = primitives.lstatSync(filePath, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.isSymbolicLink()) return null;
        const raw = primitives.readFileSync(filePath, 'utf8');
        if (typeof raw !== 'string') return null;
        let plain = raw;
        if (raw.startsWith('vant-enc:v1:')) {
            try {
                plain = _.unsealBrainContent(raw, encryptKey || null, { requireSealed: true, path: filePath });
            } catch (e) {
                return {
                    error: 'Existing memory file is encrypted and cannot be opened with the current key: ' + filePath
                        + ' (' + ((e && e.message) || e) + '). What to do: set VANT_STORAGE_KEY to the key that sealed it, or restore from a backup, then retry.',
                    code: 'STORAGE_WRITE_DENIED'
                };
            }
        }
        let parsed = null;
        try { parsed = JSON.parse(plain); } catch (e) { parsed = null; }
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.experiences)) return null;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let evidence = filePath + '.corrupt-' + stamp;
        let n = 1;
        while (primitives.lstatSync(evidence, { throwIfNoEntry: false })) {
            evidence = filePath + '.corrupt-' + stamp + '-' + (n++);
        }
        primitives.renameSync(filePath, evidence);
        return { evidence };
    } catch (e) { return null; }
}

// POSIX or Windows path separator (regex keeps the cross-platform lint clean).
const _PATH_SEPARATOR_RE = /[\\/]/;

// Brain folders owned by the runtime, not by `memory.learn()` documents.
// `memory.clear()` must never wipe stream events, audit logger rows, forum or
// evolution records when it removes learned documents.
const SYSTEM_BRAIN_DIRS = new Set([
    'memory', 'state', 'geometry', 'boot', 'skills', 'agents', 'schema',
    'canvas', 'rls', 'stream', 'audit', 'evolution', 'forum', 'orgchart',
    'repos', 'sudo', 'tmp-space', 'backups'
]);

function isSystemBrainDir(name) {
    if (typeof name !== 'string' || !name) return true;
    return name.startsWith('.') || name.startsWith('forum:') || SYSTEM_BRAIN_DIRS.has(name);
}

// ==================== BRAIN STORAGE ====================
class BrainStorage {
    constructor(options = {}) {
        this.basePath = options.basePath || MODELS_PATH();
        this.version = STORAGE_VERSION;
        // (vant#591) The brain tree gets the same at-rest envelope as
        // FileStorage. The codec lives in shared.js so a file sealed here opens
        // in the migration (and vice versa). Off unless asked for.
        const _enc = _.brainEncryptionConfig(options);
        this._encrypt = _enc.enabled;
        this._encryptKey = _enc.key;
    }

    _getFilePath(category, key) {
        // (R-4 audit) REJECT traversal instead of silently rewriting it:
        // the old sanitizer stripped '/' and '..' (turning '../../evil' into
        // 'evil'), which made the containment check below dead code and could
        // mask caller bugs. Legit category/key names never contain separators.
        const _trav = /(^|\/|\\)\.\.($|\/|\\)|^\.\.$/;
        if (_trav.test(category) || _trav.test(key) || /[\/\\]/.test(String(category)) || category === '.' || key === '.' || key === '..') {
            throw new errors.VantError('Path traversal blocked', { code: errors.CODES.SECURITY_PATH_TRAVERSAL, retryable: false });
        }
        // (wave v15) Collision-free names: a plain name inside the cap is
        // unchanged, any name the old sanitizer would have stripped or cut
        // keeps a readable prefix plus a `~<hash>` suffix of the RAW input.
        // Two distinct keys can no longer share one file.
        const catMap = _keymap.mapCategory(category);
        const keyMap = _keymap.mapKey(key);
        if (!catMap.name || !keyMap.name) {
            throw new errors.VantError('Invalid category/key', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }

        const dir = path.join(this.basePath, catMap.name);
        const fullPath = path.join(dir, keyMap.name);

        // CONTAINMENT: Verify path is within basePath (belt-and-suspenders —
        // reachable now that traversal is rejected above)
        const resolved = path.resolve(fullPath);
        const baseResolved = path.resolve(this.basePath);
        if (!resolved.startsWith(baseResolved + path.sep)) {
            throw new errors.VantError('Path traversal blocked', { code: errors.CODES.SECURITY_PATH_TRAVERSAL, retryable: false });
        }

        return fullPath;
    }

    /** The pre-v15 sanitized path (lossy mapping), for reading rows written
     *  before collision-free names. Null when the old sanitizer produced no
     *  usable name. Never used for writes. */
    _getLegacyFilePath(category, key) {
        const safeCategory = String(category).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 50);
        const safeKey = String(key).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 100);
        if (!safeCategory || !safeKey) return null;
        return path.join(this.basePath, safeCategory, safeKey);
    }

    /** Exact-segment containment plus an intermediate-symlink walk, matching
     *  FileStorage. Lexical path.resolve alone lets a symlinked category or
     *  note file read/write outside the brain store. */
    _checkContainment(fullPath) {
        const resolved = path.resolve(fullPath);
        const baseResolved = path.resolve(this.basePath);
        const rel = path.relative(baseResolved, resolved);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
            throw new errors.VantError('Security: Path escape detected', { code: errors.CODES.SECURITY_PATH_ESCAPE, retryable: false });
        }
        const segs = rel.split(path.sep).filter((s) => s !== '' && s !== '.');
        let cur = baseResolved;
        for (let i = 0; i < segs.length - 1; i++) {
            cur = path.join(cur, segs[i]);
            let st;
            try { st = fs.lstatSync(cur, { throwIfNoEntry: false }); } catch (e) {
                if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) break;
                throw e;
            }
            if (!st) break;
            if (st.isSymbolicLink()) {
                throw new errors.VantError('Security: Symlinked path component detected', { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
            }
        }
    }

    /** Containment + final-component symlink refusal. Returns the lstat Stats,
     *  or undefined when the path is absent (ENOENT/ENOTDIR). */
    _checkSymlink(fullPath) {
        this._checkContainment(fullPath);
        let stats;
        try {
            stats = fs.lstatSync(fullPath, { throwIfNoEntry: false });
        } catch (e) {
            if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return undefined;
            throw e;
        }
        if (stats && stats.isSymbolicLink()) {
            throw new errors.VantError('Security: Symlink attack detected', { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
        }
        return stats;
    }

    get(category, key = null) {
        if (!category) return null;

        // Check sandbox capability (canRead for read operations)
        // (pass 290) Through gate.js's SAFE-BY-DEFAULT posture instead of a
        // raw can() probe: an untouched default stub ALLOWS (with the one-time
        // warn) and only an explicitly configured sandbox enforces deny — a
        // raw can() probe turned the shared module-tracking change into a
        // blanket write refusal for every default-posture CLI child.
        const sb = _getSandbox();
        if (sb) {
            const _gate = require('../gate');
            const _verdict = _gate.checkCapability('canRead', { sandbox: sb });
            if (_verdict.allowed === false) {
                _emit('storage:error', { op: 'get', category, key, error: 'canRead denied' });
                return { error: 'Sandbox: capability not allowed - canRead is false', code: 'STORAGE_READ_DENIED' };
            }
        }

        if (!key) {
            // Return list of categories (real dirs only, never symlinks)
            if (!fs.existsSync(this.basePath)) return [];
            return fs.readdirSync(this.basePath).filter(f => {
                try {
                    const st = fs.lstatSync(path.join(this.basePath, f), { throwIfNoEntry: false });
                    return !!st && !st.isSymbolicLink() && st.isDirectory();
                } catch (_e) { return false; }
            });
        }

        const filePath = this._getFilePath(category, key);
        // (vant#587) A BrainStorage rooted at `models/private/<other>` is the
        // other half of the storage seam; the same policy answers both.
        require('../agent-isolation').checkPath(filePath, { op: 'read' });
        let readPath = filePath;
        let st = this._checkSymlink(filePath);
        if (!st) {
            // (wave v15) Legacy fallback: a row written under the old lossy
            // sanitizer stays readable through its original key.
            const legacyPath = this._getLegacyFilePath(category, key);
            if (legacyPath && legacyPath !== filePath) {
                require('../agent-isolation').checkPath(legacyPath, { op: 'read' });
                const legacySt = this._checkSymlink(legacyPath);
                if (legacySt) { readPath = legacyPath; st = legacySt; }
            }
        }
        if (!st) {
            _emit('storage:miss', { category, key });
            return null;
        }

        // (known-gaps encryption-at-rest) Under encryption-on posture a
        // plaintext brain file refuses typed instead of being served in the
        // clear; brain.migrateAtRest() is the migration that makes it readable.
        const content = _.unsealBrainContent(fs.readFileSync(readPath, 'utf8'), this._encryptKey, {
            requireSealed: this._encrypt,
            path: readPath
        });

        // EVENT: storage:loaded
        _emit('storage:loaded', { category, key, path: readPath, size: content.length, timestamp: Date.now() });

        return content;
    }

    write(category, key, content, opts = {}) {
        if (!key) return false;

        // Check sandbox capability (canWrite for write operations)
        // (pass 290) Same gate posture as get() above: untouched stub allows
        // (warn), explicit configuration enforces.
        const sb = _getSandbox();
        if (sb) {
            const _gate = require('../gate');
            const _verdict = _gate.checkCapability('canWrite', { sandbox: sb });
            if (_verdict.allowed === false) {
                _emit('storage:error', { op: 'write', category, key, error: 'canWrite denied' });
                return { error: 'Sandbox: capability not allowed - canWrite is false', code: 'STORAGE_WRITE_DENIED' };
            }
        }

        // NEW (v0.8.6): Support format option for auto-serialization
        let finalContent = content;
        if (opts.format && typeof content === 'object') {
            const format = _getFormat();
            if (format?.serialize) {
                finalContent = format.serialize(content, opts.format, opts);
            } else {
                finalContent = JSON.stringify(content, null, 2);
            }
        }

        // Determine extension based on format or default to .md
        let ext = '.md';
        if (opts.format === 'json') ext = '.json';
        else if (opts.format === 'yaml') ext = '.yaml';
        else if (opts.format === 'txt') ext = '.txt';

        // Add extension if not present
        if (!key.endsWith(ext)) {
            key = key + ext;
        }

        // Validate (traversal + charset) BEFORE any directory is created: the
        // raw-category mkdir below ran first, so a refused '../..' category
        // still created a directory OUTSIDE the brain root before
        // _getFilePath threw.
        const filePath = this._getFilePath(category, key);
        // (vant#587) The write half, before the directory is created.
        require('../agent-isolation').checkPath(filePath, { op: 'write' });
        // Refuse symlinked category dirs and existing symlinked targets before
        // any mkdir/atomicWrite; lexical containment alone follows the link.
        this._checkSymlink(filePath);
        // T1249-VANT-BY8Y4: a chmod-000/read-only target must not be replaced
        // by rename, which would silently lose its old bytes. Name the fix.
        try {
            primitives.assertExistingFileWritable(filePath);
        } catch (e) {
            _emit('storage:error', { op: 'write', category, key, error: e.message });
            throw e;
        }
        // Keep corrupt semantic-memory bytes as evidence before the first
        // rebuilt write lands, so one bad JSON parse never destroys history.
        if (category === 'memory' && /^experiences(\.md)?$/.test(key)) {
            const q = _quarantineCorruptMemory(filePath, this._encryptKey);
            if (q && q.error) {
                _emit('storage:error', { op: 'write', category, key, error: q.error });
                throw new errors.VantError(q.error, { code: q.code || 'STORAGE_WRITE_DENIED', retryable: false });
            }
        }
        // (R2-F2, #192) The file path and the directory come from ONE source
        // of truth: the mapped (collision-free) file path. Never mkdir the raw
        // category, which used to litter a geometry:foo/ tree beside the file.
        const actualDir = path.dirname(filePath);
        try {
            if (!fs.existsSync(actualDir)) fs.mkdirSync(actualDir, { recursive: true });
            atomicWrite(filePath, this._encrypt ? _.sealBrainContent(finalContent, this._encryptKey, { salt: _.runtimeBrainSalt() }) : finalContent);
        } catch (e) {
            _emit('storage:error', { op: 'write', category, key, error: e.message });
            throw primitives.annotateFsError(e, filePath);
        }

        // EVENT: storage:saved
        _emit('storage:saved', { category, key, path: filePath, size: finalContent.length, timestamp: Date.now() });

        return true;
    }

    append(category, key, content) {
        // Read the same file write() targets: write() stores a bare key as
        // <key>.md, so reading the bare key found nothing and every append
        // replaced the entry's existing content.
        const fileKey = key && !String(key).endsWith('.md') ? key + '.md' : key;
        const existing = this.get(category, fileKey) || '';
        return this.write(category, fileKey, existing + content);
    }

    has(category, key) {
        // Same fail-closed gates as FileStorage.has(): a read denial throws
        // STORAGE_READ_DENIED, and an isolation/symlink refusal reads as absent.
        _checkReadSafe();
        const filePath = this._getFilePath(category, key);
        try {
            require('../agent-isolation').checkPath(filePath, { op: 'read' });
        } catch (_e) {
            return false;
        }
        let st;
        try {
            st = this._checkSymlink(filePath);
        } catch (_e) {
            return false;
        }
        if (!st) {
            const legacyPath = this._getLegacyFilePath(category, key);
            if (legacyPath && legacyPath !== filePath) {
                try {
                    require('../agent-isolation').checkPath(legacyPath, { op: 'read' });
                    st = this._checkSymlink(legacyPath);
                } catch (_e) { st = null; }
            }
        }
        const exists = !!st;

        // EVENT: storage:checked (non-blocking)
        if (exists) {
            _emit('storage:checked', { category, key, exists: true });
        }

        return exists;
    }

    // Brain-friendly: accepts full path or category+key
    brainHas(filePath) {
        // Block external path traversal
        if (typeof filePath !== 'string' || _PATH_SEPARATOR_RE.test(filePath)) {
            // Full path given - BLOCK external access
            return false;
        }
        // Use safe internal method
        return this.has(filePath, '');
    }

    // Brain-friendly: accepts full path or category+key
    brainRead(filePath) {
        // Block external path traversal
        if (typeof filePath !== 'string' || _PATH_SEPARATOR_RE.test(filePath)) {
            // Full path given - BLOCK external access
            return null;
        }
        // Use safe internal method
        return this.get(filePath, '');
    }

    /** Markdown files directly inside a category dir: real files only, never a
     *  symlinked dir or entry, and contained in the brain root. */
    _listMarkdownFiles(dir) {
        let st;
        try { st = this._checkSymlink(dir); } catch (_e) { return []; }
        if (!st || !st.isDirectory()) return [];
        let entries;
        try { entries = fs.readdirSync(dir); } catch (_e) { return []; }
        return entries.filter(f => f.endsWith('.md')).filter(f => {
            try {
                const fst = fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false });
                return !!fst && !fst.isSymbolicLink() && fst.isFile();
            } catch (_e) { return false; }
        });
    }

    // Brain-friendly: list brains - BLOCK external dirs
    brainList(dirPath) {
        // Block external path access - only list internal brains
        if (typeof dirPath !== 'string' || !dirPath || _PATH_SEPARATOR_RE.test(dirPath)) {
            return [];  // Return empty for safety
        }
        return this._listMarkdownFiles(path.join(this.basePath, dirPath));
    }

    list(category) {
        if (!category) return [];
        let dir;
        try {
            dir = path.dirname(this._getFilePath(category, 'probe.md'));
        } catch (_e) {
            return [];
        }
        const out = this._listMarkdownFiles(dir);
        // (wave v15) A category renamed collision-free still lists rows that
        // were written under its old sanitized directory.
        const legacyProbe = this._getLegacyFilePath(category, 'probe.md');
        if (legacyProbe) {
            const legacyDir = path.dirname(legacyProbe);
            if (legacyDir !== dir) {
                for (const f of this._listMarkdownFiles(legacyDir)) {
                    if (!out.includes(f)) out.push(f);
                }
            }
        }
        return out;
    }

    /** Fail-closed capability check shared by the destructive clear helpers. */
    _gateClear(op, category) {
        const sb = _getSandbox();
        if (!sb) return;
        const _gate = require('../gate');
        const _verdict = _gate.checkCapability('canWrite', { sandbox: sb });
        if (_verdict.allowed === false) {
            _emit('storage:error', { op, category, error: 'canWrite denied' });
            throw new errors.VantError('Write permission required' + _gate.refusalDetail(_verdict), {
                code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false
            });
        }
    }

    /** Delete the regular markdown files directly inside one contained directory. */
    _deleteMarkdownInDir(dir) {
        const out = { deleted: 0, errors: [] };
        let st;
        try {
            this._checkContainment(dir);
            st = this._checkSymlink(dir);
        } catch (e) {
            out.errors.push({ path: dir, code: (e && e.code) || null, message: (e && e.message) || String(e) });
            return out;
        }
        if (!st || !st.isDirectory()) return out;
        let entries;
        try {
            entries = fs.readdirSync(dir);
        } catch (e) {
            out.errors.push({ path: dir, code: (e && e.code) || null, message: (e && e.message) || String(e) });
            return out;
        }
        for (const f of entries) {
            if (!f.toLowerCase().endsWith('.md')) continue;
            const full = path.join(dir, f);
            try {
                this._checkContainment(full);
                require('../agent-isolation').checkPath(full, { op: 'delete' });
                const fileSt = this._checkSymlink(full);
                if (!fileSt || !fileSt.isFile()) continue;
                fs.unlinkSync(full);
                out.deleted++;
                _emit('storage:deleted', { path: full, timestamp: Date.now() });
            } catch (e) {
                out.errors.push({ path: full, code: (e && e.code) || null, message: (e && e.message) || String(e) });
            }
        }
        return out;
    }

    /**
     * Delete every markdown row in a category, including rows written under
     * the pre-v15 legacy sanitized directory. Used by memory.clear() to wipe
     * persisted state rows. Returns { deleted, errors }.
     */
    clearCategory(category) {
        if (!category) return { deleted: 0, errors: [] };
        this._gateClear('clear', category);
        const dirs = [path.dirname(this._getFilePath(category, 'probe.md'))];
        const legacy = this._getLegacyFilePath(category, 'probe.md');
        if (legacy) {
            const legacyDir = path.dirname(legacy);
            if (!dirs.includes(legacyDir)) dirs.push(legacyDir);
        }
        const out = { deleted: 0, errors: [] };
        for (const dir of dirs) {
            const res = this._deleteMarkdownInDir(dir);
            out.deleted += res.deleted;
            out.errors.push(...res.errors);
        }
        return out;
    }

    /**
     * Delete learned documents: markdown files in the user's document
     * categories. Runtime system brain folders (state, memory, stream, audit,
     * evolution, forum, orgchart and other entries in SYSTEM_BRAIN_DIRS) stay
     * untouched. Used by memory.clear().
     * Returns { deleted, errors }.
     */
    clearLearnedDocs() {
        this._gateClear('clear', 'learned-docs');
        const out = { deleted: 0, errors: [] };
        if (!fs.existsSync(this.basePath)) return out;
        let entries;
        try {
            entries = fs.readdirSync(this.basePath, { withFileTypes: true });
        } catch (e) {
            out.errors.push({ path: this.basePath, code: (e && e.code) || null, message: (e && e.message) || String(e) });
            return out;
        }
        for (const entry of entries) {
            if (!entry.isDirectory() || isSystemBrainDir(entry.name)) continue;
            const dir = path.join(this.basePath, entry.name);
            try {
                this._checkContainment(dir);
            } catch (e) {
                out.errors.push({ path: dir, code: (e && e.code) || null, message: (e && e.message) || String(e) });
                continue;
            }
            const res = this._deleteMarkdownInDir(dir);
            out.deleted += res.deleted;
            out.errors.push(...res.errors);
        }
        return out;
    }

    query(query) {
        // Simple text search in brain files
        const results = [];
        const queryLower = query.toLowerCase();

        if (!fs.existsSync(this.basePath)) return results;

        for (const category of fs.readdirSync(this.basePath)) {
            const catDir = path.join(this.basePath, category);
            let catSt;
            try { catSt = fs.lstatSync(catDir, { throwIfNoEntry: false }); } catch (_e) { continue; }
            if (!catSt || catSt.isSymbolicLink() || !catSt.isDirectory()) continue;

            let entries;
            try { entries = fs.readdirSync(catDir); } catch (_e) { continue; }
            for (const file of entries) {
                if (!file.endsWith('.md')) continue;
                const filePath = path.join(catDir, file);
                let fileSt;
                try { fileSt = fs.lstatSync(filePath, { throwIfNoEntry: false }); } catch (_e) { continue; }
                if (!fileSt || fileSt.isSymbolicLink() || !fileSt.isFile()) continue;

                const content = _.unsealBrainContent(fs.readFileSync(filePath, 'utf8'), this._encryptKey, {
                    requireSealed: this._encrypt,
                    path: filePath
                });
                if (content.toLowerCase().includes(queryLower)) {
                    results.push({
                        category,
                        file,
                        content: content.substring(0, 500)
                    });
                }
            }
        }

        return results;
    }
}


module.exports = { BrainStorage: BrainStorage, SYSTEM_BRAIN_DIRS, isSystemBrainDir };
