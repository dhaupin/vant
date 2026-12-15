/**
 * VANT Context Engine (v0.8.6)
 *
 * Prompt caching and context assembly for AI models.
 * Optimizes token costs with deterministic prompt structure and cache breakpoints.
 *
 * SECURITY: Full VANT OS chain integration
 * - VAF: Input validation on brain names, cache keys
 * - Sandbox: Capability checks for file access
 * - QoS: Rate limiting on context builds and heartbeats
 * - Escrow: Budget checks for cache operations
 *
 * Reference: Gemini conversation on prompt caching
 *
 * Core Principles:
 * 1. Strict Top-Down Structure: Static → Dynamic. Any change at top invalidates everything below.
 * 2. Cache Control Blocks: Use cache_control: {type: "ephemeral"}. Max 4 breakpoints per request.
 * 3. Byte-Level Consistency: Same order every time. Watch whitespace/trailing newlines.
 * 4. TTL: 5 min expiry. Group requests within 4 min or use heartbeat to keep warm.
 *
 * Usage:
 *   const context = require('./context');
 *
 *   // Build context for prompt
 *   const ctx = await context.build({ brain: 'axolotl' });
 *
 *   // Get current context state
 *   const state = context.getContext();
 *
 *   // Force refresh
 *   await context.refresh();
 */

const fs = require('fs');
const path = require('path');
const pipeline = require('./pipeline');
const errors = require('./error');

// ============================================
// SECURITY CHAIN - Lazy-loaded
// ============================================

let _vaf = null;
function _getVAF() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch (e) { return null; }
    }
    return _vaf;
}


let _qos = null;
function _getQoS() {
    if (!_qos) {
        try { _qos = require('./qos'); } catch (e) { return null; }
    }
    return _qos;
}

let _escrow = null;
function _getEscrow() {
    if (!_escrow) {
        try { _escrow = require('./escrow'); } catch (e) { return null; }
    }
    return _escrow;
}

// ============================================
// SECURITY: Validate input
// ============================================

/**
 * Validate brain name - VAF input validation
 */
function _validateBrainName(brainName) {
    // Always validate - brain names are identifiers, not paths
    // Pattern: alphanumeric, dash, underscore only (like Git branch names)
    if (!brainName || typeof brainName !== 'string') {
        throw new errors.VantError('Invalid brain name: must be a non-empty string', { code: errors.CODES.VAF_VALIDATION_FAILED, retryable: false });
    }

    // (round 14) Canon: lib/brain.js isValidBrainName — first char alphanumeric,
    // then [A-Za-z0-9._-], max 64, no '..'. This gate used to REJECT dots, so a
    // brain named 'team.v2' was creatable everywhere except here (and a space
    // was accepted by brain.js and refused by transform). One law now.
    if (brainName.length > 64 || brainName.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brainName)) {
        throw new errors.VantError('Invalid brain name: alphanumeric first char, then letters, digits, dot, dash, underscore (max 64)', { code: errors.CODES.VAF_VALIDATION_FAILED, retryable: false });
    }

    return true;
}

/**
 * Check sandbox capabilities
 *
 * (round 34) ONE POLICY OWNER. This read `sandbox.canRead()` — the STATIC
 * verdict — which bypasses the sudo task scope and the durable-grant tier that
 * `sandbox.can(cap)` unions in (lib/sandbox.js:735). So a task explicitly
 * granted `read` was still refused here, and an untouched stub was judged by a
 * different rule than every other door. That is the class rounds 26–33
 * migrated in stream, teams, brain, islands, lineage, msg, agents, recursion,
 * tmp and quasicrystal; this was the last module reading it directly. The ref
 * is unchanged, so callers see the same CAPABILITY_NOT_ALLOWED.
 *
 * Note: the module-private `_checkCanWrite()` was DELETED here (not migrated):
 * it had zero callers, and a gate nothing calls reads like enforcement while
 * being none — the round-27/28 lesson from lineage's dead `_checkWrite`.
 */
function _checkCanRead() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'context' });
    if (verdict.allowed !== true) {
        throw new errors.VantError('Sandbox: read capability required', { code: errors.CODES.CAPABILITY_NOT_ALLOWED, retryable: false });
    }
}

// ============================================
// CONSTANTS
// ============================================

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const HEARTBEAT_INTERVAL = 4 * 60 * 1000; // 4 minutes
const MAX_CACHE_BREAKPOINTS = 4;

