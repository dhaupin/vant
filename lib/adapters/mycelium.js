/**
 * [vant-vendor] Vendored from dhaupin/mycelium @ 2584986
 * (integrations/vant/lib/adapters/mycelium.js). See
 * lib/vendor/mycelium/VENDOR.json for the hashes and the re-vendor remedy.
 *
 * Local patches, all marked `[vant-vendor]` below: the VectorStorage refusal is
 * a typed VantError, every write is screened for provenance (vant#624), and
 * `create(config)` injects VectorStorage for lib/vector-modes.js.
 *
 * Mycelium adapter for Vant.
 *
 * `indexBrain()` walks a Vant brain/docs directory, chunks Markdown, and sends
 * the chunks through Vant's VectorStorage into the Mycelium sidecar. The
 * VectorStorage class is injected so this file works both in Vant's
 * `lib/adapters/` (pass `require('../storage/vector').VectorStorage`) and from
 * the integration demo.
 */
/**
 * Mycelium adapter for Vant.
 *
 * `indexBrain()` walks a Vant brain/docs directory, chunks Markdown, and sends
 * the chunks through Vant's VectorStorage into the Mycelium sidecar. The
 * VectorStorage class is injected so this file works both in Vant's
 * `lib/adapters/` (pass `require('../storage/vector').VectorStorage`) and from
 * the integration demo.
 */

const fs = require('fs/promises');
const path = require('path');
const errors = require('../error');
const searchTrust = require('../search-trust');
const { MyceliumConnector } = require('../connectors/mycelium');

const TEXT_EXTENSIONS = new Set(['.md', '.mdx', '.txt']);

function chunkText(text, maxChars = 900) {
    const blocks = String(text)
        .replace(/\r\n/g, '\n')
        .split(/\n\s*\n/)
        .map((block) => block.trim())
        .filter(Boolean);
    const chunks = [];
    let current = '';
    for (const block of blocks) {
        if (current && current.length + block.length + 2 > maxChars) {
            chunks.push(current);
            current = block;
        } else {
            current = current ? `${current}\n\n${block}` : block;
        }
        while (current.length > maxChars * 1.5) {
            chunks.push(current.slice(0, maxChars));
            current = current.slice(maxChars);
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

async function _walk(directory, files, limit) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        if (files.length >= limit) return;
        if (entry.name.startsWith('.')) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (['node_modules', '_site', 'dist', 'build'].includes(entry.name)) {
                continue;
            }
            await _walk(full, files, limit);
        } else if (TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            files.push(full);
        }
    }
}

async function collectDocuments(root, options = {}) {
    const maxFiles = options.maxFiles || 200;
    const chunkChars = options.chunkChars || 900;
    const resolved = path.resolve(root);
    const stat = await fs.stat(resolved);
    const files = [];
    if (stat.isFile()) {
        files.push(resolved);
    } else {
        await _walk(resolved, files, maxFiles);
    }
    const documents = [];
    for (const file of files.slice(0, maxFiles)) {
        const text = await fs.readFile(file, 'utf8');
        const relative = path.relative(resolved, file).split(path.sep).join('/');
        const heading = text.match(/^#\s+(.+)$/m);
        const title = heading ? heading[1].trim() : path.basename(file);
        const chunks = chunkText(text, chunkChars);
        chunks.forEach((chunk, index) => {
            if (chunk.length < 40) return;
            documents.push({
                id: `${relative}#${index}`,
                text: chunk,
                metadata: { path: relative, title, chunk: index }
            });
        });
    }
    return { root: resolved, files: files.length, documents };
}

class MyceliumAdapter {
    constructor(config = {}) {
        if (!config.VectorStorage) {
            throw new errors.VantError(
                'MyceliumAdapter needs VectorStorage (pass require("../storage/vector").VectorStorage)',
                { code: errors.CODES.CONFIG_INVALID }
            );
        }
        this.connector =
            config.connector ||
            new MyceliumConnector({
                url: config.url,
                token: config.token,
                embed: config.embed,
                dim: config.dim,
                collection: config.collection,
                timeoutMs: config.timeoutMs
            });
        this.storage = new config.VectorStorage({ connector: this.connector });
    }

    async connect() {
        return this.connector.connect();
    }

    /**
     * (vant#624) This adapter used to reach addBulk directly, so it bypassed
     * `search.indexDocument()` and the trust verdict with it: a poisoned
     * web-sourced document went into the index with no provenance grade.
     * Screen every row here, whatever the write path, and drop a tainted one
     * instead of storing it. Unknown provenance still indexes (it is quoted
     * evidence at read time, never authority).
     */
    _screen(documents = []) {
        const kept = [];
        const quarantined = [];
        for (const doc of documents) {
            let verdict;
            try {
                verdict = searchTrust.indexVerdict(doc);
            } catch (e) {
                verdict = { indexed: false, source: 'unknown', reason: e.message };
            }
            if (verdict && verdict.indexed) kept.push(doc);
            else quarantined.push({
                id: doc && doc.id,
                source: verdict && verdict.source,
                reason: verdict && verdict.reason
            });
        }
        return { documents: kept, quarantined };
    }

    async _write(documents) {
        if (this.connector && typeof this.connector.addBulk === 'function') {
            return this.connector.addBulk(documents);
        }
        return this.storage.addBulk(documents);
    }

    async indexDocuments(documents) {
        return this._write(this._screen(documents).documents);
    }

    async indexBrain(root, options = {}) {
        const collected = await collectDocuments(root, options);
        const screened = this._screen(collected.documents);
        const result = options.viaStorage
            ? await this.storage.addBulk(screened.documents)
            : await this._write(screened.documents);
        return {
            ...collected,
            quarantined: screened.quarantined,
            result,
            via_storage: Boolean(options.viaStorage)
        };
    }

    async search(query, options = {}) {
        return this.storage.searchAsync(query, options);
    }

    async delete(id) {
        return this.connector.deleteAsync(id);
    }

    async close() {
        return this.connector.close();
    }
}

/**
 * [vant-vendor] patch 1 - the resolver contract.
 *
 * lib/vector-modes.js calls `create(config)` for every lane. Upstream needs
 * VectorStorage injected because it lives outside a Vant tree; here the class
 * is one require away, so a caller never has to thread it through config.
 */
function create(config = {}) {
    const VectorStorage =
        config.VectorStorage || require('../storage/vector').VectorStorage;
    return new MyceliumAdapter({ ...config, VectorStorage });
}

module.exports = {
    MyceliumAdapter,
    chunkText,
    collectDocuments,
    mycelium: create,
    create
};
