/**
 * Skills (v0.8.6)
 * WITH EVENT EMISSIONS - skill loads emit globally
 * Skill routing system - mirrors islands.js pattern
 *
 * Routes to internal lib modules that provide capabilities.
 * Like islands routes to brain/corpus, skills route to lib modules.
 *
 * Usage:
 *   const skills = require('./skills');
 *   await skills.load('github');  // routes to github skill
 *   await skills.list();         // available skills
 *   await skills.findTriggers(prompt); // find by keywords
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

const path = require('path');
const fs = require('fs');
const errors = require('./error');
const _sudo = require('./sudo');
const vaf = require('./vaf');
const _brain = require('./brain');
const format = require('./format');
const pipeline = require('./pipeline');

// Skill → lib module routing
// mirrors islands: type (static/lazy) → source (corpus/storage)
// skills: type (native/remote) → routes to lib/*.js module
const DEFAULT_SKILLS = {
    // Native: routed to internal lib modules
    agents: {
        name: 'Agents',
        type: 'native',
        module: './agents',
        triggers: ['spawn', 'delegate', 'fork', 'agent']
    },
    brain: {
        name: 'Brain',
        type: 'native',
        module: './brain',
        triggers: ['memory', 'learn', 'remember', 'brain']
    },
    islands: {
        name: 'Islands',
        type: 'native',
        module: './islands',
        triggers: ['component', 'island', 'lazy']
    },
    mcp: {
        name: 'MCP',
        type: 'native',
        module: './mcp',
        triggers: ['rpc', 'json-rpc', 'mcp', 'tool']
    },
    github: {
        name: 'GitHub',
        type: 'native',
        module: './github',
        triggers: ['github', 'pr', 'issue', 'repo', 'push']
    },
    gitlab: {
        name: 'GitLab',
        type: 'native',
        module: './gitlab',
        triggers: ['gitlab', 'merge', 'mr']
    },
    linear: {
        name: 'Linear',
        type: 'native',
        module: './linear',
        triggers: ['linear', 'project', 'ticket', 'sprint']
    },
    slack: {
        name: 'Slack',
        type: 'native',
        module: './slack',
        triggers: ['slack', 'channel', 'message']
    },
    discord: {
        name: 'Discord',
        type: 'native',
        module: './discord',
        triggers: ['discord', 'server', 'bot']
    },
    notion: {
        name: 'Notion',
        type: 'native',
        module: './notion',
        triggers: ['notion', 'page', 'database']
    },
    security: {
        name: 'Security',
        type: 'native',
        module: './security',
        triggers: ['security', 'auth', 'token', 'permission']
    },
    code_review: {
        name: 'Code Review',
        type: 'native',
        module: './code-review',
        triggers: ['review', 'pr', 'security']
    }
};

const MANIFEST_FILE = 'skills.json';

let _manifestCache = null;
function _getManifestSync() {
    if (!_manifestCache) {
        _manifestCache = {
            version: '1.0',
            skills: { ...DEFAULT_SKILLS },
            loaded: [],
            hydrated: []
        };
    }
    return _manifestCache;
}

/**
 * Get models path
 */
function _getModelsPath() {
    return path.join(process.cwd(), 'models');
}

// (storage migration) Manifest + skill-file reads route through the shared
// models FileStorage (containment/symlink/VAF/atomic-write). Directory
// enumeration stays on fs (pattern-glob limitation) at models-anchored paths.
const _skillsModelRoot = _getModelsPath();
let _skillsStore = null;
function _getStore() {
    if (!_skillsStore) {
        const Storage = require('./storage');
        _skillsStore = new Storage.FileStorage({ basePath: _skillsModelRoot });
    }
    return _skillsStore;
}
function _rel(...segs) {
    return path.relative(_skillsModelRoot, path.join(...segs));
}
// Skill names become brain-file path segments - restrict to safe charset
// (folder format prefixes vant-skill-, flat format is {name}.md)
function _safeSkillName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 50
        && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
        && !name.includes('..');
}

