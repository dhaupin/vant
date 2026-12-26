/**
 * Vant Objects — the router-OS container (prd-web.md §4.4 B).
 *
 * An OBJECT is an operator-definable, pod-side container:
 *
 *   { id, kind, title, schema?, attaches: [] }
 *
 * Definitions live in the brain store, never in a frontend. Each attach is a
 * TYPED reference `type:target` that resolves through an existing pod surface:
 *
 *   agent:<id>        crew roster identity (non-empty target syntax)
 *   tool:<name>       door registry tool name (non-empty target syntax)
 *   file:<rel-path>   relative path only — absolute paths and `..` refuse
 *   service:<key>     service key (non-empty target syntax)
 *   connector:<* >    connector key (non-empty target syntax)
 *   relay:<endpoint>  relay endpoint (non-empty target syntax)
 *   node:<id>         mesh node identity (non-empty target syntax)
 *   object:<id>       nesting: the target object MUST exist in this store,
 *                     and an object may never attach itself
 *   link:<url>        an http/https URL that parses
 *   note:<text>       free text note (non-empty target)
 *
 * Unknown prefixes refuse typed E_OBJECT_UNKNOWN_TYPE; malformed refs refuse
 * E_OBJECT_SHAPE; a target that cannot be resolved on this pod refuses
 * E_OBJECT_UNRESOLVED. A container never holds a dangling pointer silently.
 * Prefixes without a store of their own validate syntax only (honestly named
 * here); `object:`, `file:`, and `link:` apply the stronger walls above.
 *
 * STORE LAW (mirrors lib/carriers.js plate persistence):
 *   path  models/private/<brain>/state/objects.json
 *   shape { v: 'obj/1', objects: [...] }
 *   pin   objects.json.sha256 beside it; when present, a mismatch refuses.
 *   reads ENOENT = empty store; unreadable/unparseable/foreign/damaged refuses
 *         typed E_OBJECT_STORE and is NEVER overwritten.
 *   writes atomic (lib/primitives atomicWriteFile). A pin failure after the
 *         row landed names the split state and refuses honestly.
 *
 * Every refusal is a VantError with a typed code — no raw throws, no silent
 * repairs. Events and audit lines are lazy adjacency and never block a write.
 */

'use strict';

const path = require('path');

const errors = require('./error');
const hashLib = require('./hash');
const { atomicWriteFile, readFileSync } = require('./primitives');

const OBJECTS_VERSION = 'obj/1';

const CODES = Object.freeze({
    SHAPE: 'E_OBJECT_SHAPE',
    UNKNOWN_TYPE: 'E_OBJECT_UNKNOWN_TYPE',
    UNRESOLVED: 'E_OBJECT_UNRESOLVED',
    EXISTS: 'E_OBJECT_EXISTS',
    NOT_FOUND: 'E_OBJECT_NOT_FOUND',
    STORE: 'E_OBJECT_STORE'
});

const ATTACH_TYPES = Object.freeze([
    'agent', 'tool', 'file', 'service', 'connector',
    'relay', 'node', 'object', 'link', 'note'
]);

const ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const MAX_REF_LENGTH = 300;
const MAX_TITLE = 120;
const MAX_KIND = 64;

// ==================== HOUSE HELPERS ====================

function _emit(event, data) {
    try {
        const bus = require('./event');
        if (bus && typeof bus.emit === 'function') bus.emit(event, data);
    } catch (e) { /* bus adjacency, never a gate */ }
}

function _auditLine(line) {
    try { require('./audit').info(line); } catch (e) { /* audit adjacency, never a gate */ }
}

function coded(code, message) {
    return new errors.VantError(message, { code, retryable: false });
}

function _hasControlByte(s) {
    for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (cp === 0 || (cp >= 1 && cp <= 31) || cp === 127 || (cp >= 128 && cp <= 159)) return true;
    }
    return false;
}