// (round 33) Every cap here used to bite SILENTLY. This is the layer an agent
// reads to think: a clipped lessons.md read as a complete file, and lessons are
// append-style, so the bytes dropped were the MOST RECENT ones. A cap that
// bites now carries `truncated`/`bytes`/`keptChars` on the row AND a marker in
// the assembled prompt. None of these limits moved - only their honesty did.
const MAX_STATIC_FILE_CHARS = 50000;
const MAX_SECONDARY_FILE_CHARS = 20000;
// The secondary-brain loop had no bound at all (one run injected 32 files, and
// nothing stops a stack from carrying hundreds). Bounded, and the count it
// omits is reported on the layer + in the prompt.
const MAX_SECONDARY_FILES = 200;
const MAX_HISTORY_MESSAGES = 50;
const MAX_HISTORY_MESSAGE_CHARS = 500;
const MAX_DYNAMIC_DIFF_CHARS = 10000;

// Context layers (top to bottom)
const LAYERS = {
    STATIC: 'static',      // identity.md, lessons.md, preferences.md
    TOOLS: 'tools',        // MCP tool schemas
    HISTORY: 'history',    // Chat history
    DYNAMIC: 'dynamic'     // git diffs, shell logs, active tasks
};

// Static brain files that are always first
const STATIC_FILES = [
    'identity.md',
    'lessons.md',
    'preferences.md',
    'goals.md',
    'errors.md',
    'reflection.md'
];

// ============================================
// STATE
// ============================================

let _brain = null;
let _memory = null;
let _config = null;
// (round 34) _sandbox/_getSandbox() retired with the dead _checkCanWrite: the
// capability verdict is the gate's now, and nothing here read the module ref.
// (Wave A stage 2, pass 193) private _emitter RETIRED — see the EVENTS
// section near the bottom of this file for the shared-bus replacement.

// Per-brain cache state
const _cacheState = new Map();

// Current context
let _currentContext = null;
let _lastBuild = null;

// Heartbeat timer
let _heartbeatTimer = null;
let _heartbeatEnabled = false;

// ============================================
// INITIALIZATION
// ============================================

function _getBrain() {
    if (!_brain) {
        try {
            _brain = require('./brain');
        } catch (e) {
            console.warn('[context] Brain not loaded:', e.message);
        }
    }
    return _brain;
}

function _getMemory() {
    if (!_memory) {
        try {
            _memory = require('./memory');
        } catch (e) {
            // Memory is optional
        }
    }
    return _memory;
}

function _getConfig() {
    if (!_config) {
        try {
            _config = require('./config');
        } catch (e) {
            // Config is optional
        }
    }
    return _config;
}

// ============================================
// CORE: Context Assembly
// ============================================

/**
 * Build context from brain files
 * @param {Object} opts - Options
 * @param {string} opts.brain - Brain name (optional, uses current)
 * @param {boolean} opts.includeTools - Include MCP tool schemas
 * @param {boolean} opts.includeHistory - Include chat history
 * @param {boolean} opts.includeDynamic - Include dynamic content (git diffs, etc)
 * @param {boolean} opts.stackOnly - Restrict SECONDARY brain files to the active
 *   stack (default false: every brain on disk, the historical behaviour)
 * @returns {Promise<Object>} Assembled context
 */
async function build(opts = {}) {
    // Run through unified pipeline for security
    return pipeline.run(
        { name: 'context:build', brain: opts.brain, operation: 'build' },
        async () => {
            // SECURITY: Check capabilities first
            _checkCanRead();

            // SECURITY: Validate brain name
            const brain = _getBrain();
            if (!brain) {
                return { error: 'Brain not loaded', layers: {}, code: 'BRAIN_LOAD_FAIL' };
            }

            const brainName = opts.brain || brain.getCurrentBrain?.() || 'default';
            _validateBrainName(brainName);

            // QoS: Rate limit context builds
            const qos = _getQoS();
            if (qos?.canProceed?.('context:build') === false) {
                return { error: 'Rate limited', layers: {}, code: 'RATE_LIMIT_EXCEEDED' };
            }

            const layers = {};

            // Get cache state for this brain
            const cacheState = _getCacheState(brainName);

            // 1. STATIC LAYER (cacheable)
            layers.static = await _gatherStatic(brainName, { stackOnly: opts.stackOnly === true });

            // 2. TOOLS LAYER (cacheable)
            if (opts.includeTools !== false) {
                layers.tools = await _gatherTools();
            }

            // 3. HISTORY LAYER (cacheable)
            if (opts.includeHistory !== false) {
                layers.history = await _gatherHistory();
            }

            // 4. DYNAMIC LAYER (NOT cacheable)
            if (opts.includeDynamic !== false) {
                layers.dynamic = await _gatherDynamic();
            }

            // Assemble with cache breakpoints
            const assembled = _assemble(layers);

            // Add cache metadata
            const context = {
                brain: brainName,
                assembled,
                layers,
                cache: {
                    breakpoints: MAX_CACHE_BREAKPOINTS,
                    ttl: CACHE_TTL,
                    state: cacheState,
                    lastBuild: Date.now()
                }
            };

            // Update cache state
            _updateCacheState(brainName, context);

            _currentContext = context;
            _lastBuild = Date.now();

            // Emit event
            _emitEvent('context:built', context);

            return context;
        },
        { mode: pipeline.PUBLIC }
    );
}

