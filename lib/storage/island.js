// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { fs, path, errors, STORAGE_VERSION, MODELS_PATH, atomicWrite, _checkReadSafe } = require('./shared');

// ==================== ISLAND STORAGE ====================
//
// ONE FACT, ONE ANSWER (2026-12-04 island-store lane). `readJson()` answers
// `null` for a file that is absent AND for one it could not read AND for one
// whose body does not parse, and this store was built entirely out of `readJson`:
//
//   - `get()` answered `null` for an unreadable island (a directory at the
//     island path, EISDIR) and for a corrupt one, so `lib/islands.js status()`
//     reported a storage island as `populated:false` — a fact that could not be
//     read reported as absence. That is the class this campaign keeps finding.
//   - `get()` also followed a SYMLINK at the island path. The name was contained
//     (`_islandPath`) but the FILE was not: a link planted at
//     `<brain>/notes.json` made `get('notes')` answer a JSON file from outside
//     the brain, while every other storage tier refuses a symlinked read
//     (FileStorage.readJson refuses SECURITY_SYMLINK_ATTACK).
//   - `get()` ran no capability gate at all. FileStorage.readJson runs
//     `_checkReadSafe()`; this sibling answered reads under an explicitly
//     denying sandbox.
//   - there was no `list()`. `lib/transform.js gatherIslandState()` does
//     `islandStorage.list ? islandStorage.list() : []`, so every backup captured
//     ZERO storage islands with no error — a whole class of brain data silently
//     outside every backup.
//   - `getManifest()` answered the DEFAULTS for an islands.json that did not
//     parse, and `saveManifest()` then wrote those defaults over it: corrupt was
//     reported as empty, then destroyed.
//   - `set(name, undefined)` reached `writeFileSync(path, undefined)` and threw a
//     raw TypeError out of a public API (the same for a circular payload from
//     JSON.stringify): a payload with no JSON form now refuses typed.
//
// Every state below is named, and every refusal is typed. The compat shapes
// (`get() -> data|null`, `has() -> boolean`, `getManifest() -> object`,
// `list() -> string[]`) are unchanged so the existing call sites keep working;
// the named answers ride alongside them (`getResult`, `stateOf`, `listResult`,
// `getManifestResult`).

const DEFAULT_MANIFEST = () => ({ version: '1.0', islands: {}, loaded: [], hydrated: [] });

class IslandStorage {
    constructor(options = {}) {
        this.basePath = options.basePath || MODELS_PATH();
        this.version = STORAGE_VERSION;
    }

    _manifestPath() {
        return path.join(this.basePath, 'islands.json');
    }

    // Island names are joined into a file path, and some arrive as DATA
    // (transform.restore replays a backup's islandState keys through set()):
    // a '../../x' name read or wrote <anything>.json outside the store.
    // Contained path, or null when the name escapes basePath.
    _islandPath(name) {
        const base = path.resolve(this.basePath);
        const full = path.resolve(base, String(name) + '.json');
        const rel = path.relative(base, full);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
        return full;
    }

    /**
     * Why a read is denied, or null when it is allowed. `stateOf()` is total (a
     * status surface must not crash), so the capability verdict is an answer
     * here rather than a throw; `get()` still throws, fail-closed.
     */
    _readDenial() {
        try {
            _checkReadSafe();
            return null;
        } catch (e) {
            return e && (e.code || e.message) || 'read-denied';
        }
    }

