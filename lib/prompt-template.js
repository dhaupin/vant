/**
 * Prompt template integrity (vant#632)
 *
 * THE GAP: a system prompt is the closest thing an agent has to a policy
 * document, and in this tree it is a plain markdown file
 * (`models/public/<brain>/agents/vant-agent-<id>/AGENT.md`). Nothing hashed it,
 * nothing recorded which version produced a behaviour, and a brain-local copy
 * with the same id silently SHADOWED the shipped one (`lib/agents/protos.js`
 * searches `models/private/...` first). An edit was a one-line diff in a file
 * nobody reads closely, and the agent's decisions changed with it.
 *
 * WHAT THIS MODULE MAKES TRUE (measured inventory: 26 shipped templates):
 *
 *   - `catalogue()` walks the shipped set and hashes every file with the one
 *     hash surface (`lib/hash.js`), and names every brain-local copy as such.
 *   - `resolve(id)` is the loader's answer with a refusal in front of it: a
 *     local copy that would shadow a shipped template is REFUSED with
 *     `E_PROMPT_TEMPLATE_SHADOWED` unless an operator recorded an override
 *     (`allowLocal()`), and the refusal names both hashes so the diff is
 *     visible before anyone approves it.
 *   - `record(id)` writes the hash onto the audit row for the decision it
 *     produced (`template:used`), so "which prompt said this?" is a query.
 *   - `verify()` compares the tree against `models/public/vant/agents/templates.json`
 *     - the versioned manifest - and answers DRIFT by id with both hashes.
 *   - `bundleSection()` is what `lib/export-bundle.js` writes into the
 *     conformance bundle, so the hashes travel with the evidence.
 *
 * RESIDUAL, stated plainly: a hash proves the bytes did not change. It does
 * not prove the text is good, and it cannot tie a provider's answer to the
 * prompt it says it used. The pin proves who declared which prompt and when.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const hash = require('./hash');
const primitives = require('./primitives');

const VERSION = '1.0';
const MANIFEST_REL = 'models/public/vant/agents/templates.json';
const OVERRIDES_FILE = 'prompt-overrides.json';
const E_SHADOWED = 'E_PROMPT_TEMPLATE_SHADOWED';
const E_UNKNOWN = 'E_PROMPT_TEMPLATE_UNKNOWN';
const E_UNAUDITED = 'E_PROMPT_TEMPLATE_UNAUDITED';
const MAX_ID = 64;
// An id becomes a directory name. A name with a slash, a dot-dot or a control
// character is a path, not a template id; refusing here is the whole guard.
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function _repoRoot() {
    return path.resolve(__dirname, '..');
}

function _refusal(message, code, statusCode, details) {
    const errors = require('./error');
    return new errors.VantError('prompt template: ' + message, {
        code,
        retryable: false,
        statusCode,
        details: details || {}
    });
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
        if (!_validBrainName(opts.brain)) {
            throw _refusal('unusable brain name ' + JSON.stringify(String(opts.brain).slice(0, 80)),
                E_UNKNOWN, 400, { brain: typeof opts.brain === 'string' ? opts.brain.slice(0, 200) : null });
        }
        return opts.brain;
    }
    // The same precedence model-provenance uses: an explicit pin first, then
    // the persisted current brain. A pin that is not a plain segment is ignored,
    // as brain.getBrainPath() ignores it.
    const pinned = process.env.VANT_BRAIN;
    if (typeof pinned === 'string' && pinned.trim().length > 0 && _validBrainName(pinned.trim())) {
        return pinned.trim();
    }
    try {
        const b = require('./brain');
        const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
        if (current && _validBrainName(current)) return current;
    } catch (e) { /* no brain module: the default below is honest */ }
    return 'vant';
}

/** Resolve a manifest path under the repo root; never leave the repo. */
function _repoFile(rel) {
    if (typeof rel !== 'string' || rel.length === 0 || rel.length > 300 || rel.includes('\0')) {
        throw _refusal('manifest path must be a non-empty relative path', E_UNKNOWN, 400, {});
    }
    const root = _repoRoot();
    const file = path.resolve(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) {
        throw _refusal('manifest path escapes the repository', E_UNKNOWN, 400, {});
    }
    return file;
}

function overridesFile(opts = {}) {
    return path.join(_repoRoot(), 'models', 'private', _brainName(opts), 'state', OVERRIDES_FILE);
}

