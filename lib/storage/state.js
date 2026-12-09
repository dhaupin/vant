// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { fs, MODELS_PATH, PUBLIC_PATH, STORAGE_VERSION, writeJson, errors } = require('./shared');

const EMPTY_STATE = () => ({ static: {}, current: {}, temp: {} });
const CORRUPT_CODE = 'E_STATE_CORRUPT';

// ==================== STATE STORAGE ====================
// State with layered read (private overrides public)
class StateStorage {
    constructor(options = {}) {
        this.privatePath = options.privatePath || MODELS_PATH() + '/.state.json';
        this.publicPath = options.publicPath || PUBLIC_PATH() + '/.state.json';
        this.version = STORAGE_VERSION;
        // (round 58) A state file that cannot be read is NOT a fresh install.
        // `readJson` swallowed parse/permission errors into null, so a torn
        // .state.json read as empty and the next set() overwrote it whole -
        // measured: a torn file lost its static block and never kept evidence.
        // The bytes are preserved as `.corrupt-<ts>` and writes refuse until an
        // operator resolves it; an absent file still means defaults.
        this._corrupt = null;
        this._state = this._load();
    }

    /** Read one layer without ever turning corruption into absence. */
    _readSource(filePath) {
        if (!fs.existsSync(filePath)) return { present: false };
        let raw;
        try {
            raw = fs.readFileSync(filePath, 'utf8');
        } catch (e) {
            // A denial is a denial: do not fall back to defaults over it.
            return { present: true, corrupt: { path: filePath, error: e.code || e.message, bytes: null } };
        }
        try {
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                return { present: true, corrupt: { path: filePath, error: 'not a state object', bytes: raw.length } };
            }
            return { present: true, data };
        } catch (e) {
            return { present: true, corrupt: { path: filePath, error: e.message, bytes: raw.length } };
        }
    }

    /** Keep one evidence copy of a torn file and name the refusal. */
    _markCorrupt(info) {
        // One evidence copy per torn path per process: getStatus() re-reads on
        // every call and must not spray .corrupt-* files on each read.
        if (this._corrupt && this._corrupt.path === info.path) return this._corrupt;
        let evidence = null;
        let evidenceError = null;
        try {
            evidence = info.path + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
            fs.copyFileSync(info.path, evidence);
        } catch (e) {
            evidence = null;
            evidenceError = e.code || e.message;
        }
        this._corrupt = {
            path: info.path,
            reason: info.error,
            bytes: info.bytes,
            evidence,
            evidenceError,
            code: CORRUPT_CODE
        };
        return this._corrupt;
    }

    /** The honesty door: is this store readable, absent, or torn? */
    getStatus() {
        // Re-check the disk so a file torn AFTER construction is not served
        // from the snapshot taken at construction time.
        for (const p of [this.privatePath, this.publicPath]) {
            const src = this._readSource(p);
            if (src.corrupt) { this._markCorrupt(src.corrupt); break; }
            if (src.present) { this._corrupt = null; break; }
        }
        if (this._corrupt) {
            return {
                state: 'corrupt', corrupt: true, readable: false,
                path: this._corrupt.path, reason: this._corrupt.reason,
                bytes: this._corrupt.bytes, evidence: this._corrupt.evidence,
                evidenceError: this._corrupt.evidenceError, code: CORRUPT_CODE
            };
        }
        const present = fs.existsSync(this.privatePath) || fs.existsSync(this.publicPath);
        return { state: present ? 'ok' : 'absent', corrupt: false, readable: true };
    }

    status() { return this.getStatus(); }
    isCorrupt() { return this.getStatus().corrupt === true; }

    _assertWritable() {
        const v = this.getStatus();
        if (v.corrupt) {
            throw new errors.VantError(
                'state file is corrupt (' + v.reason + '); bytes kept as ' + (v.evidence || 'evidence copy failed: ' + v.evidenceError),
                { code: CORRUPT_CODE, retryable: false }
            );
        }
        return v;
    }

    // Layered read: private first, then public fallback
    _load() {
        const priv = this._readSource(this.privatePath);
        if (priv.corrupt) { this._markCorrupt(priv.corrupt); return null; }
        if (priv.present) return priv.data;
        const pub = this._readSource(this.publicPath);
        if (pub.corrupt) { this._markCorrupt(pub.corrupt); return null; }
        if (pub.present) return pub.data;
        // Initialize the models dir for a genuinely fresh install
        if (!fs.existsSync(MODELS_PATH())) {
            fs.mkdirSync(MODELS_PATH(), { recursive: true });
        }
        return EMPTY_STATE();
    }

    // Always write to private (agent's brain)
    _save() {
        this._assertWritable();
        writeJson(this.privatePath, this._state);
    }

    // Re-read the on-disk state before a mutation: get*() already read from
    // disk, but set*() mutated the snapshot taken at construction and wrote
    // it back whole, silently dropping every key another instance (or
    // process) had saved since. In-process temp (setTemp never saves) is
    // carried over.
    _refresh() {
        const temp = this._state && this._state.temp;
        const next = this._load();
        if (!next) { this._state = null; return null; }
        this._state = next;
        if (temp && Object.keys(temp).length) this._state.temp = { ...(this._state.temp || {}), ...temp };
        return this._state;
    }

    get(key) {
        const s = this._load();
        if (!s) return undefined; // torn: getStatus() names it, never "empty"
        return key ? s.current?.[key] : s.current;
    }

    set(key, value) {
        this._assertWritable();
        this._refresh();
        if (!this._state.current) this._state.current = {};
        this._state.current[key] = value;
        this._save();
        return true;
    }

    // (round 70) get()/getTemp() answer undefined for a torn file (getStatus()
    // names it, per the round-58 contract); getCurrent()/getStatic() had no
    // null guard, so the same torn file threw `Cannot read properties of null`
    // with NO code - the two readers disagreed about the same file. Both now
    // answer the documented undefined; the verdict surface stays getStatus().
    getCurrent(key) {
        const s = this._load();
        if (!s) return undefined;
        return key ? s.current?.[key] : s.current;
    }

    // Helper: Remove dangerous keys from object using vaf
    // (The Wave D split left a bare `_vaf` here that this module never
    // defines: every object-form setCurrent/setStatic threw ReferenceError.)
    _sanitizeObject(obj) {
        return require('../vaf').sanitizeObject(obj);
    }

    setCurrent(key, value) {
        this._assertWritable();
        this._refresh();
        if (!this._state.current) this._state.current = {};
        // Handle setCurrent({ task: 'test' }) object form
        if (typeof key === 'object' && key !== null) {
            // SECURITY: Sanitize to prevent prototype pollution
            const safe = this._sanitizeObject(key);
            Object.assign(this._state.current, safe);
        } else {
            this._state.current[key] = value;
        }
        this._save();
        return true;
    }

    getStatic(key) {
        const s = this._load();
        if (!s) return undefined;
        return key ? s.static?.[key] : s.static;
    }

    setStatic(key, value) {
        this._assertWritable();
        this._refresh();
        if (!this._state.static) this._state.static = {};
        // Handle setStatic({ t: 'v' }) object form
        if (typeof key === 'object' && key !== null) {
            // SECURITY: Sanitize to prevent prototype pollution
            const safe = this._sanitizeObject(key);
            Object.assign(this._state.static, safe);
        } else {
            this._state.static[key] = value;
        }
        this._save();
        return true;
    }

    getTemp(key) {
        const s = this._load();
        if (!s) return undefined;
        return key ? s.temp?.[key] : s.temp;
    }

    setTemp(key, value) {
        // (round 70) A torn file left _state null, so this threw a raw
        // TypeError. Temp is in-process only, but it cannot be attached to a
        // store the module refused to read: refuse by name (E_STATE_CORRUPT),
        // and re-read once in case an operator repaired the file.
        if (!this._state) {
            this._assertWritable();
            this._refresh();
            if (!this._state) {
                throw new errors.VantError('state file unavailable; temp cannot be set', { code: CORRUPT_CODE, retryable: false });
            }
        }
        if (!this._state.temp) this._state.temp = {};
        this._state.temp[key] = value;
        return true;
    }

    clearTemp() {
        this._assertWritable();
        this._refresh();
        this._state.temp = {};
        this._save();
        return true;
    }

    getSummary() {
        const s = this._load();
        if (!s) return 'corrupt: ' + (this._corrupt ? this._corrupt.reason : 'unreadable');
        return `static=${JSON.stringify(s.static)},current=${JSON.stringify(s.current)}`;
    }
}


module.exports = { StateStorage: StateStorage };
