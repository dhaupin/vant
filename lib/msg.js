const errors = require('./error');
/**
 * Msg (v0.8.6)
 * Agent-to-agent messaging (unified: Conversation + IPC + Encryption)
 *
 * Messaging layers:
 * - Plain: Default, readable
 * - Encrypt: AES-256-GCM encryption (via encrypt.js)
 *
 * Usage:
 *   const msg = require('./msg');
 *   msg.post(convId, "hello");
 *   msg.post(convId, "secret", { encrypt: true });
 *   msg.send(channel, message);  // IPC-style
 *
 * Configuration (via config.js):
 *   config.get('msg.encrypted')       // Enable encryption (default: true)
 *   config.get('msg.autoEncrypt')     // Auto-detect encryption (default: true)
 */

const vaf = require('./vaf');
const escrow = require('./escrow');
const encrypt = require('./encrypt');
const config = require('./config');
const event = require('./event');
const guard = require('./recursion');  // Unified recursion guard

// msg.maxPublishDepth is documented in config.example.ini and registered in
// ENV_REGISTRY; without this read the publish cap was a knob nothing consulted.
function _publishMaxDepth() {
    try {
        const c = config.get('msg') || {};
        const n = Number(c.maxPublishDepth);
        return Number.isFinite(n) && n > 0 ? n : undefined;
    } catch (e) { return undefined; }
}


// Lazy load sandbox for capability check
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) {}
    }
    return _sandbox;
}

// (round 27) Capability gate. msg was still reading the STATIC sandbox
// verdict (`sb.can('canWrite')`), which is false on an untouched install —
// so a fresh install could not post or read a conversation. The house gate
// (lib/gate.js) allows the untouched stub with ONE advisory and enforces
// once the sandbox is explicitly configured.
let _gate = null;
function _getGate() {
    if (!_gate) {
        try { _gate = require('./gate'); } catch (e) {}
    }
    return _gate;
}

/**
 * Is `capability` allowed? Answers a BOOLEAN: the gate's refusal shape is a
 * truthy {allowed:false} object, and returning that from a `if (!can(...))`
 * site would silently pass every denial.
 */
function _capabilityAllowed(capability) {
    const gate = _getGate();
    if (gate && typeof gate.checkCapability === 'function') {
        return gate.checkCapability(capability, { scope: 'msg' }).allowed === true;
    }
    const sb = _getSandbox();
    if (!sb || typeof sb.can !== 'function') return true;
    if (sb._explicitlyConfigured !== true) return true;
    try { return !!sb.can(capability); } catch (e) { return false; }
}

// Lazy load pipeline for unified security chain (0.8.6)
let _pipeline = null;
function _getPipeline() {
    if (!_pipeline) {
        try { _pipeline = require('./pipeline'); } catch (e) {}
    }
    return _pipeline;
}

