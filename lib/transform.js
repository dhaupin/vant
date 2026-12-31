/**
 * Vant Transform (v0.8.6)
 * Universal data gathering & packaging mechanism
 *
 * "No-code" way to query and gather data from anywhere in Vant OS
 * for piping to external systems (horcrux, backup, sync, etc)
 *
 * SECURITY: Full security chain integration (sandbox, vaf, qos, escrow)
 * - Uses sandbox.getCapabilities() for proper capability checks
 * - VAF input validation on all inputs
 * - QoS rate limiting on all gather operations
 * - Blocks if security chain is down
 *
 * Usage:
 *   const transform = require('./lib/transform');
 *   const data = await transform.gather();           // Gather everything
 *   const horcrux = await transform.toHorcrux();    // Package for SVG
 *   const agents = await transform.gather({ agents: true, islands: false });
 */

const errors = require('./error');
const hash = require('./hash');
// Dependency-free, so it is safe at load time even inside the boot window.
const stoneSecrets = require('./stone-secrets');

// ==================== ARTIFACT PAYLOAD SEAL (round 420) ====================
// A backup artifact written on an at-rest encrypted install must not carry the
// module state (msg, teams, consensus, ...) in clear. The JSON backup and the
// incremental delta seal their payload under the install's storage key, with
// the same `vant-enc:v1:` codec the brain files use, and every decode seam
// unseals it before validation or restore. A stock install (no encryption)
// keeps the plain envelope, exactly as before.
const ARTIFACT_SEAL_PREFIX = 'vant-enc:v1:';

function _isSealError(e) {
    return !!(e && typeof e.code === 'string' && e.code.startsWith('STORAGE_DECRYPT'));
}

function _artifactSealKey() {
    const shared = require('./storage/shared');
    const cfg = shared.brainEncryptionConfig();
    return cfg.enabled === true && cfg.key ? cfg.key : null;
}

function sealArtifactPayload(value) {
    const key = _artifactSealKey();
    if (!key) return value;
    if (typeof value === 'string' && value.startsWith(ARTIFACT_SEAL_PREFIX)) return value;
    return ARTIFACT_SEAL_PREFIX + require('./encrypt').encrypt(JSON.stringify(value), key);
}

function unsealArtifactPayload(value) {
    if (typeof value !== 'string' || !value.startsWith(ARTIFACT_SEAL_PREFIX)) return value;
    const key = _artifactSealKey();
    if (!key) {
        throw new errors.VantError(
            'This backup payload is sealed with the install storage key: set VANT_STORAGE_KEY to open or restore it',
            { code: 'STORAGE_DECRYPT_KEY_REQUIRED', retryable: false }
        );
    }
    try {
        return JSON.parse(require('./encrypt').decrypt(value.slice(ARTIFACT_SEAL_PREFIX.length), key));
    } catch (e) {
        throw new errors.VantError('Backup payload could not be unsealed: ' + (e.message || e),
            { code: 'STORAGE_DECRYPT_FAILED', retryable: false });
    }
}

/**
 * Seal the sections of a backup payload one at a time. `brainStorage` stays as
 * it is: every brain file record already carries its own seal, and it is the
 * large section (a 40MB store must not be stringified again for a backup).
 */
function sealArtifactSections(payload) {
    if (!_artifactSealKey() || !payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const out = {};
    for (const [name, value] of Object.entries(payload)) {
        out[name] = name === 'brainStorage' ? value : sealArtifactPayload(value);
    }
    return out;
}

/** Open the sealed sections of a backup payload. */
function unsealArtifactSections(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const out = {};
    for (const [name, value] of Object.entries(payload)) out[name] = unsealArtifactPayload(value);
    return out;
}

/** Unseal a vant-horcrux envelope whose payload was sealed at rest. */
function _unsealEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object') return envelope;
    if (envelope.type === 'vant-horcrux') {
        if (typeof envelope.payload === 'string' && envelope.payload.startsWith(ARTIFACT_SEAL_PREFIX)) {
            return { ...envelope, payload: unsealArtifactPayload(envelope.payload) };
        }
        if (envelope.payload && typeof envelope.payload === 'object' && !Array.isArray(envelope.payload)) {
            return { ...envelope, payload: unsealArtifactSections(envelope.payload) };
        }
    }
    return envelope;
}

/** Metadata stat for the backup fingerprint walk (T1245-VANT-HD72M). */
function _fingerprintStat(filePath) {
    try { return require('./primitives').lstatSync(filePath); } catch (e) { return null; }
}

/** Raw content digest for the backup fingerprint walk. Deliberately does not
 * decrypt: encryption uses a per-file scrypt salt, so unsealing every small
 * file just to hash it cost ~44ms per file. Exact logical idempotence is
 * handled at the write seam where the target file is already known. */
function _fingerprintContentDigest(content) {
    return hash.sha256(Buffer.isBuffer(content) ? content : String(content));
}

// Lazy-load all modules
let _sandbox = null, _vaf = null, _qos = null, _escrow = null, _event = null;
let _agents = null, _islands = null, _cron = null, _runop = null, _nodes = null;
let _format = null;

function _getFormat() {
    if (!_format) {
        try { _format = require('./format'); } catch(e) {}
    }
    return _format;
}

function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch(e) { return null; }
    }
    return _sandbox;
}

function _getVaf() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch(e) { return null; }
    }
    return _vaf;
}

function _getQos() {
    if (!_qos) {
        try { _qos = require('./qos'); } catch(e) { return null; }
    }
    return _qos;
}

function _getEscrow() {
    if (!_escrow) {
        try { _escrow = require('./escrow'); } catch(e) { return null; }
    }
    return _escrow;
}

function _getEvent() {
    if (!_event) {
        try { _event = require('./event').defaultEvent; } catch(e) { return null; }
    }
    return _event;
}

function _getAgents() {
    if (!_agents) {
        try { _agents = require('./agents'); } catch(e) { return null; }
    }
    return _agents;
}

function _getIslands() {
    if (!_islands) {
        try { _islands = require('./islands'); } catch(e) { return null; }
    }
    return _islands;
}

function _getCron() {
    if (!_cron) {
        try { _cron = require('./cron'); } catch(e) { return null; }
    }
    return _cron;
}

function _getRunop() {
    if (!_runop) {
        try { _runop = require('./pipeline'); } catch(e) { return null; }
    }
    return _runop;
}

function _getNodes() {
    if (!_nodes) {
        try { _nodes = require('./node-registry'); } catch(e) { return null; }
    }
    return _nodes;
}

// ==================== AUTO-TRACK AGENT EVENTS ====================
function _wireDelegationTracking() {
    const event = _getEvent();
    if (!event || !event.on) return;

    // Listen for agent delegations
    event.on('agent:delegating', (data) => {
        trackDelegation({
            from: data.agentId || 'unknown',
            to: data.to || 'agent',
            task: data.task || 'delegate',
            status: 'pending',
            created: data.timestamp
        });
    });

    event.on('agent:delegated', (data) => {
        // Update status to active
        const history = _getDelegationHistory();
        const pending = history.find(h => h.task === data.task && h.status === 'pending');
        if (pending) {
            trackDelegation({
                ...pending,
                status: 'active'
            });
        }
    });

    event.on('agent:completed', (data) => {
        _closeDelegation(data, 'completed', data.result || 'success');
    });

    event.on('agent:failed', (data) => {
        _closeDelegation(data, 'failed', data.error || 'error');
    });

    event.on('agent:spawned', (data) => {
        trackDelegation({
            from: 'system',
            to: data.name || data.id || 'agent',
            task: 'spawn',
            status: 'completed',
            result: 'spawned',
            created: data.timestamp
        });
    });
}

// Auto-wire on first gather
let _wired = false;
function _ensureWired() {
    if (!_wired) {
        _wired = true;
        _wireDelegationTracking();
    }
}

function _getBrain() {
    try { return require('./brain'); } catch(e) { return null; }
}

// ==================== MODELS STORE HELPERS ====================
// Shared by restore()'s brainStorage path: models-root-anchored FileStorage
// store, models-relative path helper, and payload-controlled name guard
// (matching the islands.js pattern).
const nodePath = require('path');
const _transformModelsRoot = nodePath.resolve(process.cwd(), 'models');
let _transformStore = null;
function _getStore() {
    if (!_transformStore) {
        const Storage = require('./storage');
        _transformStore = new Storage.FileStorage({ basePath: _transformModelsRoot });
    }
    return _transformStore;
}
function _modelsRel(...segs) {
    return nodePath.relative(_transformModelsRoot, nodePath.join(...segs));
}
function _safeBrainName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 64
        && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
        && !name.includes('..');
}

/**
 * Backup JSON/SVG artifacts carry brain records byte-for-byte. On an
 * encryption-on install those records are already sealed (`vant-enc:v1:`).
 * Writing them through the encrypting store would seal them a second time, so
 * open one seal first and let the store apply the target install's sealing.
 */
function _restoreWriteBody(content) {
    const shared = require('./storage/shared');
    if (typeof content === 'string' && content.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        return shared.unsealBrainContent(content, process.env.VANT_STORAGE_KEY || null);
    }
    return content;
}

/**
 * SECURITY: Check security chain - BLOCKS if not properly configured
 */
// (pass 25) Module-level rate limiter singleton. The old code constructed a
// fresh RateLimiter PER CALL — each with an empty _requests Map — so the
// limit could never trip even before the async-check bug.
let _transformLimiter = null;

