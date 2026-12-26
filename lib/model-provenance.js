/**
 * Model provenance (vant#631)
 *
 * THE GAP: an audit row records the actor, the action and the verdict. It does
 * not say which model, provider or model version produced the reasoning behind
 * an agent action. A model upgrade is then a silent behaviour change in a
 * system that claims determinism: an incident cannot answer "what changed?",
 * and conformance cannot answer "how was this decided?".
 *
 * WHAT VANT CAN HONESTLY KNOW: vant is the memory and operating layer; it does
 * not call a language model itself, so it cannot observe the model that
 * reasoned. The agent that reasons must DECLARE its model on the row it writes,
 * and this module makes that declaration a checked, recorded fact:
 *
 *   - `normalize()` accepts one strict shape and refuses anything else with
 *     `E_MODEL_PROVENANCE_INVALID`, so a row cannot carry a blank provider or
 *     an object shape nobody can read later.
 *   - `observe()` pins the first version it sees per provider in
 *     `<brain>/state/model-pins.json`, and reports a DRIFT when a later row
 *     names a different `modelVersion` for the same provider.
 *   - `lib/audit.js log()` calls `observe()` whenever a payload carries
 *     `provenance`, stores the normalized object INSIDE `data` (which the row
 *     digest already covers), and appends a `model:drift` row before the row
 *     that revealed the change.
 *
 * RESIDUAL, stated: a declaration is self-attestation. The ledger proves the
 * claim was made, by whom and when; it cannot prove the provider served that
 * version. Only a provider-signed response could, and vant has no such channel.
 *
 * Pin file shape:
 *
 *   { version: '1.0', pins: { <provider>: { version, provider, model,
 *     modelVersion, promptTemplateId, source, at } } }
 */

'use strict';

const fs = require('fs');
const path = require('path');

const primitives = require('./primitives');

const VERSION = '1.0';
const E_INVALID = 'E_MODEL_PROVENANCE_INVALID';
const FILE_NAME = 'model-pins.json';
const MAX_FIELD = 200;
// Control characters would let a model name forge a log line or a terminal
// verdict; a name is one printable line. This is a SANITISER, so the one lint
// rule that forbids control characters in a regex is disabled HERE, with this
// reason, and nowhere else in the module.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function _invalid(message) {
    const errors = require('./error');
    const err = new errors.VantError('model provenance: ' + message, { code: E_INVALID, retryable: false });
    return err;
}

function _validBrainName(name) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 64 || name.includes('..')) return false;
    try {
        const b = require('./brain');
        if (b && typeof b.isValidBrainName === 'function') return b.isValidBrainName(name) === true;
    } catch (e) { /* fall through to the local rule */ }
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function _brainName(opts = {}) {
    if (opts.brain !== undefined && opts.brain !== null && opts.brain !== '') {
        // A brain name becomes a path segment under models/private. Refuse a
        // traversal or separator here instead of joining it into a path.
        if (!_validBrainName(opts.brain)) throw _invalid('brain must be a plain brain name');
        return opts.brain;
    }
    // The same precedence the state store uses: an explicit pin first, because
    // `currentBrain()` reads persisted state and answers 'vant' under
    // VANT_BRAIN=<other>, which would write the pin into the wrong brain. A pin
    // that is not a plain segment is ignored, as brain.getBrainPath() ignores it.
    const pinned = process.env.VANT_BRAIN;
    if (typeof pinned === 'string' && pinned.trim().length > 0 && _validBrainName(pinned.trim())) {
        return pinned.trim();
    }
    try {
        const b = require('./brain');
        const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
        if (current && _validBrainName(current)) return current;
    } catch (e) { /* no brain module here: the default below is honest */ }
    return 'vant';
}

function _brainPath(opts = {}) {
    const name = _brainName(opts);
    try {
        const b = require('./brain');
        const found = typeof b.resolveBrainPath === 'function' ? b.resolveBrainPath(name) : null;
        if (found && found.path) return found.path;
    } catch (e) { /* fall through to the brains' root */ }
    return path.resolve('models', 'private', name);
}

/** `<brain>/state/model-pins.json` - beside the other durable state files. */
function pinsFile(opts = {}) {
    return path.join(_brainPath(opts), 'state', FILE_NAME);
}

function _text(value, field) {
    if (typeof value !== 'string') {
        throw _invalid(field + ' must be a string, got ' + (value === null ? 'null' : typeof value));
    }
    const text = value.trim();
    if (!text) throw _invalid(field + ' must not be empty');
    if (text.length > MAX_FIELD) throw _invalid(field + ' is longer than ' + MAX_FIELD + ' characters');
    if (CONTROL.test(text)) throw _invalid(field + ' carries a control character');
    return text;
}

function _optional(value, field) {
    if (value === undefined || value === null) return null;
    return _text(value, field);
}

/**
 * One strict provenance shape. Refuses a caller that cannot name a provider or
 * a model: a half-filled provenance is a lie with a field name.
 */
function normalize(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw _invalid('provenance must be an object with provider and model');
    }
    const source = input.source === undefined ? 'caller' : input.source;
    if (source !== 'caller' && source !== 'declared') {
        throw _invalid('source must be "caller" or "declared", got ' + String(source));
    }
    return {
        version: VERSION,
        provider: _text(input.provider, 'provider'),
        model: _text(input.model, 'model'),
        modelVersion: _optional(input.modelVersion, 'modelVersion'),
        promptTemplateId: _optional(input.promptTemplateId, 'promptTemplateId'),
        source
    };
}