/** Validate an id before it is used as a path segment. */
function assertId(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw _refusal('unusable template id ' + JSON.stringify(id)
            + ' (lowercase letters, digits and single dashes, at most ' + MAX_ID + ' characters)',
        E_UNKNOWN, 400, { id: typeof id === 'string' ? id.slice(0, 200) : null });
    }
    return id;
}

/** The sha256 of a template's bytes, through the one hash surface. */
function hashText(text) {
    return hash.sha256(text);
}

function _readFile(abs) {
    return fs.readFileSync(abs);
}

/**
 * Every `vant-agent-<id>/AGENT.md` under one agents directory.
 * A read error is REPORTED, never treated as "no templates": an unreadable
 * directory is not an empty one.
 */
function _scanAgentsDir(dir) {
    const out = { templates: [], error: null };
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        if (e && e.code === 'ENOENT') return out;
        out.error = String((e && e.message) || e);
        return out;
    }
    for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.startsWith('vant-agent-')) continue;
        const id = ent.name.slice('vant-agent-'.length);
        if (!ID_RE.test(id)) continue;
        const rel = path.join(dir, ent.name, 'AGENT.md');
        let buf;
        try {
            buf = _readFile(rel);
        } catch (e) {
            if (e && e.code === 'ENOENT') continue;
            out.error = out.error || String((e && e.message) || e);
            continue;
        }
        out.templates.push({ id, abs: rel, sha256: hash.sha256(buf), bytes: buf.length });
    }
    return out;
}

function _publicBrains() {
    const dir = path.join(_repoRoot(), 'models', 'public');
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
            .map((d) => d.name)
            .sort();
    } catch (e) {
        return [];
    }
}

function _rel(abs) {
    return path.relative(_repoRoot(), abs).split(path.sep).join('/');
}

/**
 * The whole template surface as data.
 *
 * @param {object} [opts] - { brain } to read a specific brain's local dir
 * @returns {{templates: object, shadowed: string[], local: string[],
 *            shipped: string[], unreadable: string[]}}
 *
 * A template present in BOTH sets is reported once, as `local`, carrying
 * `shadowed: true` and the shipped hash it would replace. That is the fact the
 * refusal in `resolve()` acts on.
 */
function catalogue(opts = {}) {
    const shipped = new Map();
    for (const brain of _publicBrains()) {
        const dir = path.join(_repoRoot(), 'models', 'public', brain, 'agents');
        const scan = _scanAgentsDir(dir);
        for (const t of scan.templates) {
            if (shipped.has(t.id)) continue;
            shipped.set(t.id, Object.assign({ source: 'shipped', brain }, t, { rel: _rel(t.abs) }));
        }
    }

    const brainName = _brainName(opts);
    const localScan = _scanAgentsDir(path.join(_repoRoot(), 'models', 'private', brainName, 'agents'));
    const templates = {};
    for (const [id, t] of shipped) templates[id] = Object.assign({}, t, { shadowed: false });

    const shadowed = [];
    const local = [];
    const unreadable = [];
    if (localScan.error) unreadable.push('models/private/' + brainName + '/agents: ' + localScan.error);
    for (const t of localScan.templates) {
        const base = shipped.get(t.id) || null;
        templates[t.id] = {
            id: t.id,
            source: 'local',
            brain: brainName,
            rel: _rel(t.abs),
            sha256: t.sha256,
            bytes: t.bytes,
            shadowed: !!base,
            shippedHash: base ? base.sha256 : null
        };
        local.push(t.id);
        if (base) shadowed.push(t.id);
    }

    return {
        brain: brainName,
        templates,
        shipped: Array.from(shipped.keys()).sort(),
        local: local.sort(),
        shadowed: shadowed.sort(),
        unreadable
    };
}

/** The recorded operator overrides for this brain. Never throws. */
function overrides(opts = {}) {
    const file = overridesFile(opts);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') return { version: VERSION, allow: {}, file, unreadable: null };
        return { version: VERSION, allow: {}, file, unreadable: String((e && e.message) || e) };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.allow
            || typeof parsed.allow !== 'object' || Array.isArray(parsed.allow)) {
            return { version: VERSION, allow: {}, file, unreadable: 'shape is not { allow: { ... } }' };
        }
        return { version: typeof parsed.version === 'string' ? parsed.version : VERSION, allow: parsed.allow, file, unreadable: null };
    } catch (e) {
        return { version: VERSION, allow: {}, file, unreadable: String((e && e.message) || e) };
    }
}