/**
 * A skill's `module` names a HOUSE module, and only a house module.
 *
 * The manifest (models/skills.json) is brain content, and brain content is
 * synced: `vant sync` pulls a repo's files into models/. A data file that can
 * name the code this process require()s is a code-execution channel that
 * rides the sync lane - a manifest naming /tmp/payload.js ran it on
 * skills.load (audit-round11-packs, probe-verified). So the path is refused
 * unless it is `./<name>` resolving under lib/ : no absolute paths, no `..`,,
 * no package specifiers.
 */
function _safeModulePath(mod) {
    if (typeof mod !== 'string' || mod.length === 0 || mod.length > 64) return null;
    if (!/^\.\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(mod)) return null;
    if (mod.includes('..')) return null;
    const resolved = path.resolve(__dirname, mod);
    return resolved.startsWith(__dirname + path.sep) ? resolved : null;
}

/**
 * Load manifest from file
 */
async function _loadManifestFile() {
    const rel = _rel(_getModelsPath(), MANIFEST_FILE);
    try {
        const content = _getStore().read(rel);
        if (content) {
            const result = await format.parse(content, { format: 'json' });
            if (result.data) return result.data;
        }
    } catch (e) { /* a corrupt manifest falls back to DEFAULT_SKILLS; one bad file must not brick the skills surface */ }
    return null;
}

/**
 * Keep hostile manifest rows out of the read surface: a synced models/skills.json
 * can hold null rows, non-array triggers or non-string trigger values, which
 * used to throw a raw TypeError out of list()/findTriggers().
 */
function _normalizeManifestRows(skills) {
    const rows = {};
    if (!skills || typeof skills !== 'object' || Array.isArray(skills)) return rows;
    for (const name of Object.keys(skills)) {
        if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
        const def = skills[name];
        if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
        rows[name] = Object.assign({}, def, {
            triggers: Array.isArray(def.triggers) ? def.triggers.filter((t) => typeof t === 'string') : []
        });
    }
    return rows;
}

/**
 * Get skills manifest
 */
async function getManifest() {
    const fileManifest = await _loadManifestFile();
    if (fileManifest && fileManifest.skills) {
        const rows = _normalizeManifestRows(fileManifest.skills);
        return {
            version: typeof fileManifest.version === 'string' ? fileManifest.version : '1.0',
            skills: { ...DEFAULT_SKILLS, ...rows },
            loaded: Array.isArray(fileManifest.loaded) ? fileManifest.loaded : [],
            hydrated: Array.isArray(fileManifest.hydrated) ? fileManifest.hydrated : []
        };
    }
    return { version: '1.0', skills: DEFAULT_SKILLS, loaded: [], hydrated: [] };
}

/**
 * Save manifest
 */
async function saveManifest(m) {
    await _getStore().write(_rel(_getModelsPath(), MANIFEST_FILE), JSON.stringify(m, null, 2));
}

/**
 * List available skills
 */
async function list() {
    const m = await getManifest();
    return Object.keys(m.skills).map(name => ({
        name,
        ...m.skills[name]
    }));
}

/**
 * Get skill by name
 */
async function get(name) {
    return pipeline.run(
        { name: 'skills:get', name, operation: 'read' },
        async () => {
            vaf.check(name, { type: 'string', maxLength: 50 });
            const m = await getManifest();
            return m.skills[name] || null;
        },
        { mode: pipeline.PUBLIC }
    );
}

/**
 * Load skill (route to module)
 * Mirrors islands.load() - routes to lib module
 */
async function load(name) {
    return pipeline.run(
        { name: 'skills:load', name, operation: 'load' },
        async () => {
            vaf.check(name, { type: 'string', maxLength: 50 });

            const m = await getManifest();
            const def = m.skills[name];

            if (!def) return null;

            // Native skills: route to lib modules OR islands
            if (def.type === 'native' && def.module) {
                // The manifest is DATA. Refuse an off-house module BEFORE
                // require() - a refusal that executes the thing it refuses is
                // not a refusal.
                const modulePath = _safeModulePath(def.module);
                if (!modulePath) {
                    throw new errors.VantError(
                        'skills.load: refusing module ' + JSON.stringify(String(def.module))
                        + ' - a skill manifest (brain-synced data) may only name a house module ("./<name>" under lib/). Nothing was executed.',
                        { code: 'E_SKILL_MODULE_REFUSED', retryable: false }
                    );
                }
                try {
                    const mod = require(modulePath);

                    // EVENT: skill loaded
                    _emit('skills:loaded', { name, type: def.type, timestamp: Date.now() });

                    return {
                        name,
                        type: def.type,
                        module: def.module,
                        handler: mod,
                        triggers: def.triggers || []
                    };
                } catch (e) {
                    return { name, error: e.message };
                }
            }

            // Islands skill: delegate to islands.js
            if (def.type === 'island') {
                try {
                    const Islands = require('./islands');
                    return {
                        name,
                        type: 'island',
                        handler: Islands,
                        triggers: def.triggers || []
                    };
                } catch (e) {
                    return { name, error: e.message };
                }
            }

            return { name, type: def.type, triggers: def.triggers || [] };
        },
        { mode: pipeline.PRIVATE }
    );
}