/**
 * The install's DECLARED model, from the environment. Null when nothing is
 * declared. A declared value that is malformed throws: a typo must not be
 * silently read as "no model".
 */
function declared() {
    const provider = process.env.VANT_MODEL_PROVIDER;
    const model = process.env.VANT_MODEL;
    if (!provider && !model) return null;
    return normalize({
        provider,
        model,
        modelVersion: process.env.VANT_MODEL_VERSION,
        promptTemplateId: process.env.VANT_PROMPT_TEMPLATE_ID,
        source: 'declared'
    });
}

/**
 * Read the pin store. A torn or hostile file does NOT block a decision row: the
 * row still lands with its provenance, and the read reports `unreadable`.
 */
function pins(opts = {}) {
    const file = pinsFile(opts);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') return { version: VERSION, pins: {}, file, unreadable: null };
        return { version: VERSION, pins: {}, file, unreadable: String((e && e.message) || e) };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.pins || typeof parsed.pins !== 'object' || Array.isArray(parsed.pins)) {
            // Not a throw: a pin file with a foreign shape is an unreadable
            // store, the same answer a torn read gives, never a crash in a
            // caller's audit write. (The raw-throw gate refuses `throw new
            // Error` in lib/; a store-reader answers data, it does not raise.)
            return { version: VERSION, pins: {}, file, unreadable: 'shape is not { pins: { ... } }' };
        }
        return { version: typeof parsed.version === 'string' ? parsed.version : VERSION, pins: parsed.pins, file, unreadable: null };
    } catch (e) {
        return { version: VERSION, pins: {}, file, unreadable: String((e && e.message) || e) };
    }
}

function _writePins(store, opts = {}) {
    const file = store.file || pinsFile(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    primitives.atomicWriteFile(file, JSON.stringify({ version: VERSION, pins: store.pins }, null, 2) + '\n');
}

/**
 * Record the observed provenance and compare it with the pinned version for
 * that provider. The first sight pins; a different version reports `drift` and
 * moves the pin forward. A store that cannot be read or written is reported,
 * never thrown: the row that named the model is still evidence.
 */
function observe(input, opts = {}) {
    const current = normalize(input);
    const store = pins(opts);
    // Own-property lookup: a provider named `__proto__` or `constructor` must
    // not read Object.prototype as if it were a prior pin.
    const previous = Object.prototype.hasOwnProperty.call(store.pins, current.provider)
        && store.pins[current.provider] && typeof store.pins[current.provider] === 'object'
        ? store.pins[current.provider] : null;
    const drift = !!(previous && previous.modelVersion !== null && current.modelVersion !== null
        && previous.modelVersion !== current.modelVersion);
    const first = !previous;
    const out = {
        current,
        previous,
        pinned: false,
        drift,
        recorded: false,
        error: store.unreadable,
        file: store.file
    };
    if (store.unreadable) return out;
    if (!first && !drift) return out;
    // defineProperty: a provider named `__proto__` is stored as an own key, not
    // as the pins object's prototype (which JSON.stringify would drop).
    Object.defineProperty(store.pins, current.provider, {
        value: Object.assign({}, current, { at: new Date().toISOString() }),
        enumerable: true, writable: true, configurable: true
    });
    try {
        _writePins(store, opts);
        out.recorded = true;
        out.pinned = first;
    } catch (e) {
        out.error = String((e && e.message) || e);
    }
    return out;
}

/**
 * The operator's explicit pin (`vant model pin` shape): observe, then write the
 * row that says so. A drift row names both versions.
 */
function pin(input, opts = {}) {
    // (vant#631, CLI gap) WHO pinned it. The operator surface needs an answer,
    // and the audit row is where the answer belongs; `by` rides both rows.
    const by = opts.by === undefined || opts.by === null ? null : _text(opts.by, 'by');
    const result = observe(input, opts);
    let audited = false;
    try {
        const audit = require('./audit');
        if (result.drift) {
            audit.log('model:drift', {
                provider: result.current.provider,
                previousVersion: result.previous ? result.previous.modelVersion : null,
                currentVersion: result.current.modelVersion,
                previousModel: result.previous ? result.previous.model : null,
                currentModel: result.current.model,
                revealedBy: 'model.pin',
                source: result.current.source,
                by
            });
        } else {
            audit.log('model:pin', {
                provider: result.current.provider,
                model: result.current.model,
                modelVersion: result.current.modelVersion,
                promptTemplateId: result.current.promptTemplateId,
                source: result.current.source,
                recorded: result.recorded,
                by
            });
        }
        audited = true;
    } catch (e) {
        result.error = result.error || String((e && e.message) || e);
    }
    return Object.assign(result, { audited });
}

/** Attach a normalized provenance to a payload the caller is about to log. */
function stamp(payload, input) {
    const base = payload && typeof payload === 'object' ? payload : {};
    return Object.assign({}, base, { provenance: normalize(input) });
}

module.exports = {
    VERSION,
    E_INVALID,
    FILE_NAME,
    MAX_FIELD,
    normalize,
    declared,
    pins,
    pinsFile,
    observe,
    pin,
    stamp
};