function _overrideFor(id, shippedHash, opts = {}) {
    const store = overrides(opts);
    const row = Object.prototype.hasOwnProperty.call(store.allow, id) ? store.allow[id] : null;
    if (!row || typeof row !== 'object') return { row: null, store };
    // An override written against a DIFFERENT shipped template is stale: the
    // file it approved is gone, so the approval does not carry to a new one.
    if (row.shippedHash && shippedHash && row.shippedHash !== shippedHash) {
        return { row: null, store, stale: row };
    }
    return { row, store };
}

/**
 * What the loader would get, with the shadow refusal in front of it.
 *
 * @param {string} id - the agent proto id (`general`, `security`, ...)
 * @param {object} [opts] - { brain }
 * @returns {{id, source, rel, sha256, bytes, shadowed, override}}
 */
function resolve(id, opts = {}) {
    assertId(id);
    const cat = catalogue(opts);
    const entry = cat.templates[id];
    if (!entry) {
        throw _refusal('no template with id ' + JSON.stringify(id)
            + ' (shipped: ' + cat.shipped.length + ', brain: ' + cat.brain + ')',
        E_UNKNOWN, 404, { id, brain: cat.brain });
    }
    if (entry.source !== 'local') {
        return { id, source: 'shipped', rel: entry.rel, sha256: entry.sha256, bytes: entry.bytes, shadowed: false, override: null };
    }
    if (!entry.shadowed) {
        return { id, source: 'local', rel: entry.rel, sha256: entry.sha256, bytes: entry.bytes, shadowed: false, override: null };
    }
    const found = _overrideFor(id, entry.shippedHash, opts);
    if (!found.row) {
        throw _refusal('a brain-local copy of ' + JSON.stringify(id) + ' would SHADOW the shipped template '
            + '(shipped ' + String(entry.shippedHash).slice(0, 12) + '…, local ' + String(entry.sha256).slice(0, 12) + '…)'
            + ' - the shipped prompt cannot be replaced silently; approve it with `allowLocal(id, { by })` to record the override',
        E_SHADOWED, 403, {
            id,
            shippedHash: entry.shippedHash,
            localHash: entry.sha256,
            staleOverride: found.stale ? found.stale.shippedHash : null,
            remedy: 'allowLocal(' + id + ', { by: "<operator>" }) - record the override, then retry'
        });
    }
    return {
        id,
        source: 'local',
        rel: entry.rel,
        sha256: entry.sha256,
        bytes: entry.bytes,
        shadowed: true,
        override: { shippedHash: found.row.shippedHash || null, by: found.row.by || null, at: found.row.at || null }
    };
}

/**
 * Record an operator's approval for a brain-local template to replace a
 * shipped one. Refuses without an operator identity: an anonymous override is
 * exactly the silent replacement this module exists to stop.
 *
 * The audit row lands BEFORE the store accepts the value, so an approval that
 * cannot be audited does not take effect.
 */
function allowLocal(id, opts = {}) {
    assertId(id);
    const by = typeof opts.by === 'string' ? opts.by.trim() : '';
    if (!by) {
        throw _refusal('an override needs an operator identity (allowLocal(id, { by }))',
            E_SHADOWED, 403, { id, reason: 'operator-required' });
    }
    const entry = catalogue(opts).templates[id];
    if (!entry || entry.source !== 'local' || !entry.shadowed) {
        // Nothing to approve: no local copy, or no shipped template behind it.
        throw _refusal('there is no brain-local copy of ' + JSON.stringify(id) + ' shadowing a shipped template',
            E_UNKNOWN, 400, { id, reason: 'nothing-to-override' });
    }
    const audit = require('./audit');
    try {
        audit.log('template:override', {
            id, shippedHash: entry.shippedHash, localHash: entry.sha256, by
        });
    } catch (e) {
        throw _refusal('the override row could not be written, so the approval did not take effect ('
            + ((e && e.message) || e) + ')', E_UNAUDITED, 500, { id, by });
    }
    const store = overrides(opts);
    const file = store.file || overridesFile(opts);
    const allow = Object.assign({}, store.allow);
    allow[id] = { shippedHash: entry.shippedHash, localHash: entry.sha256, by, at: new Date().toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    primitives.atomicWriteFile(file, JSON.stringify({ version: VERSION, allow }, null, 2) + '\n');
    return { id, shippedHash: entry.shippedHash, localHash: entry.sha256, by, file, audited: true };
}

/**
 * Put the hash of the prompt a decision used onto its audit row. This is the
 * half the issue asks for that a catalogue cannot give: WHICH template said
 * this, on the row that proves it.
 */
function record(id, opts = {}) {
    const t = resolve(id, opts);
    let audited = false;
    let error = null;
    try {
        const audit = require('./audit');
        audit.log('template:used', {
            id: t.id,
            sha256: t.sha256,
            source: t.source,
            shadowed: t.shadowed,
            overrideBy: t.override ? t.override.by : null,
            by: typeof opts.by === 'string' ? opts.by : null
        });
        audited = true;
    } catch (e) {
        error = String((e && e.message) || e);
    }
    return Object.assign({}, t, { audited, error });
}

/** Read the versioned manifest beside the shipped templates. */
function manifest(rel = MANIFEST_REL) {
    const file = _repoFile(rel);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        return { file, version: null, templates: {}, unreadable: String((e && e.message) || e) };
    }
    try {
        const parsed = JSON.parse(raw);
        const templates = (parsed && typeof parsed === 'object'
            && parsed.templates && typeof parsed.templates === 'object') ? parsed.templates : {};
        return { file, version: parsed.version || null, templates, unreadable: null, note: parsed.note || null };
    } catch (e) {
        return { file, version: null, templates: {}, unreadable: String((e && e.message) || e) };
    }
}