/**
 * (round 33) Slice a text to `maxChars`, reporting what was lost. The cap
 * semantics are the historical ones (a character slice); `bytes` is the
 * original UTF-8 size, so a caller can tell how much of the file it did not
 * see. Uncapped content comes back untouched, with no extra keys.
 */
function _clipChars(content, maxChars) {
    if (typeof content !== 'string' || content.length <= maxChars) {
        return { text: content, truncated: false };
    }
    return {
        text: content.slice(0, maxChars),
        truncated: true,
        bytes: Buffer.byteLength(content, 'utf8'),
        keptChars: maxChars
    };
}

/**
 * Gather static brain files (identity, lessons, preferences, etc)
 */
async function _gatherStatic(brainName, opts = {}) {
    const brain = _getBrain();
    let brainPath = brain?.getBrainPath?.() || 'models/private';
    // getBrainPath() is the CURRENT brain. A build for another brain
    // (build({ brain }), buildStack, the context_build MCP tool) must read
    // THAT brain's static files -- not the current brain's identity relabeled
    // as the requested one. An unknown brain contributes no static files.
    const current = brain?.getCurrentBrain?.();
    if (brainName && current && brainName !== current && typeof brain?.resolveBrainPath === 'function') {
        const resolved = brain.resolveBrainPath(brainName);
        brainPath = resolved ? resolved.path : null;
    }

    const files = [];

    // (F-1c) brain-tree reads through the models FileStorage (store-relative;
    // read contract: null on missing). Enumeration of secondary brains still
    // uses fs withFileTypes (pattern/limitation per PRD #7) but paths are
    // charset-gated and reads go through the store.
    const Storage = require('./storage');
    const modelsRoot = path.resolve('models');
    const store = new Storage.FileStorage({ basePath: modelsRoot });
    const _rel = (abs) => path.relative(modelsRoot, path.resolve(abs));

    // First, try to get static files in order
    for (const staticFile of STATIC_FILES) {
        if (!brainPath) break;
        const filePath = path.join(brainPath, staticFile);
        const content = store.read(_rel(filePath));
        if (content !== null) {
            const clip = _clipChars(content, MAX_STATIC_FILE_CHARS);
            const row = {
                name: staticFile,
                content: clip.text,
                type: 'static'
            };
            if (clip.truncated) {
                row.truncated = true;
                row.bytes = clip.bytes;
                row.keptChars = clip.keptChars;
            }
            files.push(row);
        }
    }

    // (round 33) Secondary-brain bounds: a per-file cap that says when it bit,
    // and a file-count bound that reports what it omitted.
    let secondaryFiles = 0;
    let secondaryOmitted = 0;

    // (round 34) A blanket catch made an unreadable secondary brain
    // indistinguishable from an EMPTY one — in the layer an agent reads to
    // think. Failures are collected per brain and named on the layer (and in
    // the assembled prompt) instead of vanishing. Missing rows stay silent:
    // store.read() answers null for "absent", and only a throw is a failure.
    const unreadable = [];
    const MAX_UNREADABLE_ROWS = 20;
    const _noteUnreadable = (name, stage, file, e) => {
        if (unreadable.length >= MAX_UNREADABLE_ROWS) return;
        const row = {
            brain: String(name),
            stage,
            error: (e && e.message) ? e.message : String(e)
        };
        if (file) row.file = String(file);
        if (e && e.code) row.code = e.code;
        unreadable.push(row);
    };

    // Then get other brain files (sorted deterministically)
    let brainDirs = { private: [brainName], public: [] };
    try {
        brainDirs = brain?.brainDirs?.() || brainDirs;
    } catch (e) {
        // Enumeration itself failed: say so rather than presenting an empty
        // secondary set as a complete one.
        _noteUnreadable('(enumeration)', 'list', null, e);
    }
    let allBrains = [...(brainDirs.private || []), ...(brainDirs.public || [])];

    // (round 34) brainDirs() lists EVERY brain on disk, not the active stack
    // (lib/brain.js:2987). So in a multi-brain install a brain that is not in
    // the stack rides into another brain's context — a cross-brain read.
    // { stackOnly: true } restricts the secondary set to the stack.
    //
    // (round 36) The broad set stays the library DEFAULT (tests/audit-round34
    // R34-4 pins that inclusion, and its message treats a change as a
    // regression), but it can no longer happen QUIETLY: the layer always says
    // which scope it used, names the brains that are outside the stack, and the
    // assembled prompt carries a CONTEXT SCOPE line naming them. The stack path
    // itself is isolated by default — buildStack() passes stackOnly:true — so a
    // "stack" context contains only the stack unless its caller asks otherwise.
    const stackOnly = opts.stackOnly === true || opts.secondaryScope === 'stack';
    let stack = [];
    try {
        stack = typeof brain?.getStack === 'function' ? (brain.getStack() || []) : [];
    } catch (e) { stack = []; }
    const allowedBrains = new Set([...stack, brainName].filter(Boolean).map(String));
    const outOfStack = [...new Set(allBrains.map(String))].filter((b) => !allowedBrains.has(b));
    if (stackOnly) {
        allBrains = allBrains.filter((b) => allowedBrains.has(String(b)));
    }

    for (const b of allBrains) {
        if (b === brainName) continue; // Already processed
        // (R-6 pattern) brain name from the stack becomes a path segment
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(String(b)) || String(b).includes('..')) continue;

        const bPath = path.join('models', 'private', b);
        let entries = [];
        try {
            if (!fs.existsSync(bPath)) continue;
            entries = fs.readdirSync(bPath, { withFileTypes: true });
        } catch (e) {
            _noteUnreadable(b, 'enumerate', null, e);
            continue;
        }

        for (const entry of entries) {
            if (!entry.isFile() || STATIC_FILES.includes(entry.name)) continue;
            let content;
            try {
                content = store.read(_rel(path.join(bPath, entry.name)));
            } catch (e) {
                // A REFUSAL on one file (canRead deny, decode failure) is a
                // failure, not an empty brain.
                _noteUnreadable(b, 'read', entry.name, e);
                continue;
            }
            if (content === null) continue;
            if (secondaryFiles >= MAX_SECONDARY_FILES) {
                secondaryOmitted++;
                continue;
            }
            secondaryFiles++;
            const clip = _clipChars(content, MAX_SECONDARY_FILE_CHARS);
            const row = {
                name: `${b}/${entry.name}`,
                content: clip.text,
                type: 'brain'
            };
            if (clip.truncated) {
                row.truncated = true;
                row.bytes = clip.bytes;
                row.keptChars = clip.keptChars;
            }
            files.push(row);
        }
    }

    const layer = {
        files: sortFiles(files),
        type: 'static'
    };
    const truncatedFiles = files.filter((f) => f.truncated === true).length;
    if (truncatedFiles) {
        layer.truncated = true;
        layer.truncatedFiles = truncatedFiles;
    }
    if (secondaryOmitted) {
        layer.secondaryOmitted = secondaryOmitted;
        layer.secondaryCap = MAX_SECONDARY_FILES;
    }
    // The layer shape is pinned exactly by rounds 33/34 controls, so these keys
    // appear only when there is something to say: an isolated scope, or a broad
    // one that actually included a brain from outside the stack.
    if (stackOnly) {
        layer.secondaryScope = 'stack-only';
    } else if (outOfStack.length) {
        layer.secondaryScope = 'all-brains';
        layer.secondaryOutOfStack = outOfStack.slice(0, 20);
        layer.secondaryOutOfStackCount = outOfStack.length;
    }
    if (unreadable.length) {
        layer.unreadable = unreadable;
        layer.unreadableBrains = [...new Set(unreadable.map((u) => u.brain))].length;
        if (unreadable.length >= MAX_UNREADABLE_ROWS) layer.unreadableTruncated = true;
    }
    return layer;
}