function _checkRead(userCtx, resource) {
    const sandbox = _getSandbox();
    if (!_capabilityAllowed('canRead')) {
        throw new errors.VantError('ECAP: read not allowed', { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
    if (userCtx && sandbox && sandbox.rls) {
        // (pass 90) inline sync enforcement — see lib/brain.js _checkRead.
        if (sandbox.rls.assertSync) {
            sandbox.rls.assertSync(userCtx, resource, 'read');
        } else {
            sandbox.rls.checkRead(userCtx, resource, 'read').catch(() => {});
        }
    }
}

// ==================== DEFAULTS ====================
// Default encryption key (should be overridden in production via config)
const DEFAULT_ENCRYPT_KEY = 'vant-msg-default-key-2024';

// ==================== MSG STORAGE ====================
const _conversations = new Map();
const _channels = new Map();  // IPC-style (no history)
// (pass 214) channel -> ownerRef (org:/dept:/team:/agent:<id>) — the
// channel-scope story. Claim-once; unscoped channels are public.
const _channelOwners = new Map();
const _handlers = new Map();   // Channel subscribers

// ==================== PERSISTENCE (pass 37 / prd-vant-os arch A) ====================
// Conversations (bounded message arrays + participants) are the history
// unit; channels are ephemeral IPC by design (never persisted). Snapshot
// serialization converts Sets; hydration restores them. Rules live in
// lib/state-store.js (read-denial throws E_STATE_READ, corruption warns).
const stateStore = require('./state-store');
const MSG_STATE_FILE = 'state/msg-conversations.json';

// (pass 59 / Wave D, labs/prd-mesh.md) Cross-node snapshot bounds. A
// conversation snapshot is a WIRE shape: bounded arrays, bounded content,
// kind-marked so a receiving node can refuse junk before it touches a
// conversation. Bounds mirror the wire posture of agora-sync (a miss or
// a hostile peer cannot flood disk or memory).
const MSG_SNAPSHOT_KIND = 'vant-msg-snapshot';
const MSG_SYNC_MAX_MESSAGES = 200;        // most recent N messages ride the wire
const MSG_SYNC_MAX_PARTICIPANTS = 200;
const MSG_SYNC_MAX_REPLIES = 50;          // per message
const MSG_SYNC_MAX_CONTENT_CHARS = 10000; // matches vaf's max message length
const MSG_SYNC_MAX_META_KEYS = 16;
const MSG_SYNC_MAX_META_VALUE_CHARS = 200;

function _serializeConversations() {
    return Array.from(_conversations.values()).map((c) => ({
        id: c.id,
        messages: c.messages,
        participants: Array.from(c.participants),
        maxMessages: c.maxMessages,
        encryption: c.encryption,
        scope: c.scope || null,
        era: c.era || null,
        task: c.task || null,
        created: c.created,
        lastActivity: c.lastActivity
    }));
}

// (Issue #170 QC) CHANNELS persist. The IPC-style channels Map was memory-
// only: `msg.send('chan', …)` landed in _channels, handlers fired, and the
// process exit dropped every message on the floor — a fresh process's
// `channelMessages()`/stats().channels were always empty (CLI blind, QC
// live-verified). Channels are audit-adjacent state, so they ride the same
// arch-A snapshot as conversations, FIFO-capped per channel.
const MAX_CHANNEL_MESSAGES = 100;

function _serializeChannels() {
    return Array.from(_channels.entries()).map(([channel, messages]) => ({
        channel,
        // (pass 214) the tenant owner rides the snapshot so a channel's
        // scope survives a restart exactly like its messages do.
        owner: _channelOwners.get(channel) || null,
        // FIFO tail only — channels are fire-and-forget, not an archive.
        messages: messages.slice(-MAX_CHANNEL_MESSAGES)
    }));
}

function _applyChannels(data) {
    if (!data || !Array.isArray(data.channels)) return;
    for (const c of data.channels) {
        if (!c || typeof c.channel !== 'string' || !Array.isArray(c.messages)) continue;
        if (_channels.has(c.channel)) continue; // hot state wins
        _channels.set(c.channel, c.messages
            .filter((m) => m && typeof m === 'object')
            .slice(-MAX_CHANNEL_MESSAGES));
        // (pass 214) restore the owner row: an owner persisted under the
        // channel claims the channel again after hydration (only when the
        // live state doesn't already claim it).
        if (typeof c.owner === 'string' && c.owner && !_channelOwners.has(c.channel)) {
            _channelOwners.set(c.channel, c.owner);
        }
    }
}

function _applyConversations(data) {
    if (!data || !Array.isArray(data.conversations)) return;
    for (const c of data.conversations) {
        if (!c || typeof c.id !== 'string' || !Array.isArray(c.messages)) continue;
        if (_conversations.has(c.id)) continue; // in-memory wins (hot state)
        _conversations.set(c.id, {
            id: c.id,
            messages: c.messages.slice(-(typeof c.maxMessages === 'number' ? c.maxMessages : 100)),
            participants: new Set(Array.isArray(c.participants) ? c.participants : []),
            maxMessages: typeof c.maxMessages === 'number' ? c.maxMessages : 100,
            encryption: !!c.encryption,
            scope: c.scope ? c.scope : null,
            // (pass 212, H3) The era/task CONTEXT tag rides the snapshot so
            // a chat thread keeps its era through a server restart.
            era: (typeof c.era === 'string' && c.era) ? c.era : null,
            task: (typeof c.task === 'string' && c.task) ? c.task : null,
            created: c.created || Date.now(),
            lastActivity: c.lastActivity || Date.now()
        });
    }
}

let _msgHydrated = false;
function _hydrate() {
    if (_msgHydrated) return;
    _msgHydrated = true;
    try {
        stateStore.hydrate({ moduleName: 'msg', stateFile: MSG_STATE_FILE, apply: (data) => {
            _applyConversations(data);
            _applyChannels(data);
        } });
    } catch (err) {
        _msgHydrated = false;
        throw err;
    }
}

// Importing the package must not fail under default deny. Hydration retries on
// the first state access, after the caller has configured permissions.
function _hydrateOnLoad() {
    try {
        _hydrate();
    } catch (err) {
        if (process.env.VANT_GATE_QUIET !== '1') {
            try { process.stderr.write('[msg] Load-time hydration deferred: ' + ((err && err.message) || err) + '\n'); } catch (_) { /* warning must never fail import */ }
        }
    }
}

function _delegate(name) {
    return (...args) => {
        _hydrate();
        return defaultMsg[name](...args);
    };
}

// (round 27) RETURN the verdict. state-store answers false (and emits
// state:persist:failed) rather than throwing, so every `try { persist } catch`
// in this file was dead code and a refused write could read as a delivered one.
const MSG_PERSIST_FAILED = 'E_MSG_PERSIST';

function _persistConversations() {
    return stateStore.persist({
        moduleName: 'msg',
        stateFile: MSG_STATE_FILE,
        data: {
            conversations: _serializeConversations(),
            channels: _serializeChannels()
        }
    });
}

// (Issue #170 QC) Channel writes never touched the conversation persist
// path (send() only writes _channels) — give channels their own flush.
function _persistChannels() {
    return _persistConversations();
}

// Hydrate on module load (first import restores conversations).
// Injected Maps (new Msg({ conversations }) in tests) are untouched.
_hydrateOnLoad();

// ==================== SECURITY ====================
// QoS rate limiter (max 500 messages/minute)
// QoS rate limiting for messaging (max 500 posts/minute).
//
// `RateLimiter.check()` is ASYNC (lib/qos.js:170): `if (!_rateLimit.check(key))`
// tested the returned Promise - always truthy - so the advertised cap never
// refused anything. post() is SYNCHRONOUS by contract (bin/msg.js and the
// persistence suites read its return value on the next line), so the gate is a
// synchronous sliding window over the same policy.
const MSG_WINDOW_MS = 60000;
const MSG_MAX_PER_WINDOW = 500;
const _msgHits = [];

function _msgGateRefused(now = Date.now()) {
    const cutoff = now - MSG_WINDOW_MS;
    while (_msgHits.length && _msgHits[0] <= cutoff) _msgHits.shift();
    if (_msgHits.length >= MSG_MAX_PER_WINDOW) return true;
    _msgHits.push(now);
    return false;
}

// ==================== UTILITIES ====================
function generateId(prefix = 'msg') {
    return prefix + '_' + Date.now().toString(36) + encrypt.key(24);
}

// Auto-detect encrypted content
function isEncrypted(content) {
    return typeof content === 'string' && content.startsWith('ENC:');
}

// ==================== SNAPSHOT WIRE HELPERS (pass 59 / Wave D) ====================

/** Shallow-clamp one message to wire bounds. Drops nothing a reader needs: id, author, content, timestamps, bounded metadata/replies. */
function _clampWireMessage(m) {
    if (!m || typeof m !== 'object') return null;
    const out = {
        id: String(m.id || '').slice(0, 120),
        author: String(m.author || 'anonymous').slice(0, 120),
        content: typeof m.content === 'string' ? m.content.slice(0, MSG_SYNC_MAX_CONTENT_CHARS) : '',
        encryption: m.encryption === 'encrypt' ? 'encrypt' : 'plain',
        timestamp: Number.isFinite(m.timestamp) ? m.timestamp : Date.now()
    };
    // Bounded metadata: flat string map only (wire shape; local metadata
    // may carry richer objects — those stay LOCAL, never ride the wire).
    const meta = {};
    if (m.metadata && typeof m.metadata === 'object') {
        for (const k of Object.keys(m.metadata).slice(0, MSG_SYNC_MAX_META_KEYS)) {
            const v = m.metadata[k];
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                meta[k] = typeof v === 'string' ? v.slice(0, MSG_SYNC_MAX_META_VALUE_CHARS) : v;
            }
        }
    }
    out.metadata = meta;
    // Bounded replies (wire shape: id/author/content/timestamp only).
    out.replies = (Array.isArray(m.replies) ? m.replies : []).slice(0, MSG_SYNC_MAX_REPLIES).map((r) => ({
        id: String((r && r.id) || '').slice(0, 120),
        author: String((r && r.author) || 'anonymous').slice(0, 120),
        content: typeof (r && r.content) === 'string' ? r.content.slice(0, MSG_SYNC_MAX_CONTENT_CHARS) : '',
        timestamp: Number.isFinite(r && r.timestamp) ? r.timestamp : Date.now()
    }));
    return out;
}

/** Validate + clamp a wire snapshot. Returns { ok, value?, reason? }. Kind-marked (pass-37 marker convention) — junk never reaches a conversation. */
function _validateSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return { ok: false, reason: 'not_an_object' };
    if (snapshot.kind !== MSG_SNAPSHOT_KIND) return { ok: false, reason: 'bad_kind' };
    if (typeof snapshot.id !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(snapshot.id)) {
        return { ok: false, reason: 'invalid_id' };
    }
    if (!Array.isArray(snapshot.messages)) return { ok: false, reason: 'invalid_messages' };
    if (!Array.isArray(snapshot.participants)) return { ok: false, reason: 'invalid_participants' };
    // Scope: null (unscoped) or a normalizeable scope record — malformed
    // scope REFUSES the snapshot (the receiving node does not guess).
    let scope = null;
    if (snapshot.scope !== null && snapshot.scope !== undefined) {
        scope = require('./scope').normalize(snapshot.scope);
        if (!scope) return { ok: false, reason: 'invalid_scope' };
    }
    const messages = snapshot.messages.slice(-MSG_SYNC_MAX_MESSAGES)
        .map(_clampWireMessage)
        .filter((m) => m && m.id && m.id.length > 0)
        .sort((a, b) => (a.timestamp - b.timestamp) || a.id.localeCompare(b.id));
    // Dedup inside the batch (a sloppy sender must not smuggle a double).
    const seen = new Set();
    const deduped = messages.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
    const participants = snapshot.participants
        .filter((p) => typeof p === 'string' && p.length >= 1 && p.length <= 200)
        .slice(0, MSG_SYNC_MAX_PARTICIPANTS);
    return {
        ok: true,
        value: {
            id: snapshot.id,
            scope,
            messages: deduped,
            participants,
            created: Number.isFinite(snapshot.created) ? snapshot.created : Date.now(),
            lastActivity: Number.isFinite(snapshot.lastActivity) ? snapshot.lastActivity : Date.now()
        }
    };
}

// ==================== CORE MSG CLASS ====================
class Msg {
    constructor(options = {}) {
        this._conversations = options.conversations || _conversations;
        this._channels = options.channels || _channels;
        this._handlers = options.handlers || _handlers;
    }

    // ==================== CONVERSATION API ====================

    /**
     * Create conversation
     */
    create(options = {}) {
        const { id, maxMessages = 100, encryption = false } = options;

        if (id) vaf.check(id, { name: 'conversation id', minLength: 1, maxLength: 100 });

        if (maxMessages !== 100) {
            if (typeof maxMessages !== 'number' || maxMessages < 1 || maxMessages > 1000) {
                throw new errors.VantError('maxMessages must be 1-1000', { code: errors.CODES.INPUT_VALIDATION_FAILED });
            }
        }

        const convId = id || 'conv_' + Date.now().toString(36);

        // (pass 59) Optional scope record (lib/scope.js shape). Recorded on
        // the conversation; ENFORCEMENT stays owner-side (the pass-50 rule)
        // — this is the seam cross-node snapshot legs and the habitat layer
        // gate on. Malformed scope rejects the create loudly.
        let convScope = null;
        if (options.scope !== undefined && options.scope !== null) {
            convScope = require('./scope').normalize(options.scope);
            if (!convScope) {
                throw new errors.VantError('Invalid scope for conversation ' + convId, { code: errors.CODES.INPUT_VALIDATION_FAILED });
            }
        }

        // (pass 212, H3 of #185) Era/task CONTEXT: every chat thread visibly
        // tagged with the era (and optionally the task) it belongs to - the
        // issue's side-panel rule. The context rides the PERSISTED
        // conversation record (the state spine), so a chat survives a server
        // restart WITH its era tag attached.
        let convEra = null;
        if (options.era !== undefined && options.era !== null) {
            const vaf = require('./vaf');
            try { vaf.check(String(options.era), { name: 'conversation era', type: 'string', minLength: 1, maxLength: 100 }); }
            catch (e) { throw new errors.VantError('Invalid era tag for conversation ' + convId + ': ' + e.message, { code: errors.CODES.INPUT_VALIDATION_FAILED }); }
            convEra = String(options.era);
        }
        let convTask = null;
        if (options.task !== undefined && options.task !== null) {
            convTask = String(options.task).slice(0, 200);
        }

        const conversation = {
            id: convId,
            messages: [],
            participants: new Set(),
            maxMessages,
            encryption,
            scope: convScope,
            era: convEra,
            task: convTask,
            created: Date.now(),
            lastActivity: Date.now()
        };

        this._conversations.set(convId, conversation);
        _persistConversations();

        return { id: convId, messages: [] };
    }

    /**
     * Join existing conversation
     */
    join(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) {
            return this.create({ id: convId });
        }
        return conv;
    }

    /**
     * Post message (plain or encrypted, protected by sandbox)
     */
    post(convId, content, options = {}) {
        const {
            author = 'anonymous',
            metadata = {},
            encrypt: doEncrypt = false,      // Explicit encrypt
            forcePlain = false            // Force plain (skip auto-detect)
        } = options;

        // VAF validation
        vaf.check(convId, { name: 'conversation id', minLength: 1, maxLength: 100 });
        vaf.check(content, { name: 'message', minLength: 1, maxLength: 10000 });

        // Check sandbox capability (canWrite for sending messages) through the
        // house gate: a stock install allows with one advisory, an explicitly
        // configured deny refuses typed. (round 27)
        if (!_capabilityAllowed('canWrite')) {
            return { error: 'Sandbox: capability not allowed - canWrite is false', code: 'CAPABILITY_NOT_ALLOWED' };
        }

        // QoS rate limiting (synchronous gate - see MSG_MAX_PER_WINDOW)
        const opKey = 'msg:post:' + convId;
        if (_msgGateRefused()) {
            // (round 117) the 60s window knows its wait from its oldest hit.
            const hint = Math.max(1, Math.ceil((_msgHits[0] + MSG_WINDOW_MS - Date.now()) / 1000));
            return { error: 'Rate limit exceeded for messaging', code: 'RATE_LIMIT_EXCEEDED', opKey, retryAfterSeconds: hint };
        }

        // Escrow quota check
        const quota = escrow.checkQuota(opKey, 1);
        if (!quota.allowed) {
            // (round 118) the gate verdict is classed in the status table
            // (ESCROW_LIMIT -> 429, quota window rule) and checkQuota names the
            // seconds to the reset: carry both instead of dropping them.
            return Object.assign({ error: 'Escrow quota exceeded for: ' + convId, code: 'ESCROW_LIMIT' },
                quota.retryAfterSeconds ? { retryAfterSeconds: quota.retryAfterSeconds } : {});
        }

        const conv = this._conversations.get(convId);
        if (!conv) {
            return { error: 'Conversation not found: ' + convId, code: 'NOT_FOUND' };
        }

        // Determine encryption layer
        let messageContent = content;
        let encryptionLayer = 'plain';

        // Get config settings
        const msgConfig = config.get('msg') || { encrypted: true, autoEncrypt: true };
        const encryptionEnabled = msgConfig.encrypted !== false && doEncrypt;

        if (!forcePlain && encryptionEnabled) {
            // Auto-detect: Check if already encrypted
            if (isEncrypted(content)) {
                encryptionLayer = 'encrypt';
            } else if (doEncrypt) {
                messageContent = 'ENC:' + encrypt.encrypt(content, DEFAULT_ENCRYPT_KEY);
                encryptionLayer = 'encrypt';
            }
        }

        const msgObj = {
            id: generateId('msg'),
            author,
            content: messageContent,
            encryption: encryptionLayer,
            metadata,
            timestamp: Date.now(),
            replies: []
        };

        conv.messages.push(msgObj);

        // Wire to brain: attend conversation
        try {
            const Brain = require('./brain');
            Brain.attend(convId, 0.3);
        } catch (e) {}
        conv.lastActivity = Date.now();

        // Trim if needed
        if (conv.messages.length > conv.maxMessages) {
            conv.messages = conv.messages.slice(-conv.maxMessages);
        }

        const persisted = _persistConversations();

        // Emit event for new message
        event.emit('msg:new', { convId, msg: msgObj });

        if (persisted === false) {
            // The message is visible to THIS process but never reached disk.
            // Answering the plain success shape told an MCP door / a peer that
            // a restart would see it — it would not.
            return {
                error: 'Message stored in memory but not persisted: ' + convId,
                code: MSG_PERSIST_FAILED,
                id: msgObj.id,
                conversation: convId,
                persisted: false
            };
        }

        return { id: msgObj.id, conversation: convId, encryption: encryptionLayer };
    }

    /**
     * Decrypt message (explicit reveal)
     */
    decrypt(messageContent) {
        if (!isEncrypted(messageContent)) {
            return { error: 'Not encrypted', content: messageContent };
        }

        // (F8, #189/A5) Encrypt.decrypt now THROWS on failure instead of
        // returning {error} — the old shape would have smuggled the failure
        // object into `content`. Map the throw to THIS module's own
        // failure envelope so msg's contract is unchanged.
        const encrypted = messageContent.slice(4); // Remove 'ENC:'
        try {
            return { content: encrypt.decrypt(encrypted, DEFAULT_ENCRYPT_KEY) };
        } catch (e) {
            return { error: e.message || 'Decryption failed', content: null };
        }
    }

    /**

    /**
     * Auto-detect and decrypt if encrypted
     */
    revealAuto(messageContent) {
        if (isEncrypted(messageContent)) {
            const result = this.decrypt(messageContent);
            result.layer = 'encrypt';
            return result;
        }

        return { content: messageContent, layer: 'plain' };
    }

    /**
     * Reply to message
     */
    reply(convId, messageId, content, options = {}) {
        const { author = 'anonymous', encrypt: doEncrypt = false } = options;

        const conv = this._conversations.get(convId);
        if (!conv) return { error: 'Conversation not found', code: 'NOT_FOUND' };

        const msg = conv.messages.find(m => m.id === messageId);
        if (!msg) return { error: 'Message not found', code: 'NOT_FOUND' };

        let replyContent = content;
        if (doEncrypt) {
            replyContent = 'ENC:' + encrypt.encrypt(content, DEFAULT_ENCRYPT_KEY);
        }

        const reply = {
            id: generateId('reply'),
            author,
            content: replyContent,
            timestamp: Date.now()
        };

        msg.replies.push(reply);
        _persistConversations();
        return { id: reply.id };
    }

    /**
     * Get messages
     */
    messages(convId, options = {}) {
        if (options.userCtx) {
            _checkRead(options.userCtx, '_msg:messages:' + convId);
        }
        const { limit = 50, since = 0, reveal = false } = options;

        const conv = this._conversations.get(convId);
        if (!conv) return [];

        let msgs = conv.messages;

        if (since > 0) {
            msgs = msgs.filter(m => m.timestamp > since);
        }

        msgs = msgs.slice(-limit);

        // Auto-reveal if requested
        if (reveal) {
            msgs = msgs.map(m => ({
                ...m,
                content: this.revealAuto(m.content).content || m.content
            }));
        }

        return msgs;
    }

    /**
     * Add participant
     */
    addParticipant(convId, participantId) {
        const conv = this._conversations.get(convId);
        if (!conv) return false;
        // (pass 42 live-fire) addParticipant used to be unbounded: every call
        // added to the persisted Set with no validation, so a loop could
        // balloon the conversations file on disk (probe: 600 adds accepted).
        // Validate the id and cap the roster — matches the maxMessages
        // ceiling (1000). Re-adding an existing participant stays idempotent
        // and never trips the cap.
        vaf.check(participantId, { name: 'participant id', type: 'string', minLength: 1, maxLength: 200 });
        if (!conv.participants.has(participantId) && conv.participants.size >= 1000) {
            throw new errors.VantError('conversation participant cap reached (1000)', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        conv.participants.add(participantId);
        _persistConversations();
        return true;
    }

    /**
     * Remove participant
     */
    removeParticipant(convId, participantId) {
        const conv = this._conversations.get(convId);
        if (!conv) return false;
        conv.participants.delete(participantId);
        _persistConversations();
        return true;
    }

    /**
     * Get participants
     */
    participants(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) return [];
        return Array.from(conv.participants);
    }

    /**
     * Get conversation info
     */
    info(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) return null;

        return {
            id: conv.id,
            messageCount: conv.messages.length,
            participantCount: conv.participants.size,
            created: conv.created,
            lastActivity: conv.lastActivity,
            era: conv.era || null,
            task: conv.task || null
        };
    }

    /**
     * (pass 212, H3 of #185) Era rollup for a conversation's side panel:
     * the tagged era (if any) plus its LIVE era state from lib/era.js —
     * open (the era is the one currently folding), closed (archived
     * rollup), or untagged/unknown. Shapes follow the era contract
     * exactly: an OPEN era reports its line-item bucket counts; a CLOSED
     * era reports the light archived record (buckets are compacted away
     * at close, so fabricating counts would be fiction). No args version
     * of era.current() — it takes none.
     */
    eraContext(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) return null;
        if (!conv.era) return { id: conv.id, era: null, task: conv.task || null, eraState: 'untagged', rollup: null };
        const era = require('./era');
        // OPEN: era.current() carries the live record while an era is folding
        // — and it must be THIS conversation's era, not merely "an era is open".
        const cur = (era.current && era.current()) || null;
        if (cur && cur.open && cur.era && cur.era.id === conv.era) {
            const r = cur.era;
            const lines = {};
            for (const f of ['threads', 'spend', 'social', 'stones', 'memory']) {
                lines[f] = Array.isArray(r[f]) ? r[f].length : 0;
            }
            return {
                id: conv.id,
                era: conv.era,
                task: conv.task || null,
                eraState: 'open',
                rollup: {
                    id: r.id || conv.era,
                    intent: r.intent || null,
                    startedAt: r.startedAt || null,
                    integrity: cur.integrity === true,
                    lines,
                    overflow: (r.overflow && typeof r.overflow === 'object') ? { ...r.overflow } : null
                }
            };
        }
        // CLOSED: the light archived record from era.list() (no buckets).
        const archived = (era.list && typeof era.list === 'function')
            ? era.list().find(r => r && r.id === conv.era) : null;
        if (archived) {
            return {
                id: conv.id,
                era: conv.era,
                task: conv.task || null,
                eraState: 'closed',
                rollup: {
                    id: archived.id,
                    intent: archived.intent || null,
                    startedAt: archived.startedAt || null,
                    closedAt: archived.closedAt || null,
                    next: archived.next || null,
                    integrity: archived.integrity === true
                }
            };
        }
        // UNKNOWN: tagged with an era id neither currently open nor archived.
        // Honesty over fiction — the panel sees 'unknown', not invented zeros.
        return { id: conv.id, era: conv.era, task: conv.task || null, eraState: 'unknown', rollup: null };
    }

    /**
     * Delete conversation
     */
    delete(convId) {
        const removed = this._conversations.delete(convId);
        if (removed) _persistConversations();
        return removed;
    }

    /**
     * List all conversations
     */
    list() {
        return Array.from(this._conversations.values()).map(c => ({
            id: c.id,
            messageCount: c.messages.length,
            participantCount: c.participants.size,
            lastActivity: c.lastActivity
        }));
    }

    /**
     * Export conversation
     */
    export(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) return null;

        return {
            id: conv.id,
            messages: conv.messages,
            participants: Array.from(conv.participants),
            exported: Date.now()
        };
    }

    /**
     * (pass 59 / Wave D) The conversation's scope record (or null when
     * unscoped). Sync legs and the habitat layer gate on this; read-only.
     */
    getScope(convId) {
        const conv = this._conversations.get(convId);
        if (!conv) return null;
        return conv.scope ? { ...conv.scope } : null;
    }

    // ==================== CROSS-NODE SNAPSHOTS (pass 59 / Wave D) ====================

    /**
     * Export a conversation as a bounded wire snapshot (prd-mesh §4 Wave D).
     * Mirrors consensus.exportTopic's contract: null for an unknown id, so
     * a pull reply can carry "not found" without a separate shape. The
     * snapshot is MERGE-ONLY on the far side: whatever it carries can only
     * ADD messages to a receiving conversation, never rewrite one.
     *
     * @param {string} convId
     * @returns {object|null} bounded snapshot { kind, id, scope, messages, participants, created, lastActivity, exported }
     */
    exportSnapshot(convId) {
        if (typeof convId !== 'string' || !convId || convId.length > 100) return null;
        const conv = this._conversations.get(convId);
        if (!conv) return null;
        return {
            kind: MSG_SNAPSHOT_KIND,
            id: conv.id,
            scope: conv.scope ? { ...conv.scope } : null,
            messages: (conv.messages || []).slice(-MSG_SYNC_MAX_MESSAGES).map((m) => _clampWireMessage(m)),
            participants: Array.from(conv.participants || []).slice(0, MSG_SYNC_MAX_PARTICIPANTS),
            created: conv.created || Date.now(),
            lastActivity: conv.lastActivity || Date.now(),
            exported: Date.now()
        };
    }

    /**
     * Merge a wire snapshot into local conversations. MERGE-ONLY (the
     * pass-49 invariant, now for msg): only messages the local side has
     * never seen (by id) are adopted — in-memory WINS on any conflict, the
     * wire never edits, reorders, or deletes a local message. Participants
     * UNION in; scope is recorded but NEVER rewritten once a conversation
     * exists locally (a snapshot cannot tighten or loosen a local
     * boundary — scope resolves owner-side). Re-derived locally: created
     * keeps the earlier stamp, lastActivity keeps the later.
     *
     * @param {object} snapshot - as produced by exportSnapshot
     * @returns {object} { merged: boolean, adopted: number, reason?: string }
     */
    mergeSnapshot(snapshot) {
        const s = _validateSnapshot(snapshot);
        if (!s.ok) return { merged: false, adopted: 0, reason: s.reason };
        const wire = s.value;

        const existing = this._conversations.get(wire.id);
        if (!existing) {
            // Adopt the whole conversation: bounds re-clamped locally, scope
            // normalized (already validated), created stays the sender's.
            this._conversations.set(wire.id, {
                id: wire.id,
                messages: wire.messages,
                participants: new Set(wire.participants),
                maxMessages: MSG_SYNC_MAX_MESSAGES,
                encryption: wire.messages.some((m) => m.encryption === 'encrypt'),
                scope: wire.scope,
                created: wire.created,
                lastActivity: wire.lastActivity
            });
            _persistConversations();
            return { merged: true, adopted: wire.messages.length, created: true };
        }

        // Existing conversation: adopt-only-unknown. Local history is truth.
        const known = new Set(existing.messages.map((m) => m.id));
        let adopted = 0;
        for (const m of wire.messages) {
            if (known.has(m.id)) continue;
            existing.messages.push(m);
            known.add(m.id);
            adopted++;
        }
        if (adopted > 0) {
            // Keep sender's ORDER among the adopted batch, but cap locally.
            existing.messages.sort((a, b) => (a.timestamp - b.timestamp) || String(a.id).localeCompare(String(b.id)));
            existing.messages = existing.messages.slice(-existing.maxMessages);
        }
        for (const p of wire.participants) {
            if (!existing.participants.has(p) && existing.participants.size < 1000) {
                existing.participants.add(p);
            }
        }
        if (wire.created < existing.created) existing.created = wire.created;
        if (wire.lastActivity > existing.lastActivity) existing.lastActivity = wire.lastActivity;
        // scope: deliberately untouched. A wire snapshot may not rewrite a
        // local boundary in either direction.
        if (adopted > 0) _persistConversations();
        return { merged: true, adopted };
    }

    // ==================== CHANNEL API (IPC-style) ====================

    /**
     * Send to channel (no history, fire-and-forget).
     * (pass 214) OWNER STAMP-ON-CREATE: options.scopeOwner (an
     * org:/dept:/team:/agent: ref) binds a NEW channel to that tenant when
     * the channel doesn't exist yet — the channel-scope story so msg_list
     * can filter per tenant (the agent_list precedent). On an EXISTING
     * channel the stamp is ignored (ownership is claim-once; explicit
     * rebinding goes through setChannelOwner).
     */
    send(channel, message, options = {}) {
        vaf.check(channel, { name: 'channel', minLength: 1, maxLength: 100 });

        // (round 28) The write capability floor. post() and _checkRead() were
        // gated in round 27; send() and clear() never consulted a capability
        // at all, so a caller under an explicit canWrite:false could still
        // push a channel message and destroy a channel. Gated BEFORE any
        // mutation: no owner stamp, no bucket, no persist, no publish.
        if (!_capabilityAllowed('canWrite')) {
            return { error: 'Sandbox: capability not allowed - canWrite is false', code: 'CAPABILITY_NOT_ALLOWED' };
        }

        // (pass 214) tenant stamp BEFORE the bucket exists — the recorded
        // owner is the window through which guests see the channel.
        if (!this._channels.has(channel) && options.scopeOwner !== undefined && options.scopeOwner !== null) {
            const ref = require('./scope').parseOwner(options.scopeOwner);
            if (!ref || ref.kind === null) {
                throw new errors.VantError('Invalid channel scopeOwner: must be an org:/dept:/team:/agent:<id> ref', { code: errors.CODES.VAF_INPUT_INVALID });
            }
            _channelOwners.set(channel, ref.kind + ':' + ref.id);
        }

        const messages = this._channels.get(channel) || [];
        messages.push({ ...message, timestamp: Date.now() });
        this._channels.set(channel, messages);

        // (Issue #170 QC) atomic-persist the channel so a fresh process
        // can read it (channels were volatile — CLI channels/unread blind).
        // (round 27) persist() answers false instead of throwing, so the old
        // try/catch swallowed every failed write and send() still said true.
        const persisted = _persistChannels();

        // Publish to handlers
        this.publish(channel, message);

        if (persisted === false) {
            return {
                ok: false,
                code: MSG_PERSIST_FAILED,
                delivered: true,
                channel,
                reason: 'channel message was delivered in-process but not persisted; a restart will not see it'
            };
        }

        return true;
    }

    /**
     * Subscribe to channel
     */
    subscribe(channel, handler) {
        const handlers = this._handlers.get(channel) || [];
        handlers.push(handler);
        this._handlers.set(channel, handlers);
    }

    /**
     * Publish (sync handlers with unified recursion guard)
     */
    publish(channel, message) {
        // Prevent infinite publish loops using unified guard.
        // msg.maxPublishDepth (config.example.ini, ENV_REGISTRY) is the more
        // specific knob and wins over the recursion.publish family default.
        const check = guard.check('publish:' + channel, _publishMaxDepth());
        if (!check.allowed) {
            console.warn('[Msg] Publish blocked: ' + channel + ' at depth ' + check.depth);
            return false;
        }

        try {
            const handlers = this._handlers.get(channel) || [];
            for (const h of handlers) {
                try { h(message); } catch (e) {
                    // The handler failure is already isolated; a failing audit write must not
                    // re-enter the publish path (the finally below releases the guard).
                    try { audit.error('Handler error:', e.message); } catch(e) { /* audit best-effort; the handler error is already contained */ }
                }
            }
            return true;
        } finally {
            guard.release('publish:' + channel);
        }
    }

    /**
     * Get channel messages
     */
    channelMessages(channel) {
        return this._channels.get(channel) || [];
    }

    /**
     * (pass 214) The channel's OWNER ref (org:/dept:/team:/agent:<id>) or
     * null when unscoped. Unscoped channels are PUBLIC (the lib/scope
     * normalize() legacy read rule) — every tenant may read them; scoped
     * channels answer visitors through guests.tenantVisible.
     */
    channelOwner(channel) {
        return _channelOwners.get(channel) || null;
    }

    /**
     * (pass 214) Bind a channel to a tenant. Claims an UNOWNED channel
     * (existing buckets included) and refuses to STEAL a differently-owned
     * one — the typed result says so, and the caller decides. Same-owner
     * rebinding is idempotent. Invalid refs fail loud.
     */
    setChannelOwner(channel, ownerRef, _opts = {}) {
        vaf.check(channel, { name: 'channel', minLength: 1, maxLength: 100 });
        const parsed = require('./scope').parseOwner(ownerRef);
        if (!parsed || parsed.kind === null) {
            throw new errors.VantError('setChannelOwner: ownerRef must be an org:/dept:/team:/agent:<id> ref', { code: errors.CODES.VAF_INPUT_INVALID });
        }
        const ref = parsed.kind + ':' + parsed.id;
        const current = _channelOwners.get(channel);
        if (current && current !== ref) {
            return { ok: false, code: 'E_CHANNEL_OWNED', ownerRef: current };
        }
        if (!this._channels.has(channel)) {
            this._channels.set(channel, []);  // reserve the bucket: the owner claim INTRODUCES the channel
        }
        _channelOwners.set(channel, ref);
        const persisted = _persistChannels();
        if (persisted === false) {
            return { ok: false, code: MSG_PERSIST_FAILED, ownerRef: ref, created: !current, applied: true,
                reason: 'channel owner applied in-process but not persisted' };
        }
        return { ok: true, ownerRef: ref, created: !current };
    }

    /**
     * Clear channel
     */
    clear(channel) {
        // (round 28) Clearing destroys a channel (messages, handlers and its
        // owner stamp), so it is a WRITE: same floor as send(), checked
        // before anything is deleted. A refusal leaves the channel intact.
        if (!_capabilityAllowed('canWrite')) {
            return { error: 'Sandbox: capability not allowed - canWrite is false', code: 'CAPABILITY_NOT_ALLOWED' };
        }
        this._channels.delete(channel);
        this._handlers.delete(channel);
        _channelOwners.delete(channel);   // (pass 214) the owner dies WITH the channel, not after it
        // Channels (and owners) persist (issue #170): a clear that never
        // reached disk was undone by the next process's hydrate.
        try { _persistChannels(); } catch (e) { /* persistence must not fail a clear */ }
    }

    // ==================== STATS ====================

    stats() {
        return {
            conversations: this._conversations.size,
            channels: this._channels.size,
            uptime: Date.now()
        };
    }

    // ==================== 0.8.6 PIPELINE-BACKED VARIANTS ====================
    // Async versions of the conversation API that route every call through the
    // unified security pipeline (sandbox -> vaf -> qos -> escrow). New code
    // should prefer these over the sync variants.
    async createSecured(options = {}) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.create(options);
        return pipeline.run(
            { name: 'msg.create', operation: 'write', input: options.id || 'msg:new', options },
            async () => this.create(options),
            { mode: pipeline.PRIVATE }
        );
    }

    async postSecured(convId, content, options = {}) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.post(convId, content, options);
        return pipeline.run(
            { name: 'msg.post', operation: 'write', input: content, convId },
            async () => this.post(convId, content, options),
            { mode: pipeline.PRIVATE }
        );
    }

    async messagesSecured(convId, options = {}) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.messages(convId, options);
        return pipeline.run(
            { name: 'msg.messages', operation: 'read', input: convId, convId },
            async () => this.messages(convId, options),
            { mode: pipeline.PRIVATE }
        );
    }

    async listSecured(options = {}) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.list(options);
        return pipeline.run(
            { name: 'msg.list', operation: 'read', input: 'msg:list', options },
            async () => this.list(options),
            { mode: pipeline.PRIVATE }
        );
    }
}