function _clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function _actor(opts) {
    if (opts && typeof opts.definedBy === 'string' && opts.definedBy.trim()) {
        return opts.definedBy.trim().slice(0, 120);
    }
    try {
        const ss = require('./state-store');
        if (ss && typeof ss.currentBrain === 'function') {
            const n = ss.currentBrain();
            if (typeof n === 'string' && n.trim()) return n.trim().slice(0, 120);
        }
    } catch (e) { /* state-store optional at load */ }
    try {
        const b = require('./brain');
        if (b && typeof b.getCurrentBrain === 'function') {
            const n = b.getCurrentBrain();
            if (typeof n === 'string' && n.trim()) return n.trim().slice(0, 120);
        }
    } catch (e) { /* brain optional */ }
    const env = process.env.VANT_AGENT || process.env.VANT_USER;
    if (typeof env === 'string' && env.trim()) return env.trim().slice(0, 120);
    return 'unknown';
}

// ==================== STORE ====================

function _storePath() {
    try {
        const brainMod = require('./brain');
        const root = typeof brainMod.getBrainPath === 'function' ? brainMod.getBrainPath() : 'models/private';
        return path.join(root, 'state', 'objects.json');
    } catch (e) {
        return path.join('models', 'private', 'vant', 'state', 'objects.json');
    }
}

/**
 * Read and validate the object store. ENOENT is the only empty-store answer;
 * every other failure is typed damage and leaves the bytes untouched.
 * @returns {Array} stored objects
 */