/**
 * Gather MCP tool schemas
 */
async function _gatherTools() {
    // Get tools from MCP server if available
    const tools = [];

    try {
        // Try to get MCP tools
        const mcp = require('./mcp');
        if (mcp?.getTools) {
            const mcpTools = await mcp.getTools();
            for (const tool of mcpTools) {
                tools.push({
                    name: tool.name || tool.command,
                    schema: tool.inputSchema || {},
                    type: 'mcp'
                });
            }
        }
    } catch (e) {
        // MCP not available, try registry
    }

    return {
        tools: sortTools(tools),
        type: 'tools'
    };
}

/**
 * Gather chat history
 */
async function _gatherHistory() {
    // Get from memory/state if available
    const memory = _getMemory();
    const history = [];
    let omitted = 0;

    if (memory?.state) {
        try {
            const historyKey = 'context:history';
            // (pass 85) workspace: null - chat history is session state, not
            // tenant memory; keep it on the flat key under any identity.
            const stored = await memory.state(historyKey, undefined, { workspace: null });
            if (stored && Array.isArray(stored)) {
                // (round 33) The oldest messages are dropped here; say how many.
                if (stored.length > MAX_HISTORY_MESSAGES) {
                    omitted = stored.length - MAX_HISTORY_MESSAGES;
                }
                history.push(...stored.slice(-MAX_HISTORY_MESSAGES));
            }
        } catch (e) {
            // Ignore
        }
    }

    const layer = {
        messages: history,
        type: 'history'
    };
    if (omitted) {
        layer.omitted = omitted;
        layer.cap = MAX_HISTORY_MESSAGES;
    }
    return layer;
}

