/**
 * Canvas (v0.8.6)
 * WITH EVENT EMISSIONS - painting/sharing emits globally
 * Creative output engine - renders geometry to shareable art
 *
 * Bridges: geometry + theme + sync + consensus
 *
 * Usage:
 *   const canvas = require('./canvas');
 *   await canvas.paintSpiral({ iterations: 6, theme: 'sunset' });
 *   await canvas.share('my-art', { public: true });
 *   await canvas.vote('use_gold_theme');
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

const geo = require('./geometry');
const sync = require('./sync');
const consensus = require('./consensus');
require('./node-registry');
const storage = require('./storage');

const fs = require('fs');
const path = require('path');
const lock = require('./lock');
const brain = require('./brain');
const errors = require('./error');

// Built-in art themes (palette systems)
const PALETTES = {
    ocean: ['#0077B6', '#00B4D8', '#90E0EF', '#CAF0F8', '#03045E'],
    sunset: ['#FF6B6B', '#FFD93D', '#FF8E72', '#FF6F61', '#6B2D5C'],
    forest: ['#2D5A27', '#4A7C59', '#7CB342', '#A5D6A7', '#1B3D17'],
    neon: ['#FF00FF', '#00FFFF', '#FFFF00', '#FF0080', '#8000FF'],
    mono: ['#FFFFFF', '#CCCCCC', '#999999', '#666666', '#333333'],
    gold: ['#FFD700', '#FFC125', '#FFA500', '#DAA520', '#B8860B']
};

function _getPalette(themeName) {
    return PALETTES[themeName] || PALETTES.mono;
}

// Canvas state
let _canvasState = {
    current: null,
    history: [],
    themes: {}
};

// (pass 103) Shared in-process mutex (lib/lock.mutex()) — poison-proof per
// pass 90 — instead of a hand-rolled promise chain.
const _canvasMutex = lock.mutex();

function _withLock(fn) {
    return _canvasMutex.run(fn);
}

/**
 * Get canvas storage paths
 */
function getCanvasPath(isPublic = false) {
    // Brain-scoped via getPublicPath/getBrainPath. Both halves use their own
    // `canvas/` dir: the public half used to resolve to `<public>/boot`, which
    // is the horcrux STONE directory (tracked, hidden from search, scanned by
    // boot for `-p_<pw>.svg`). Writing art there mutated the shipped template,
    // made list({public:true}) report brain backups as artwork, and could be
    // picked up as a decrypt candidate when an art name matched the stone
    // convention.
    const base = isPublic ? brain.getPublicPath() : brain.getBrainPath();
    return path.join(base, 'canvas');
}

/**
 * Ensure canvas directory exists
 */
async function ensureCanvas(isPublic = false) {
    const canvasPath = getCanvasPath(isPublic);
    if (!fs.existsSync(canvasPath)) {
        fs.mkdirSync(canvasPath, { recursive: true });
    }
    return canvasPath;
}

// v0.8.6 fs->storage migration: canvas artifact reads/writes go through
// FileStorage (containment/symlink/VAF/atomic-write) - which also closes the
// previously-unchecked artwork-name traversal hole in save/load/embed.
// Directory enumeration in list() stays on fs (storage.list is pattern-glob
// only) with paths anchored to getCanvasPath(), never caller input.
const _canvasStores = new Map();
function _getStore(isPublic = false) {
    // Key by the resolved canvas path, not the boolean side: a stack walk
    // switches brains between calls and must not reuse the first brain's store.
    const basePath = getCanvasPath(isPublic);
    if (!_canvasStores.has(basePath)) {
        _canvasStores.set(basePath, new storage.FileStorage({ basePath }));
    }
    return _canvasStores.get(basePath);
}

/**
 * Generate a spiral of Penrose tiles
 *
 * @param options: { arms, density, expansion, theme }
 */
async function paintSpiral(options = {}) {
    return _withLock(async () => _paintSpiral(options));
}

async function _paintSpiral(options = {}) {
    const {
        arms = 5,
        density = 0.618,
        expansion = 2.0,
        theme: themeName = 'default'
    } = options;

    // Get theme colors
    const PALETTE = _getPalette(themeName);

    const tiles = [];
        geo.PHI;

    // Generate spiral positions
    for (let arm = 0; arm < arms; arm++) {
        const angleOffset = (arm * Math.PI * 2) / arms;
        let r = 0;

        for (let i = 0; i < 30; i++) {
            const angle = i * density * Math.PI * 2 + angleOffset;
            const tile = geo.getTileAt(Math.cos(angle) * r, Math.sin(angle) * r);

            if (tile) {
                tile.color = PALETTE[i % PALETTE.length];
                tile.arm = arm;
                tile.index = i;
                tiles.push(tile);
            }

            r += expansion / (1 + i * 0.1);
        }
    }

    // Store current state
    _canvasState.current = {
        type: 'spiral',
        options,
        tiles,
        theme: themeName,
        created: Date.now()
    };

    // EVENT: painted
    _emit('canvas:painted', { type: 'spiral', theme: themeName, timestamp: Date.now() });

    return _canvasState.current;
}