function _readStore() {
    const p = _storePath();
    let raw;
    try {
        raw = readFileSync(p, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') return [];
        throw coded(CODES.STORE, 'the object store is unreadable (' + ((e && e.code) || (e && e.message) || String(e)) + ') at ' + p + ' - refuse, never read damage as an empty store.');
    }
    // The sha256 pin is a wall when present: a store that no longer matches
    // its pin is damaged or edited out-of-band, never silently accepted.
    const pinPath = p + '.sha256';
    let pin = null;
    try {
        pin = readFileSync(pinPath, 'utf8');
    } catch (e) {
        if (!e || e.code !== 'ENOENT') {
            throw coded(CODES.STORE, 'the object store pin is unreadable (' + ((e && e.code) || 'unreadable') + ') at ' + pinPath + ' - refuse, never guess integrity.');
        }
    }
    if (pin !== null) {
        const expected = String(pin).trim().split(/\s+/)[0];
        const actual = hashLib.sha256(Buffer.from(raw, 'utf8'));
        if (!/^[0-9a-f]{64}$/.test(expected) || expected !== actual) {
            throw coded(CODES.STORE, 'the object store does not match its sha256 pin at ' + p + ' - refuse, never trust damaged bytes.');
        }
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw coded(CODES.STORE, 'the object store is corrupt (it does not parse) at ' + p + ' - refuse, never read damage as an empty store and never overwrite it.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.v !== OBJECTS_VERSION || !Array.isArray(parsed.objects)) {
        throw coded(CODES.STORE, 'the object store has a foreign shape or version at ' + p + ' - refuse, never overwrite a store this lib did not write.');
    }
    // A valid outer shape is not proof the rows are sound: a null, foreign or
    // duplicate row used to leak as `[null]` from list() or throw a raw
    // TypeError in get()/define() instead of the typed E_OBJECT_STORE refusal.
    const seen = new Set();
    for (let i = 0; i < parsed.objects.length; i++) {
        const row = parsed.objects[i];
        const bad = !row || typeof row !== 'object' || Array.isArray(row)
            || typeof row.id !== 'string' || !ID_RE.test(row.id)
            || seen.has(row.id)
            || (row.attaches !== undefined && (!Array.isArray(row.attaches)
                || row.attaches.some((ref) => typeof ref !== 'string')));
        if (bad) {
            throw coded(CODES.STORE, 'the object store has a malformed row at index ' + i + ' (' + p + ') - refuse, never serve or overwrite damaged rows.');
        }
        seen.add(row.id);
    }
    return parsed.objects;
}

function _saveStore(objects) {
    const p = _storePath();
    const body = JSON.stringify({ v: OBJECTS_VERSION, objects }, null, 2);
    let persisted;
    try {
        atomicWriteFile(p, body);
        persisted = readFileSync(p);
    } catch (e) {
        throw coded(CODES.STORE, 'the object store write refused (' + ((e && e.code) || (e && e.message) || String(e)) + ') at ' + p + ' - nothing landed.');
    }
    try {
        atomicWriteFile(p + '.sha256', hashLib.sha256(persisted) + '  ' + p + '\n');
    } catch (e) {
        const err = coded(CODES.STORE, 'the object row LANDED at ' + p + ' but its sha256 pin did not write (' + ((e && e.code) || (e && e.message) || String(e)) + ') - the row is real, the store is unpinned; the write is refused so the split state is not reported as a clean save.');
        err.rowLanded = true;
        throw err;
    }
}

// ==================== VALIDATION ====================

function _text(value, name, max) {
    if (typeof value !== 'string') {
        throw coded(CODES.SHAPE, 'object ' + name + ' must be text.');
    }
    const t = value.trim();
    if (!t) throw coded(CODES.SHAPE, 'object ' + name + ' cannot be empty.');
    if (t.length > max) {
        throw coded(CODES.SHAPE, 'object ' + name + ' is longer than ' + max + ' characters.');
    }
    if (_hasControlByte(t)) {
        throw coded(CODES.SHAPE, 'object ' + name + ' carries a control byte - refuse, never repair.');
    }
    return t;
}

function _validateId(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw coded(CODES.SHAPE, 'an object id must match ' + ID_RE.source + ' (lowercase letters, digits, hyphens; 2-48 chars).');
    }
    return id;
}

function _validateKind(kind) {
    if (typeof kind !== 'string') throw coded(CODES.SHAPE, 'object kind must be text.');
    const t = kind.trim();
    if (!t || t.length > MAX_KIND) {
        throw coded(CODES.SHAPE, 'object kind must be 1-' + MAX_KIND + ' characters.');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(t)) {
        throw coded(CODES.SHAPE, 'object kind may contain only letters, digits, spaces, and . _ -');
    }
    return t;
}

function _validateSchema(schema) {
    if (schema === undefined || schema === null) return undefined;
    if (typeof schema === 'string') {
        const t = schema.trim();
        if (t.length > 2000) throw coded(CODES.SHAPE, 'object schema text is too long (max 2000 chars).');
        if (_hasControlByte(t)) throw coded(CODES.SHAPE, 'object schema carries a control byte.');
        return t;
    }
    if (typeof schema !== 'object' || Array.isArray(schema)) {
        throw coded(CODES.SHAPE, 'object schema must be a plain object or a display-hint string.');
    }
    // Must be representable as JSON data (plain, finite, no cycles).
    let encoded;
    try {
        encoded = JSON.stringify(schema);
    } catch (e) {
        throw coded(CODES.SHAPE, 'object schema is not plain JSON data (' + ((e && e.message) || 'unserializable') + ').');
    }
    if (encoded === undefined) throw coded(CODES.SHAPE, 'object schema is not plain JSON data.');
    return JSON.parse(encoded);
}

// ==================== ATTACH REFERENCES ====================

/**
 * Parse one typed attach reference. Pure helper.
 * @param {string} ref `type:target`
 * @returns {{ ref: string, type: string, target: string }}
 */
function parseRef(ref) {
    if (typeof ref !== 'string') {
        throw coded(CODES.SHAPE, 'an attach reference must be a string `type:target`.');
    }
    const text = ref.trim();
    if (!text) throw coded(CODES.SHAPE, 'an attach reference cannot be empty.');
    if (text.length > MAX_REF_LENGTH) {
        throw coded(CODES.SHAPE, 'an attach reference is longer than ' + MAX_REF_LENGTH + ' characters.');
    }
    if (_hasControlByte(text)) {
        throw coded(CODES.SHAPE, 'an attach reference carries a control byte - refuse, never repair.');
    }
    const at = text.indexOf(':');
    if (at <= 0) {
        throw coded(CODES.SHAPE, 'an attach reference must have the form `type:target` (one of ' + ATTACH_TYPES.join(', ') + ').');
    }
    const type = text.slice(0, at);
    const target = text.slice(at + 1).trim();
    if (!ATTACH_TYPES.includes(type)) {
        throw coded(CODES.UNKNOWN_TYPE, 'unknown attach type `' + type.slice(0, 40) + '` (known: ' + ATTACH_TYPES.join(', ') + ').');
    }
    if (!target) {
        throw coded(CODES.SHAPE, 'the `' + type + '` attach reference needs a target after the colon.');
    }
    return { ref: type + ':' + target, type, target };
}

/** Resolve a parsed reference against the current object store. */
function _resolveParsed(parsed, objects, forId) {
    const { type, target } = parsed;
    if (type === 'object') {
        if (!ID_RE.test(target)) {
            throw coded(CODES.UNRESOLVED, 'the nested object reference `' + parsed.ref + '` does not name a valid object id.');
        }
        if (target === forId) {
            throw coded(CODES.UNRESOLVED, 'object `' + forId + '` cannot attach itself (`' + parsed.ref + '`) - a container is not its own port.');
        }
        if (!objects.some((o) => o.id === target)) {
            throw coded(CODES.UNRESOLVED, 'the nested object `' + target + '` does not exist on this pod - refuse to leave a dangling pointer.');
        }
        return parsed;
    }
    if (type === 'file') {
        if (target.includes('\\') || target.startsWith('/') || /^[A-Za-z]:/.test(target)
            || target.split('/').some((seg) => seg === '..')) {
            throw coded(CODES.UNRESOLVED, 'the file reference `' + parsed.ref + '` must be a relative path with no `..` or root.');
        }
        return parsed;
    }
    if (type === 'link') {
        if (/\s/.test(target)) {
            throw coded(CODES.UNRESOLVED, 'the link reference `' + parsed.ref + '` contains whitespace and is not a URL.');
        }
        let url = null;
        try { url = new URL(target); } catch (e) { url = null; }
        if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
            throw coded(CODES.UNRESOLVED, 'the link reference `' + parsed.ref + '` is not an http or https URL.');
        }
        return parsed;
    }
    // agent | tool | service | connector | relay | node | note validate
    // target syntax only (documented at the top); they must be non-empty text.
    if (/\s/.test(target) && type !== 'note') {
        throw coded(CODES.UNRESOLVED, 'the `' + type + '` reference target may not contain whitespace.');
    }
    return parsed;
}

