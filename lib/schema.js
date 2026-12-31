/**
 * Vant Schema Validation (v0.8.6)
 * WITH EVENT EMISSIONS - validation emits globally
 *
 * Strict JSON Schema for brain.json, _core.json (LTC)
 * Prevents corrupted/malformed states from hydrating
 *
 * Usage:
 *   const schema = require('./lib/schema');
 *   schema.validate('brain.json');     // Check brain
 *   schema.validateState(state);    // Check state object
 *   schema.isValid();               // Master check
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

const _fs = require('fs');
const path = require('path');
// Both were referenced below and never required: the unknown-key warning in
// validateState (and CLI()) threw "audit is not defined", and a configured
// read-deny threw "errors is not defined" instead of its typed refusal.
const errors = require('./error');
const audit = require('./audit');

function _checkRead() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canRead() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canRead:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'schema' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for schema operations' + gate.refusalDetail(verdict), { code: errors.CODES.CAPABILITY_NOT_ALLOWED, retryable: false });
    }
}

const brain = require('./brain');
const MODELS_PATH = brain.getBrainPath();
// (F-1b) brain.json/_core.json read through the models FileStorage (module-load
// path frozen — deleted early protos (do.js, vibe.js); per-brain validation via arg below)
const _schemaStore = (() => {
    try {
        const Storage = require('./storage');
        return new Storage.FileStorage({ basePath: path.resolve(MODELS_PATH) });
    } catch (e) { return null; }
})();
const STATE_FILE = 'brain.json';
const LTC_FILE = '_core.json';
const _SCHEMA_VERSION = '1.0';

/**
 * brain.json schema
 */
const BRAIN_SCHEMA = {
    version: 'string',
    identity: 'object',
    learnings: 'array',
    decisions: 'array',
    preferences: 'object',
    updated: 'string'
};

/**
 * _core.json (LTC) schema
 */
const LTC_SCHEMA = {
    version: 'string',
    updated: 'string',
    core: 'object',
    stats: 'object'
};

/**
 * Validate a file against schema
 * @param {string} file - File name
 * @returns {object} Result
 */
function validateFile(fileName) {
    _checkRead();
    // A file NAME is a string. Coercing first let `null` become the literal
    // 'null' (a legal regex match) and reach the storage read, which threw a
    // raw ERR_INVALID_ARG_TYPE out of a function whose contract is a verdict.
    if (typeof fileName !== 'string' || fileName.length === 0) {
        return { valid: false, error: 'Invalid file name: ' + (fileName === null ? 'null' : typeof fileName) };
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(fileName)) {
        return { valid: false, error: 'Invalid file name: ' + fileName };
    }

    const store = _schemaStore || null;
    const raw = store ? store.read(fileName) : null;
    if (raw === null) {
        return { valid: false, error: 'File not found: ' + fileName };
    }

    try {
        const data = JSON.parse(raw);

        if (fileName === 'brain.json' || fileName === 'brain.json') {
            return validateState(data, BRAIN_SCHEMA, fileName);
        }
        if (fileName === '_core.json') {
            return validateState(data, LTC_SCHEMA, fileName);
        }

        return { valid: true, file: fileName };
    } catch (e) {
        return { valid: false, error: 'Parse error: ' + e.message };
    }
}

/**
 * Validate state object
 * @param {object} state - State object
 * @param {object} schema - Schema
 * @param {string} name - Name for errors
 * @returns {object} Result
 */
function validateState(state, schema, name = 'state') {
    const errors = [];

    // A validator answers a verdict - it never throws on the value it was
    // asked to judge. `key in null` and `Object.entries(null)` were raw
    // TypeErrors escaping a function whose contract is {valid, errors};
    // JSON.parse can hand both of them in (a brain.json containing `null`
    // or a bare number is valid JSON).
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
        const got = state === null ? 'null' : Array.isArray(state) ? 'array' : typeof state;
        return { valid: false, errors: ['Expected object for ' + name + ', got ' + got], file: name };
    }
    if (!schema || typeof schema !== 'object') {
        return { valid: false, errors: ['No schema to validate ' + name + ' against'], file: name };
    }

    for (const [key, type] of Object.entries(schema)) {
        if (!Object.prototype.hasOwnProperty.call(state, key)) {
            errors.push('Missing key: ' + key);
            continue;
        }

        const value = state[key];

        if (type === 'string' && typeof value !== 'string') {
            errors.push('Expected string for ' + key + ', got ' + typeof value);
        }
        if (type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
            errors.push('Expected object for ' + key + ', got ' + (Array.isArray(value) ? 'array' : typeof value));
        }
        if (type === 'array' && !Array.isArray(value)) {
            errors.push('Expected array for ' + key + ', got ' + typeof value);
        }
    }

    // Check for unexpected keys
    const allowedKeys = Object.keys(schema);
    const actualKeys = Object.keys(state);
    for (const key of actualKeys) {
        if (!allowedKeys.includes(key) && key !== 'metadata') {
            // Not an error, just a warning - but log it
            audit.info('[Schema] Warning: Unknown key ' + key);
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        file: name
    };
}

/**
 * Validate all state files
 * @returns {object} Result
 */
function isValid() {
    const results = [];

    // Check brain.json
    if (_schemaStore && _schemaStore.has(STATE_FILE)) {
        results.push(validateFile('brain.json'));
    }

    // Check _core.json
    if (_schemaStore && _schemaStore.has(LTC_FILE)) {
        results.push(validateFile('_core.json'));
    }

    const allValid = results.every(r => r.valid);

    return {
        valid: allValid,
        results,
        summary: {
            checked: results.length,
            passed: results.filter(r => r.valid).length,
            failed: results.filter(r => !r.valid).length
        }
    };
}

/**
 * Get schema for a file type
 * @param {string} type - 'brain' or 'core'
 * @returns {object} Schema
 */
function getSchema(type) {
    if (type === 'brain' || type === 'brain.json') {
        return BRAIN_SCHEMA;
    }
    if (type === 'core' || type === '_core.json') {
        return LTC_SCHEMA;
    }
    return null;
}

/**
 * CLI validate command
 * @returns {boolean} Valid
 */
function CLI() {
    const result = isValid();

    if (result.valid) {
        audit.info('✓ All schemas valid');
        return true;
    }

    audit.info('✗ Schema validation failed:');
    for (const r of result.results) {
        if (!r.valid) {
            audit.info('  ' + r.file + ': ' + r.errors.join(', '));
        }
    }
    return false;
}

module.exports = {
    validateFile,
    validateState,
    isValid,
    getSchema,
    CLI,
    BRAIN_SCHEMA,
    LTC_SCHEMA,

    // Multibrain Stack
    getStackSchemas
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get schemas from all brains in the stack
 * @returns {Object} Combined schema info
 */
function getStackSchemas() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const schema = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getSchema())
                : getSchema();
            results.byBrain[brainName] = { hasSchema: !!schema };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}