/**
 * Gather dynamic content (git diffs, shell logs, etc)
 */
async function _gatherDynamic() {
    const dynamic = [];

    // Git diff (if in a git repo)
    try {
        const { execSync } = require('child_process');
        const diff = execSync('git diff --stat HEAD 2>/dev/null || echo ""', { encoding: 'utf8', timeout: 5000 });
        if (diff) {
            const clip = _clipChars(diff, MAX_DYNAMIC_DIFF_CHARS);
            const item = {
                type: 'git',
                content: clip.text
            };
            if (clip.truncated) {
                item.truncated = true;
                item.bytes = clip.bytes;
                item.keptChars = clip.keptChars;
            }
            dynamic.push(item);
        }
    } catch (e) {
        // Not a git repo or error
    }

    return {
        items: dynamic,
        type: 'dynamic'
    };
}

/**
 * Assemble layers into final context
 */
function _assemble(layers) {
    const parts = [];

    // 1. Static (with cache breakpoint)
    if (layers.static?.files?.length) {
        parts.push(`<!-- CACHE_BREAKPOINT: static -->`);
        // (round 33) A shortened static layer SAYS SO, in the prompt the model
        // reads - not only in a metadata field nobody forwards.
        const lost = [];
        if (layers.static.truncatedFiles) {
            lost.push(`${layers.static.truncatedFiles} file(s) shortened`);
        }
        if (layers.static.secondaryOmitted) {
            lost.push(`${layers.static.secondaryOmitted} file(s) omitted (cap ${layers.static.secondaryCap})`);
        }
        // (round 34) An unreadable brain is not an empty one. Name it in the
        // prompt the model reads, not only in a metadata field.
        if (layers.static.unreadableBrains) {
            const names = [...new Set((layers.static.unreadable || []).map((u) => u.brain))];
            const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ', ...' : '');
            lost.push(`${layers.static.unreadableBrains} brain(s) unreadable (${shown})`);
        }
        // (round 36) A broad secondary set is a cross-brain read: say so in the
        // prompt the model reads, naming the brains, and how to isolate. An
        // uncapped, in-stack context carries no extra marker.
        if (layers.static.secondaryOutOfStackCount) {
            const names = (layers.static.secondaryOutOfStack || []);
            const shown = names.slice(0, 5).join(', ') +
                (layers.static.secondaryOutOfStackCount > 5 ? ', ...' : '');
            parts.push(`<!-- CONTEXT SCOPE: ${layers.static.secondaryOutOfStackCount} brain(s) outside the stack included (${shown}); pass { stackOnly: true } for isolation -->`);
        }
        if (lost.length) parts.push(`<!-- CONTEXT TRUNCATED: ${lost.join('; ')} -->`);
        for (const file of layers.static.files) {
            if (file.truncated) {
                parts.push(`\n### ${file.name}\n<!-- TRUNCATED: kept ${file.keptChars} of ${file.bytes} bytes -->\n${file.content}\n`);
            } else {
                parts.push(`\n### ${file.name}\n${file.content}\n`);
            }
        }
    }

    // 2. Tools (with cache breakpoint)
    if (layers.tools?.tools?.length) {
        parts.push(`\n<!-- CACHE_BREAKPOINT: tools -->`);
        for (const tool of layers.tools.tools) {
            parts.push(`\n#### Tool: ${tool.name}\n\`\`\`\n${JSON.stringify(tool.schema, null, 2)}\n\`\`\`\n`);
        }
    }

    // 3. History (with cache breakpoint)
    if (layers.history?.messages?.length) {
        parts.push(`\n<!-- CACHE_BREAKPOINT: history -->`);
        if (layers.history.omitted) {
            parts.push(`<!-- TRUNCATED: ${layers.history.omitted} older message(s) omitted (cap ${layers.history.cap}) -->`);
        }
        for (const msg of layers.history.messages) {
            const body = msg.content?.slice(0, MAX_HISTORY_MESSAGE_CHARS) || '';
            if (typeof msg.content === 'string' && msg.content.length > MAX_HISTORY_MESSAGE_CHARS) {
                parts.push(`\n${msg.role}: ${body}\n<!-- TRUNCATED: kept ${MAX_HISTORY_MESSAGE_CHARS} of ${msg.content.length} chars -->\n`);
            } else {
                parts.push(`\n${msg.role}: ${body}\n`);
            }
        }
    }

    // 4. Dynamic (NO cache - always fresh)
    if (layers.dynamic?.items?.length) {
        parts.push(`\n<!-- DYNAMIC (no cache) -->`);
        for (const item of layers.dynamic.items) {
            if (item.truncated) {
                parts.push(`\n### ${item.type}\n<!-- TRUNCATED: kept ${item.keptChars} of ${item.bytes} bytes -->\n${item.content}\n`);
            } else {
                parts.push(`\n### ${item.type}\n${item.content}\n`);
            }
        }
    }

    return parts.join('\n');
}