function _normalizeAttaches(input, objects, forId) {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) {
        throw coded(CODES.SHAPE, 'object attaches must be a list of `type:target` references.');
    }
    const out = [];
    for (const raw of input) {
        const parsed = _resolveParsed(parseRef(raw), objects, forId);
        if (!out.includes(parsed.ref)) out.push(parsed.ref);
    }
    return out;
}

// ==================== CRUD ====================

function list(_opts) {
    return _clone(_readStore()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function get(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw coded(CODES.NOT_FOUND, 'no object with id `' + String(id || '').slice(0, 60) + '` exists in this store.');
    }
    const found = _readStore().find((o) => o.id === id);
    if (!found) {
        throw coded(CODES.NOT_FOUND, 'no object with id `' + id + '` exists in this store.');
    }
    return _clone(found);
}

function define(def, opts) {
    const d = def || {};
    const id = _validateId(d.id);
    const kind = _validateKind(d.kind);
    const title = _text(d.title, 'title', MAX_TITLE);
    const schema = _validateSchema(d.schema);
    const objects = _readStore();
    if (objects.some((o) => o.id === id)) {
        throw coded(CODES.EXISTS, 'an object with id `' + id + '` already exists - refuse to overwrite a definition.');
    }
    const attaches = _normalizeAttaches(d.attaches, objects, id);
    const now = Date.now();
    const row = { id, kind, title, createdAt: now, updatedAt: now, definedBy: _actor(opts) };
    if (schema !== undefined) row.schema = schema;
    row.attaches = attaches;
    objects.push(row);
    _saveStore(objects);
    _emit('object:defined', { id, kind, attaches: attaches.length });
    _auditLine('[Objects] defined `' + id + '` (' + kind + ') with ' + attaches.length + ' attach(es)');
    return _clone(row);
}

function attach(id, ref) {
    const cleanId = typeof id === 'string' ? id : '';
    if (!ID_RE.test(cleanId)) {
        throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId.slice(0, 60) + '` exists in this store.');
    }
    const objects = _readStore();
    const row = objects.find((o) => o.id === cleanId);
    if (!row) throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId + '` exists in this store.');
    const parsed = _resolveParsed(parseRef(ref), objects, cleanId);
    row.attaches = Array.isArray(row.attaches) ? row.attaches : [];
    if (row.attaches.includes(parsed.ref)) {
        return _clone(row);   // idempotent: no duplicate, no rewrite
    }
    row.attaches.push(parsed.ref);
    row.updatedAt = Date.now();
    _saveStore(objects);
    _emit('object:attached', { id: cleanId, ref: parsed.ref, type: parsed.type });
    _auditLine('[Objects] attached `' + parsed.ref + '` to `' + cleanId + '`');
    return _clone(row);
}