/**
 * Generate SVG from current canvas
 */
function toSVG(options = {}) {
    const { width = 800, height = 800, showGrid = false } = options;

    if (!_canvasState.current) {
        return '<svg></svg>';
    }

    const center = width / 2;
    const scale = Math.min(width, height) * 0.4;
    const tiles = _canvasState.current.tiles;

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`;

    // Background
    svg += `<rect width="${width}" height="${height}" fill="#111"/>`;

    // Grid if requested
    if (showGrid) {
        for (let i = 0; i < width; i += 50) {
            svg += `<line x1="${i}" y1="0" x2="${i}" y2="${height}" stroke="#333" stroke-width="0.5"/>`;
            svg += `<line x1="0" y1="${i}" x2="${width}" y2="${i}" stroke="#333" stroke-width="0.5"/>`;
        }
    }

    // Draw tiles
    for (const tile of tiles) {
        const x = center + (tile.x || Math.cos(tile.angleShort || 0)) * scale;
        const y = center + (tile.y || Math.sin(tile.angleShort || 0)) * scale;

        // Simple circle for each tile
        svg += `<circle cx="${x}" cy="${y}" r="${tile.name === 'thick' ? 12 : 8}" fill="${tile.color || '#fff'}" opacity="0.8"/>`;
    }

    svg += '</svg>';
    return svg;
}

/**
 * Save canvas to brain
 *
 * @param name - identifier
 * @param options - { public, format }
 */
async function save(name, options = {}) {
    return _withLock(async () => _save(name, options));
}

async function _save(name, options = {}) {
    const { public: isPublic = false, format = 'svg' } = options;

    if (!_canvasState.current) {
        throw new errors.VantError('Nothing painted. Run paintSpiral() first.', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }

    const canvasPath = await ensureCanvas(isPublic);

    // Generate content
    let content;
    let ext;

    if (format === 'svg') {
        content = toSVG();
        ext = '.svg';
    } else if (format === 'md') {
        content = toMarkdown(name);
        ext = '.md';
    } else {
        throw new errors.VantError('Unknown format: ' + format, { code: errors.CODES.FORMAT_INVALID, retryable: false });
    }

    // Save file through storage layer (validates name, atomic write)
    const store = _getStore(isPublic);
    store.write(name + ext, content);
    const filePath = path.join(canvasPath, name + ext);

    // Also generate NSC9 barcode for this art
    const qc = geo.quasicrystal();
    const barcode = qc.generateBarcodeFromContent('canvas/' + name);
    await geo.store(barcode, {
        name,
        format,
        created: Date.now(),
        options: _canvasState.current.options
    }, getCanvasPath(isPublic));

    return { filePath, format };
}

/**
 * Convert to markdown with embedded image
 */
function toMarkdown(title) {
    const svg = toSVG();
    // toSVG answers an empty document for an unpainted canvas; toMarkdown
    // dereferenced the null state and threw instead of answering the same way.
    const state = _canvasState.current;

    // Inline SVG into markdown
    return `# ${title}

Created: ${new Date().toISOString()}

\`\`\`svg
${svg}
\`\`\`

Themes: ${state ? state.theme : 'none'}
Tiles: ${state ? state.tiles.length : 0}
`;
}

/**
 * Share artwork to public network
 *
 * Uses sync module to push to connected peers
 */
async function share(name, options = {}) {
    return _withLock(async () => _share(name, options));
}

async function _share(name, options = {}) {
    const { force = false } = options;

    // Save locally first, through the UNLOCKED body: _share already runs inside
    // _withLock, and save() would queue on the same mutex behind the task that
    // is waiting for it - the promise never settled (share() hung forever).
    const saved = await _save(name, { public: true });

    // Optionally sync
    if (force) {
        try {
            await sync.pushAll();
            return { ...saved, synced: true };
        } catch (e) {
            return { ...saved, synced: false, error: e.message };
        }
    }

    return { ...saved, synced: false, reason: 'Use force: true to push' };
}

/**
 * Vote on canvas decision
 *
 * @param topic - what to decide
 * @param option - choice
 * @param agentId - your agent ID
 */
async function vote(topic, option, agentId) {
    return consensus.vote('canvas_' + topic, option, agentId);
}

/**
 * Vote using pipeline-secured consensus (0.8.6)
 * Uses unified security chain: sandbox -> vaf -> qos -> escrow
 */