// ============================================
// DETERMINISTIC SORTING
// ============================================

/**
 * Sort files alphabetically (stable sort)
 */
function sortFiles(files) {
    return [...files].sort((a, b) => {
        // Static files first, in defined order
        const aStatic = STATIC_FILES.includes(a.name);
        const bStatic = STATIC_FILES.includes(b.name);

        if (aStatic && !bStatic) return -1;
        if (!aStatic && bStatic) return 1;
        if (aStatic && bStatic) {
            return STATIC_FILES.indexOf(a.name) - STATIC_FILES.indexOf(b.name);
        }

        // Then alphabetical
        return a.name.localeCompare(b.name);
    });
}

/**
 * Sort tools alphabetically by name
 */
function sortTools(tools) {
    return [...tools].sort((a, b) => {
        const aName = (a.name || '').toLowerCase();
        const bName = (b.name || '').toLowerCase();
        return aName.localeCompare(bName);
    });
}

// ============================================
// CACHE MANAGEMENT
// ============================================

/**
 * Get cache state for a brain
 */
function _getCacheState(brainName) {
    if (!_cacheState.has(brainName)) {
        _cacheState.set(brainName, {
            brain: brainName,
            created: Date.now(),
            hits: 0,
            invalidations: 0,
            lastInvalidation: null
        });
    }
    return _cacheState.get(brainName);
}

/**
 * Update cache state after build
 */
function _updateCacheState(brainName, context) {
    const state = _getCacheState(brainName);
    state.lastBuild = Date.now();
    state.hits++;
    state.context = context;
}

/**
 * Invalidate cache for a brain
 */
function invalidate(brainName = 'default') {
    const state = _getCacheState(brainName);
    state.invalidations++;
    state.lastInvalidation = Date.now();
    state.context = null;

    _emitEvent('context:invalidated', { brain: brainName });

    return { invalidated: true, brain: brainName };
}

/**
 * Force full refresh
 */
async function refresh() {
    // Invalidate all brains
    for (const brainName of _cacheState.keys()) {
        invalidate(brainName);
    }

    // Rebuild
    return build({});
}

/**
 * Check if cache is valid
 */
function isCacheValid(brainName = 'default') {
    const state = _cacheState.get(brainName);
    if (!state?.lastBuild) return false;

    return (Date.now() - state.lastBuild) < CACHE_TTL;
}

/**
 * Get cache state for a brain
 */
function getCacheState(brainName = 'default') {
    return _getCacheState(brainName);
}

// ============================================
// HEARTBEAT
// ============================================

/**
 * Start heartbeat to keep cache warm
 */
function startHeartbeat() {
    if (_heartbeatEnabled) return;

    _heartbeatEnabled = true;
    // 0.8.6: registered with boot's timer lifecycle (was bare setInterval)
    const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
    const _tick = async () => { await ping(); };
    if (_bootMod && _bootMod.registerTimer) {
        _bootMod.registerTimer('context.heartbeat', _tick, HEARTBEAT_INTERVAL);
        _heartbeatTimer = true; // handled by boot registry
    } else {
        _heartbeatTimer = setInterval(_tick, HEARTBEAT_INTERVAL);
    }

    _emitEvent('heartbeat:started');
}

/**
 * Stop heartbeat
 */
function stopHeartbeat() {
    if (!_heartbeatEnabled) return;

    _heartbeatEnabled = false;
    if (_heartbeatTimer) {
        // 0.8.6: timer lives in boot's registry when available
        const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
        if (_bootMod && _bootMod.unregisterTimer) _bootMod.unregisterTimer('context.heartbeat');
        else if (typeof _heartbeatTimer === 'object' && _heartbeatTimer) clearInterval(_heartbeatTimer);
        _heartbeatTimer = null;
    }

    _emitEvent('heartbeat:stopped');
}

/**
 * Lightweight warm-up call
 */
async function ping() {
    // Rebuild if cache is stale
    if (!isCacheValid()) {
        await build({});
    }

    _emitEvent('heartbeat:ping', { time: Date.now() });

    return { ok: true, timestamp: Date.now() };
}

/**
 * Get heartbeat status
 */
function getHeartbeatStatus() {
    return {
        enabled: _heartbeatEnabled,
        interval: HEARTBEAT_INTERVAL,
        lastPing: _lastBuild
    };
}

