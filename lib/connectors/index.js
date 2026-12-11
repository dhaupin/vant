/**
 * Vant Connectors & Adapters Index
 *
 * Unified export for all cross-agent connectors
 *
 * Connectors (read/write brain format):
 *   - hermes.js: hermes-agent
 *   - crewai.js: crewAI multi-agent
 *   - pinecone.js: Pinecone vector DB
 *   - qdrant.js: NOT SHIPPED YET - the qdrant() factory requires './qdrant'
 *     and throws until that connector module lands (docs pass 306 probe)
 *   - weaviate.js: NOT SHIPPED YET - weaviate() factory, same gap
 *
 * Entropy sources (outbound data):
 *   - entropy.js: cosmic/solar weather samples (walled via lib/network)
 *
 * Adapters (format conversion):
 *   - langchain.js: LangChain agents
 *
 * Usage:
 *   const connectors = require('./connectors');
 *   const hermes = connectors.hermes(config);
 *   const crewai = connectors.crewai(config);
 *   const langchain = connectors.langchain(config);
 */

const errors = require('../error');

// Lazy-load connectors
function hermes(config = {}) {
    const { HermesConnector } = require('./hermes');
    return new HermesConnector(config);
}

function crewai(config = {}) {
    const { CrewAIConnector } = require('./crewai');
    return new CrewAIConnector(config);
}

function langchain(config = {}) {
    const { LangChainAdapter } = require('../adapters/langchain');
    return new LangChainAdapter(config);
}

// memstruct record format (dhaupin/memstruct, format id `memstruct@1`) — the
// store binding vant holds (vant#354). Pure data conversion (no service), so
// it sits with the adapters; export/import bridge a vant brain and a
// memstruct store. The record grammar is host-owned by memstruct; this is the
// vant side of the interchange.
function memstruct(config = {}) {
    const { MemstructAdapter } = require('../adapters/memstruct');
    return new MemstructAdapter(config);
}

// Git lane connector (lazy-load; the module may not be installed yet). A
// git-tracked MYCS3 snapshot plus an append-only MYCD3 delta is the PEER of
// the vector-service mode, not a fallback: lib/vector-modes.js resolves both
// the same way and names the missing file when this one is absent.
function gitVector(config = {}) {
    const mod = require('./git-vector');
    if (mod && typeof mod.create === 'function') return mod.create(config);
    const Ctor = (mod && mod.GitVectorConnector) || mod;
    if (typeof Ctor !== 'function') {
        // Typed (backbone-wiring gate): a refused factory carries a code.
        throw new errors.VantError(
            'lib/connectors/git-vector.js exports no create() or constructor',
            { code: errors.CODES.NOT_IMPLEMENTED }
        );
    }
    return new Ctor(config);
}

// Vector DB connectors (lazy-load)
function pinecone(config = {}) {
    const { PineconeConnector } = require('./pinecone');
    return new PineconeConnector(config);
}

// Object-storage connector (S3 API: AWS S3 / Cloudflare R2 / MinIO /
// Backblaze B2). Cloudflare R2 uses provider: 'r2' directly — no separate
// CF connector needed (the former connectors/cloudflare.js R2 facade was
// removed; see git history). Used by storage.js RemoteStorage
// (getStorage('remote')) as its wire client.
function s3(config = {}) {
    const s3mod = require('./s3');
    return s3mod.createClient(config);
}

function qdrant(config = {}) {
    const { QdrantConnector } = require('./qdrant');
    return new QdrantConnector(config);
}

function weaviate(config = {}) {
    const { WeaviateConnector } = require('./weaviate');
    return new WeaviateConnector(config);
}

module.exports = {
    // Agent connectors
    hermes,
    crewai,

    // Agent adapters
    langchain,
    memstruct,

    // Git lane (peer of the vector service)
    gitVector,

    // Vector DB connectors
    pinecone,
    qdrant,
    weaviate,

    // Object storage (S3 API)
    s3,

    // Entropy sources (lazy: requiring it pulls lib/network)
    get entropy() { return require('./entropy').entropy; }
};
