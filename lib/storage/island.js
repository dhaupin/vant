// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { fs, path, errors, STORAGE_VERSION, MODELS_PATH, readJson, writeJson } = require('./shared');

// ==================== ISLAND STORAGE ====================
class IslandStorage {
    constructor(options = {}) {
        this.basePath = options.basePath || MODELS_PATH();
        this.version = STORAGE_VERSION;
    }

    getManifest() {
        const manifestPath = path.join(this.basePath, 'islands.json');
        const data = readJson(manifestPath) || { version: '1.0', islands: {}, loaded: [] };
        // Ensure required fields exist
        if (!data.islands) data.islands = {};
        if (!data.loaded) data.loaded = [];
        if (!data.hydrated) data.hydrated = [];
        return data;
    }

    saveManifest(manifest) {
        const manifestPath = path.join(this.basePath, 'islands.json');
        writeJson(manifestPath, manifest);
        return true;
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

    get(name) {
        const islandPath = this._islandPath(name);
        return islandPath ? readJson(islandPath) : null;
    }

    set(name, data) {
        const islandPath = this._islandPath(name);
        if (!islandPath) {
            throw new errors.VantError('Security: island name escapes the island store', { code: errors.CODES.SECURITY_PATH_TRAVERSAL, retryable: false });
        }
        writeJson(islandPath, data);
        return true;
    }

    has(name) {
        const islandPath = this._islandPath(name);
        return islandPath ? fs.existsSync(islandPath) : false;
    }
}


module.exports = { IslandStorage: IslandStorage };