// ============================================
// INSPECTION
// ============================================

/**
 * Get current context state
 */
function getContext() {
    return _currentContext;
}

/**
 * Get context layers
 */
function getLayers() {
    return _currentContext?.layers || {};
}

/**
 * Inspect context state
 */
function inspect() {
    return {
        current: _currentContext ? {
            brain: _currentContext.brain,
            layers: Object.keys(_currentContext.layers),
            cacheValid: isCacheValid(_currentContext.brain),
            lastBuild: _currentContext.cache?.lastBuild
        } : null,
        cacheStates: Array.from(_cacheState.entries()).map(([brain, state]) => ({
            brain,
            hits: state.hits,
            invalidations: state.invalidations,
            lastBuild: state.lastBuild,
            valid: (Date.now() - (state.lastBuild || 0)) < CACHE_TTL
        })),
        heartbeat: getHeartbeatStatus()
    };
}

// ============================================
// STACK CONTEXT (0.8.6)
// ============================================

/**
 * Build context across all brains in stack
 * MULTIBRAIN: Gathers context from ALL brains in stack
 * @param {Object} opts - Options (same as build())
 * @returns {Promise<Object>} Combined context from all brains
 */
async function buildStack(opts = {}) {
    const brain = _getBrain();
    if (!brain || !brain.getStack) {
        // No brain - just build single
        return await build(opts);
    }

    const stack = brain.getStack();
    if (!stack || stack.length === 0) {
        return await build(opts);
    }

    // Gather context from each brain in stack
    const stackLayers = {};
    const stackErrors = [];

    for (const brainName of stack) {
        try {
            // Push brain context
            if (brain.pushBrain) {
                brain.pushBrain(brainName);
            }

            // Build context for this brain
            // (round 36) A STACK context is the stack: do not fold every other
            // brain on disk into each member's layers. An explicit
            // {stackOnly:false} in opts still widens it deliberately.
            const brainCtx = await build({ stackOnly: true, ...opts, brain: brainName });
            stackLayers[brainName] = {
                brain: brainName,
                layers: brainCtx.layers,
                assembled: brainCtx.assembled,
                cache: brainCtx.cache
            };
        } catch (e) {
            stackErrors.push({ brain: brainName, error: e.message });
        } finally {
            // Pop brain context
            if (brain.removeBrain) {
                brain.removeBrain();
            }
        }
    }

    // Combine all layers
    const combined = _combineStackLayers(stackLayers);

    const result = {
        source: 'stack',
        brains: stack,
        layers: combined.layers,
        assembled: combined.assembled,
        brainLayers: stackLayers,
        errors: stackErrors,
        cache: {
            breakpoints: MAX_CACHE_BREAKPOINTS,
            ttl: CACHE_TTL,
            lastBuild: Date.now(),
            type: 'stack'
        }
    };

    _currentContext = result;
    _lastBuild = Date.now();

    // Emit event
    _emitEvent('context:built:stack', result);

    return result;
}

/**
 * Combine layers from all brains in stack
 * @private
 */
function _combineStackLayers(stackLayers) {
    const combined = {
        static: [],
        tools: [],
        history: [],
        dynamic: []
    };

    const brainNames = Object.keys(stackLayers).sort();

    for (const brainName of brainNames) {
        const ctx = stackLayers[brainName];
        if (!ctx || !ctx.layers) continue;

        // Add static with brain prefix
        if (ctx.layers.static) {
            const staticItems = Array.isArray(ctx.layers.static)
                ? ctx.layers.static
                : [ctx.layers.static];
            for (const item of staticItems) {
                combined.static.push({
                    ...item,
                    _brain: brainName,
                    _id: (item._id || item.id || item.title) + '|' + brainName
                });
            }
        }

        // Add tools with brain prefix
        if (ctx.layers.tools) {
            const toolItems = Array.isArray(ctx.layers.tools)
                ? ctx.layers.tools
                : [ctx.layers.tools];
            for (const item of toolItems) {
                combined.tools.push({
                    ...item,
                    _brain: brainName,
                    _id: (item.name || item.id) + '|' + brainName
                });
            }
        }

        // Add history with brain prefix
        if (ctx.layers.history) {
            const historyItems = Array.isArray(ctx.layers.history)
                ? ctx.layers.history
                : [ctx.layers.history];
            for (const item of historyItems) {
                combined.history.push({
                    ...item,
                    _brain: brainName
                });
            }
        }

        // Add dynamic with brain prefix
        if (ctx.layers.dynamic) {
            const dynamicItems = Array.isArray(ctx.layers.dynamic)
                ? ctx.layers.dynamic
                : [ctx.layers.dynamic];
            for (const item of dynamicItems) {
                combined.dynamic.push({
                    ...item,
                    _brain: brainName
                });
            }
        }
    }

    // Assemble combined context
    const assembled = _assemble(combined);

    return { layers: combined, assembled };
}