// ==================== DEFAULT INSTANCE ====================
const defaultMsg = new Msg();

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Read one brain's persisted msg snapshot. The in-memory maps belong to the
 * active brain only, and pushBrain() does not switch getCurrentBrain(), so a
 * stack walk must load each brain's own state file explicitly.
 */
function _brainMessageState(brainName) {
    if (typeof brainName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(brainName)) {
        return { conversations: [], channels: [] };
    }
    try {
        const { store, file } = stateStore.getStore(MSG_STATE_FILE, brainName);
        const raw = store.read(file); // read first: the capability gate runs here
        if (raw === null || raw === undefined) return { conversations: [], channels: [] };
        const data = JSON.parse(raw);
        if (!data || data.kind !== 'vant-protocol-state') return { conversations: [], channels: [] };
        return {
            conversations: Array.isArray(data.conversations) ? data.conversations : [],
            channels: Array.isArray(data.channels) ? data.channels : []
        };
    } catch (e) {
        return { conversations: [], channels: [] };
    }
}

function _storedConversation(c) {
    return c && typeof c === 'object' && !Array.isArray(c)
        && typeof c.id === 'string' && Array.isArray(c.messages);
}

function _storedChannel(c) {
    return c && typeof c === 'object' && !Array.isArray(c)
        && typeof c.channel === 'string' && Array.isArray(c.messages);
}