async function voteSecured(topic, option, agentId) {
    return consensus.voteSecured('canvas_' + topic, option, agentId);
}

/**
 * Get artistic decision from consensus
 */
async function getVote(topic) {
    const result = consensus.tally('canvas_' + topic);
    return result;
}

/**
 * List saved artworks
 */
function _listSync(options = {}) {
    const { public: isPublic = false } = options;

    const canvasPath = getCanvasPath(isPublic);
    if (!fs.existsSync(canvasPath)) {
        return [];
    }

    return fs.readdirSync(canvasPath)
        .filter(f => f.endsWith('.svg') || f.endsWith('.md'))
        .map(f => ({
            name: f.replace(/\.(svg|md)$/, ''),
            format: f.endsWith('.svg') ? 'svg' : 'md',
            path: path.join(canvasPath, f)
        }));
}

async function list(options = {}) {
    return _listSync(options);
}

/**
 * Load artwork by name
 */
function _loadSync(name, options = {}) {
    const { public: isPublic = false } = options;
    const store = _getStore(isPublic);

    if (store.has(name + '.svg')) {
        return { format: 'svg', content: store.read(name + '.svg') };
    }

    if (store.has(name + '.md')) {
        return { format: 'md', content: store.read(name + '.md') };
    }

    return null;
}

async function load(name, options = {}) {
    return _loadSync(name, options);
}

/**
 * Apply filter/effect
 *
 * @param name - artwork name
 * @param effect - 'blur', 'glow', etc
 */