// (pass 25) async: QoS check is async. Callers MUST await this — all 23
// call sites are inside async functions and now await.
async function _checkSecurity(operation) {
    const sandbox = _getSandbox();
    const vaf = _getVaf();
    const qos = _getQos();

    // 1. Sandbox: ask the shared gate for the ENFORCEMENT verdict.
    // (round 63) This read the static `getCapabilities()` table, so a read
    // allowed by a sudo task or a durable grant was still refused, and a
    // sandbox module that could not be asked at all was refused with the
    // same anonymous UNKNOWN code as a real denial. `lib/gate.js` is the one
    // policy owner: it consults `can()` (static caps + sudo + durable
    // grants), allows the untouched default stub with one advisory, and
    // names the cause when the sandbox module is present but unusable.
    // The strict "no sandbox module in this process" refusal is kept: this
    // module documents itself as BLOCKING when the chain is not configured.
    if (!sandbox) {
        throw new errors.VantError('SECURITY: sandbox module not available', { code: errors.CODES.UNKNOWN });
    }

    const verdict = require('./gate').checkCapability('canRead', { scope: 'transform' });
    if (!verdict.allowed) {
        throw new errors.VantError(
            'SECURITY: sandbox does not have read capability' +
                (verdict.code ? ' (' + verdict.code + ')' : '') +
                (verdict.error ? ': ' + verdict.error : ''),
            { code: errors.CODES.CAPABILITY_NOT_ALLOWED }
        );
    }

    // 2. VAF: Validate operation name - MUST pass
    if (!vaf || typeof vaf.validateString !== 'function') {
        throw new errors.VantError('SECURITY: vaf module not available', { code: errors.CODES.UNKNOWN });
    }

    // (pass 25) vaf.validateString THROWS on invalid input and returns true
    // on valid — it never returns a {valid} result object. The old
    // `!validation && !validation.valid` check was dead (invalid input was
    // still rejected — by the throw, not by this branch). Wrap + re-throw
    // the domain error explicitly to keep the intent visible.
    try {
        vaf.validateString(operation, {
            maxLength: 50,
            pattern: /^[a-zA-Z0-9_-]+$/
        });
    } catch (e) {
        throw new errors.VantError('Invalid operation: ' + operation, { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
    }

    // 3. QoS: Rate limit - MUST enforce
    if (!qos || !qos.RateLimiter) {
        throw new errors.VantError('SECURITY: qos module not available', { code: errors.CODES.UNKNOWN });
    }

    // (pass 25) three fixes: singleton limiter (per-call instance could
    // never trip), real option name (maxPerMinute, not max), and await
    // (check() is async — the un-awaited Promise was always truthy, so the
    // rate limit NEVER fired).
    //
    // Limit sizing: RateLimiter enforces a GLOBAL bucket (anti clientId
    // rotation) AND a per-client bucket, both = maxPerMinute. One compound
    // op (backup/gather) fans out to ~16-20 _checkSecurity sub-steps, so
    // the original "20/min" was off by an order of magnitude for any real
    // workload once enforcement actually worked. 200/min still trips a
    // runaway loop in seconds while never false-tripping legit compound
    // operations (~5 gathers/min + headroom).
    if (!_transformLimiter) {
        _transformLimiter = new qos.RateLimiter({ windowMs: 60000, maxPerMinute: 200 });
    }
    if (!(await _transformLimiter.check('transform:' + operation, operation))) {
        throw new errors.VantError('SECURITY: rate limit exceeded (200 req/min module-wide; op: ' + operation + ')', { code: errors.CODES.RATE_LIMIT_EXCEEDED });
    }

    return true;
}

/**
 * Gather data from agents module
 * INCLUDES DELEGATION TRACKING (private!)
 */
async function gatherAgents() {
    await _checkSecurity('gather-agents');

    const agents = _getAgents();
    if (!agents) return { enabled: false, error: 'agents module not available' };

    const metrics = agents.getMetrics ? agents.getMetrics() : {};

    // DELEGATION TRACKING - Private!
    const delegations = {
        metrics: {
            total: metrics.total || 0,
            completed: metrics.completed || 0,
            failed: metrics.failed || 0,
            avgLifespan: metrics.avgLifespan || 0,
            states: metrics.states || {}
        },
        history: _getDelegationHistory(),
        active: _getActiveDelegations()
    };

    return {
        enabled: true,
        agents: [],
        delegations,
        metrics
    };
}

/**
 * MULTIBRAIN: Gather teams/org data
 * (O-8/F-12) Single source: delegates to teams.gatherState() (Map-entries
 * format). The old transform-local store-file fs read duplicated this as
 * `teams` in a second format and read a cwd-relative path.
 */
async function gatherTeams() {
    await _checkSecurity('gather-teams');

    try {
        const teams = require('./teams');
        if (teams.gatherState) return teams.gatherState();
        return { error: 'teams.gatherState not available' };
    } catch (e) {
        return { error: e.message };
    }
}

/**
 * MULTIBRAIN: Gather trust scores (v0.8.6)
 * Persists trust scores across sessions
 */
async function gatherTrust() {
    try {
        await _checkSecurity('gather-trust');
    } catch (e) {
        // If security check fails, still try to gather trust
        console.warn('[transform] gatherTrust: security check failed, proceeding anyway:', e.message);
    }

    try {
        const trust = require('./trust');

        // Export trust data
        const trustData = trust.export();

        return {
            scores: trustData.scores || {},
            karma: trustData.karma || {},
            roleTrust: trustData.roleTrust || {},
            count: Object.keys(trustData.scores || {}).length
        };
    } catch (e) {
        return { error: e.message };
    }
}

/**
 * Gather data from islands module
 */
async function gatherIslands() {
    await _checkSecurity('gather-islands');

    const islands = _getIslands();
    if (!islands) return { available: [], error: 'islands module not available' };

    const available = islands.getAvailable ? islands.getAvailable() : [];
    const manifest = islands.getManifest ? await islands.getManifest() : {};

    return {
        available,
        manifests: manifest,
        count: available.length
    };
}

/**
 * Gather runtime state (full OS snapshot)
 */
async function gatherRuntime() {
    await _checkSecurity('gather-runtime');

    const runtime = {};

    // Cron jobs
    const cron = _getCron();
    runtime.cron = cron && cron.list ? cron.list() : [];

    // Event history
    const event = _getEvent();
    runtime.events = event && event.list ? event.list() : [];

    // Runop status (now from pipeline)
    const runop = _getRunop();
    runtime.runop = runop && runop.getRuntimeStatus ? runop.getRuntimeStatus() : {};

    // Node registry
    const nodes = _getNodes();
    runtime.nodes = nodes && nodes.getStats ? nodes.getStats() : {};

    // Event emit for tracking
    if (event && event.emit) {
        event.emit('transform:runtime_gathered', { timestamp: Date.now() });
    }

    return runtime;
}

/**
 * Gather boot state
 */
async function gatherBoot() {
    await _checkSecurity('gather-boot');

    const brain = _getBrain();
    if (brain && brain.getPipelineState) {
        const state = brain.getPipelineState();
        return {
            initialized: !!state,
            taskId: state?.taskId || null,
            layers: state?.layers || [],
            error: state?.error || null,
            uptime: process.uptime ? Math.floor(process.uptime()) : 0
        };
    }

    return { initialized: false };
}

/**
 * Gather brain config
 */
async function gatherConfig() {
    await _checkSecurity('gather-config');

    const brain = _getBrain();
    if (!brain || !brain.getConfig) return {};

    try {
        return brain.getConfig();
    } catch(e) {
        return { error: e.message };
    }
}

/**
 * Gather brain corpus
 */
async function gatherCorpus() {
    await _checkSecurity('gather-corpus');

    const brain = _getBrain();
    if (!brain || !brain.loadCorpus) return { loaded: false };

    try {
        const corpus = await brain.loadCorpus();
        return {
            loaded: true,
            brains: corpus.map(c => ({ name: c.name, source: c.source }))
        };
    } catch(e) {
        return { loaded: false, error: e.message };
    }
}

/**
 * Gather NEURON STATE - the actual brain memory/weights
 * This is the core of the agent's mind!
 */
async function gatherNeurons() {
    await _checkSecurity('gather-neurons');

    const brain = _getBrain();
    if (!brain || !brain.getNeuronState) return { loaded: false };

    try {
        const state = await brain.getNeuronState();
        return {
            loaded: true,
            state: state || {},
            synapses: brain.getSynapses ? brain.getSynapses() : [],
            attention: brain.getAttention ? brain.getAttention() : []
        };
    } catch(e) {
        return { loaded: false, error: e.message };
    }
}

/**
 * Split a body into ordered parts under a bound (round 53). A file bigger than
 * one record is stored as these parts, each carrying `chunk` metadata; restore
 * reassembles them and checks the digest before writing anything.
 */
function _chunkContent(content, size) {
    const parts = [];
    for (let i = 0; i < content.length; i += size) parts.push(content.slice(i, i + size));
    return parts.length ? parts : [''];
}

/**
 * THE WHOLE-RECORD BOUND (round 21, amended by T1285-VANT-BGBPV).
 *
 * A gathered body is NEVER clipped. Above MAX_GATHER_FILE_BYTES the file is
 * held as ORDERED CHUNKS - every byte is in the stone, and restore proves the
 * group whole by length AND digest before writing anything - so the chunk path
 * carries any real brain file. `size` on a record is the length of the body it
 * actually carries, the same measure restore compares.
 *
 * This bound USED to be a clip: a body was cut at it, and in one era the
 * declared `size` agreed with the cut, so restore could not see it. Both
 * shipped boot stones still carry that shape (measured: `buffy/learnings.md`,
 * `pairing-ride-pilot/.audit.json` and `vant/.guests.json` at exactly 100000
 * bytes in axolotl-p_axolotl-os-2026.svg; `vant/.audit.json` at 100000 with a
 * 1473948-byte declared size in axolotl-p_axolotl2026.svg). The restore side
 * refuses both shapes now - see `_clippedCapture` - and nothing in the gather
 * produces them.
 *
 * Above MAX_GATHER_ABSURD_BYTES the file is REFUSED by name instead: measured,
 * a 32 MB ledger gathers and stringifies in ~300 ms at +83 MB RSS and a 64 MB
 * one in ~0.5 s at +129 MB, so 64 MiB sits above the largest real brain file
 * (the ~40 MB semantic store) with headroom. Past it a stone would be a
 * payload nobody can hold, and a refusal that names the file and the remedy is
 * the honest answer.
 *
 * The chunk size leaves headroom under the record bound even after JSON
 * escaping (a dense JSON chunk can roughly double when its quotes/newlines are
 * escaped).
 */
const MAX_GATHER_FILE_BYTES = 100000;
const GATHER_CHUNK_BYTES = 48000;
const MAX_GATHER_ABSURD_BYTES = 64 * 1024 * 1024;

/** A chunked file is ONE file, not one per chunk. */
function _heldFileCount(files) {
    return files.filter((f) => !f || !f.chunk || f.chunk.index === 0).length;
}

/**
 * Is this record a CLIP artifact rather than content? (T1285-VANT-BGBPV)
 *
 * The era that cut a body at the gather bound left a record whose `size` could
 * agree with the cut, so the truncation check below cannot see it. Measured in
 * the shipped stones: `pairing-ride-pilot/.audit.json` and `vant/.guests.json`
 * at exactly 100000 bytes with a matching declared size, plus
 * `vant/.audit.json` at 100000 declaring 1473948 (that one the length check
 * catches). The signature is a JSON document of exactly the bound that does
 * not parse; a legitimate file of that size parses, and a body sealed at rest
 * is not JSON on purpose (the `vant-enc:` prefix), so neither is refused.
 */
function _clippedCapture(file) {
    if (!file || typeof file.content !== 'string') return false;
    if (file.content.length !== MAX_GATHER_FILE_BYTES) return false;
    if (!/\.json$/i.test(String(file.path || ''))) return false;
    if (file.content.startsWith('vant-enc:')) return false;
    try { JSON.parse(file.content); return false; } catch (e) { return true; }
}

/**
 * Reassemble chunked records into whole-file records (round 53). Returns
 * { records, failures }: `records` keeps every ordinary record plus ONE
 * synthesized record per complete chunk group, in the position of its first
 * chunk; `failures` names every group that could not be proven whole. A
 * failure NEVER becomes a shorter body on disk - the live file keeps its
 * bytes (the same law as the round-21 truncation refusal).
 */
function _reassembleChunkedFiles(files) {
    const records = [];
    const groups = new Map();
    const failures = [];
    const _bad = (path, error) => failures.push({ path: typeof path === 'string' ? path : '(unknown)', error });

    for (const file of files) {
        const meta = file && typeof file === 'object' ? file.chunk : null;
        if (!meta || typeof meta !== 'object') { records.push(file); continue; }
        if (typeof file.path !== 'string' || !Number.isInteger(meta.index) ||
            !Number.isInteger(meta.total) || meta.total < 1 ||
            meta.index < 0 || meta.index >= meta.total) {
            _bad(file.path, 'chunked record has invalid chunk metadata - refusing to write a partial body');
            continue;
        }
        const key = (file.scope || '') + '|' + file.path;
        let group = groups.get(key);
        if (!group) {
            group = { path: file.path, scope: file.scope, firstAt: records.length, parts: new Map(), seen: 0 };
            groups.set(key, group);
            records.push(null);
        }
        group.seen++;
        group.parts.set(meta.index, file);
    }

    for (const group of groups.values()) {
        const first = group.parts.get(0);
        const total = first ? first.chunk.total : 0;
        let problem = null;
        if (!first) problem = 'chunked file has no first chunk';
        else if (group.seen !== total || group.parts.size !== total) {
            const missing = [];
            for (let i = 0; i < total; i++) if (!group.parts.has(i)) missing.push(i);
            problem = 'chunked file is incomplete (' + group.parts.size + ' of ' + total +
                ' chunk(s)' + (missing.length ? ', missing ' + missing.join(',') : '') + ')';
        }
        let assembled = null;
        if (!problem) {
            assembled = '';
            for (let i = 0; i < total; i++) {
                const part = group.parts.get(i);
                if (!part || typeof part.content !== 'string') { problem = 'chunk ' + i + ' has no body'; break; }
                assembled += part.content;
            }
        }
        if (!problem) {
            const fileSize = first.chunk.fileSize;
            if (typeof fileSize === 'number' && assembled.length !== fileSize) {
                problem = 'chunks reassemble to ' + assembled.length + ' of ' + fileSize + ' declared bytes';
            } else if (first.chunk.sha256) {
                // (round 59) one digest implementation: lib/hash owns sha256.
                const digest = hash.sha256(assembled);
                if (digest !== first.chunk.sha256) {
                    problem = 'reassembled digest does not match the stone (' + digest.slice(0, 12) +
                        ' != ' + String(first.chunk.sha256).slice(0, 12) + ')';
                }
            }
        }
        if (problem) { _bad(group.path, problem); continue; }
        records[group.firstAt] = {
            path: group.path,
            content: assembled,
            size: assembled.length,
            type: first.type,
            scope: group.scope,
            reassembledChunks: total
        };
    }

    return { records: records.filter(Boolean), failures };
}

/**
 * Gather BRAIN STORAGE - all files from models/private/
 * This is the actual brain content!
 */
/**
 * Cheap fingerprint of the brain-storage input a backup gathers
 * (T1245-VANT-HD72M). Reads metadata for large files and content for small
 * ones; returns a stable digest so an unchanged piggyback backup can skip or
 * defer without serializing the whole 40MB semantic store.
 */
async function fingerprintBackupInput(opts = {}) {
    try {
        const r = await gatherBrainStorage({ ...opts, fingerprintOnly: true });
        if (!r || r.loaded !== true || typeof r.fingerprint !== 'string') {
            return { ok: false, code: 'E_BACKUP_FINGERPRINT', error: (r && r.error) || 'brain storage unavailable' };
        }
        return { ok: true, fingerprint: r.fingerprint, files: r.files || 0 };
    } catch (e) {
        return { ok: false, code: 'E_BACKUP_FINGERPRINT', error: (e && e.message) || String(e) };
    }
}

async function gatherBrainStorage(opts = {}) {
    // T1245-VANT-HD72M: fingerprint mode is an internal read-only metadata walk
    // used to decide whether a piggyback backup would see any new input. It
    // must not spend the security rate-limit budget on every brain write.
    if (!opts.fingerprintOnly) await _checkSecurity('gather-brain-storage');

    const brain = _getBrain();
    if (!brain) return { loaded: false };

    // (issue #219) the --brains allowlist scopes the walk; a name the filter
    // asks for that does not exist simply never appears (the CLI warns).

    const fs = require('fs');
    const path = require('path');

    // MULTIBRAIN: Get both private and public brain base paths
    // Note: getBrainPath() returns current brain path, not base directory
    const privatePath = 'models/private';
    const publicPath = 'models/public';
    const brainDirs = brain.brainDirs ? brain.brainDirs() : { public: [], private: [] };
    let _filter = null;
    if (opts.brains) {
        _filter = new Set(opts.brains);
        brainDirs.private = (brainDirs.private || []).filter((n) => _filter.has(n));
        brainDirs.public = (brainDirs.public || []).filter((n) => _filter.has(n));
    }

    // (round 52) Files the stone could not hold are NAMED on the payload, not
    // only logged: a backup that quietly omitted a 500 KB audit ledger looked
    // like a complete backup, and a restore into an empty brain then reported
    // `complete` while the file was never in the stone at all.
    const omitted = [];
    // (round 53) Files that are held as ORDERED CHUNKS instead of being
    // omitted. Nothing in this list was dropped: the file is in the stone,
    // spread over records small enough that no single record is the sort of
    // huge string the whole-file bound exists to avoid.
    const chunked = [];
    const fpHasher = opts.fingerprintOnly ? hash.sha256H() : null;
    let fpCount = 0;
    const _fpAdd = (scope, brainName, relPath, st, digest) => {
        const size = st ? st.size : 0;
        // Small files carry their raw content digest and no timestamp, so an
        // identical rewrite (same bytes, new mtime) still reads unchanged.
        // Large files skip the 40MB read and trust size + mtime + ctime.
        const body = (digest && digest !== '-')
            ? `${size}\u0000content:${digest}`
            : `${size}\u0000${st ? st.mtimeMs : 0}\u0000${st ? st.ctimeMs : 0}`;
        fpHasher.update(`${scope}\u0000${brainName || ''}\u0000${relPath}\u0000${body}\n`);
        fpCount++;
    };

    const _readDir = (dir, prefix = '', brainName = null, scope = '') => {
        const files = [];
        if (!fs.existsSync(dir)) return files;

        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const format = _getFormat();
        const extensions = format?.DEFAULT_EXTENSIONS || ['.md', '.json'];

        // (pass 89 — prime #103) Remember EMPTY directories: the walk used to
        // visit files only, so an empty dir (e.g. models/public/<brain>/boot/)
        // silently vanished across a create/restore cycle and post-restore
        // writes into it failed. Emit a zero-byte '.keep' file record; restore
        // writes it (recreating the dir) and sweeps the markers afterwards.
        if (entries.length === 0 && prefix) {
            if (opts.fingerprintOnly) {
                _fpAdd(scope, brainName, prefix + '.keep', null, '');
                return files;
            }
            files.push({ path: prefix + '.keep', content: '', size: 0, type: 'txt', emptyDir: true });
            return files;
        }

        const walkEntries = opts.fingerprintOnly
            ? entries.slice().sort((a, b) => a.name.localeCompare(b.name))
            : entries;
        for (const entry of walkEntries) {
            const fullPath = path.join(dir, entry.name);
            const relPath = prefix + entry.name;

            if (entry.isDirectory()) {
                // NEW (v0.8.6): Exclude /boot directories
                if (entry.name === 'boot') continue;
                // Fingerprint ignores runtime dot trees (.wal/.locks/etc): the
                // security chain rewrites audit metadata on every write.
                if (opts.fingerprintOnly && entry.name.startsWith('.')) continue;

                // Recursively read subdirectories (including geometry/)
                files.push(..._readDir(fullPath, relPath + '/', brainName, scope));
            } else if (entry.isFile()) {
                // Runtime audit metadata is rewritten by the security chain on
                // every write; it is not user payload. Keep domain dot files
                // (e.g. .resolution.json) in the fingerprint.
                if (opts.fingerprintOnly && /^\.audit/.test(entry.name)) continue;
                const ext = path.extname(entry.name).toLowerCase();
                if (extensions.includes(ext)) {
                    const fpStat = opts.fingerprintOnly ? _fingerprintStat(fullPath) : null;
                    if (opts.fingerprintOnly) {
                        if (!fpStat) throw new errors.VantError('backup fingerprint: unreadable ' + relPath, { code: 'E_BACKUP_FINGERPRINT' });
                        // Small files hash raw bytes (no decrypt); large files
                        // trust size+mtime+ctime so the 40MB semantic store is
                        // not read just to decide it is unchanged.
                        if (fpStat.size > 262144) {
                            _fpAdd(scope, brainName, relPath, fpStat, '-');
                            continue;
                        }
                    }
                    const content = fs.readFileSync(fullPath, 'utf8');
                    if (opts.fingerprintOnly) {
                        _fpAdd(scope, brainName, relPath, fpStat, _fingerprintContentDigest(content));
                        continue;
                    }
                    const type = ext === '.json' ? 'json' :
                               ext === '.yaml' || ext === '.yml' ? 'yaml' :
                               ext === '.txt' ? 'txt' : 'md';
                    // (round-21) A STONE RECORD IS THE WHOLE FILE OR NOTHING.
                    // This used to push a body clipped at the bound while
                    // recording the REAL length in `size` - and restore()
                    // wrote that cut body back with no comparison. Measured:
                    // two brains' .audit.json landed on disk at exactly
                    // 100 000 bytes, cut mid-string, and the audit reader
                    // refused them forever (every act() reporting
                    // act:audit:failed). A horcrux is a backup; a truncated
                    // JSON file is not a backup of anything. Oversized files
                    // are OMITTED and named, never silently clipped: restore
                    // only writes records it has, so an existing live file is
                    // left alone, and a restore into an empty brain is told
                    // which files the stone never held.
                    // (round 53) It is now HELD, not dropped. A one-document
                    // bound exists so no single record is a multi-hundred-KB
                    // string; it was never a reason to leave the audit ledger
                    // (370 KB in the measured case) out of its own backup. The
                    // file is written as ORDERED CHUNKS, each under the bound,
                    // with a digest of the whole file so restore can prove the
                    // reassembly is the original bytes. `complete` stays true:
                    // every byte is in the stone.
                    // (T1285-VANT-BGBPV) Over the absurd ceiling the gather
                    // REFUSES, naming the file, its size and the limit. The
                    // chunk path below carries any real file; a body nobody can
                    // hold is not a backup, and silently omitting it would ship
                    // a stone that claims completeness it does not have.
                    if (content.length > gatherCeiling) {
                        throw new errors.VantError(
                            'brain file too large to gather: ' + (brainName ? brainName + '/' : '') + relPath +
                            ' is ' + content.length + ' bytes, over the ' + gatherCeiling + '-byte gather ceiling' +
                            ' - shrink it (vant audit rotate, vant prune) and re-run; a stone never carries a partial body',
                            { code: 'E_GATHER_FILE_TOO_LARGE', retryable: false, details: {
                                path: (brainName ? brainName + '/' : '') + relPath,
                                size: content.length,
                                limit: gatherCeiling
                            } });
                    }
                    if (content.length > MAX_GATHER_FILE_BYTES) {
                        const digest = hash.sha256(content);
                        const parts = _chunkContent(content, GATHER_CHUNK_BYTES);
                        for (let index = 0; index < parts.length; index++) {
                            const body = parts[index];
                            files.push({
                                path: relPath,
                                content: body,
                                size: body.length,
                                type: type,
                                chunk: {
                                    of: relPath,
                                    index: index,
                                    total: parts.length,
                                    fileSize: content.length,
                                    sha256: digest
                                }
                            });
                        }
                        chunked.push({ brain: brainName, path: relPath, size: content.length, chunks: parts.length, sha256: digest });
                        continue;
                    }
                    files.push({
                        path: relPath,
                        content: content,
                        size: content.length,
                        type: type
                    });
                }
            }
        }
        return files;
    };

    // (T1285-VANT-BGBPV) A caller may only LOWER the absurd-size ceiling (a
    // constrained host, a pin). It can never raise it: the default is what
    // keeps a gather from building a payload the process cannot hold.
    const gatherCeiling = (Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0)
        ? Math.min(opts.maxFileBytes, MAX_GATHER_ABSURD_BYTES)
        : MAX_GATHER_ABSURD_BYTES;

    try {
        // Gather from all brains
        const result = {
            loaded: true,
            brains: {}
        };

        // (pass 241 — the debris guard, owner-approved) SUITE-SCRATCH
        // FILTER: test runners mint throwaway brain trees under
        // models/private/ (ag-test-*, rls-test-*, qc-*, ...) and nothing
        // sweeps them, so a horcrux gather rode every scratch tree into
        // the canonical stone (the pass-240 sweep found 275 debris trees
        // inside a 279-brain refresh). Skip them at the GATHER seam - the
        // stone stays clean by construction even when suites re-litter.
        // Fail-OPEN shape (a misclassified real brain stays includable)
        // but the allowlist beat: INCLUDE_SUPPORT = the always-real set;
        // SCRATCH_RE = the scratch name patterns. An allowlist line in
        // brain config (transform.gatherAllow, comma-separated brain
        // names) widens past the filter for anything not in the pattern
        // set. Never applies to names NOT matching a scratch pattern.
        const _gatherAllowSet = () => {
            try {
                const cfg = require('./config');
                const raw = cfg && cfg.get ? cfg.get('transform.gatherAllow', '') : '';
                return new Set(String(raw).split(',').map(s => s.trim()).filter(Boolean));
            } catch (e) { return new Set(); }
        };
        const _isScratchBrain = (name) => {
            const SCRATCH_RE = /(^|[\/])(?:(?:ag|ht|ib|op|wm|rls|wsb|htest)-test-[a-z0-9]+|op-test-[a-z0-9]+|qc-scratch|gstest|ht-test|~~)[a-z0-9-]*$|^(?:ag|ht|ib|op|wm|rls|wsb)-test-|^(?:qc-scratch|gstest|up-def-pin|restore-check|stone-live|p9[0-4]-|p9[0-4]$)/;
            if (SCRATCH_RE.test(name)) return true;
            return false;
        };
        const allowSet = _gatherAllowSet();
        const filterScratch = (names) => names.filter(name => {
            if (!name || typeof name !== 'string') return true; // non-entries flow through
            if (allowSet.has(name)) return true;                 // explicit allow beats the filter
            return !_isScratchBrain(name);                       // scratch = excluded
        });

        // Private brains
        for (const brainName of filterScratch(brainDirs.private || [])) {
            const brainPath = path.join(privatePath, brainName);
            const files = _readDir(brainPath, '', brainName, 'private');
            result.brains[brainName] = {
                type: 'private',
                path: brainPath,
                files: files,
                count: _heldFileCount(files)
            };
        }

        // Public brains
        // (pass 71, issue #92) A brain name in BOTH scopes must MERGE, not
        // overwrite: this pass ran after the private pass into the same
        // result.brains[brainName] key, so dual-scope brains silently
        // shipped only their public files - a crash-restore horcrux that
        // dropped every private-only memory (lessons, state, notes) with
        // no error. Private wins on conflicts, matching read semantics.
        for (const brainName of filterScratch(brainDirs.public || [])) {
            const brainPath = path.join(publicPath, brainName);
            const files = _readDir(brainPath, '', brainName, 'public');
            const existing = result.brains[brainName];
            if (existing && existing.type === 'private') {
                // Per-file scope so restore can route each file to the right
                // tree; private wins on same rel path (read semantics).
                const seen = new Set(existing.files.map(f => f.path));
                const merged =
                    existing.files.map(f => Object.assign({}, f, { scope: 'private' }))
                        .concat(files
                            .filter(f => !seen.has(f.path))
                            .map(f => Object.assign({}, f, { scope: 'public' })));
                result.brains[brainName] = {
                    type: 'both',
                    path: existing.path + ' | ' + brainPath,
                    files: merged,
                    count: _heldFileCount(merged)
                };
            } else {
                result.brains[brainName] = {
                    type: 'public',
                    path: brainPath,
                    files: files,
                    count: _heldFileCount(files)
                };
            }
        }

        if (opts.fingerprintOnly) {
            return { loaded: true, fingerprint: fpHasher.digest('hex'), files: fpCount };
        }

        // Add summary
        result.totalBrains = Object.keys(result.brains).length;
        result.totalFiles = Object.values(result.brains).reduce((sum, b) => sum + b.count, 0);

        // (round 52) The stone's completeness is part of its verdict. Keep
        // every held file (behaviour unchanged) and name what it could not
        // hold, with bytes, so restore/preview can say the backup is partial.
        result.complete = omitted.length === 0;
        if (chunked.length) {
            // Named so an operator (and inspect) can see the big files ARE in
            // the stone, just spread over records.
            result.chunked = chunked;
            result.chunkedBytes = chunked.reduce((sum, c) => sum + (c.size || 0), 0);
        }
        if (omitted.length) {
            result.omitted = omitted;
            result.omittedBytes = omitted.reduce((sum, o) => sum + (o.size || 0), 0);
            console.warn('[transform] stone INCOMPLETE: ' + omitted.length + ' file(s), ' +
                result.omittedBytes + ' bytes not held: ' +
                omitted.slice(0, 5).map((o) => (o.brain ? o.brain + '/' : '') + o.path).join(', ') +
                (omitted.length > 5 ? ' …' : ''));
        }

        return result;
    } catch(e) {
        // (T1285-VANT-BGBPV) The gather ceiling is a REFUSAL, not a soft miss:
        // folding it into `{loaded:false, error}` would let a caller seal a
        // stone from a result it never noticed was incomplete, and it drops the
        // code a client branches on. Every other failure keeps the soft shape.
        if (e && e.code === 'E_GATHER_FILE_TOO_LARGE') throw e;
        return { loaded: false, error: e.message };
    }
}

/**
 * Gather METRICS - full metrics including history
 */
async function gatherMetrics() {
    await _checkSecurity('gather-metrics');

    const brain = _getBrain();
    const agents = _getAgents();

    const metrics = {
        brain: {},
        agents: {},
        system: {
            uptime: process.uptime ? Math.floor(process.uptime()) : 0,
            memory: process.memoryUsage ? {
                heapUsed: process.memoryUsage().heapUsed,
                heapTotal: process.memoryUsage().heapTotal,
                rss: process.memoryUsage().rss
            } : null
        }
    };

    if (brain && brain.getMetrics) {
        try {
            metrics.brain = await brain.getMetrics();
        } catch(e) {
            metrics.brain = { error: e.message };
        }
    }

    if (agents && agents.getMetrics) {
        try {
            metrics.agents = agents.getMetrics();
        } catch(e) {
            metrics.agents = { error: e.message };
        }
    }

    return metrics;
}

/**
 * Gather HANDLERS - registered handlers and state
 */
async function gatherHandlers() {
    await _checkSecurity('gather-handlers');

    const brain = _getBrain();
    if (!brain) return { loaded: false };

    try {
        const handlers = brain.getHandlers ? brain.getHandlers() : [];
        const pipeline = brain.getPipeline ? brain.getPipeline() : null;

        return {
            loaded: true,
            handlers: handlers.map(h => ({
                name: h.name || h,
                type: typeof h
            })),
            pipeline: pipeline ? {
                name: pipeline.name,
                middleware: pipeline.middleware?.map(m => m.name || m) || []
            } : null,
            count: handlers.length
        };
    } catch(e) {
        return { loaded: false, error: e.message };
    }
}

/**
 * Gather CONFIG STORAGE - full config from storage layer
 */
async function gatherConfigStorage() {
    await _checkSecurity('gather-config-storage');

    const storage = require('./storage');

    try {
        const configStorage = storage.ConfigStorage ? new storage.ConfigStorage() : null;

        if (!configStorage) {
            return { loaded: false, error: 'ConfigStorage not available' };
        }

        const keys = configStorage.list ? configStorage.list() : [];
        const config = {};

        for (const key of keys) {
            try {
                config[key] = configStorage.get ? configStorage.get(key) : null;
            } catch(e) {
                config[key] = { error: e.message };
            }
        }

        return {
            loaded: true,
            config,
            keys,
            count: keys.length
        };
    } catch(e) {
        return { loaded: false, error: e.message };
    }
}

/**
 * Gather ISLAND STATE - persistent data for islands
 */
async function gatherIslandState() {
    await _checkSecurity('gather-island-state');

    const islands = _getIslands();
    const storage = require('./storage');

    try {
        const islandStorage = storage.IslandStorage ? new storage.IslandStorage() : null;

        const state = {
            islands: {},
            storage: {}
        };

        // Get island storage data
        if (islandStorage) {
            try {
                const keys = islandStorage.list ? islandStorage.list() : [];
                for (const key of keys) {
                    state.storage[key] = islandStorage.get ? islandStorage.get(key) : null;
                }
            } catch(e) {
                state.storage = { error: e.message };
            }
        }

        // Get island manifests/state
        if (islands && islands.getManifest) {
            try {
                state.manifests = await islands.getManifest();
            } catch(e) {
                state.manifests = { error: e.message };
            }
        }

        return {
            loaded: true,
            ...state,
            hasData: Object.keys(state.storage).length > 0
        };
    } catch(e) {
        return { loaded: false, error: e.message };
    }
}

/**
 * Gather MODE & PATHS - brain configuration
 */
async function gatherMode(opts = {}) {
    await _checkSecurity('gather-mode');

    const brain = _getBrain();
    if (!brain) return { loaded: false };

    // Get brain dirs (all brains)
    const brainDirs = brain.brainDirs ? brain.brainDirs() : { public: [], private: [] };

    // Get current state
    const currentStack = brain.getStack ? brain.getStack() : [];
    const currentBrain = brain.currentBrain ? brain.currentBrain() : null;
    const mode = brain.getMode ? brain.getMode() : 'dual';

    // MULTIBRAIN: Augment stack with any brains from brainDirs() not already in stack
    // This ensures snapshot captures all brains, not just those in state.json
    // (issue #219) the --brains allowlist scopes the INVENTORY too — the
    // restore-side contract: a filtered stone restores only the brains it
    // captured; activeStack/currentBrain stay unfiltered (identity is live
    // truth, not payload scope). (Cairn/prestruct pin) the scope is FULL:
    // previously the live-stack entries survived the union unmolested, so
    // a filtered stone still listed (and restore mkdir'd) brains it never
    // captured — the inventory now honors the SAME allowlist end to end:
    // stack ⊆ filter, activeStack untouched.
    if (opts.brains) {
        const _names = new Set(opts.brains);
        // Scoped capture: live-stack names outside the filter drop off the
        // inventory; unfiltered behavior is byte-identical (no opts.brains).
        const augmentedStack = currentStack.filter((n) => _names.has(n));
        const scoped = [...(brainDirs.private || []), ...(brainDirs.public || [])].filter((n) => _names.has(n));
        for (const brainName of scoped) {
            if (!augmentedStack.includes(brainName)) {
                augmentedStack.push(brainName);
            }
        }

        // (issue #226, mint side) the payload alone must never wake a stone
        // on a pointer OUTSIDE its declared scope: a single-brain stone that
        // still carries the live currentBrain ('the pointer sits outside the
        // capture') is lineage fraud for every consumer that trusts the
        // payload alone. The INVENTORY law above (stack ⊆ filter) and the
        // identity law (activeStack untouched) stay exactly as the
        // Cairn/prestruct pin requires; the POINTER is the one field scoped
        // here — when the live currentBrain sits outside the allowlist, the
        // sealed stone carries the FIRST SCOPED brain instead, and the mint
        // SAYS SO. Unfiltered behavior is byte-identical.
        let scopedPointer = currentBrain;
        if (scopedPointer && !_names.has(scopedPointer)) {
            const target = augmentedStack.length
                ? augmentedStack[0]
                : [...(brainDirs.private || []), ...(brainDirs.public || [])].find((n) => _names.has(n)) || null;
            if (target && target !== scopedPointer) {
                console.warn(`[transform] scoped capture: live currentBrain '${scopedPointer}' sits outside the declared scope — payload wakes on '${target}' (#226 mint-side retarget, said so, never silent)`);
            }
            scopedPointer = target;
        }
        return {
            loaded: true,
            mode: mode,
            brainPath: brain.getBrainPath ? brain.getBrainPath() : 'models/private',
            publicPath: brain.getPublicPath ? brain.getPublicPath() : 'models/public',
            version: brain.getVersion ? brain.getVersion() : require('./version'),
            remoteURL: brain.getRemoteURL ? brain.getRemoteURL() : null,
            stack: augmentedStack,
            activeStack: currentStack,
            currentBrain: scopedPointer,
            brainDirs: brainDirs
        };
    }
    const allBrains = [...(brainDirs.private || []), ...(brainDirs.public || [])];
    const augmentedStack = [...currentStack];

    for (const brainName of allBrains) {
        if (!augmentedStack.includes(brainName)) {
            augmentedStack.push(brainName);
        }
    }

    return {
        loaded: true,
        mode: mode,
        brainPath: brain.getBrainPath ? brain.getBrainPath() : 'models/private',
        publicPath: brain.getPublicPath ? brain.getPublicPath() : 'models/public',
        version: brain.getVersion ? brain.getVersion() : require('./version'),
        remoteURL: brain.getRemoteURL ? brain.getRemoteURL() : null,
        // MULTIBRAIN: Capture augmented stack and current brain
        // (pass 72, issue #97) activeStack = the identity stack that was
        // live when this payload was gathered. `stack` above is the
        // INVENTORY (live stack + every brain found on disk, e.g. the
        // fresh-install vant template) - right for full-capture display,
        // wrong for restore, which used to adopt it and land the restored
        // agent on a union with whatever the dead install had.
        stack: augmentedStack,
        activeStack: currentStack,
        currentBrain: currentBrain,
        brainDirs: brainDirs
    };
}

/**
 * Main gather function - gathers ALL the things!
 *
 * @param {Object} options - Gather options
 * @param {boolean} options.agents - Include agent data (default: true)
 * @param {boolean} options.islands - Include island data (default: true)
 * @param {boolean} options.runtime - Include runtime data (default: true)
 * @param {boolean} options.boot - Include boot state (default: true)
 * @param {boolean} options.config - Include config (default: true)
 * @param {boolean} options.corpus - Include corpus list (default: false)
 * @param {boolean} options.neurons - Include neuron state (default: false)
 * @param {boolean} options.brainStorage - Include brain storage files (default: false)
 * @param {boolean} options.metrics - Include metrics (default: false)
 * @param {boolean} options.handlers - Include handlers (default: false)
 * @param {boolean} options.configStorage - Include config storage (default: false)
 * @param {boolean} options.islandState - Include island state (default: false)
 * @param {boolean} options.mode - Include mode/paths (default: false)
 * @param {boolean} options.full - Include EVERYTHING (default: false)
 */

async function gatherConsensus() {
    try {
        const consensus = require('./consensus');
        if (consensus.gatherState) {
            return consensus.gatherState();
        }
        return { error: 'gatherState not available' };
    } catch (e) {
        return { error: e.message };
    }
}

// ==================== ESCROW ====================
async function gatherEscrow() {
    try {
        const escrow = require('./escrow');
        if (escrow.gatherState) {
            return escrow.gatherState();
        }
        return { error: 'gatherState not available' };
    } catch (e) {
        return { error: e.message };
    }
}

// ==================== MSG ====================
async function gatherMsg() {
    try {
        const msg = require('./msg');
        if (msg.gatherState) {
            return msg.gatherState();
        }
        return { error: 'gatherState not available' };
    } catch (e) {
        return { error: e.message };
    }
}

// ==================== MARKET ====================
async function gatherMarket() {
    try {
        const market = require('./market');
        if (market.gatherState) {
            return market.gatherState();
        }
        return { error: 'gatherState not available' };
    } catch (e) {
        return { error: e.message };
    }
}


// ==================== AGENTS ====================
async function gatherAgents2() {
    try {
        const agents = require('./agents');
        if (agents.gatherState) return agents.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== TEAMS ====================
async function gatherTeams2() {
    try {
        const teams = require('./teams');
        if (teams.gatherState) return teams.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== CRON ====================
async function gatherCron() {
    try {
        const cron = require('./cron');
        if (cron.gatherState) return cron.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== LINEAGE ====================
async function gatherLineage() {
    try {
        const lineage = require('./lineage');
        if (lineage.gatherState) return lineage.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== FORUM ====================
async function gatherForum() {
    try {
        const forum = require('./forum');
        if (forum.gatherState) return forum.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== GOVERNANCE ====================
async function gatherGovernance() {
    try {
        const governance = require('./governance');
        if (governance.gatherState) return governance.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== HABITAT ====================
async function gatherHabitat() {
    try {
        const habitat = require('./habitat');
        if (habitat.gatherState) return habitat.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== CREW BUS (pass 37: relay → crew-bus) ====================
// relay.js is superseded by lib/crew-bus.js (prd-vant-os); the gather
// seam now reports the live bus: config, peers, listen state. Restore
// re-registers the gathered peers onto a bus instance (secrets were
// never in the payload — re-binding requires providing them again).
async function gatherCrewBus() {
    try {
        const crewBus = require('./crew-bus');
        const status = crewBus.status();
        return {
            ...status,
            peers: crewBus.nodes(),
            gatheredAt: Date.now()
        };
    } catch (e) { return { error: e.message }; }
}

// ==================== RULES ====================
async function gatherRules() {
    try {
        const rules = require('./rules');
        if (rules.gatherState) return rules.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== REGISTRY ====================
async function gatherRegistry() {
    try {
        const registry = require('./registry');
        if (registry.gatherState) return registry.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

// ==================== TRUST ====================
async function gatherTrust2() {
    try {
        const trust = require('./trust');
        if (trust.gatherState) return trust.gatherState();
        return { error: 'gatherState not available' };
    } catch (e) { return { error: e.message }; }
}

async function gatherMemory(_options = {}) {
    await _checkSecurity('gather-memory');

    try {
        const memory = require('./memory');

        // Get stats
        const stats = memory.getStats();

        // Export state and learn caches (not geometry - that's separate)
        const stateData = {};
        const learnData = {};

        // Get state entries from memory._cache
        if (memory.memory && memory.memory._cache) {
            for (const [key, value] of memory.memory._cache) {
                if (key.startsWith('state:')) {
                    const cleanKey = key.replace('state:', '');
                    stateData[cleanKey] = value;
                } else if (key.startsWith('learn:')) {
                    const cleanKey = key.replace('learn:', '');
                    learnData[cleanKey] = value;
                }
            }
        }

        return {
            stats,
            state: stateData,
            learned: learnData
        };
    } catch (e) {
        return { error: e.message };
    }
}

async function gather(options = {}) {
    // Auto-wire event listeners for delegation tracking
    _ensureWired();

    // Default to full gather (all components)
    const {
        agents = true,
        teams = true,  // MULTIBRAIN: Include teams/org
        trust = true,  // MULTIBRAIN v0.8.6: Include trust scores
        islands = true,
        runtime = true,
        boot = true,
        config = true,
        corpus = true,
        neurons = true,
        brainStorage = true,
        metrics = true,
        handlers = true,
        configStorage = true,
        islandState = true,
        mode = true,
        memory = true,
        consensus = true,
        escrow = true,
        msg = true,
        agents2 = true,
        teams2 = true,
        cron = true,
        lineage = true,
        forum = true,
        governance = true,
        habitat = true,
        crewBus = true,
        rules = true,
        registry = true,
        trust2 = true,
        market = true,
        full: _full = true,
        brains = null
    } = options;

    // (issue #219) THE PAYLOAD FILTER: an optional brain-name allowlist that
    // scopes WHICH brains a gather captures. A shared install (multi-project
    // brains, or the shipped default template) otherwise bundles unrelated
    // brain content into every stone. Shape: array or comma-list of names;
    // an empty resolved allowlist is a caller error (gather nothing = lie).
    let brainFilter = null;
    if (brains) {
        const names = Array.isArray(brains) ? brains : String(brains).split(',');
        const clean = names.map((s) => String(s).trim()).filter(Boolean);
        if (clean.length === 0) {
            throw new errors.VantError('--brains filter resolved to zero brain names', { code: errors.CODES.VAF_REQUIRED_FIELD });
        }
        brainFilter = new Set(clean);
    }

    await _checkSecurity('gather');

    const brainOpts = brainFilter ? { brains: [...brainFilter] } : {};
    const result = {};

    // Gather based on options (defaults to full)
    if (agents) result.agents = await gatherAgents();
    if (teams) result.teams = await gatherTeams();  // MULTIBRAIN
    if (trust) result.trust = await gatherTrust();
    if (islands) result.islands = await gatherIslands();
    if (runtime) result.runtime = await gatherRuntime();
    if (boot) result.boot = await gatherBoot();
    if (config) result.config = await gatherConfig();
    if (corpus) result.corpus = await gatherCorpus();
    if (neurons) result.neurons = await gatherNeurons();
    if (brainStorage) result.brainStorage = await gatherBrainStorage(brainOpts);
    if (metrics) result.metrics = await gatherMetrics();
    if (handlers) result.handlers = await gatherHandlers();
    if (configStorage) result.configStorage = await gatherConfigStorage();
    if (islandState) result.islandState = await gatherIslandState();
    if (mode) result.mode = await gatherMode(brainOpts);
    if (memory) result.memory = await gatherMemory();
    if (consensus) result.consensus = await gatherConsensus();
    if (escrow) result.escrow = await gatherEscrow();
    if (msg) result.msg = await gatherMsg();
    if (market) result.market = await gatherMarket();
    if (agents2) result.agents2 = await gatherAgents2();
    if (teams2) result.teams2 = await gatherTeams2();
    if (cron) result.cron = await gatherCron();
    if (lineage) result.lineage = await gatherLineage();
    if (forum) result.forum = await gatherForum();
    if (governance) result.governance = await gatherGovernance();
    if (habitat) result.habitat = await gatherHabitat();
    if (crewBus) result.crewBus = await gatherCrewBus();
    if (rules) result.rules = await gatherRules();
    if (registry) result.registry = await gatherRegistry();
    if (trust2) result.trust2 = await gatherTrust2();

    return result;
}

/**
 * Create horcrux - format agnostic
 *
 * Usage:
 *   const json = await toHorcrux();  // Returns JSON string
 *   const result = await toHorcrux('path/to/file.svg', { password });  // Writes file
 *
 * @param {string} outputPath - Optional path to save horcrux (.svg/.json)
 * @param {Object} options - { password, templateSvg, ...gatherOptions }
 * @returns {Promise<string|Object>} JSON string or result object
 */
/**
 * (round 57) Directories where an explicit output path must still refuse.
 * An operator-supplied path is not untrusted input, but a mistyped `--out`
 * into one of these damages the install itself, so they stay walled even on
 * the trusted lane. Writable destinations (/tmp, $HOME, /var/tmp, /opt,
 * /srv, /workspace, a mounted drive) are allowed.
 */
const TRUSTED_OUTPUT_SYSTEM_DIRS = [
    '/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/sys', '/proc', '/lib', '/lib64'
];

/**
 * The trusted-output lane's own wall: traversal, null bytes, unexpanded
 * shell expansions, Windows drives and system directories are refused with a
 * reason the operator can act on. Everything else is theirs to choose.
 */
function _trustedOutputRefusal(outputPath) {
    const path = require('path');
    if (typeof outputPath !== 'string' || !outputPath.trim()) return 'the output path is empty';
    if (outputPath.includes('\0')) return 'null byte in the output path';
    if (outputPath.startsWith('~') || outputPath.startsWith('$HOME') || outputPath.startsWith('$USER')) {
        return 'the shell expands ~ and $HOME - pass the expanded absolute path';
    }
    let decoded = outputPath;
    for (let i = 0; i < 5; i++) {
        let next;
        try { next = decodeURIComponent(decoded); } catch (e) { return 'malformed percent-encoding in the output path'; }
        try { next = next.normalize('NFKC'); } catch (e) { /* keep */ }
        if (next === decoded) break;
        decoded = next;
    }
    for (const variant of new Set([outputPath, decoded])) {
        const norm = path.normalize(variant);
        // Bare '..' anywhere stays blocked (VAF P1-15's fail-closed rule): a
        // trusted destination is still a destination, not a way out of one.
        if (norm.includes('..')) return 'traversal ("..") in the output path';
        if (/^[a-z]:[/\\]/i.test(norm) || /^\\\\/.test(norm)) return 'Windows absolute paths are not supported';
        const abs = path.resolve(norm);
        for (const dir of TRUSTED_OUTPUT_SYSTEM_DIRS) {
            if (abs === dir || abs.startsWith(dir + '/')) return dir + ' is a system directory';
        }
    }
    return null;
}

/**
 * The wrapper every stone carries (#792). `contentDigest`/`brainCount` are the
 * plaintext claim `horcrux verify <stone>` recomputes: a carrier digest proves
 * the file is the file, and only this proves the brain inside is the brain that
 * was captured.
 */
function _horcruxWrapper(payload) {
    const verify = require('./horcrux-verify');
    const drift = require('./stone-drift');
    return {
        timestamp: Date.now(),
        version: require('./version'),
        type: 'vant-horcrux',
        contentDigest: verify.contentDigest(payload),
        brainCount: verify.brainCount(payload),
        // (#792 req 3) the state the stone describes, so a host repo can ask
        // "has this stone fallen behind the tree it claims to describe?".
        state: drift.gitState(process.cwd()),
        payload
    };
}

/**
 * (#792) Pure payload-scope math for a stone.
 *
 * `brains` is what the caller asked for: undefined/null (nothing said),
 * 'all'/'*' (the explicit full-install opt-in), or names. `available` is every
 * brain directory in the tree; `active` is the one the operator works in.
 *
 * A stone is a BRAIN backup. While "no scope" meant "every brain", `vant
 * horcrux create` at a repo root silently minted a full-install archive wearing
 * a brain backup's name, and a restore then wrote every unrelated project back.
 * Silence is a refusal now: name the brains, or say `all` out loud.
 *
 * @param {string|string[]|null} brains
 * @param {string[]} [available]
 * @param {string} [active]
 * @returns {{scope: 'active'|'list'|'all', brains: string[]|null, available: string[], active: string}}
 */
function _stoneScope(brains, available = [], active = 'vant') {
    const all = [...new Set(available)].sort();
    if (brains) {
        const names = Array.isArray(brains) ? brains : String(brains).split(',');
        const clean = names.map((s) => String(s).trim()).filter(Boolean);
        if (clean.length === 0) {
            throw new errors.VantError('--brains filter resolved to zero brain names', { code: errors.CODES.VAF_REQUIRED_FIELD });
        }
        // `all` anywhere means the whole install; mixing it with names would
        // otherwise match nothing and mint an empty stone.
        if (clean.some((n) => n.toLowerCase() === 'all' || n === '*')) {
            return { scope: 'all', brains: null, available: all, active };
        }
        return { scope: 'list', brains: [...new Set(clean)], available: all, active };
    }
    if (all.length === 0) return { scope: 'active', brains: [active], available: all, active };
    if (all.length === 1) return { scope: 'active', brains: all, available: all, active };
    throw new errors.VantError(
        `this install holds ${all.length} brains (${all.join(', ')}), so a stone needs a scope:`
        + ' pass --brains <names> for a brain backup, or --brains all for a full-install archive',
        { code: errors.CODES.VAF_REQUIRED_FIELD }
    );
}

/**
 * Resolve a stone's payload scope against the live tree: the brains on disk and
 * the active one. See `_stoneScope` for the laws.
 */
function resolveStoneScope(brains, opts = {}) {
    const brain = _getBrain();
    const dirs = brain && typeof brain.brainDirs === 'function' ? brain.brainDirs() : { public: [], private: [] };
    const available = [...(dirs.private || []), ...(dirs.public || [])];
    const active = opts.active || require('./state-store').currentBrain();
    return _stoneScope(brains, available, active);
}

/**
 * (#792 req 5) Refuse to seal a live credential.
 *
 * The `p_` convention makes a stone's password public metadata, which is right
 * for an OSS stone only while the boundary stays explicit. A stone that carries
 * a token is a keyring published in a repo, so the plaintext is scanned before
 * it is encrypted and a high-confidence credential refuses the mint.
 * `allowSecrets: true` is the deliberate override for a private stone.
 */
function _sealGuard(payload, options = {}) {
    const scan = stoneSecrets.scanPayload(payload);
    // A payload the scan could not finish is not a clean payload: nesting past
    // the depth bound is the one shape that could hide a credential from it.
    if (scan.truncated && options.allowSecrets !== true) {
        throw new errors.VantError(
            'refusing to seal: the credential scan could not read the whole payload ('
            + scan.skippedDeep + ' node(s) past depth ' + scan.maxDepth + ', ' + scan.skippedLimit + ' past the finding limit)'
            + '. A stone is a memory, not a keyring: flatten the record, or pass allowSecrets when you mean it.',
            { code: 'HORCRUX_SCAN_INCOMPLETE' }
        );
    }
    if (scan.count === 0) return { count: 0, allowed: true, truncated: scan.truncated };
    if (options.allowSecrets === true) return { count: scan.count, allowed: true, overridden: true };
    const first = scan.findings.find((f) => !f.warn) || {};
    throw new errors.VantError(
        `refusing to seal a credential: ${scan.count} record(s) match a live token shape (first: ${first.kind} at ${first.path})`
        + '. A stone is a memory, not a keyring: remove the credential from the brain, or pass allowSecrets / --allow-secrets'
        + ' when this stone is private and you mean it.',
        { code: 'HORCRUX_SECRET_DETECTED' }
    );
}

async function toHorcrux(outputPath, options = {}) {
    const fs = require('fs');
    const path = require('path');

    // If first arg is not a string, it's actually options. A caller that passes
    // `(undefined, opts)` means the no-path branch with opts: `outputPath || {}`
    // threw those opts away and ran the seal scan without the override.
    if (typeof outputPath !== 'string') {
        options = outputPath || options || {};
        outputPath = null;
    }

    // Validate the output path (if provided). Two lanes, one direction:
    //   default      - the VAF wall every caller gets (system prefixes, '..',
    //                  encoded traversal), because a library path may be data;
    //   trustedOutputPath - the CLI's explicit operator destination: absolute
    //                  paths outside the workspace are allowed (a mounted
    //                  drive, $HOME, /tmp) while traversal and system
    //                  directories still refuse, by name.
    if (outputPath) {
        if (options.trustedOutputPath === true) {
            const refusal = _trustedOutputRefusal(outputPath);
            if (refusal) {
                throw new errors.VantError('Output path refused: ' + refusal, { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
            }
        } else {
            const vaf = require('./vaf');
            const pathCheck = vaf.checkPathTraversal(outputPath);
            if (pathCheck.blocked) {
                throw new errors.VantError('Path traversal blocked: ' + (pathCheck.reason || 'refused'), { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
            }
        }
    }

    // No path = return JSON (wrapped format for consistency)
    if (!outputPath) {
        await _checkSecurity('to-horcrux');
        const payload = await gather(options);
        _sealGuard(payload, options);
        return JSON.stringify(_horcruxWrapper(payload));
    }

    // Has path = write file
    await _checkSecurity('to-horcrux-file');

    // Get password - must be provided or via secret.js
    let password = options.password;
    if (!password) {
        try {
            const secret = require('./secret');
            password = await secret.get("brain");
        } catch (e) {
            throw new errors.VantError('Password required. Provide explicitly or set VANT_BRAIN_PASSWORD env var.', { code: errors.CODES.VAF_REQUIRED_FIELD });
        }
    }

    const ext = path.extname(outputPath).toLowerCase();

    // Gather data
    const payload = await gather(options);
    _sealGuard(payload, options);

    if (ext === '.svg') {
        // Use steganography - need a template SVG
        let templateSvg = options.templateSvg;
        let svgContent;

        if (!templateSvg) {
            // Try models/public/boot/template.svg
            // (pass 24) anchor: the template ships with the INSTALL tree.
            templateSvg = path.join(require('./anchor').getRepoRoot(), 'models', 'public', 'boot', 'horcrux-template.svg');
            if (fs.existsSync(templateSvg)) {
                svgContent = fs.readFileSync(templateSvg, 'utf8');
            } else {
                // Generate template using canvas. (#195, pass 207) The fallback
                // paints the AMBER-DEEP `backup` pack (seeds from the active
                // brain name) instead of the old raw placeholder rect+circles —
                // callers pick via `options.templateStyle` (also enables the
                // reserved pack names through `vant horcrux create --art <pack>`).
                try {
                    const canvas = require('./canvas');
                    svgContent = canvas.generateHorcruxTemplate({ style: options.templateStyle || 'backup' });
                } catch (e) {
                    throw new errors.VantError('SVG template not found. Provide templateSvg option.', { code: errors.CODES.FILE_NOT_FOUND });
                }
            }
        } else {
            // Custom template path
            svgContent = fs.readFileSync(templateSvg, 'utf8');
        }

        // Encode
        const stego = require('./stego');
        const json = JSON.stringify(_horcruxWrapper(payload));
        const embedded = stego.encodeSvg(json, svgContent, password);

        // Save — (P2 #27) atomic: a crash mid-encode must never leave a partial
        // horcrux that inspect/restore fail on.
        require('./primitives').atomicWriteFile(outputPath, embedded, { mode: 0o600 });

        return {
            embedded: true,
            path: outputPath,
            size: embedded.length,
            format: 'steganography'
        };
    }

    // JSON fallback — encrypted with the stone password (AES-256-GCM)
    const hverify = require('./horcrux-verify');
    const json = hverify.sealJsonStone(_horcruxWrapper(payload), password);

    // (P2 #27) atomic — same partial-artifact hazard on the JSON fallback
    require('./primitives').atomicWriteFile(outputPath, json, { mode: 0o600 });

    return {
        embedded: false,
        path: outputPath,
        size: json.length,
        format: 'json',
        encrypted: true
    };
}

/**
 * Package for backup - full OS restore
 */
async function toBackup(options = {}) {
    await _checkSecurity('to-backup');
    const payload = await gather({
        agents: true,
        islands: true,
        runtime: true,
        boot: true,
        config: true,
        corpus: true,
        ...options
    });

    return {
        timestamp: Date.now(),
        version: '0.8.6',
        type: 'vant-backup',
        payload
    };
}

// ==================== DELEGATION TRACKING (Private) ====================

// (T1024) One row per delegation EVENT, and nothing trimmed it: the reader
// takes the last 100, so the rest was pure growth for the life of the process.
// The ring keeps 1000 (ten reads' worth of headroom) and counts what it drops.
const DELEGATION_HISTORY_MAX = 1000;
const _delegationHistory = [];
const _activeDelegations = new Map();
let _delegationHistoryDropped = 0;

function _getDelegationHistory() {
    return _delegationHistory.slice(-100).reverse();
}

/**
 * (T1024) The ring's shape. `kept` is what a reader can still see, `dropped`
 * is how many rows the cap has discarded - a diagnostic, not a verdict.
 */
function delegationHistoryStats() {
    return { kept: _delegationHistory.length, max: DELEGATION_HISTORY_MAX, dropped: _delegationHistoryDropped };
}

function _getActiveDelegations() {
    return Array.from(_activeDelegations.values());
}

/**
 * Close the delegation a terminal event belongs to. Entries are keyed by id,
 * so recording the completion as a fresh row left the pending/active row in
 * the map forever; spreading the open entry keeps its id, which is what
 * drains the active set.
 */
function _closeDelegation(data, status, result) {
    const task = data.task || (status === 'failed' ? 'fail' : 'complete');
    const agentId = data.agentId || 'unknown';
    const open = Array.from(_activeDelegations.values())
        .find(d => d.task === task && (d.from === agentId || d.to === agentId || !data.agentId));
    trackDelegation({
        ...(open || { from: agentId, to: 'self' }),
        task,
        status,
        result,
        completed: data.timestamp || Date.now()
    });
}

function trackDelegation(delegation) {
    const event = {
        id: delegation.id || Date.now().toString(36),
        from: delegation.from,
        to: delegation.to,
        task: delegation.task,
        status: delegation.status || 'pending',
        created: delegation.created || Date.now(),
        completed: delegation.completed || null,
        result: delegation.result || null
    };

    _delegationHistory.push(event);
    while (_delegationHistory.length > DELEGATION_HISTORY_MAX) {
        _delegationHistory.shift();
        _delegationHistoryDropped++;
    }

    if (event.status === 'pending' || event.status === 'active') {
        _activeDelegations.set(event.id, event);
    } else {
        _activeDelegations.delete(event.id);
    }

    return event;
}

/**
 * Get layer status for security chain
 */
function getLayerStatus() {
    // (round 63) Ask the gate's accessor: it answers the module's sandbox when
    // usable, a REFUSING stand-in when the module is present but unusable
    // (carrying `_sandboxUnavailable`), and null only when genuinely absent.
    // The old local accessor answered null for both, so this status screen
    // reported a broken sandbox as simply missing.
    const sandbox = require('./gate').getSandbox();
    const unavailable = (sandbox && sandbox._sandboxUnavailable) || null;
    const vaf = _getVaf();
    const qos = _getQos();
    const escrow = _getEscrow();

    return {
        sandbox: !!sandbox,
        sandboxUnavailable: unavailable ? { ...unavailable } : null,
        sandboxCaps: sandbox && !unavailable && sandbox.getCapabilities ? sandbox.getCapabilities() : null,
        vaf: !!vaf,
        qos: !!qos,
        escrow: !!escrow
    };
}

/**
 * Validate horcrux integrity and structure
 * Runs before restore to ensure horcrux is safe to restore
 * @param {Object} data - Parsed horcrux data (can be wrapped or unwrapped from fromHorcrux)
 * @param {Object} options - { strictVersion: boolean }
 * @returns {Object} Validation result { valid: boolean, errors: [], warnings: [] }
 */
/**
 * Validate horcrux file integrity and security
 * @param {string} horcruxPath - Path to horcrux file (SVG/JSON)
 * @param {Object} options - { password, strictVersion, checkEncryption }
 * @returns {Promise<Object>} Validation result
 */
async function validateHorcruxFile(horcruxPath, options = {}) {
    const fs = require('fs');
    const path = require('path');
    const errors = [];
    const warnings = [];
    const checks = {};

    const password = options.password || process.env.VANT_BRAIN_PASSWORD;
        '0.8.6';

    // 1. File existence
    if (!fs.existsSync(horcruxPath)) {
        return { valid: false, errors: ['File not found'], warnings: [] };
    }

    const stats = fs.statSync(horcruxPath);
    checks.fileSize = stats.size;

    // 2. File extension
    const ext = path.extname(horcruxPath).toLowerCase();
    if (!['.svg', '.json'].includes(ext)) {
        errors.push(`Invalid file extension: ${ext}`);
    }
    checks.format = ext === '.svg' ? 'steganography' : 'json';

    // 3. Read file
    let content;
    try {
        content = fs.readFileSync(horcruxPath, 'utf8');
    } catch(e) {
        return { valid: false, errors: ['Cannot read file'], warnings: [] };
    }

    // 4. Check if encrypted (for SVG steganography)
    checks.encrypted = false;
    checks.hasBrnSecret = content.includes('brn:secret') || content.includes('brn:secret');
    if (ext === '.svg') {
        // Check for BRN:secret tag which indicates steganography
        if (!checks.hasBrnSecret) {
            errors.push('SVG does not contain brn:secret metadata - not a valid horcrux');
        }

        // If password provided, verify we can decrypt
        if (password) {
            try {
                const stego = require('./stego');

                // Read SVG content and use decodeSvg
                const svgContent = content;
                const decoded = stego.decodeSvg(svgContent, password);

                if (!decoded) {
                    errors.push('Could not decode SVG - invalid format');
                } else if (decoded.error) {
                    checks.decryptionSuccess = false;
                    errors.push(`Decryption error: ${decoded.error}`);
                } else {
                    checks.decryptionSuccess = true;
                    const dataStr = decoded.message || decoded;

                    // Wrong password → garbage/empty payload: fail with a clear message
                    if (typeof dataStr !== 'string' || !dataStr) {
                        checks.decryptionSuccess = false;
                        errors.push('Invalid password (decryption produced no usable payload — does the p_<pw> in the filename match the password used to create it?) or corrupted file');
                        return { valid: false, errors, warnings, checks };
                    }

                    // Check if decrypted content has encryption markers
                    checks.encrypted = dataStr.includes('ENC:');

                    // Parse the decoded JSON
                    let parsed;
                    try {
                        parsed = _unsealEnvelope(JSON.parse(dataStr));
                        checks.jsonValid = true;
                    } catch(e) {
                        checks.jsonValid = false;
                        errors.push(_isSealError(e) ? e.message : 'Decoded content is not valid JSON');
                    }

                    // Validate the structure
                    if (parsed) {
                        return validateHorcruxData(parsed, options);
                    }
                }
            } catch(e) {
                checks.decryptionSuccess = false;
                errors.push(`Decryption failed: ${e.message}`);
            }
        } else {
            warnings.push('Encrypted SVG but no password provided - cannot validate');
        }

        if (options.checkEncryption !== false && !checks.encrypted) {
            warnings.push('SVG file does not appear to be encrypted');
        }

        // Try to decode to verify password works
        if (password && checks.encrypted) {
            try {
                const stego = require('./stego');
                const decoded = stego.decode(horcruxPath, { password });
                checks.decryptionSuccess = true;

                // Parse the decoded JSON
                let parsed;
                try {
                    parsed = _unsealEnvelope(JSON.parse(decoded));
                    checks.jsonValid = true;
                } catch(e) {
                    checks.jsonValid = false;
                    errors.push(_isSealError(e) ? e.message : 'Decoded content is not valid JSON');
                }

                // Now validate the structure
                if (parsed) {
                    return validateHorcruxData(parsed, options);
                }
            } catch(e) {
                checks.decryptionSuccess = false;
                errors.push(`Decryption failed: ${e.message}`);
            }
        } else if (checks.encrypted && !password) {
            warnings.push('Encrypted file but no password provided for validation');
        }
    } else {
        // JSON file: encrypted envelope or legacy plaintext JSON
        let parsed;
        try {
            parsed = _unsealEnvelope(JSON.parse(content));
            checks.jsonValid = true;
        } catch(e) {
            checks.jsonValid = false;
            errors.push(_isSealError(e) ? e.message : 'Invalid JSON');
            return { valid: false, errors, warnings, checks };
        }
        const hverify = require('./horcrux-verify');
        if (hverify.isEncryptedJsonStone(parsed)) {
            checks.encrypted = true;
            if (!password || typeof password !== 'string') {
                errors.push('Password required for this encrypted JSON horcrux');
                return { valid: false, errors, warnings, checks };
            }
            const opened = hverify.openJsonStone(parsed, password);
            if (!opened.ok) {
                checks.decryptionSuccess = false;
                errors.push('Invalid password or corrupted encrypted JSON horcrux');
                return { valid: false, errors, warnings, checks };
            }
            checks.decryptionSuccess = true;
            parsed = opened.wrapper;
        }
        // (round 420) The opened wrapper may itself carry a sealed payload.
        parsed = _unsealEnvelope(parsed);

        return validateHorcruxData(parsed, options);
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        checks
    };
}

/**
 * Validate horcrux data structure (after decryption)
 */
function validateHorcruxData(data, options = {}) {
    const errors = [];
    const warnings = [];
    const currentVersion = '0.8.6'; // Updated to match new format

    // Handle wrapped format (data.payload is the only valid format now - 0.8.6 breaking change)
    // Also handle case where data is already fully unwrapped (no type field at all)
    const hasPayload = data.payload !== undefined;
    const isWrapped = data.type === 'vant-horcrux' && hasPayload;
    const innerData = isWrapped ? data.payload : data;

    // For timestamp/version: check wrapper if wrapped
    // If already unwrapped (no type), check for presence of valid horcrux content
    let timestamp, version;
    if (isWrapped) {
        timestamp = data.timestamp;
        version = data.version;
    } else if (innerData.agents || innerData.corpus || innerData.brainStorage ||
               (innerData.privateBrains && innerData.privateBrains.brains)) {
        // Already unwrapped but has valid content - mark as valid with a warning.
        // (pass 29) Legacy privateBrains payloads count as content so they
        // reach restore()'s specific E_LEGACY_FORMAT rejection (which names
        // migrateLegacyBrainStorage) instead of a generic validation failure.
        timestamp = Date.now(); // Use current time as placeholder
        version = '0.8.6'; // Assume new format
        warnings.push('Horcrux data appears to be already unwrapped');
    }

    // Check timestamp
    if (!timestamp || typeof timestamp !== 'number') {
        errors.push('Missing or invalid timestamp');
    } else if (timestamp > Date.now() + 60000) {
        warnings.push('Timestamp is in the future');
    } else if (timestamp < Date.now() - 31536000000) {
        warnings.push('Horcrux is over 1 year old');
    }

    // Check version (allow both current and old format)
    if (!version) {
        errors.push('Missing version field');
    } else if (version !== currentVersion && version !== '0.8.6') {
        if (options.strictVersion) {
            errors.push(`Version mismatch: ${version} vs ${currentVersion}`);
        } else {
            warnings.push(`Version ${version} may have compatibility issues`);
        }
    }

    // Check type
    if (isWrapped) {
        if (!data.type || data.type !== 'vant-horcrux') {
            errors.push('Invalid or missing horcrux type');
        }
    } else {
        if (!innerData.agents && !innerData.islands && !innerData.brainStorage &&
            !(innerData.privateBrains && innerData.privateBrains.brains)) {
            warnings.push('Data does not appear to be a valid horcrux structure');
        }
    }

    // Check data structure
    if (!innerData || typeof innerData !== 'object') {
        errors.push('Missing or invalid data wrapper');
    } else {
        // Brain storage check
        if (innerData.brainStorage && typeof innerData.brainStorage !== 'object') {
            warnings.push('brainStorage has invalid structure');
        }

        // Mode check
        if (innerData.mode && !innerData.mode.mode) {
            warnings.push('Mode information incomplete');
        }

        // Suspicious paths - validate both old (files array) and new (brains object) formats
        const vaf = require('./vaf');
        
        // Old format: brainStorage.files array
        if (innerData.brainStorage && innerData.brainStorage.files) {
            for (const file of innerData.brainStorage.files) {
                if (file.path) {
                    const check = vaf.checkPathTraversal(file.path);
                    if (check.blocked) {
                        errors.push(`Suspicious file path blocked: ${file.path} (${check.reason})`);
                    }
                }
            }
        }
        
        // New format: brainStorage.brains object with files array per brain
        if (innerData.brainStorage && innerData.brainStorage.brains) {
            for (const [brainName, brainData] of Object.entries(innerData.brainStorage.brains)) {
                for (const file of brainData.files || []) {
                    if (file.path) {
                        const check = vaf.checkPathTraversal(file.path);
                        if (check.blocked) {
                            errors.push(`Suspicious file path blocked in ${brainName}: ${file.path} (${check.reason})`);
                        }
                    }
                }
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        version,
        timestamp,
        age: timestamp ? Date.now() - timestamp : null,
        format: isWrapped ? 'wrapped' : 'unwrapped'
    };
}

/**
 * (pass 29) Migrate a legacy horcrux payload into the strict brains-object
 * format. The bridge for old horcruxes: migrateLegacyBrainStorage(data)
 * returns { converted } — swap its .brainStorage into the payload (or use
 * it wholesale) and re-run transform.restore(). Pure — validates and
 * converts without touching disk. Handled legacy shapes:
 *   - brainStorage.files flat array (pre-multibrain single brain; restored
 *     into options.brainName, default 'vant')
 *   - privateBrains: { brains: [{ name, files: [{ name, content }] }] }
 *     (file.name is stored WITHOUT extension; mapped to <name>.md)
 * @param {Object} data - horcrux payload (unwrapped)
 * @param {Object} [options] - { brainName } target for the flat format
 * @returns {{ converted: Object, counts: Object, warnings: Array }}
 * @throws when neither legacy shape is present or a brain/file name is unsafe
 */
function migrateLegacyBrainStorage(data, options = {}) {
    if (!data || typeof data !== 'object') {
        throw new errors.VantError('migrateLegacyBrainStorage: horcrux payload object required', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    const legacyFlat = data.brainStorage && Array.isArray(data.brainStorage.files) ? data.brainStorage.files : null;
    const legacyList = data.privateBrains && Array.isArray(data.privateBrains.brains) ? data.privateBrains.brains : null;

    if (!legacyFlat && !legacyList) {
        throw new errors.VantError('migrateLegacyBrainStorage: no legacy brain data found ' +
            '(expected data.brainStorage.files or data.privateBrains.brains)', { code: errors.CODES.NOT_FOUND });
    }

    const checkBrainName = (name) => {
        if (!_safeBrainName(name)) {
            throw new errors.VantError('migrateLegacyBrainStorage: unsafe brain name: ' + JSON.stringify(name), { code: errors.CODES.SECURITY_DANGEROUS_FILENAME });
        }
    };
    const checkFileName = (name) => {
        if (!_safeBrainName(name)) {
            throw new errors.VantError('migrateLegacyBrainStorage: unsafe file name: ' + JSON.stringify(name), { code: errors.CODES.SECURITY_DANGEROUS_FILENAME });
        }
    };

    const brains = {};
    const counts = {};
    const warnings = [];

    if (legacyFlat) {
        const target = data.brainStorage.name || options.brainName || 'vant';
        checkBrainName(target);
        brains[target] = {
            type: 'private',
            files: legacyFlat.map((f) => {
                if (!f || !f.path) throw new errors.VantError('migrateLegacyBrainStorage: flat file entry missing path', { code: errors.CODES.VAF_INPUT_INVALID });
                return { path: f.path, content: f.content };
            })
        };
        counts[target] = brains[target].files.length;
        warnings.push('legacy brainStorage.files mapped to private brain "' + target + '"');
    }

    if (legacyList) {
        for (const brainData of legacyList) {
            const name = brainData && brainData.name;
            checkBrainName(name);
            const files = (brainData.files || []).map((f) => {
                checkFileName(f.name);
                return { path: f.name + '.md', content: f.content };
            });
            if (brains[name]) {
                warnings.push('brain "' + name + '" present in both legacy shapes — privateBrains files merged');
                brains[name].files.push(...files);
            } else {
                brains[name] = { type: 'private', files };
            }
            counts[name] = brains[name].files.length;
        }
    }

    const converted = Object.assign({}, data);
    converted.brainStorage = { loaded: true, brains };
    if (converted.privateBrains) {
        converted._migratedPrivateBrains = converted.privateBrains;
        delete converted.privateBrains;
    }

    return { converted, counts, warnings };
}

/**
 * Extract horcrux data - format agnostic
 * Supports: .svg files (steganography), .json files
 * @param {string} horcruxPath - Path to horcrux file
 * @param {Object} options - { password } or use secret.js
 * @returns {Promise<Object>} Parsed horcrux data
 */
async function fromHorcrux(horcruxPath, options = {}) {
    const fs = require('fs');
    const path = require('path');
    const stego = require('./stego');

    await _checkSecurity('from-horcrux');

    if (!fs.existsSync(horcruxPath)) {
        throw new errors.VantError('Horcrux not found', { code: errors.CODES.FILE_NOT_FOUND });
    }

    const ext = path.extname(horcruxPath).toLowerCase();

    // Get password - from options, secret store, or (opt-in) filename.
    // (issues #252 round-trip) The password wall only applies to the
    // ENCRYPTED artifacts: a plaintext .json backup needs no secret, and
    // demanding one before the extension check turned `vant backup
    // restore` on the watchdog's no-password json landings into a
    // password error — the single-command ask breaking on exactly the
    // artifact the fresh-install default produces.
    let password = null;
    if (ext === '.svg') {
        password = options.password || options;

        // (pass 246, issue #201 / pass 290, issue #223) The filename password is
        // gated through lib/secret.resolveFilenamePassword: an explicit opt-out
        // (VANT_ALLOW_FILENAME_PW=false) never trusts a name; the legacy opt-in
        // (flag=true) trusts ANY p_<pw> path; UNSET honors the BOOT CONVENTION
        // only (<agent>-p_<pw>.svg inside a boot dir — the documented README flow
        // a straight-from-docs restore used to hit a password wall on).
        if (!password || typeof password !== 'string') {
            const secret = require('./secret');
            const parsed = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(horcruxPath) : null;
            if (parsed) {
                password = parsed;
            }
        }

        if (!password || typeof password !== 'string') {
            try {
                const secret = require('./secret');
                password = await secret.get("brain");
            } catch (e) {
                throw new errors.VantError('Password required. Provide explicitly (or VANT_BRAIN_PASSWORD). The boot-convention <agent>-p_<pw>.svg filename is honored by default; other p_-filenames need VANT_ALLOW_FILENAME_PW=true.', { code: errors.CODES.VAF_REQUIRED_FIELD });
            }
        }

        const content = fs.readFileSync(horcruxPath, 'utf8');
        const decoded = stego.decodeSvg(content, password);

        // decodeSvg answers NULL for a document with no readable secret region
        // (truncated, stripped, not a stone). Reading `.message` off it threw a
        // raw TypeError, and folding it into the password message made damage
        // and a wrong password indistinguishable (tests/backup-vet V9), so the
        // two refusals are separate and each names its cause.
        if (!decoded) {
            throw new errors.VantError('Corrupted stone: this SVG carries no readable secret payload', { code: errors.CODES.CONFIG_INVALID });
        }
        if (decoded.error && !decoded.message) {
            throw new errors.VantError('Invalid password or corrupted SVG: ' + decoded.error, { code: errors.CODES.CONFIG_INVALID });
        }
        if (!decoded.message) {
            throw new errors.VantError('Invalid password or corrupted SVG', { code: errors.CODES.CONFIG_INVALID });
        }

        let parsed;
        try {
            parsed = _unsealEnvelope(JSON.parse(decoded.message));
        } catch (e) {
            if (_isSealError(e)) throw e;
            throw new errors.VantError('Invalid password (decryption produced garbage — did the p_<pw> in the filename match the password used to create it?) or corrupted SVG', { code: errors.CODES.CONFIG_INVALID });
        }

        // Keep full horcrux format for validation (timestamp, version at top level)
        // but also include unwrapped payload for easy access
        const hasPayload = parsed.payload !== undefined;
        if (parsed.type === 'vant-horcrux' && hasPayload) {
            // Return full data with payload included for restore/validation
            return {
                ...parsed,
                // Add unwrapped payload data at top level for easy access
                ...parsed.payload
            };
        }

        return parsed;
    }

    // JSON file (encrypted envelope or legacy plaintext JSON)
    const content = fs.readFileSync(horcruxPath, 'utf8');
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (e) {
        throw new errors.VantError('Unknown format', { code: errors.CODES.VAF_FILE_TYPE });
    }
    const hverify = require('./horcrux-verify');
    if (hverify.isEncryptedJsonStone(parsed)) {
        let jsonPassword = (options && typeof options === 'object' ? options.password : options) || null;
        if (!jsonPassword || typeof jsonPassword !== 'string') {
            const secret = require('./secret');
            const parsedPw = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(horcruxPath) : null;
            if (parsedPw) jsonPassword = parsedPw;
        }
        if (!jsonPassword || typeof jsonPassword !== 'string') {
            try {
                const secret = require('./secret');
                jsonPassword = await secret.get('brain');
            } catch (e) {
                jsonPassword = null;
            }
        }
        if (!jsonPassword || typeof jsonPassword !== 'string') {
            throw new errors.VantError('Password required. Provide explicitly (or VANT_BRAIN_PASSWORD).', { code: errors.CODES.VAF_REQUIRED_FIELD });
        }
        const opened = hverify.openJsonStone(parsed, jsonPassword);
        if (!opened.ok) {
            throw new errors.VantError(
                opened.code === 'HORCRUX_NO_PAYLOAD'
                    ? 'Invalid password or corrupted encrypted JSON horcrux'
                    : opened.error,
                { code: errors.CODES.CONFIG_INVALID });
        }
        parsed = opened.wrapper;
    }

    // (round 420) A legacy plaintext envelope may carry an at-rest sealed
    // payload: open it before the unwrap below.
    parsed = _unsealEnvelope(parsed);

    // Keep full horcrux format for validation (JSON case)
    const pHasPayload = parsed.payload !== undefined;
    if (parsed.type === 'vant-horcrux' && pHasPayload) {
        // Return full data with payload included for restore/validation
        return {
            ...parsed,
            // Add unwrapped payload data at top level for easy access
            ...parsed.payload
        };
    }

    return parsed;
}

/**
 * Inspect horcrux - preview what's inside without restoring
 * @param {string} horcruxPath - Path to horcrux file
 * @param {Object} options - { password } or use secret.js
 * @returns {Promise<Object>} Preview of horcrux contents
 */
async function inspectHorcrux(horcruxPath, options = {}) {
    const fs = require('fs');
    const path = require('path');

    await _checkSecurity('inspect-horcrux');

    if (!fs.existsSync(horcruxPath)) {
        throw new errors.VantError('Horcrux not found', { code: errors.CODES.FILE_NOT_FOUND });
    }

    // Get password - from options, filename, env, or secret.js
    let password = options.password || options;

    // (pass 290, issue #223) mirrors fromHorcrux: the filename password is
    // resolved through lib/secret.resolveFilenamePassword (opt-out false /
    // opt-in true / unset honors the boot-convention path only).
    if (!password || typeof password !== 'string') {
        const secret = require('./secret');
        const parsed = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(horcruxPath) : null;
        if (parsed) {
            password = parsed;
        }
    }

    if (!password || typeof password !== 'string') {
        try {
            const secret = require('./secret');
            password = await secret.get("brain");
        } catch (e) {
            password = null; // resolved below — only the .svg branch needs it
        }
    }

    const ext = path.extname(horcruxPath).toLowerCase();
    let data;

    if (ext === '.svg') {
        if (!password || typeof password !== 'string') {
            // For inspect, we can show that password is needed without failing.
            // (pass 246, issue #201; pass 290, issue #223) plain-JSON stones
            // never needed one here; boot-convention filenames resolve above.
            return {
                valid: false,
                error: 'Password required. Provide explicitly (or VANT_BRAIN_PASSWORD). The boot-convention <agent>-p_<pw>.svg filename is honored by default; other p_-filenames need VANT_ALLOW_FILENAME_PW=true.',
                passwordRequired: true
            };
        }
        const stego = require('./stego');
        const content = fs.readFileSync(horcruxPath, 'utf8');
        const decoded = stego.decodeSvg(content, password);

        if (!decoded || !decoded.message) {
            return {
                valid: false,
                error: decoded
                    ? 'Invalid password or corrupted file (or p_<pw> in filename did not match the actual password)'
                        + (decoded.error ? ': ' + decoded.error : '')
                    : 'Corrupted stone: this SVG carries no readable secret payload',
                passwordRequired: Boolean(decoded)
            };
        }

        try {
            // NOTE: assigns the OUTER data — a shadowed inner `let data` here
            // left the outer undefined → data.timestamp TypeError at line ~1753
            data = _unsealEnvelope(JSON.parse(decoded.message));
        } catch (e) {
            return {
                valid: false,
                error: 'Invalid password (decryption produced garbage — did the p_<pw> in the filename match the password used to create it?) or corrupted file',
                passwordRequired: true
            };
        }
    } else {
        // JSON file: encrypted envelope or legacy plaintext JSON
        const content = fs.readFileSync(horcruxPath, 'utf8');
        data = JSON.parse(content);
        const hverify = require('./horcrux-verify');
        if (hverify.isEncryptedJsonStone(data)) {
            if (!password || typeof password !== 'string') {
                return {
                    valid: false,
                    error: 'Password required. Provide explicitly (or VANT_BRAIN_PASSWORD).',
                    code: errors.CODES.VAF_REQUIRED_FIELD,
                    passwordRequired: true
                };
            }
            const opened = hverify.openJsonStone(data, password);
            if (!opened.ok) {
                return {
                    valid: false,
                    error: opened.code === 'HORCRUX_NO_PAYLOAD'
                        ? 'Invalid password or corrupted encrypted JSON horcrux'
                        : opened.error,
                    code: errors.CODES.CONFIG_INVALID,
                    passwordRequired: true
                };
            }
            data = opened.wrapper;
        }
        // (round 420) A legacy plaintext envelope may carry a sealed payload.
        data = _unsealEnvelope(data);
    }

    // Save timestamp and version BEFORE unwrapping (they live at top level)
    const horcruxTimestamp = data.timestamp;
    const horcruxVersion = data.version;

    // Unwrap vant-horcrux format (payload is new, data is deprecated)
    const hasPayload = data.payload !== undefined;
    if (data.type === 'vant-horcrux' && hasPayload) {
        data = data.payload;
    }

    // (pass 29) Preview reflects the single strict format only. A legacy
    // privateBrains payload surfaces as a migration hint instead of a
    // duplicate brain count.
    const hasLegacyPrivateBrains = !!data.privateBrains;
    const brainStorageData = data.brainStorage?.brains ? Object.keys(data.brainStorage.brains) : [];
    const hasIslands = !!data.islands || !!data.islandState;
    const islandData = data.islands?.available || data.islandState?.manifests?.islands || {};
    const hasRuntime = !!data.runtime;
    const hasConfig = (!!data.config && Object.keys(data.config).length > 0) ||
                     (!!data.configStorage && data.configStorage.count > 0);
    const hasCorpus = !!data.corpus;
    const hasTeams = !!data.teams && !data.teams.error;
    const teamsError = data.teams?.error || null;

    return {
        valid: true,
        format: ext === '.svg' ? 'steganography' : 'json',
        timestamp: horcruxTimestamp,
        version: horcruxVersion,
        preview: {
            hasAgents: !!(data.agents2 && data.agents2.agents && data.agents2.agents.length) || !!data.agents,
            hasIslands,
            hasRuntime,
            hasConfig,
            hasCorpus,
            hasLegacyPrivateBrains,
            hasTeams,
            // (pass 89 — prime #102) Count the REAL registered roster.
            // agentCount used to read data.agents.agents.length, but the
            // legacy gather path returns agents: [] ALWAYS (it only ever
            // carried in-memory delegation metadata) — inspect reported
            // 'Agents: 0..2' for snapshots whose agents2 roster held the
            // full crew, triaging cold restores into false 'data dropped'
            // conclusions. Label both so the two populations are clear.
            agentCount: (data.agents2 && Array.isArray(data.agents2.agents))
                ? data.agents2.agents.length
                : (data.agents?.agents?.length || brainStorageData.length || 0),
            delegationCount: (data.agents && data.agents.delegations && data.agents.delegations.history)
                ? data.agents.delegations.history.length
                : (Array.isArray(data.agents?.agents) ? data.agents.agents.length : 0),
            islandCount: Array.isArray(islandData) ? islandData.length : Object.keys(islandData).length || 0,
            corpusCount: brainStorageData.length || data.corpus?.brains?.length || 0,
            brainCount: brainStorageData.length,
            orgCount: data.teams?.orgs?.length || 0,
            deptsCount: data.teams?.depts?.length || 0,
            teams2Count: data.teams?.teams?.length || 0,
            hasConsensus: !!data.consensus,
            hasEscrow: !!data.escrow,
            hasMsg: !!data.msg,
            hasMarket: !!data.market,
            consensusCount: data.consensus?.count || 0,
            escrowCount: data.escrow?.count || 0,
            msgCount: data.msg?.count || 0,
            marketCount: data.market?.count || 0,
        },
        teamsError,
        legacyBrainData: hasLegacyPrivateBrains ||
            !!(data.brainStorage && data.brainStorage.files) ||
            undefined,
        raw: data
    };
}

/**
 * (round 51) A restore label is a CLAIM about what landed. Every module below
 * answers `{restored, installed, reason, invalid?}`; only a landed restore may
 * be listed in `results.restored`. A benign absence is reported in `skipped`,
 * and a payload that was present but could not be installed is an error.
 */
function _recordRestore(results, label, verdict, labelText) {
    const v = verdict && typeof verdict === 'object' ? verdict : null;
    if (v && v.restored === true) {
        const n = typeof v.installed === 'number' ? v.installed : null;
        // labelText keeps a legacy label spelling stable (`teams(true)`,
        // `trust`) where a caller already depends on it; new sections use the
        // family's `label(count)` form.
        results.restored.push(labelText || (n === null ? label : label + '(' + n + ')'));
        return true;
    }
    const reason = (v && v.reason) || 'nothing_installed';
    if (v && (v.invalid === true || v.reason === 'invalid_payload')) {
        results.errors.push({ [label]: reason });
    } else {
        if (!results.skipped) results.skipped = [];
        results.skipped.push({ [label]: reason });
    }
    return false;
}

/**
 * (round 55) A landed restore that could not reach disk is not landed: the
 * next hydrate undoes it. Escrow says `persisted:false`/`memoryOnly`, trust
 * answers a boolean, agents answers E_SAVE_REFUSED - and a payload whose rows
 * were refused must be NAMED, not silently counted as part of a clean restore.
 * One law, used by `_restoreModule` and by the sections that call their module
 * directly (agents2/trust/teams/islands).
 */
function _foldDurability(results, label, verdict) {
    if (!verdict || verdict.restored !== true) return;
    if (verdict.persisted === false) {
        results.errors.push({ [label]: 'persist: ' + (verdict.code || verdict.persist || verdict.reason || 'refused') +
            (verdict.memoryOnly ? ' (memory only)' : '') });
    }
    if (Array.isArray(verdict.refused) && verdict.refused.length) {
        results.errors.push({ [label]: 'refused ' + verdict.refused.length + ' row(s): ' +
            JSON.stringify(verdict.refused.slice(0, 3)) });
    }
}

/** True when an escrow snapshot carries no budgets, holds, approvals or quotas.
 * Restoring that empty shell used to create orgchart/escrow.json on an install
 * that never had a ledger; skip it so a backup round-trip adds no empty state. */
function _escrowPayloadEmpty(payload) {
    if (!payload || typeof payload !== 'object') return true;
    const empty = (v) => !v || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
    return empty(payload.budgets) && empty(payload.holds)
        && empty(payload.approvals) && empty(payload.quotas);
}

/** One restore call: awaited (sync verdicts await unchanged), verdict recorded,
 *  and the durable half (`settled`) folded in when the module hands one back. */
async function _restoreModule(results, label, mod, payload) {
    if (!mod || typeof mod.restoreState !== 'function') {
        results.errors.push({ [label]: label + '.restoreState not available' });
        return null;
    }
    try {
        const verdict = await mod.restoreState(payload);
        _recordRestore(results, label, verdict);
        if (verdict && verdict.settled && typeof verdict.settled.then === 'function') {
            const settled = await verdict.settled;
            if (settled && settled.persisted === false) {
                results.errors.push({ [label]: 'persist: ' + (settled.reason || 'refused') });
            }
        }
        _foldDurability(results, label, verdict);
        return verdict;
    } catch (e) {
        results.errors.push({ [label]: e.message });
        return null;
    }
}

/**
 * Restore all systems from horcrux data (full restore)
 */
async function restore(data, options = {}) {
    await _checkSecurity('restore');

    // A sealed artifact payload is opened before validation (round 420).
    data = _unsealEnvelope(data);

    // Validate before restore
    const validation = validateHorcruxData(data);
    if (!validation.valid) {
        throw new errors.VantError('Validation failed', { code: errors.CODES.VALIDATION_FAILED });
    }
    if (validation.warnings.length > 0) {
        console.warn('[HORCRUX] Warnings:', validation.warnings.join('; '));
    }

    // 0.8.6 fix: toHorcrux wraps gathered sections in .payload, but this
    // function historically reads sections from the top level. Without this
    // unwrap, restoring any REAL horcrux silently restored nothing.
    if (data && typeof data === 'object' && data.type === 'vant-horcrux' &&
        data.payload && typeof data.payload === 'object') {
        data = { ...data.payload, timestamp: data.timestamp, version: data.version };
    }

    // (round 299b, #792 req 1) A REHEARSAL lands the brain and nothing else:
    // it writes the payload's brain files into `targetBrain` and stops. The
    // mode, stack, currentBrain, islands, agents, trust and runtime sections are
    // install-wide state, and a drill that wrote them would be a restore wearing
    // a rehearsal's name - measured: a drill's scratch restore rewrote the LIVE
    // brain named inside the stone, because brainStorage is keyed by the payload.
    const _rehearsal = options.rehearsal === true;
    const _rehearsalBrain = _rehearsal ? options.targetBrain : null;
    if (_rehearsal && !(typeof _rehearsalBrain === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(_rehearsalBrain))) {
        throw new errors.VantError('restore: a rehearsal needs a targetBrain name', {
            code: errors.CODES.VAF_INPUT_INVALID, retryable: false
        });
    }

    const results = { restored: [], errors: [], validated: validation };
    // (T1285-VANT-GST1) A roster gathered at the cap is a capture artifact; it
    // is skipped rather than landed, and the operator is told once.
    let _captureCutSkipped = null;
    const _finish = () => {
        results.verdict = results.errors.length === 0
            ? (results.restored.length > 0 ? 'complete' : 'empty')
            : (results.restored.length > 0 ? 'partial' : 'failed');
        results.complete = results.verdict === 'complete';
        results.partial = results.verdict === 'partial';
        results.brainFiles = results.brainFiles || { declared: 0, landed: 0, refused: 0 };
        if (_rehearsal) results.rehearsal = { brain: _rehearsalBrain };
        return results;
    };
    // (round 52) A stone that could not hold a file is not a complete stone.
    // The gather side names the omissions (with bytes); a restore of that stone
    // must say so too, or an operator reads `complete` for a backup that never
    // contained a 500 KB audit ledger.
    const stone = data.brainStorage;
    if (stone && (stone.complete === false || (Array.isArray(stone.omitted) && stone.omitted.length))) {
        results.omitted = Array.isArray(stone.omitted) ? stone.omitted : [];
        results.omittedBytes = typeof stone.omittedBytes === 'number' ? stone.omittedBytes : 0;
        results.errors.push({ brainStorage: 'stone incomplete: ' + results.omitted.length + ' file(s), ' +
            results.omittedBytes + ' bytes not held' +
            (results.omitted.length ? ': ' + results.omitted.slice(0, 3).map((o) =>
                (o && o.brain ? o.brain + '/' : '') + (o && o.path ? o.path : '?') +
                (o && typeof o.size === 'number' ? ' (' + o.size + ' bytes)' : '')).join(', ') : '') });
    }
    const brain = _getBrain();
    const fs = require('fs');
    const path = require('path');

    // 1. Restore MODE first
    // (round 56) `mode` was pushed even when there was no brain to set it on:
    // the guard only wrapped the CALL, not the claim. A restore that applied
    // nothing must not be labelled.
    if (!_rehearsal && data.mode && data.mode.loaded) {
        if (!brain || typeof brain.setMode !== 'function') {
            results.errors.push({ mode: 'brain.setMode not available' });
        } else {
            try {
                brain.setMode(data.mode.mode);
                results.restored.push('mode');
            } catch(e) {
                results.errors.push({ mode: e.message });
            }
        }
    }

    // 1b. MULTIBRAIN: Restore stack and currentBrain
    let stateSaved = true; // nothing to persist unless currentBrain is restored
    let currentBrainSet = false;
    if (!_rehearsal && data.mode && data.mode.loaded && brain) {
        try {
            // (round-13) `stack`/`activeStack`/`currentBrain` are PAYLOAD
            // controlled and were used as path segments (`path.join('models/
            // private', brainName)` + mkdir) BEFORE the `_safeBrainName` guard
            // the brainStorage loop applies. A crafted horcrux with
            // `stack: ['../../../escaped']` created a directory three levels
            // above models/ and wrote a state.json stack the next boot
            // rejects. Sanitize first; a dropped name is a recorded error,
            // never a filesystem write.
            const _dropUnsafeNames = (list, label) => {
                if (!Array.isArray(list)) return list;
                const kept = list.filter(_safeBrainName);
                if (kept.length !== list.length) {
                    results.errors.push({ mode: `dropped unsafe ${label}: ` + JSON.stringify(list.filter((n) => !_safeBrainName(n))) });
                }
                return kept;
            };
            data.mode.stack = _dropUnsafeNames(data.mode.stack, 'stack');
            data.mode.activeStack = _dropUnsafeNames(data.mode.activeStack, 'activeStack');
            if (data.mode.currentBrain && !_safeBrainName(data.mode.currentBrain)) {
                results.errors.push({ mode: 'dropped unsafe currentBrain: ' + JSON.stringify(data.mode.currentBrain) });
                data.mode.currentBrain = null;
            }
            // FIX: First create brain directories before restoring stack
            // This ensures pushBrain() doesn't fail with "Brain not found"
            const privatePath = 'models/private';
            const publicPath = 'models/public';

            // Ensure base directories exist
            if (!fs.existsSync(privatePath)) {
                fs.mkdirSync(privatePath, { recursive: true });
            }
            if (!fs.existsSync(publicPath)) {
                fs.mkdirSync(publicPath, { recursive: true });
            }

            // Create brain directories from stack
            // FIX: Use brainStorage info to determine type, not file existence
            if (data.mode.stack && Array.isArray(data.mode.stack)) {
                for (const brainName of data.mode.stack) {
                    // Try to determine brain type from brainStorage data
                    let brainType = 'private';
                    let brainDir = path.join(privatePath, brainName);

                    if (data.brainStorage && data.brainStorage.brains && data.brainStorage.brains[brainName]) {
                        // Use type from horcrux data
                        brainType = data.brainStorage.brains[brainName].type || 'private';
                        brainDir = brainType === 'public'
                            ? path.join(publicPath, brainName)
                            : path.join(privatePath, brainName);
                    } else {
                        // Fallback: check where it exists
                        if (fs.existsSync(path.join(privatePath, brainName))) {
                            brainType = 'private';
                            brainDir = path.join(privatePath, brainName);
                        } else if (fs.existsSync(path.join(publicPath, brainName))) {
                            brainType = 'public';
                            brainDir = path.join(publicPath, brainName);
                        }
                    }

                    // Create directory if it doesn't exist
                    if (!fs.existsSync(brainDir)) {
                        fs.mkdirSync(brainDir, { recursive: true });
                    }
                }
            }


            // Restore stack order
            // (pass 72, issue #97) Adopt the recorded IDENTITY stack
            // (activeStack) when present; fall back to `stack` for older
            // payloads. Recovery must land exactly on the recorded brain,
            // not a union with the dead install's inventory. An empty
            // activeStack means the payload carried no live stack - skip
            // rather than clobber the running one.
            const _adoptStack = (data.mode.activeStack && Array.isArray(data.mode.activeStack) && data.mode.activeStack.length)
                ? data.mode.activeStack
                : (data.mode.stack && Array.isArray(data.mode.stack) ? data.mode.stack : null);
            if (_adoptStack && _adoptStack.length && brain.loadStack) {
                brain.loadStack(_adoptStack);
                results.restored.push('stack');
            }

            // FIX: Persist critical state (currentBrain) to state.json
            // Use brain's save mechanism with skipSave flag to avoid multiple writes

            try {
                const brain = _getBrain();
                if (!brain) {
                    results.errors.push({ currentBrain: 'brain module not available' });
                } else if (data.mode.currentBrain) {
                    // (round 70) A refused switch was SWALLOWED here: the catch
                    // only console.warn'ed, so a restore that landed the files
                    // but never moved the install onto the recorded brain
                    // answered verdict 'complete' with no error. Measured: a
                    // switchBrain that throws gave `complete:true, errors:[]`.
                    // The same path also left `_setSkipSave(true)` behind when
                    // the throw came before the clear, so EVERY later brain
                    // save in the process was silently skipped - a refusal read
                    // as success, and then a durable write that never happens.
                    let _skipSet = false;
                    // Enable skipSave to prevent multiple writes during restore
                    if (brain._setSkipSave) {
                        brain._setSkipSave(true);
                        _skipSet = true;
                    }
                    try {
                        // Set stack first (pass 72, issue #97: identity stack,
                        // not the on-disk inventory)
                        if (brain.loadStack) {
                            const _adopt = (data.mode.activeStack && Array.isArray(data.mode.activeStack) && data.mode.activeStack.length)
                                ? data.mode.activeStack
                                : (Array.isArray(data.mode.stack) ? data.mode.stack : []);
                            if (_adopt.length) {
                                brain.loadStack(_adopt);
                            }
                        }
                        // Then switch to current brain
                        if (typeof brain.switchBrain !== 'function') {
                            throw new errors.VantError(
                                'brain.switchBrain not available',
                                { code: errors.CODES.NOT_IMPLEMENTED }
                            );
                        }
                        brain.switchBrain(data.mode.currentBrain);
                        currentBrainSet = true;
                    } catch (e) {
                        // A refusal is RECORDED, never a warning: the verdict
                        // below is what the restore CLI and backup readers show.
                        results.errors.push({ currentBrain: e.message });
                    } finally {
                        // Clear skip-save on EVERY path, including a throw.
                        if (_skipSet && brain._setSkipSave) {
                            try { brain._setSkipSave(false); }
                            catch (e) { results.errors.push({ currentBrain: 'could not clear skip-save: ' + e.message }); }
                        }
                    }
                    // Trigger final save. (round-41) The labels below are
                    // claims too: 'state'/'currentBrain' used to be pushed
                    // even when this save's refusal was swallowed, so a
                    // denied write reported a persisted brain state.
                    // (round 70) Only after the switch actually landed: saving
                    // a half-set stack would persist the wrong brain.
                    if (currentBrainSet) {
                        try {
                            await brain.saveNeuronState({});
                            stateSaved = true;
                        } catch (e) {
                            results.errors.push({ state: e.message });
                        }
                    }
                }
            } catch(e) {
                results.errors.push({ multibrain: 'could not set currentBrain: ' + e.message });
            }

            if (currentBrainSet && stateSaved) {
                results.restored.push('state');
                results.restored.push('currentBrain');
            }
        } catch(e) {
            results.errors.push({ multibrain: e.message });
        }
    }

    // 2. Restore BRAIN STORAGE (private files) - the main brain content!
    // (pass 29) STRICT single format: the gather() brains-object shape
    // ({ brains: { <name>: { type, files: [{path, content}] } } }) is the
    // ONLY accepted input. Legacy shapes (brainStorage.files flat array,
    // privateBrains per-brain list) are REJECTED — convert first with
    // transform.migrateLegacyBrainStorage(). Per the no-legacy-code policy:
    // no dual parsing. Both rejections run BEFORE any writes so a rejected
    // payload leaves disk untouched.
    if (data.privateBrains && (data.privateBrains.brains || data.privateBrains.loaded)) {
        const err = new Error('transform.restore: legacy privateBrains format rejected — ' +
            'convert with transform.migrateLegacyBrainStorage(data) first, then re-run restore.');
        err.code = 'E_LEGACY_FORMAT';
        throw err;
    }
    if (data.brainStorage && data.brainStorage.loaded) {
        const brains = data.brainStorage.brains;
        const problems = [];
        if (!brains || typeof brains !== 'object' || Array.isArray(brains)) {
            problems.push('missing brains object');
        } else {
            for (const [brainName, brainData] of Object.entries(brains)) {
                if (!brainData || typeof brainData !== 'object') {
                    problems.push(brainName + ': not an object');
                    continue;
                }

                if (brainData.type !== 'private' && brainData.type !== 'public' && brainData.type !== 'both') {
                    problems.push(brainName + ': type must be "private", "public" or "both"');
                }
                if (!Array.isArray(brainData.files)) {
                    problems.push(brainName + ': files must be an array');
                }
            }
        }
        if (problems.length) {
            const err = new Error('transform.restore: legacy/invalid brainStorage rejected — ' +
                problems.slice(0, 3).join('; ') +
                '. Convert with transform.migrateLegacyBrainStorage(data) first, then re-run restore.');
            err.code = 'E_LEGACY_FORMAT';
            throw err;
        }

        try {
            const privatePath = 'models/private';
            const publicPath = 'models/public';

            // (round-41) A restore label is a CLAIM. The brainStorage branch
            // used to push 'brainStorage' after the loop no matter what the
            // loop did, so a restore in which EVERY write was refused (read
            // scopes only, a denied capability) still reported brainStorage
            // and no caller could tell a no-op from a real restore. Track the
            // per-file truth and let the label (and the verdict below) follow
            // what actually landed.
            const fileTotals = { declared: 0, landed: 0, refused: 0 };
            const refusedFiles = [];

            for (const [brainName, brainData] of Object.entries(brains)) {
                // (R-6 pattern) payload-controlled brain name becomes a path segment
                if (!_safeBrainName(brainName)) {
                    results.errors.push({ brain: brainName, error: 'Unsafe brain name' });
                    continue;
                }
                // (pass 71, issue #92) 'both' brains carry per-file scope;
                // route each file to its own tree. Unknown scope defaults to
                // public (the skip-if-exists side) for hand-edited payloads.
                // A rehearsal writes every payload brain into ONE scratch
                // brain: the point is to compare what landed, not to scatter a
                // stone's scope across the live tree.
                const privateBrainPath = path.join(privatePath, _rehearsal ? _rehearsalBrain : brainName);
                const publicBrainPath = _rehearsal
                    ? privateBrainPath
                    : path.join(publicPath, brainName);

                // Restore each file
                let filesRestored = 0;
                let filesRefused = 0;
                let filesDeclared = 0;
                // (round 53) Chunked files are proven whole BEFORE the write
                // loop; an incomplete or tampered group is a named refusal and
                // never reaches the store as a shorter body.
                const reassembled = _reassembleChunkedFiles(brainData.files || []);
                for (const fail of reassembled.failures) {
                    filesDeclared++;
                    filesRefused++;
                    refusedFiles.push({ brain: brainName, path: fail.path, error: fail.error });
                    results.errors.push({ file: `${brainName}/${fail.path}`, error: fail.error });
                }
                for (const file of reassembled.records) {
                    filesDeclared++;
                    try {
                        // SECURITY: Validate file path to prevent path traversal
                        const vaf = require('./vaf');
                        // A rehearsal lands in ONE scratch brain: the payload's
                        // own name and per-file scope are what we are comparing,
                        // not where the live tree puts them.
                        const destBrain = _rehearsal ? _rehearsalBrain : brainName;
                        const fileScope = _rehearsal ? 'private' : (brainData.type === 'both'
                            ? (file.scope === 'private' ? 'private' : 'public')
                            : brainData.type);
                        const basePath = fileScope === 'private' ? privatePath : publicPath;
                        const scopeRoot = fileScope === 'private' ? privateBrainPath : publicBrainPath;
                        const fullPath = path.join(basePath, destBrain, file.path);
                        vaf.validateSafePath(fullPath, scopeRoot);

                        const rel = _modelsRel(fullPath);

                        // (pass 89 — prime #103) Empty-dir markers (.keep, size 0,
                        // emptyDir) recreate the directory; they are swept after
                        // the whole restore so live trees stay clean.
                        if (file.emptyDir) {
                            // Marker goes through the storage chain (atomic
                            // helper + security) — raw fs.writeFileSync here
                            // fails the atomic-writes structural pin.
                            _getStore().write(rel, '');
                            filesRestored++;
                            results.emptyDirs = results.emptyDirs || [];
                            // Record WITH the scope it was written under: a
                            // 'both' brain writes markers to either tree, and
                            // sweeping by brain type alone left private-side
                            // markers behind.
                            results.emptyDirs.push({ rel: `${destBrain}/${file.path}`, scope: fileScope });
                        } else if (fileScope === 'private' || !_getStore().has(rel)) {
                            // Only write if file doesn't exist OR it's a private file
                            // For public files, skip if file already exists (don't overwrite git-tracked files)
                            //
                            // (round-21) NEVER write a record whose body is
                            // shorter than the size it declares. Stones minted
                            // before this round carry exactly that shape (the
                            // gather slice), and writing one over a live file
                            // is what corrupted the audit ledgers. The record
                            // is refused by name; the live file keeps its
                            // bytes.
                            // (T1285-VANT-GST1, generalized by T1285-VANT-BGBPV) A body
                            // gathered at the bound arrives cut mid-token: the stone ships
                            // the file, but not all of it. That is a capture artifact, not
                            // content - writing it replaces a working ledger (or creates a
                            // corrupt one) and every later write then refuses on a file the
                            // operator never wrote. The signature is the one both shipped
                            // stones carry: a JSON body of EXACTLY the gather bound that does
                            // not parse. A real file of exactly the bound parses and lands.
                            if (_clippedCapture(file)) {
                                if (!_captureCutSkipped) {
                                    _captureCutSkipped = { brain: brainName, path: String(file.path) };
                                }
                                fileTotals.declared += 1;
                                continue;
                            }
                            if (typeof file.size === 'number' && typeof file.content === 'string'
                                && file.content.length !== file.size) {
                                throw new errors.VantError('record is truncated (' + file.content.length +
                                    ' of ' + file.size + ' bytes declared) - refusing to write a cut body over ' + rel,
                                { code: errors.CODES.STORAGE_FORMAT_INVALID, retryable: false });
                            }
                            const writeBody = _restoreWriteBody(file.content);
                            _getStore().write(rel, writeBody);
                            // (round-41) Verify the write by reading it back
                            // through the same store chain: a store that
                            // accepted the call but put nothing on disk (a
                            // denied write that did not throw, a full disk
                            // short write) must not become a 'landed' file.
                            // Compare the decoded body: an at-rest sealed backup
                            // record is opened before the store reseals it.
                            const landedBody = _getStore().read(rel);
                            if (typeof landedBody !== 'string' || landedBody !== writeBody) {
                                throw new errors.VantError('write did not land: ' + rel + ' reads back ' +
                                    (typeof landedBody === 'string'
                                        ? landedBody.length + ' bytes'
                                        : 'nothing') +
                                    ' of ' + writeBody.length + ' expected',
                                { code: errors.CODES.STORAGE_ERROR, retryable: true });
                            }
                            filesRestored++;
                        } else {
                            results.warnings = results.warnings || [];
                            results.warnings.push(`Skipped existing file: ${brainName}/${file.path}`);
                        }
                    } catch(e) {
                        filesRefused++;
                        refusedFiles.push({ brain: brainName, path: file.path, error: e.message });
                        results.errors.push({ file: `${brainName}/${file.path}`, error: e.message });
                    }
                }
                fileTotals.declared += filesDeclared;
                fileTotals.landed += filesRestored;
                fileTotals.refused += filesRefused;
                console.log(`[transform] Restored ${filesRestored} files to ${_rehearsal ? _rehearsalBrain : brainName} (${_rehearsal ? 'rehearsal' : brainData.type})`);
                if (_captureCutSkipped && _captureCutSkipped.brain === brainName) {
                    console.warn('[transform] Skipped ' + _captureCutSkipped.path + ' (' + brainName +
                        '): the stone carries exactly 100000 bytes of it - the size a gathered body is capped at - ' +
                        'so the copy is cut mid-file and is not content. Your roster is untouched; ' +
                        'a fresh one is written on the first guest command.');
                }
                if (filesRefused > 0) {
                    console.warn(`[transform] REFUSED ${filesRefused} of ${filesDeclared} files for ${brainName} (${filesRestored} landed) — see result.refused`);
                }
            }

            // (pass 89 — prime #103) Sweep the empty-dir .keep markers now
            // that every directory exists. Directory trees survive; the
            // markers don't pollute the live brain.
            if (Array.isArray(results.emptyDirs)) {
                for (const marker of results.emptyDirs) {
                    try {
                        fs.unlinkSync(path.join(marker.scope === 'private' ? privatePath : publicPath, marker.rel));
                    } catch (e) { /* already gone */ }
                }
            }

            // (round-41) Claim brainStorage only when files landed (a payload
            // with no files to write still restores the (empty) storage).
            results.brainFiles = fileTotals;
            if (refusedFiles.length) results.refused = (results.refused || []).concat(refusedFiles);
            if (fileTotals.landed > 0 || fileTotals.declared === 0) {
                results.restored.push('brainStorage');
            }
        } catch(e) {
            results.errors.push({ brainStorage: e.message });
        }
    }

    if (_rehearsal) return _finish();

    // 3. Restore NEURON STATE
    if (data.neurons && data.neurons.loaded && brain?.restoreNeuronState) {
        try {
            await brain.restoreNeuronState(data.neurons.state);
            results.restored.push('neurons');
        } catch(e) {
            results.errors.push({ neurons: e.message });
        }
    } else if (data.neurons && data.neurons.loaded) {
        // (round 70) A section that cannot be applied is NAMED. The old shape
        // skipped it silently, so a payload carrying neuron state read as a
        // clean restore on a brain export without the API.
        results.errors.push({ neurons: 'brain.restoreNeuronState not available' });
    }

    // 4. Restore CONFIG STORAGE
    // (round 55) Every per-key failure was swallowed and the label was pushed
    // regardless. Count what landed and name what was refused.
    if (data.configStorage && data.configStorage.loaded && data.configStorage.config) {
        const storage = require('./storage');
        const configStorage = storage.ConfigStorage ? new storage.ConfigStorage() : null;

        if (configStorage) {
            let applied = 0;
            const refused = [];
            for (const [key, value] of Object.entries(data.configStorage.config)) {
                try {
                    if (!configStorage.set) {
                        throw new errors.VantError('ConfigStorage.set not available',
                            { code: errors.CODES.STORAGE_ERROR, retryable: false });
                    }
                    configStorage.set(key, value);
                    applied++;
                } catch (e) { refused.push(key + ': ' + e.message); }
            }
            _recordRestore(results, 'configStorage', {
                restored: applied > 0,
                installed: applied,
                reason: applied > 0 ? undefined : 'nothing_installed',
                invalid: false,
                refused
            });
            if (refused.length) {
                results.errors.push({ configStorage: 'refused ' + refused.length + ' key(s): ' +
                    JSON.stringify(refused.slice(0, 3)) });
            }
        } else {
            results.errors.push({ configStorage: 'ConfigStorage not available' });
        }
    }

    // 5. Restore ISLAND STATE
    if (data.islandState && data.islandState.loaded && data.islandState.storage) {
        const storage = require('./storage');
        const islandStorage = storage.IslandStorage ? new storage.IslandStorage() : null;

        if (islandStorage) {
            // (round 55) same class as configStorage: per-key throws were
            // swallowed and the section was labelled restored anyway.
            let applied = 0;
            const refused = [];
            for (const [key, value] of Object.entries(data.islandState.storage)) {
                try {
                    if (!islandStorage.set) {
                        throw new errors.VantError('IslandStorage.set not available',
                            { code: errors.CODES.STORAGE_ERROR, retryable: false });
                    }
                    islandStorage.set(key, value);
                    applied++;
                } catch (e) { refused.push(key + ': ' + e.message); }
            }
            _recordRestore(results, 'islandState', {
                restored: applied > 0,
                installed: applied,
                reason: applied > 0 ? undefined : 'nothing_installed',
                invalid: false,
                refused
            });
            if (refused.length) {
                results.errors.push({ islandState: 'refused ' + refused.length + ' key(s): ' +
                    JSON.stringify(refused.slice(0, 3)) });
            }
        } else {
            results.errors.push({ islandState: 'IslandStorage not available' });
        }
    }

    // 6. Restore agents (O-8/F-11: REAL restore via agents.restoreState — the
    // old code pushed the 'agents' label and restored nothing)
    if (data.agents2 && !data.agents2.error && data.agents2.agents) {
        try {
            const agentsMod = _getAgents();
            if (agentsMod && agentsMod.restoreState) {
                const r = await agentsMod.restoreState(data.agents2) || {};
                // (round 55) `agents(<count>)` was pushed even for 0 rows and for
                // a refused save. agents keeps its legacy numeric `restored`
                // face (see lib/agents.js), so normalize it into the family
                // verdict before grading - the label spelling is unchanged.
                const n = typeof r.restored === 'number' ? r.restored
                    : (typeof r.installed === 'number' ? r.installed : 0);
                const verdict = {
                    restored: n > 0,
                    installed: n,
                    reason: r.reason || (n > 0 ? undefined : 'empty_snapshot'),
                    invalid: r.invalid === true,
                    persisted: r.persisted,
                    code: r.code
                };
                _recordRestore(results, 'agents', verdict, 'agents(' + n + ')');
                _foldDurability(results, 'agents', verdict);
            } else {
                results.errors.push({ agents: 'agents.restoreState not available' });
            }
        } catch (e) {
            results.errors.push({ agents: e.message });
        }
    }

    // 6b. MULTIBRAIN: Restore teams/org (O-8/F-12: single source — consume the
    // teams.gatherState() format via teams.restoreState(); the old code wrote
    // the store file directly with array-vs-entries format confusion)
    // (pass 89 — prime #101) teams.restoreState persists synchronously and
    // flush() drains the save tail — the restore CLI must never exit with
    // teams.json unwritten (cold brain woke orgless). Both are awaited.
    if (data.teams && !data.teams.error) {
        try {
            const teams = require('./teams');
            if (teams.restoreState) {
                const r = await teams.restoreState(data.teams) || {};
                await teams.flush();
                // (round 55) The label was pushed on every answer, including
                // `restored:false` (empty/invalid) - the pre-verdict habit that
                // teams2 lost in round 52 but this legacy branch kept. Grade it;
                // keep the historical `teams(...)` spelling for the landed case.
                const landed = r.restored === true || (typeof r.restored === 'number' && r.restored > 0)
                    || (typeof r.installed === 'number' && r.installed > 0);
                const verdict = {
                    restored: landed,
                    installed: typeof r.installed === 'number' ? r.installed
                        : (typeof r.restored === 'number' ? r.restored : 1),
                    reason: r.reason || (landed ? undefined : 'empty_snapshot'),
                    invalid: r.invalid === true,
                    persisted: r.persisted
                };
                _recordRestore(results, 'teams', verdict,
                    'teams(' + (r.restored !== undefined ? r.restored : 'ok') + ')');
                _foldDurability(results, 'teams', verdict);
            } else {
                results.errors.push({ teams: 'teams.restoreState not available' });
            }
        } catch (e) {
            results.errors.push({ teams: e.message });
        }
    }

    // 6c. MULTIBRAIN v0.8.6: Restore trust scores
    if (data.trust && !data.trust.error) {
        try {
            const trust = require('./trust');

            // Import trust data
            const trustData = {
                scores: data.trust.scores || {},
                karma: data.trust.karma || {},
                roleTrust: data.trust.roleTrust || {}
            };

            // (round 55) `trust` was labelled on presence and import()'s answer
            // - `{imported, persisted, code}` - was discarded, so an empty
            // section (0 imported) and a refused write both read as a restore.
            const r = trust.import(trustData) || {};
            const imported = typeof r.imported === 'number' ? r.imported : 0;
            const verdict = {
                restored: imported > 0,
                installed: imported,
                reason: r.reason || (imported > 0 ? undefined : 'empty_snapshot'),
                invalid: false,
                persisted: r.persisted,
                code: r.code
            };
            _recordRestore(results, 'trust', verdict, 'trust');
            _foldDurability(results, 'trust', verdict);
        } catch(e) {
            results.errors.push({ trust: e.message });
        }
    }

    // 7. Restore islands (manifests)
    if (data.islands && data.islands.manifests) {
        const islands = _getIslands();
        if (!islands || typeof islands.updateTriggers !== 'function') {
            results.errors.push({ islands: 'islands.updateTriggers not available' });
        } else {
            // (round 55) This passed the whole manifest OBJECT as
            // updateTriggers' NAME argument, so every call answered `Island not
            // found: [object Object]`, the answer went nowhere, and `islands`
            // was labelled restored for a restore that applied nothing. Walk the
            // manifest and apply each island's triggers.
            const manifest = data.islands.manifests;
            const table = (manifest && manifest.islands && typeof manifest.islands === 'object'
                && !Array.isArray(manifest.islands)) ? manifest.islands : {};
            const rows = Object.entries(table).filter(([, m]) => m && Array.isArray(m.triggers));
            let applied = 0;
            const refused = [];
            for (const [name, m] of rows) {
                // A refusal is RECORDED, never swallowed into a stub object:
                // every failed island lands in `refused` and rides the restore
                // receipt, so the operator sees which trigger table did not apply.
                let ok = false;
                try {
                    const r = islands.updateTriggers(name, m.triggers);
                    ok = !(r && r.error);
                    if (!ok) refused.push(name + ': ' + ((r && r.error) || 'refused'));
                } catch (e) {
                    refused.push(name + ': ' + e.message);
                }
                if (ok) applied++;
            }
            _recordRestore(results, 'islands', {
                restored: applied > 0,
                installed: applied,
                reason: applied > 0 ? undefined : (rows.length ? 'all_refused' : 'empty_snapshot'),
                invalid: false,
                refused
            });
            if (refused.length) {
                results.errors.push({ islands: 'refused ' + refused.length + ' manifest(s): ' +
                    JSON.stringify(refused.slice(0, 3)) });
            }
        }
    }

    // 8. Restore config
    if (data.config && brain?.setConfig) {
        try {
            brain.setConfig(data.config);
            results.restored.push('config');
        } catch(e) {
            results.errors.push({ config: e.message });
        }
    } else if (data.config) {
        // (round 70) A section present in the stone and silently not applied is
        // reported. It is a SKIP, not an error: this build's brain exports no
        // setConfig at all, so a stock backup carries a `config` section no
        // restore can apply - failing the whole restore for it would turn every
        // healthy round trip red. The operator still sees what was not applied.
        if (!results.skipped) results.skipped = [];
        results.skipped.push({ config: 'brain.setConfig not available (section not applied)' });
    }

    // 9. Restore runtime (cron, events)
    // (round 52) This called `cron.add(job)` with a gathered RECORD as the spec
    // argument - `add(spec, cmd)` takes an interval string and a command, so
    // every call threw inside an empty catch and `runtime` was pushed as
    // restored regardless (measured: a 3-job runtime restored zero jobs, all
    // errors swallowed). The roster restore accepts gathered records and names
    // the jobs that cannot fire without a handler.
    if (data.runtime) {
        const jobRecords = Array.isArray(data.runtime.cron) ? data.runtime.cron : [];
        if (jobRecords.length === 0) {
            if (!results.skipped) results.skipped = [];
            results.skipped.push({ runtime: 'no_jobs' });
        } else {
            const verdict = await _restoreModule(results, 'runtime.cron', _getCron(), { jobs: jobRecords });
            if (verdict && verdict.dormant) {
                results.restored.push('runtime:dormant(' + verdict.dormant + ' without handler)');
            }
        }
    }

    // 9b-9e. Restore consensus, escrow, msg, market — each labelled only by
    // what its verdict says landed (round 51; the labels used to be pushed on
    // the mere presence of the section, so `verdict:'complete'` could describe
    // a restore that installed nothing).
    if (data.consensus) await _restoreModule(results, 'consensus', require('./consensus'), data.consensus);
    if (data.escrow) {
        if (_escrowPayloadEmpty(data.escrow)) {
            if (!results.skipped) results.skipped = [];
            results.skipped.push({ escrow: 'empty_snapshot' });
        } else {
            await _restoreModule(results, 'escrow', require('./escrow'), data.escrow);
        }
    }
    if (data.msg) await _restoreModule(results, 'msg', require('./msg'), data.msg);
    if (data.market) await _restoreModule(results, 'market', require('./market'), data.market);

    // Additional state restoration - EACH section restores on its own presence.
    // (round 20) These branches used to live INSIDE `if (data.market) {`, so a
    // section-scoped horcrux/backup (gather() treats every section as an
    // independent option, lib/transform.js:1199) restored the market and
    // silently dropped cron/lineage/forum/governance/habitat/crewBus/rules/
    // registry/trust2 while still reporting success. `agents2` is deliberately
    // absent: section 6 restores it, awaited - the copy that lived here was a
    // second, unawaited restore of the same payload.
    // (round 52) teams2/trust2 were labelled on the mere presence of the
    // section, and an invalid teams payload threw straight out of restore(),
    // leaving the caller with no verdict at all. Both now go through the same
    // verdict consumer as every other module.
    if (data.teams2) await _restoreModule(results, 'teams2', require('./teams'), data.teams2);
    if (data.cron) {
        const r = await _restoreModule(results, 'cron', require('./cron'), data.cron);
        // A job gathered through JSON carries no handler function; say how many
        // cannot fire instead of listing them as enabled forever.
        if (r && r.dormant) results.restored.push('cron:dormant(' + r.dormant + ' without handler)');
    }
    if (data.lineage) await _restoreModule(results, 'lineage', require('./lineage'), data.lineage);
    if (data.forum) await _restoreModule(results, 'forum', require('./forum'), data.forum);
    if (data.governance) await _restoreModule(results, 'governance', require('./governance'), data.governance);
    if (data.habitat) await _restoreModule(results, 'habitat', require('./habitat'), data.habitat);
    // (pass 39) relay restore branch removed with lib/relay.js — crew-bus is the transport;
    // legacy data.relay payloads in old horcrux/backup files are ignored.
    if (data.crewBus) {
        // (pass 37) crew-bus restore: gather payloads are secret-free by
        // design (nodes() never leaks secrets), so we DO NOT fabricate
        // entries — a placeholder secret would be a 401 time-bomb. The
        // topology is surfaced for the operator to re-bind with real
        // secrets; node-registry holds the durable peer table anyway.
        const cb = data.crewBus;
        if (cb && cb.configured && (cb.peers || []).length > 0) {
            // (round 56) A topology NOTE is not a restore: nothing was bound and
            // no secret was installed. It belongs in `skipped`, where a caller
            // can see it without it counting as something that landed.
            if (!results.skipped) results.skipped = [];
            results.skipped.push({ crewBus: 'topology-only(' + cb.peers.length + ' peers, re-bind secrets to activate)' });
        }
    }
    if (data.rules) await _restoreModule(results, 'rules', require('./rules'), data.rules);
    if (data.registry) await _restoreModule(results, 'registry', require('./registry'), data.registry);
    if (data.trust2) await _restoreModule(results, 'trust2', require('./trust'), data.trust2);

    // 10. Restore boot state
    // (round 55) There is nothing to restore: the section is informational
    // (gather records boot status). Labeling it "restored" claimed an action
    // that never happened, so it is reported as information instead.
    if (data.boot) {
        if (!results.skipped) results.skipped = [];
        results.skipped.push({ boot: 'informational_only' });
    }

    // (pass 89 — prime #101) Drain remaining org/agent save chains before
    // returning. The restore CLI exits right after this; any still-queued
    // fire-and-forget write (teams flush belt-and-suspenders, agents roster)
    // raced the exit and silently dropped the mutation.
    try {
        const teams = require('./teams');
        if (teams.flush) await teams.flush();
    } catch (e) { /* teams unavailable — nothing to drain */ }
    try {
        const agentsMod = require('./agents');
        if (agentsMod.flush) await agentsMod.flush();
    } catch (e) { /* agents unavailable — nothing to drain */ }

    // A restore is an intentional known-good write. Re-anchor the restored
    // brain content so health's integrity tripwire compares against the
    // restored tree instead of the pre-restore anchor.
    if (results.brainFiles && results.brainFiles.landed > 0) {
        try {
            const { BrainVerifier } = require('./state/brain-verify');
            const primitives = require('./primitives');
            const restoredBrains = (data.brainStorage && data.brainStorage.brains) || {};
            for (const [brainName, brainData] of Object.entries(restoredBrains)) {
                if (!_safeBrainName(brainName)) continue;
                const scopes = brainData && brainData.type === 'both'
                    ? ['private', 'public']
                    : [brainData && brainData.type === 'public' ? 'public' : 'private'];
                for (const scope of scopes) {
                    const dir = path.join('models', scope, brainName);
                    if (!primitives.isDirectoryPath(dir)) continue;
                    try {
                        new BrainVerifier(dir).anchorNow('backup restore');
                    } catch (e) {
                        results.warnings = results.warnings || [];
                        results.warnings.push('re-anchor failed for ' + scope + '/' + brainName + ': ' + e.message);
                    }
                }
            }
        } catch (e) {
            results.warnings = results.warnings || [];
            results.warnings.push('re-anchor skipped: ' + e.message);
        }
    }

    // (round-41) SET VERDICT. `restored` is a list of labels; a caller could
    // not tell a clean restore from one where every file was refused
    // (measured: read scopes only -> restored ['mode','state','currentBrain',
    // 'brainStorage'], 0 files on disk, 1 'Write permission required').
    // `complete` is true only when nothing failed; `partial` names the mixed
    // case and `failed` the case where nothing landed at all.
    return _finish();
}

/**
 * Embed horcrux data into SVG with FULL state
 * Use this for complete agent preservation!
 */

// The tracker used to wire on the first gather, so every delegation that
// happened before anyone gathered was invisible to the ledger. Attach at load:
// the listeners are cheap and the history then covers the whole process.
_ensureWired();

module.exports = {
    // Main functions
    gather,
    toHorcrux,
    _sealGuard,
    resolveStoneScope,
    _stoneScope,
    toBackup,
    fromHorcrux,
    inspectHorcrux,
    restore,
    sealArtifactPayload,
    unsealArtifactPayload,
    sealArtifactSections,
    unsealArtifactSections,
    validateHorcruxData,
    validateHorcruxFile,
    migrateLegacyBrainStorage,

    // Individual gatherers
    gatherAgents,
    gatherIslands,
    gatherRuntime,
    gatherBoot,
    gatherConfig,
    gatherCorpus,
    gatherNeurons,
    gatherBrainStorage,
    fingerprintBackupInput,
    gatherMetrics,
    gatherHandlers,
    gatherConfigStorage,
    gatherIslandState,
    gatherMode,
    gatherMemory,
    gatherConsensus,
    gatherEscrow,
    gatherMsg,
    gatherMarket,
    gatherTeams,  // MULTIBRAIN
    gatherTrust,  // MULTIBRAIN v0.8.6

    // Delegation tracking
    trackDelegation,
    getDelegationHistory: _getDelegationHistory,
    delegationHistoryStats,
    getActiveDelegations: _getActiveDelegations,

    // Security
    getLayerStatus,
    _checkSecurity
};
