'use strict';
/**
 * Git Vector Adapter - brain/docs -> the git mode of Vant's vector lane.
 *
 * The connector (`lib/connectors/git-vector.js`) owns the bytes. This adapter
 * owns the chunking: it turns brain and doc files into `{ id, text, metadata }`
 * rows and appends them to the committed store's delta journal in ONE write, so
 * a corpus refresh is a small git diff, not a rewritten binary.
 *
 *   const { gitVector } = require('./adapters/git-vector');
 *   const adapter = gitVector({ path: 'models/public/vant/index.mycs3', write: true,
 *                               embed: (text) => hashEmbedder.generate(text) });
 *   await adapter.index([{ file: 'models/public/vant/identity.md', text }]);
 *   const hits = await adapter.search('who am i', { topK: 5 });
 *
 * Chunk keys are stable (`<file>#<nnn>`) so a re-index of an unchanged file
 * re-appends the same ids and a changed file supersedes them. A superseded id
 * is NOT deleted here: pass `{ prune: true }` to tombstone ids of the same file
 * that the new chunking no longer produces.
 */

const { GitVectorConnector } = require('../connectors/git-vector');

const CHUNK_CHARS = 900;

/** Split one markdown file into heading-aligned chunks. Keys are stable. */
function chunkMarkdown(file, text, options = {}) {
    const limit = options.chunkChars || CHUNK_CHARS;
    const lines = String(text || '').split('\n');
    const chunks = [];
    let heading = String(file || '').split('/').pop().replace(/\.md$/, '');
    let buffer = [];
    let size = 0;
    let index = 0;

    const flush = () => {
        if (!buffer.length) return;
        const body = buffer.join('\n').trim();
        if (!body) {
            buffer = [];
            size = 0;
            return;
        }
        chunks.push({
            id: `${file}#${String(index).padStart(3, '0')}`,
            text: body,
            metadata: { title: heading, path: file, index }
        });
        index += 1;
        buffer = [];
        size = 0;
    };

    for (const line of lines) {
        if (/^#{1,4}\s/.test(line)) {
            flush();
            heading = line.replace(/^#+\s*/, '').trim() || heading;
        }
        buffer.push(line);
        size += line.length + 1;
        if (size >= limit) flush();
    }
    flush();
    return chunks;
}

class GitVectorAdapter {
    /**
     * @param {object} config
     *   connector - an existing GitVectorConnector (wins over the rest)
     *   path      - committed MYCS3 snapshot
     *   write     - default FALSE: indexing is opt-in, like the connector
     *   embed / embedder - passed through to the connector
     */
    constructor(config = {}) {
        this.connector =
            config.connector ||
            new GitVectorConnector({
                path: config.path,
                write: config.write === true,
                embed: config.embed,
                embedder: config.embedder
            });
        this.chunkChars = config.chunkChars || CHUNK_CHARS;
    }

    get path() {
        return this.connector.path;
    }

    /** Index `[{ file, text }]`. One delta append for the whole corpus. */
    async index(sources, options = {}) {
        if (!Array.isArray(sources)) {
            throw new TypeError('git-vector adapter: index(sources) needs an array of { file, text }');
        }
        const documents = [];
        for (const source of sources) {
            if (!source || typeof source.file !== 'string') {
                throw new TypeError('git-vector adapter: every source needs a string file');
            }
            documents.push(...chunkMarkdown(source.file, source.text, { chunkChars: this.chunkChars }));
        }
        if (documents.length === 0) return { indexed: 0, count: 0 };
        const written = await this.connector.addBulk(documents);
        const removed = options.prune ? await this.prune(sources, documents) : 0;
        return {
            indexed: written.length,
            pruned: removed,
            count: this.connector.snapshot ? this.connector.snapshot.count : null
        };
    }

    /** Tombstone ids of these files that the current chunking no longer emits. */
    async prune(sources, documents) {
        const current = new Set(documents.map((document) => document.id));
        const files = new Set(sources.map((source) => source.file));
        const stale = (this.connector.snapshot ? this.connector.snapshot.keys : []).filter((id) => {
            const file = String(id).split('#')[0];
            return files.has(file) && !current.has(id);
        });
        if (stale.length === 0) return 0;
        const result = await this.connector.deleteBulk(stale);
        return result.filter((row) => row.ok).length;
    }

    async search(query, options = {}) {
        return this.connector.searchAsync(query, options);
    }

    status() {
        return this.connector.status();
    }

    async close() {
        return this.connector.close();
    }
}

function gitVector(config = {}) {
    return new GitVectorAdapter(config);
}

module.exports = { GitVectorAdapter, chunkMarkdown, gitVector, create: gitVector };