async function applyEffect(name, effect) {
    const art = await load(name);
    if (!art) throw new errors.VantError('Not found: ' + name, { code: errors.CODES.STORAGE_NOT_FOUND, retryable: false });

    // Apply effect to SVG content
    let mod = art.content;

    if (effect === 'glow') {
        // Add glow filter
        mod = mod.replace('<svg', `<svg><defs><filter id="glow"><feGaussianBlur stdDeviation="2" result="coloredBlur"/><feMerge><feMergeNode in="coloredBlur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>`);
        mod = mod.replace(/fill="/g, 'filter="url(#glow)" fill="');
    }

    return mod;
}

/**
 * Embed secret message into SVG as hidden data
 * Uses SVG <desc> tag - visible only to those who look
 *
 * @param name - artwork name
 * @param secret - message to embed
 * @param password - optional encryption key
 */
async function embed(name, secret, password, options = {}) {
    // Default side matches save()/load()/list(): a secret must not land in the
    // public tree unless the caller asks for it, and the documented flow
    // (save -> embed -> reveal) only works when the defaults agree.
    const { public: isPublic = false } = options;
    const art = await load(name, { public: isPublic });
    if (!art) throw new errors.VantError('Art not found: ' + name, { code: errors.CODES.STORAGE_NOT_FOUND, retryable: false });

    const stego = require('./stego');

    // Embed using stego's native SVG support
    let svg = stego.encodeSvg(secret, art.content, password);

    // Save the embedded art through storage layer (validates name)
    const store = _getStore(isPublic);
    store.write(name + '.svg', svg);
    const savePath = path.join(getCanvasPath(isPublic), name + '.svg');

    return { embedded: true, name, path: savePath };
}

/**
 * Reveal secret message from artwork
 *
 * @param name - artwork name
 * @param password - decryption key if needed
 */
async function reveal(name, password, options = {}) {
    const { public: isPublic = false } = options;
    const art = await load(name, { public: isPublic });
    if (!art) throw new errors.VantError('Art not found: ' + name, { code: errors.CODES.STORAGE_NOT_FOUND, retryable: false });

    const stego = require('./stego');

    // Reveal using stego's native SVG support
    return stego.decodeSvg(art.content, password);
}
/**
 * Chain-unwrap secrets from art to art (replication!)
 * Follows bootstrap chain: art → bootstrap → next → …
 *
 * @param startArt - start artwork name (without ext)
 * @param options - { public, maxDepth }
 */
async function unwrap(startArt, options = {}) {
    const { public: isPublic = false, maxDepth = 10 } = options;

    const visited = [];
    let current = startArt;
    const stego = require('./stego');

    while (visited.length < maxDepth) {
        const art = await load(current, { public: isPublic });
        if (!art) return { chain: visited, stoppedAt: current, reason: 'not_found' };

        // decodeSvg reads the password and the bootstrap link from the art's
        // FILENAME (p_PASSWORD-b_BOOTSTRAP). Art named without that convention
        // is undecodable - and an empty chain with no reason reads exactly like
        // "this art carries no chain".
        const revealed = stego.decodeSvg(art.content, {
            filename: current + '.svg'
        });

        if (!revealed || revealed.error) return { chain: visited, stoppedAt: current, reason: 'undecodable' };

        visited.push({
            name: current,
            message: revealed.message,
            bootstrap: revealed.bootstrap,
            flags: revealed.flags
        });

        if (!revealed.bootstrap) return { chain: visited, stoppedAt: current, reason: 'no_bootstrap' };
        current = revealed.bootstrap;
    }

    return { chain: visited, stoppedAt: current, reason: 'max_depth' };
}

/**
 * Generate a basic horcrux SVG template
 * Can be used as base for toHorcruxFile()
 */
function generateHorcruxTemplate(options = {}) {
    const { width = 400, height = 400, style = 'minimal' } = options;

    // (#195 art packs, pass 207) The four RESERVED pack styles delegate the
    // whole render to the deterministic math-art engine (lib/art-packs.js);
    // seed defaults to the ACTIVE brain name so every install's stones are
    // per-brain distinct with zero config. Legacy styles below keep their
    // EXACT historical output bytes (probe-pinned: minimal renders
    // #1a1a2e / #16213e / #0f3460).
    const _artPacks = require('./art-packs');
    if (_artPacks.PACKS.includes(style)) {
        let _seed = options.seed;
        if (_seed === undefined) {
            try { _seed = require('./brain').getStack()[0] || 'vant'; } catch (e) { _seed = 'vant'; }
        }
        return _artPacks.renderStoneArt({ style, seed: _seed, width, height });
    }
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`;

    if (style === 'minimal') {
        // Simple dark template
        svg += `<rect width="${width}" height="${height}" fill="#1a1a2e"/>`;
        svg += `<circle cx="${width/2}" cy="${height/2}" r="${Math.min(width,height)*0.3}" fill="#16213e" opacity="0.5"/>`;
        svg += `<circle cx="${width/2}" cy="${height/2}" r="${Math.min(width,height)*0.2}" fill="#0f3460" opacity="0.5"/>`;
    } else if (style === 'spiral') {
        // Spiral pattern
        svg += `<rect width="${width}" height="${height}" fill="#0d0d0d"/>`;
        for (let i = 0; i < 50; i++) {
            const angle = i * 0.5;
            const r = i * 3;
            const x = width/2 + r * Math.cos(angle);
            const y = height/2 + r * Math.sin(angle);
            const hue = (i * 7) % 360;
            svg += `<circle cx="${x}" cy="${y}" r="${3 + i*0.1}" fill="hsl(${hue},70%,50%)" opacity="0.6"/>`;
        }
    } else {
        // Default dark with subtle pattern
        svg += `<rect width="${width}" height="${height}" fill="#0a0a0a"/>`;
        svg += `<defs><radialGradient id="g" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#1a1a2e"/><stop offset="100%" stop-color="#000"/></radialGradient></defs>`;
        svg += `<rect width="${width}" height="${height}" fill="url(#g)"/>`;
    }

    svg += '</svg>';
    return svg;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * List all canvases from all brains in the stack
 * @param {Object} options - Filter options
 * @returns {Promise<Array>} Combined list from all brains
 */
async function listStack(options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            const canvases = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => _listSync(options))
                : _listSync(options);
            if (Array.isArray(canvases)) {
                canvases.forEach(c => {
                    results.push({ ...c, brain: brainName });
                });
            }
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

/**
 * Load canvas from any brain in stack by name
 * @param {string} name - Canvas name
 * @param {Object} options - Options including brain
 * @returns {Promise<Object>} Canvas data
 */
async function loadStack(name, options = {}) {
    const brain = require('./brain');

    // If brain specified in options, try that first
    if (options.brain) {
        try {
            const canvas = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(options.brain, () => _loadSync(name, options))
                : _loadSync(name, options);
            return canvas;
        } catch (e) {
            // Try next brain
        }
    }

    // Otherwise search all brains in stack
    const stack = brain.getStack();
    for (const brainName of stack) {
        try {
            const canvas = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => _loadSync(name, { ...options, brain: brainName }))
                : _loadSync(name, { ...options, brain: brainName });
            if (canvas) {
                return { ...canvas, brain: brainName };
            }
        } catch (e) {
            // Try next brain
        }
    }

    return null;
}

module.exports = {
    paintSpiral,
    toSVG,
    save,
    toMarkdown,
    share,
    list,
    load,
    applyEffect,
    vote,
    voteSecured,
    getVote,
    getCanvasPath,
    // State access
    getState: () => _canvasState.current,
    // Secret messaging (embed in SVG as hidden data)
    embed,
    reveal,
    unwrap,
    // Horcrux template generation
    generateHorcruxTemplate,
    // (#195) Art-pack door: direct pack rendering + the reserved pack list.
    renderStoneArt: (opts = {}) => require('./art-packs').renderStoneArt(opts),
    artPacks: () => require('./art-packs').packNames(),
    // Multibrain Stack
    listStack,
    loadStack
};