/**
 * Find skills matching prompt triggers
 * Mirrors islands.findTriggers()
 */
async function findTriggers(prompt) {
    // Total on a hostile prompt: a caller that forgot the argument gets no
    // matches, never a raw TypeError out of a read surface.
    const p = String(prompt === undefined || prompt === null ? '' : prompt).toLowerCase();
    const m = await getManifest();
    const matches = [];

    for (const [name, def] of Object.entries(m.skills)) {
        if (!def || typeof def !== 'object') continue;
        const triggers = Array.isArray(def.triggers) ? def.triggers : [];
        if (triggers.some(t => typeof t === 'string' && p.includes(t.toLowerCase()))) {
            matches.push({ name, ...def });
        }
    }

    return matches;
}

/**
 * Register skill
 */
async function register(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new errors.VantError('skills.register: a skill definition object is required', {
            code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false
        });
    }
    vaf.check(def.name, { type: 'string', maxLength: 50 });
    // Write-side half of _safeModulePath: the manifest this writes is the one
    // load() reads, so the refusal has to hold at both ends.
    if (def.module !== undefined && def.module !== null && !_safeModulePath(def.module)) {
        throw new errors.VantError(
            'skills.register: module must be a house module path ("./<name>" under lib/), got ' + JSON.stringify(String(def.module)),
            { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
        );
    }

    const m = await getManifest();
    if (m.skills[def.name]) {
        return { error: 'Skill already exists: ' + def.name, code: 'CONFLICT' };
    }

    m.skills[def.name] = {
        name: def.name,
        type: def.type || 'native',
        module: def.module || null,
        triggers: def.triggers || []
    };

    await saveManifest(m);
    return { name: def.name, registered: true };
}

/**
 * Unregister skill
 */
async function unregister(name) {
    const m = await getManifest();
    if (!m.skills[name]) {
        return { error: 'Skill not found: ' + name, code: 'NOT_FOUND' };
    }

    delete m.skills[name];
    await saveManifest(m);
    return { name, unregistered: true };
}

// Module-level cache
let _protoCache = new Map();
let _protoTTL = 30000;
function _initCache() {
    try {
        const brain = require("./brain");
        brain.on("afterSave", () => _protoCache.clear());
        brain.on("brainChanged", () => _protoCache.clear());
    } catch(e) {}
}