    /**
     * The named state of one island file. Never throws.
     *
     * @returns {{name: string, state: 'present'|'absent'|'unreadable'|'corrupt'|'refused'|'denied',
     *            present: boolean, readable: boolean, reason?: string, data?: any}}
     */
    stateOf(name) {
        const denied = this._readDenial();
        if (denied) return { name, state: 'denied', present: true, readable: false, reason: denied };

        const islandPath = this._islandPath(name);
        if (!islandPath) {
            return { name, state: 'refused', present: false, readable: false, reason: 'name-escapes-the-island-store' };
        }

        let st = null;
        try {
            st = fs.lstatSync(islandPath);
        } catch (e) {
            if (e.code === 'ENOENT') return { name, state: 'absent', present: false, readable: false };
            return { name, state: 'unreadable', present: true, readable: false, reason: e.code || e.message };
        }
        if (st.isSymbolicLink()) {
            return { name, state: 'refused', present: true, readable: false, reason: 'island-file-is-a-symbolic-link' };
        }
        if (st.isDirectory()) {
            return { name, state: 'unreadable', present: true, readable: false, reason: 'island-path-is-a-directory' };
        }
        if (!st.isFile()) {
            return { name, state: 'unreadable', present: true, readable: false, reason: 'island-path-is-not-a-regular-file' };
        }

        let raw = null;
        try {
            raw = fs.readFileSync(islandPath, 'utf8');
        } catch (e) {
            return { name, state: 'unreadable', present: true, readable: false, reason: e.code || e.message };
        }
        try {
            return { name, state: 'present', present: true, readable: true, data: JSON.parse(raw) };
        } catch (e) {
            return { name, state: 'corrupt', present: true, readable: false, reason: 'island-body-is-not-json' };
        }
    }