function detach(id, ref) {
    const cleanId = typeof id === 'string' ? id : '';
    if (!ID_RE.test(cleanId)) {
        throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId.slice(0, 60) + '` exists in this store.');
    }
    const objects = _readStore();
    const row = objects.find((o) => o.id === cleanId);
    if (!row) throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId + '` exists in this store.');
    const parsed = parseRef(ref);
    const attaches = Array.isArray(row.attaches) ? row.attaches : [];
    const at = attaches.indexOf(parsed.ref);
    if (at === -1) {
        throw coded(CODES.UNRESOLVED, '`' + parsed.ref + '` is not attached to object `' + cleanId + '` - refuse to detach a port that is not there.');
    }
    attaches.splice(at, 1);
    row.attaches = attaches;
    row.updatedAt = Date.now();
    _saveStore(objects);
    _emit('object:detached', { id: cleanId, ref: parsed.ref, type: parsed.type });
    _auditLine('[Objects] detached `' + parsed.ref + '` from `' + cleanId + '`');
    return _clone(row);
}

function remove(id) {
    const cleanId = typeof id === 'string' ? id : '';
    if (!ID_RE.test(cleanId)) {
        throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId.slice(0, 60) + '` exists in this store.');
    }
    const objects = _readStore();
    const index = objects.findIndex((o) => o.id === cleanId);
    if (index === -1) throw coded(CODES.NOT_FOUND, 'no object with id `' + cleanId + '` exists in this store.');
    const nestedRef = 'object:' + cleanId;
    const holders = objects.filter((o) => o.id !== cleanId && Array.isArray(o.attaches) && o.attaches.includes(nestedRef));
    if (holders.length) {
        throw coded(CODES.UNRESOLVED, 'object `' + cleanId + '` is still attached to ' + holders.map((o) => '`' + o.id + '`').join(', ') + ' - detach those containers first; no dangling pointer.');
    }
    objects.splice(index, 1);
    _saveStore(objects);
    _emit('object:deleted', { id: cleanId });
    _auditLine('[Objects] removed `' + cleanId + '`');
    return { deleted: true, id: cleanId };
}

module.exports = {
    OBJECTS_VERSION,
    CODES,
    ATTACH_TYPES,
    list,
    get,
    define,
    attach,
    detach,
    remove,
    deleteObject: remove,
    parseRef,
    _storePath
};
