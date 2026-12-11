'use strict';
/**
 * Vector lane modes — ONE resolver for Vant's retrieval lane.
 *
 * Vant has two honest ways to serve a vector lane, and they are peers:
 *
 *   git     a git-tracked MYCS3 snapshot plus an append-only MYCD3 delta.
 *           No daemon, no port, no process. A clone of the repo is a working
 *           store. Writes append; compaction is a deliberate step.
 *   vector  a vector service: the mycelium sidecar (or another connector on
 *           the same { connector } boundary). One long-lived process answers
 *           search, so several callers share one index.
 *
 * `local` stays the third value: the in-process VectorStorage this install has
 * always used. It is the default so this module changes nothing until an
 * operator asks for a mode.
 *
 * Why a resolver instead of a boolean: the mode must be answerable from one
 * place (config, env, or an explicit call), with the reason it won, and an
 * unknown value must REFUSE. A typo that silently read as `local` is the same
 * class of bug the house already closed on verdict surfaces: a word the code
 * never heard of must not become the looser path.
 *
 * Precedence (highest first): explicit option -> VANT_VECTOR_MODE -> brain
 * config `vector.mode` -> default `local`.
 *
 *   const modes = require('./vector-modes');
 *   modes.resolve();                 // { mode, connector, adapter, source, reason }
 *   modes.create({ store: '...' });  // live connector/adapter, or nulls for local
 *
 * The connector/adapter factories are loaded LAZILY, so an install without the
 * git lane still loads this module and only the caller who asks for `git` gets
 * a refusal naming the missing file.
 */

const errors = require('./error');

/** Every mode, with the modules that serve it. Names, not instances. */
const MODES = Object.freeze({
    git: Object.freeze({
        kind: 'files',
        connector: 'git-vector',
        adapter: 'git-vector',
        detail: 'git-tracked MYCS3 + append-only MYCD3 delta (no daemon)'
    }),
    vector: Object.freeze({
        kind: 'service',
        connector: 'mycelium',
        adapter: 'mycelium',
        detail: 'vector service on the { connector } boundary (sidecar or remote)'
    }),
    local: Object.freeze({
        kind: 'in-process',
        connector: null,
        adapter: null,
        detail: 'in-process VectorStorage (historical default)'
    })
});

const MODE_NAMES = Object.freeze(['git', 'vector', 'local']);
const DEFAULT_MODE = 'local';
const ENV_KEY = 'VANT_VECTOR_MODE';
const BRAIN_KEY = 'vector.mode';
const CONNECTOR_DIR = 'lib/connectors';
const ADAPTER_DIR = 'lib/adapters';

function _refuse(message, extra = {}) {
    return new errors.VantError(message, {
        code: errors.CODES.CONFIG_INVALID,
        retryable: false,
        ...extra
    });
}

/** Normalise one value to a known mode, or refuse naming the three. */
function normalize(value) {
    if (typeof value !== 'string') {
        throw _refuse(
            'vector mode must be a string (got ' + (value === null ? 'null' : typeof value) + '); ' +
            'known: ' + MODE_NAMES.join(', ')
        );
    }
    const mode = value.trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(MODES, mode)) {
        throw _refuse(
            'unknown vector mode ' + JSON.stringify(value) + '; known: ' + MODE_NAMES.join(', ')
        );
    }
    return mode;
}

/** The brain-level value, read through lib/config so one reader owns it. */
function _brainMode() {
    try {
        const config = require('./config');
        if (typeof config.brainVectorMode === 'function') return config.brainVectorMode();
    } catch (e) {
        // A brain that cannot be read is not a mode: fall through to default.
    }
    return undefined;
}

/**
 * Resolve the lane mode and say WHY.
 *
 * @param {object} [options]
 * @param {string} [options.mode]   explicit caller choice (wins over env)
 * @param {object} [options.env]    env map, for tests (default process.env)
 * @param {string} [options.brain]  brain value, for tests (default: config)
 * @returns {{mode: string, kind: string, connector: ?string, adapter: ?string,
 *            source: 'option'|'env'|'brain'|'default', reason: string, detail: string}}
 */
function resolve(options = {}) {
    const env = options.env || process.env;
    const envRaw = env ? env[ENV_KEY] : undefined;
    let raw;
    let source;
    let reason;

    if (options.mode !== undefined && options.mode !== null) {
        raw = options.mode;
        source = 'option';
        reason = 'explicit mode ' + JSON.stringify(String(raw).trim());
    } else if (envRaw !== undefined && String(envRaw).trim() !== '') {
        raw = envRaw;
        source = 'env';
        reason = ENV_KEY + '=' + String(envRaw).trim();
    } else {
        const brain = options.brain !== undefined ? options.brain : _brainMode();
        if (brain !== undefined && brain !== null && String(brain).trim() !== '') {
            raw = brain;
            source = 'brain';
            reason = BRAIN_KEY + '=' + String(brain).trim() + ' (brain config)';
        } else {
            raw = DEFAULT_MODE;
            source = 'default';
            reason = 'default ' + DEFAULT_MODE + ' (' + MODES[DEFAULT_MODE].detail + ')';
        }
    }

    const mode = normalize(raw);
    const spec = MODES[mode];
    return {
        mode,
        kind: spec.kind,
        connector: spec.connector,
        adapter: spec.adapter,
        source,
        reason,
        detail: spec.detail
    };
}