    /**
     * The named state plus the island's data when it is present.
     *
     * Throws on a read the store MAY NOT MAKE: a capability denial, or a
     * symlinked island file (the escape this lane closed). A NAME that escapes
     * the store is not that - nothing was read and nothing can be addressed - so
     * it answers `refused` and `get()` answers null, which is the contract
     * tests/storage.test.js already pins for `get('../../x')`. `set()` on such a
     * name throws SECURITY_PATH_TRAVERSAL, because a write is the dangerous half.
     */
    getResult(name) {
        const resolved = this.stateOf(name);
        if (resolved.state === 'denied') {
            throw new errors.VantError('Read permission required', { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
        }
        if (resolved.state === 'refused' && resolved.reason === 'island-file-is-a-symbolic-link') {
            throw new errors.VantError('Security: island file refused by the island store (' + resolved.reason + ')',
                { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
        }
        return resolved;
    }

    get(name) {
        // (compat) data or null. A refusal throws; absent/unreadable/corrupt
        // answer null here and are NAMED by getResult()/stateOf().
        const resolved = this.getResult(name);
        return resolved.state === 'present' ? resolved.data : null;
    }

    set(name, data) {
        const islandPath = this._islandPath(name);
        if (!islandPath) {
            throw new errors.VantError('Security: island name escapes the island store', { code: errors.CODES.SECURITY_PATH_TRAVERSAL, retryable: false });
        }
        // A payload with no JSON form (undefined, a function, a circular graph)
        // cannot be read back. It used to reach writeFileSync as `undefined` and
        // throw a raw TypeError out of this public API.
        let serialized = null;
        try {
            serialized = JSON.stringify(data, null, 2);
        } catch (e) {
            throw new errors.VantError('Refusing to store an island payload that cannot be JSON-serialized: ' + e.message,
                { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        if (serialized === undefined) {
            throw new errors.VantError('Refusing to store an island payload with no JSON form (' + typeof data + ')',
                { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        atomicWrite(islandPath, serialized);
        return true;
    }

    /** (compat) true only for a PRESENT, READABLE island. Named by stateOf(). */
    has(name) {
        return this.stateOf(name).state === 'present';
    }

    /**
     * The named listing a backup needs: which islands are present and which were
     * declared but could not be read (a backup that captured nothing and said
     * nothing is the bug this exists for).
     */
    listResult() {
        const manifest = this.getManifestResult();
        const names = new Set([
            ...(Array.isArray(manifest.manifest.loaded) ? manifest.manifest.loaded : []),
            ...Object.keys(manifest.manifest.islands || {})
        ]);
        const present = [];
        const unreadable = [];
        for (const name of [...names].sort()) {
            const s = this.stateOf(name);
            if (s.state === 'present') present.push(name);
            else if (s.state !== 'absent') unreadable.push({ name, state: s.state, reason: s.reason });
        }
        return { state: manifest.state, reason: manifest.reason, names: present, unreadable };
    }

    /**
     * (compat) island names a backup should capture, sorted.
     * Throws when the manifest could not be read, because an empty array there
     * is the "backup captured zero islands" answer this module used to give.
     */
    list() {
        const result = this.listResult();
        if (result.state !== 'loaded' && result.state !== 'absent') {
            throw new errors.VantError('Island store listing refused: the island manifest is ' + result.state +
                (result.reason ? ' (' + result.reason + ')' : ''),
                { code: 'E_ISLAND_STORAGE_MANIFEST_UNREADABLE', retryable: false });
        }
        return result.names;
    }

    /**
     * The manifest and how it was found. `absent` is a fresh store (defaults);
     * `corrupt`/`unreadable`/`refused` are failures that must not be reported as
     * an empty manifest.
     */
    getManifestResult() {
        const manifestPath = this._manifestPath();
        let st = null;
        try {
            st = fs.lstatSync(manifestPath);
        } catch (e) {
            if (e.code === 'ENOENT') return { state: 'absent', manifest: DEFAULT_MANIFEST(), reason: 'no islands.json' };
            return { state: 'unreadable', manifest: DEFAULT_MANIFEST(), reason: e.code || e.message };
        }
        if (st.isSymbolicLink()) {
            return { state: 'refused', manifest: DEFAULT_MANIFEST(), reason: 'islands.json is a symbolic link' };
        }
        if (!st.isFile()) {
            return { state: 'unreadable', manifest: DEFAULT_MANIFEST(), reason: 'islands.json is not a regular file' };
        }
        let raw = null;
        try {
            raw = fs.readFileSync(manifestPath, 'utf8');
        } catch (e) {
            return { state: 'unreadable', manifest: DEFAULT_MANIFEST(), reason: e.code || e.message };
        }
        let data = null;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            return { state: 'corrupt', manifest: DEFAULT_MANIFEST(), reason: 'islands.json is not JSON' };
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return { state: 'corrupt', manifest: DEFAULT_MANIFEST(), reason: 'islands.json is not an object' };
        }
        if (data.islands !== undefined && (typeof data.islands !== 'object' || data.islands === null || Array.isArray(data.islands))) {
            return { state: 'corrupt', manifest: DEFAULT_MANIFEST(), reason: 'islands.json has a non-object islands field' };
        }
        const manifest = {
            ...data,
            version: data.version || '1.0',
            islands: data.islands || {},
            loaded: Array.isArray(data.loaded) ? data.loaded : [],
            hydrated: Array.isArray(data.hydrated) ? data.hydrated : []
        };
        return { state: 'loaded', manifest };
    }

    /**
     * (compat) the manifest object, same shape as before. The state and reason
     * ride along NON-enumerably so a caller that writes this object back cannot
     * persist internal fields.
     */
    getManifest() {
        const result = this.getManifestResult();
        Object.defineProperty(result.manifest, '_state', { value: result.state, enumerable: false, configurable: true });
        Object.defineProperty(result.manifest, '_reason', { value: result.reason || null, enumerable: false, configurable: true });
        return result.manifest;
    }

    /**
     * Write the manifest. Refuses to replace one it could not read unless the
     * caller passes {force:true}: the old code answered defaults for a corrupt
     * islands.json and then wrote them over it, destroying the only copy.
     */
    saveManifest(manifest, opts = {}) {
        const current = this.getManifestResult();
        if (!opts.force && (current.state === 'unreadable' || current.state === 'corrupt' || current.state === 'refused')) {
            throw new errors.VantError('Refusing to overwrite an islands manifest that could not be read (' +
                current.state + (current.reason ? ': ' + current.reason : '') + '); pass {force:true} to replace it',
                { code: 'E_ISLAND_STORAGE_MANIFEST_UNREADABLE', retryable: false });
        }
        atomicWrite(this._manifestPath(), JSON.stringify(manifest, null, 2));
        return true;
    }
}


module.exports = { IslandStorage: IslandStorage };