// Module exports - mirroring islands.js API
module.exports = {
    DEFAULT_SKILLS,
    getManifest,
    saveManifest,
    list,
    get,
    load,
    findTriggers,
    register,
    unregister,

    // Unified proto loader: brain priority + folder + flat + YAML parse
    loadProto(name) {
        // Check cache first
        const cached = _protoCache.get(name);
        if (cached && Date.now() - cached.ts < _protoTTL) {
            return cached.val;
        }

        // (storage migration) name is interpolated into the store path -
        // validate before use
        if (!_safeSkillName(name)) return null;
        const fmt = require('./format');

        // Brain order: private > public
        const roots = [
            path.join(process.cwd(), 'models', 'private', 'skills'),
            path.join(process.cwd(), 'models', 'public', 'skills')
        ];

        let found = null;
        // Check: folder first (vant-skill-{name}/SKILL.md), then flat ({name}.md)
        for (const root of roots) {
            const fp = path.join(root, 'vant-skill-' + name, 'SKILL.md');
            if (_getStore().has(_rel(fp))) { found = { p: fp }; break; }
            const fp2 = path.join(root, name + '.md');
            if (_getStore().has(_rel(fp2))) { found = { p: fp2 }; break; }
        }
        if (!found) return null;

        const content = _getStore().read(_rel(found.p));
        const parsed = fmt.parse(content);  // Use format.js for YAML parse

        const result = {
            name: parsed.data?.meta?.name || name,
            path: found.p,
            content: content,
            type: 'skill',
            source: found.p.includes('/private/') ? 'private' : 'public',
            description: parsed.data?.meta?.description || '',
            chain: parsed.data?.meta?.chain || [],
            metadata: parsed.data?.meta?.metadata || {},
            format: found.p.includes('vant-skill-') ? 'folder' : 'flat'
        };

        _protoCache.set(name, { val: result, ts: Date.now() });
        return result;
    },

    clearCache() { _protoCache.clear(); },

    // List all: private + public, folders + flat files
    // (enumeration stays on fs - pattern-glob limitation - paths anchored)
    listProtos() {
        const s = new Set();

        ['private/skills', 'public/skills'].forEach(sub => {
            const dir = path.join(process.cwd(), 'models', sub);
            try {
                fs.readdirSync(dir)
                    .filter(d => d.startsWith('vant-skill-'))
                    .forEach(d => s.add(d.replace('vant-skill-', '')));
                fs.readdirSync(dir)
                    .filter(f => f.endsWith('.md') && !f.startsWith('vant-'))
                    .forEach(f => s.add(f.replace('.md', '')));
            } catch (e) { /* enumeration: a tree without models/<scope>/skills simply has no folder protos */ }
        });
        return Array.from(s);
    },

    // NEW: Load skill from folder format (vant-skill-{name}/SKILL.md)
    loadFolder(name) {
        // (storage migration) name validated before path use
        if (!_safeSkillName(name)) return null;
        const folderPath = path.join(process.cwd(), 'models', 'public', 'skills', 'vant-skill-' + name, 'SKILL.md');
        try {
            const content = _getStore().read(_rel(folderPath));
            if (content !== null) {
                const parsed = format.parse(content);
                return {
                    name: parsed.data.meta?.name || name,
                    path: folderPath,
                    content: content,
                    description: parsed.data.meta?.description || '',
                    chain: parsed.data.meta?.chain || [],
                    metadata: parsed.data.meta?.metadata || {}
                };
            }
        } catch (e) { /* a corrupt/incomplete SKILL.md is not a loadable skill (null), never a crash for the listing caller */ }
        return null;
    },

    // List all skills in folder format
    listFolders() {
        const dir = path.join(process.cwd(), 'models', 'public', 'skills');
        try {
            return fs.readdirSync(dir)
                .filter(d => d.startsWith('vant-skill-'))
                .map(d => d.replace('vant-skill-', ''));
        } catch (e) { return []; }
    },

    // Load skill chain - recursively load all skills in chain
    async loadChain(name, loaded = []) {
        const skill = this.loadProto(name);
        if (!skill) return loaded;
        if (loaded.find(s => s.name === skill.name)) return loaded;

        loaded.push(skill);

        for (const chainItem of skill.chain || []) {
            const subName = chainItem.replace(/^vant-skill-/, '');
            await this.loadChain(subName, loaded);
        }
        return loaded;
    }
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get skills list from all brains in the stack
 * @returns {Object} Combined skills from all brains
 */
async function getStackSkills() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        // A stack entry can outlive its directory (a deleted brain, or residue
        // another suite left in state.json). resolveBrainPath answers null when
        // no private/public tree exists, so skip it: byBrain must only carry
        // brains that actually exist, never a phantom with no skills array.
        // resolveBrainPath also answers the SIDE: pushBrain() defaults to
        // private and throws for a brain that only exists in models/public
        // (a fresh checkout has no models/private/vant yet).
        const resolved = brain.resolveBrainPath(brainName);
        if (!resolved) continue;
        try {
            brain.pushBrain(brainName, resolved.type);
            // list() is ASYNC: the sync call stored a Promise (truthy), so
            // every per-brain entry serialized to {"skills":{}}.
            const skills = await list();
            results.byBrain[brainName] = { skills: skills || [] };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        } finally {
            brain.removeBrain();
        }
    }

    return results;
}

module.exports.getStackSkills = getStackSkills;