/** True when a mode's serving modules can be found on disk. */
function available(mode) {
    const spec = MODES[normalize(mode)];
    if (!spec.connector) return true; // local needs nothing
    const wanted = [];
    if (spec.connector) wanted.push(['connector', spec.connector, CONNECTOR_DIR]);
    if (spec.adapter) wanted.push(['adapter', spec.adapter, ADAPTER_DIR]);
    return wanted.every(([, name, dir]) => {
        try {
            require.resolve('../' + dir + '/' + name);
            return true;
        } catch (e) {
            return false;
        }
    });
}

/** Names the missing half of a mode, with the file a caller must add. */
function _missing(mode) {
    const spec = MODES[mode];
    const missing = [];
    if (spec.connector) {
        try { require.resolve('../' + CONNECTOR_DIR + '/' + spec.connector); } catch (e) {
            missing.push(CONNECTOR_DIR + '/' + spec.connector + '.js');
        }
    }
    if (spec.adapter) {
        try { require.resolve('../' + ADAPTER_DIR + '/' + spec.adapter); } catch (e) {
            missing.push(ADAPTER_DIR + '/' + spec.adapter + '.js');
        }
    }
    return missing;
}

function _instantiate(dir, name, config) {
    const mod = require('../' + dir + '/' + name);
    if (mod && typeof mod.create === 'function') return mod.create(config);
    const Ctor = (mod && (mod.GitVectorConnector || mod.GitVectorAdapter)) || mod;
    if (typeof Ctor === 'function') return new Ctor(config);
    throw _refuse(
        dir + '/' + name + ' exports no create(); expected a create(config) factory or a constructor'
    );
}

/**
 * Build the live connector/adapter for the resolved mode.
 *
 * `local` answers nulls on purpose: the in-process VectorStorage is constructed
 * by the caller that already knows how, and this resolver must not change that
 * path.
 */
function create(options = {}) {
    const resolved = resolve(options);
    if (resolved.mode === 'local') {
        return { ...resolved, connector: null, connectorModule: null, adapter: null, adapterModule: null };
    }
    const missing = _missing(resolved.mode);
    if (missing.length > 0) {
        throw _refuse(
            'vector mode ' + resolved.mode + ' is not installed: ' + missing.join(', ') +
            ' absent; install the ' + resolved.mode + ' lane or set ' + ENV_KEY + '=local',
            { mode: resolved.mode, missing }
        );
    }
    const config = options.config || options;
    return {
        ...resolved,
        connectorModule: CONNECTOR_DIR + '/' + resolved.connector,
        adapterModule: resolved.adapter ? ADAPTER_DIR + '/' + resolved.adapter : null,
        connector: resolved.connector ? _instantiate(CONNECTOR_DIR, resolved.connector, config) : null,
        adapter: resolved.adapter ? _instantiate(ADAPTER_DIR, resolved.adapter, config) : null
    };
}

/**
 * The store a chosen lane cannot work without, named, or null when it has one.
 *
 * A mode whose modules are installed but whose store is unset is not healthy:
 * the lane refuses at the first query, so the row must say so before an
 * operator finds out from a degraded search.
 */
function _storeGap(resolved) {
    let config;
    try { config = require('./config'); } catch (e) { return null; }
    if (resolved.mode === 'git') {
        const value = config.vectorPath ? config.vectorPath() : null;
        return value ? null : 'VANT_VECTOR_PATH (or vector.path) is not set';
    }
    if (resolved.mode === 'vector') {
        const value = (config.vectorUrl ? config.vectorUrl() : null) || process.env.MYCELIUM_URL;
        return value ? null : 'VANT_VECTOR_URL (or vector.url / MYCELIUM_URL) is not set';
    }
    return null;
}

/**
 * One operator row for the health surface. Pure: it reports what the resolver
 * chose and whether that mode's modules and store are present, and it never
 * loads them.
 *
 * @returns {{id: string, status: 'ok'|'warn', detail: string}}
 */
function healthRow(options = {}) {
    const resolved = resolve(options);
    const missing = resolved.connector ? _missing(resolved.mode) : [];
    const gap = missing.length === 0 ? _storeGap(resolved) : null;
    const status = missing.length === 0 && !gap ? 'ok' : 'warn';
    // One line an operator can read: the mode, where the choice came from, and
    // either what serves it or the file that is missing. The long `reason`
    // string stays on resolve() for code, not on the health row.
    const detail = resolved.mode + ' (' + resolved.source + ')' +
        (missing.length ? ' - missing ' + missing.join(', ')
            : gap ? ' - no store: ' + gap
                : ' - ' + resolved.detail);
    return { id: 'vector-mode', status, detail };
}

module.exports = {
    MODES,
    MODE_NAMES,
    DEFAULT_MODE,
    ENV_KEY,
    BRAIN_KEY,
    normalize,
    resolve,
    create,
    available,
    healthRow
};