/**
 * List conversations from all brains in the stack
 * @param {Object} options - Filter options
 * @returns {Array} Combined conversations from all brains
 */
function listStack(_options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        const data = _brainMessageState(brainName);
        for (const c of data.conversations) {
            if (!_storedConversation(c)) continue;
            results.push({
                id: c.id,
                messageCount: c.messages.length,
                participantCount: Array.isArray(c.participants) ? c.participants.length : 0,
                lastActivity: c.lastActivity,
                brain: brainName
            });
        }
    }

    return results;
}

/**
 * Get stats from all brains in the stack
 * @returns {Object} Combined stats
 */
function getStackStats() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        totalConversations: 0,
        totalChannels: 0,
        byBrain: {}
    };

    for (const brainName of stack) {
        const data = _brainMessageState(brainName);
        const conversations = data.conversations.filter(_storedConversation).length;
        const channels = data.channels.filter(_storedChannel).length;
        results.byBrain[brainName] = { conversations, channels };
        results.totalConversations += conversations;
        results.totalChannels += channels;
    }

    return results;
}

/**
 * Get all messages from a conversation across all brains
 * @param {string} conversationId - Conversation ID
 * @param {Object} options - Options
 * @returns {Array} Combined messages from all brains
 */
function getStackMessages(conversationId, options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const { limit = 50, since = 0, reveal = false } = options;
    if (options.userCtx) {
        _checkRead(options.userCtx, '_msg:messages:' + conversationId);
    }
    const results = [];

    for (const brainName of stack) {
        const data = _brainMessageState(brainName);
        const conv = data.conversations.find((c) => _storedConversation(c) && c.id === conversationId);
        if (!conv) continue;
        let msgs = conv.messages.filter((m) => m && typeof m === 'object');
        if (since > 0) msgs = msgs.filter((m) => m.timestamp > since);
        msgs = msgs.slice(-limit);
        if (reveal) {
            msgs = msgs.map((m) => ({
                ...m,
                content: defaultMsg.revealAuto(m.content).content || m.content
            }));
        }
        for (const m of msgs) {
            results.push({ ...m, brain: brainName });
        }
    }

    return results;
}