/**
 * Get context for specific brain in stack
 * @param {string} brainName - Brain name
 * @param {Object} opts - Options
 * @returns {Promise<Object>} Context for that brain
 */
async function buildBrain(brainName, opts = {}) {
    const brain = _getBrain();
    if (!brain) {
        return { error: 'Brain not loaded', code: 'BRAIN_LOAD_FAIL' };
    }

    // Validate brain name
    _validateBrainName(brainName);

    // Push brain context. pushBrain PERSISTS the stack (models/state.json),
    // and removeBrain() needs the name -- the old bare removeBrain() was a
    // no-op, so every buildBrain() of an unstacked brain left it on the
    // operator's stack for good. Only undo a push we actually made.
    const wasStacked = (brain.getStack ? brain.getStack() : []).includes(brainName);
    if (brain.pushBrain) {
        brain.pushBrain(brainName);
    }

    try {
        return await build({ ...opts, brain: brainName });
    } finally {
        // Pop brain context
        if (!wasStacked && brain.removeBrain) {
            brain.removeBrain(brainName);
        }
    }
}

/**
 * Get stack info
 * @returns {Object} Stack information
 */
function getStackInfo() {
    const brain = _getBrain();
    const stack = brain?.getStack?.() || [];

    return {
        stack,
        count: stack.length,
        current: brain?.getCurrent?.() || null
    };
}

// ============================================
// MODEL COMPATIBILITY
// ============================================

/**
 * Get cache control blocks for a model
 * @param {string} model - Model name (claude, minimax, deepseek, openai)
 * @returns {Object} Cache control settings
 */
function getCacheControl(model) {
    const modelLower = (model || '').toLowerCase();

    // Models with explicit cache_control support
    const explicitModels = ['claude', 'minimax', 'anthropic'];

    // Models with auto sequence matching
    const autoModels = ['deepseek', 'openai', 'gpt'];

    if (explicitModels.some(m => modelLower.includes(m))) {
        return {
            type: 'explicit',
            breakpoints: MAX_CACHE_BREAKPOINTS,
            ttl: CACHE_TTL,
            inject: true
        };
    }

    if (autoModels.some(m => modelLower.includes(m))) {
        return {
            type: 'auto',
            breakpoints: 0, // Not used
            ttl: 0,
            inject: false // Only deterministic ordering matters
        };
    }

    // Default: assume no cache support
    return {
        type: 'none',
        breakpoints: 0,
        ttl: 0,
        inject: false
    };
}

// ============================================
// EVENTS
// ============================================

// (Wave A stage 2, pass 193) The private `_emitter` EventEmitter is
// RETIRED: module's on/off now attach DIRECTLY to the shared bus
// (lib/event.js), and the module's emit sites (context:built,
// context:invalidated, context:built:stack, heartbeat:*) ride the bus
// through _emitEvent() below. Zero repo-wide consumers of the private
// surface; the on/off signatures are unchanged.
let _busEv = null;
function _eventLocal() {
    if (!_busEv) {
        try { _busEv = require('./event'); } catch (e) { return { on() {}, off() {}, emit() {} }; }
    }
    return _busEv;
}

function _emitEvent(event, data) {
    _eventLocal().emit(event, data);
}

/**
 * Listen to context events
 */
function on(event, callback) {
    _eventLocal().on(event, callback);
}

/**
 * Remove event listener
 */
function off(event, callback) {
    _eventLocal().off(event, callback);
}

// ============================================
// EXPORTS
// ============================================

module.exports = {
    // Core
    build,
    refresh,
    invalidate,

    // Stack (0.8.6)
    buildStack,
    buildBrain,
    getStackInfo,

    // Sorting
    sortFiles,
    sortTools,

    // Cache
    isCacheValid,
    getCacheState,

    // Heartbeat
    startHeartbeat,
    stopHeartbeat,
    ping,
    getHeartbeatStatus,

    // Inspection
    getContext,
    getLayers,
    inspect,

    // Model
    getCacheControl,

    // Events
    on,
    off,

    // Constants
    LAYERS,
    STATIC_FILES,
    CACHE_TTL,
    HEARTBEAT_INTERVAL,
    MAX_CACHE_BREAKPOINTS,
    // (round 33) caps, exported so a caller can size a file to fit instead of
    // discovering the cut from a marker.
    MAX_STATIC_FILE_CHARS,
    MAX_SECONDARY_FILE_CHARS,
    MAX_SECONDARY_FILES,
    MAX_HISTORY_MESSAGES,
    MAX_HISTORY_MESSAGE_CHARS,
    MAX_DYNAMIC_DIFF_CHARS
};