/**
 * Compare the tree with the manifest. A changed template is DRIFT with both
 * digests, so the reader does not have to diff 26 files to find it.
 */
function verify(opts = {}) {
    const cat = catalogue(opts);
    const man = manifest();
    const drift = [];
    const missing = [];
    const untracked = [];
    for (const [id, t] of Object.entries(cat.templates)) {
        const recorded = man.templates[id];
        if (!recorded) { untracked.push(id); continue; }
        const was = typeof recorded === 'string' ? recorded : recorded.sha256;
        if (was !== t.sha256) drift.push({ id, from: was || null, to: t.sha256, source: t.source });
    }
    for (const id of Object.keys(man.templates)) {
        if (!cat.templates[id]) missing.push(id);
    }
    return {
        ok: !man.unreadable && drift.length === 0 && missing.length === 0 && untracked.length === 0,
        manifest: man.file,
        manifestUnreadable: man.unreadable || null,
        count: Object.keys(cat.templates).length,
        drift,
        missing: missing.sort(),
        untracked: untracked.sort(),
        unreadable: cat.unreadable
    };
}

/** The manifest body for the current tree (deterministic: sorted, no clock). */
function manifestBody() {
    const cat = catalogue();
    const templates = {};
    for (const id of Object.keys(cat.templates).sort()) {
        const t = cat.templates[id];
        templates[id] = { sha256: t.sha256, bytes: t.bytes, source: t.source, rel: t.rel };
    }
    return {
        version: VERSION,
        note: 'Shipped prompt templates (agents/*/AGENT.md) and their digests. A change here needs a `template: <id> <old-hash> -> <new-hash>` note in CHANGELOG.md.',
        templates
    };
}

/** Rewrite the manifest from the tree. The maintainer's half of the gate. */
function rebuildManifest(rel = MANIFEST_REL) {
    const file = _repoFile(rel);
    const body = manifestBody();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    primitives.atomicWriteFile(file, JSON.stringify(body, null, 2) + '\n');
    return { file, templates: Object.keys(body.templates).length, digest: hash.hash(body) };
}

/** What a conformance bundle carries about the prompts behind the evidence. */
function bundleSection(opts = {}) {
    const cat = catalogue(opts);
    const hashes = {};
    const sources = {};
    for (const id of Object.keys(cat.templates).sort()) {
        hashes[id] = cat.templates[id].sha256;
        sources[id] = cat.templates[id].source;
    }
    const store = overrides(opts);
    const overridesOut = {};
    for (const id of Object.keys(store.allow).sort()) {
        const row = store.allow[id] || {};
        overridesOut[id] = { shippedHash: row.shippedHash || null, localHash: row.localHash || null, by: row.by || null, at: row.at || null };
    }
    return {
        count: Object.keys(hashes).length,
        hashes,
        sources,
        shadowed: cat.shadowed,
        overrides: overridesOut,
        overridesUnreadable: store.unreadable || null,
        note: 'A digest proves the prompt bytes did not change; it does not prove the text is good, nor that a provider used it.'
    };
}

module.exports = {
    VERSION,
    MANIFEST_REL,
    OVERRIDES_FILE,
    E_SHADOWED,
    E_UNKNOWN,
    E_UNAUDITED,
    assertId,
    hashText,
    catalogue,
    resolve,
    overrides,
    overridesFile,
    allowLocal,
    record,
    manifest,
    manifestBody,
    rebuildManifest,
    verify,
    bundleSection
};