// ==================== EXPORTS ====================
module.exports = {
    // Class
    Msg,

    // Instance
    defaultMsg,

    // Conversation methods
    create: _delegate('create'),
    join: _delegate('join'),
    post: _delegate('post'),
    reply: _delegate('reply'),
    messages: _delegate('messages'),

    // 0.8.6 pipeline-backed variants
    createSecured: _delegate('createSecured'),
    postSecured: _delegate('postSecured'),
    messagesSecured: _delegate('messagesSecured'),
    listSecured: _delegate('listSecured'),
    addParticipant: _delegate('addParticipant'),
    removeParticipant: _delegate('removeParticipant'),
    participants: _delegate('participants'),
    info: _delegate('info'),
    delete: _delegate('delete'),
    list: _delegate('list'),
    export: _delegate('export'),

    // Decryption methods
    decrypt: _delegate('decrypt'),
    reveal: _delegate('reveal'),
    revealAuto: _delegate('revealAuto'),

    // Channel methods (IPC-style)
    send: _delegate('send'),
    subscribe: _delegate('subscribe'),
    publish: _delegate('publish'),
    channelMessages: _delegate('channelMessages'),
    // (pass 214, channel-scope) owner binding + accessor
    channelOwner: _delegate('channelOwner'),
    setChannelOwner: _delegate('setChannelOwner'),
    clear: _delegate('clear'),

    // (pass 212, H3 of #185) Era-context accessor — the conversation's
    // side-panel rollup (era tag + live/closed era state from lib/era.js)
    eraContext: _delegate('eraContext'),

    // Stats
    stats: _delegate('stats'),

    // Framework interface
    getLayerStatus: () => ({ name: 'Msg', type: 'msg', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true }),
    getStatus: () => { _hydrate(); return { enabled: true, conversations: _conversations.size, channels: _channels.size }; },

    // (pass 37) Persistence seams (tests/ops)
    _persistNow: () => { _hydrate(); return _persistConversations(); },
    _resetHydration: () => { _msgHydrated = false; },
    // (round 14b) memory follows the disk verdict — a refused clear must not
    // report a wipe that the next hydrate resurrects.
    clearState: () => {
        const v = stateStore.clearVerdict(MSG_STATE_FILE);
        if (!v.ok) return false;
        _conversations.clear(); _msgHydrated = true;
        return true;
    },
    _stateFile: MSG_STATE_FILE,

    // (pass 59 / Wave D) Cross-node snapshot legs + scope record seam
    exportSnapshot: (...args) => defaultMsg.exportSnapshot(...args),
    mergeSnapshot: (...args) => defaultMsg.mergeSnapshot(...args),
    getScope: (...args) => defaultMsg.getScope(...args),
    MSG_SYNC_MAX_MESSAGES,
    MSG_SNAPSHOT_KIND,

    // Multibrain Stack
    listStack,
    getStackStats,
    gatherState,
    restoreState,
    getStackMessages
};

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return {
        conversations: Array.from(_conversations.entries()),
        count: _conversations.size,
        gatheredAt: Date.now()
    };
}
function restoreState(data) {
    // (round 51) A restore verdict is a CLAIM about what landed. This answered
    // `restored:true` for null, for a snapshot with no conversations key, and it
    // cleared the live map BEFORE it knew whether the payload could install
    // anything - so an unusable stone emptied the node and called it a restore.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    if (!Array.isArray(data.conversations)) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    _conversations.clear();
    let installed = 0;
    const refused = [];
    for (const entry of data.conversations) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
            refused.push(Array.isArray(entry) ? entry[0] : null);
            continue;
        }
        _conversations.set(entry[0], entry[1]);
        installed++;
    }
    return {
        restored: installed > 0,
        installed,
        conversations: installed,
        cleared: true,
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined
    };
}
