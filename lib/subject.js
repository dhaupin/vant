'use strict';
/**
 * Data subject access, written down (vant#668, lane legal).
 *
 * THE GAP, measured on this tree: `lib/erasure.js` erases the files an operator
 * NAMES, and there is no command that finds those files, no portable export of
 * everything held about one subject, and no receipt a third party can verify
 * without this install. A DSAR with a two-week deadline is not the moment to
 * write a script, and "we deleted it" without proof is not an answer.
 *
 * THE CATEGORIES (every one is a real store on this tree, and the doc names
 * where each comes from):
 *   brain      - files under the brain root whose path or text names the
 *                subject (skipping `legal/`, `state/`, `tmp-space/` and locks)
 *   audit      - rows of the hash-chained ledger that name the subject
 *   travelers  - index rows of `state/traveler-ledger.json` that name the
 *                subject, PLUS the packet bodies under `state/travelers/`
 *   messages   - individual messages inside `state/msg-conversations.json`
 * A category whose store is absent is reported as empty WITH its reason, never
 * silently dropped: an export that answers "nothing" because it could not look
 * is the failure this module exists to prevent.
 *
 * ROWS ARE THE UNIT, not stores. The first cut stringified a whole store, so
 * one matching byte returned every conversation (and every traveler) in a
 * single row - a sibling's data riding the subject's export. Each store is now
 * read through its real shape (`{conversations:[{messages:[]}]}`,
 * `{travelers:[]}`) and each ROW is matched on its own text.
 *
 * THE DELETE reuses `lib/erasure.js` rather than unlinking anything itself, so
 * the delete carries containment, the capability gate and the WAL, writes the
 * erasure receipt first, and appends the `legal:erase` tombstone last. NO
 * RECEIPT, NO DELETE holds here too: a receipt that cannot be signed refuses
 * the erasure before the first file leaves.
 *
 * THE RECEIPT carries a one-way subject reference (the plaintext id never
 * reaches it, so the receipt is not a second copy), the counts per category,
 * the erasure receipt path and the tombstone. It is signed with the same HMAC
 * helper the audit chain uses and verified offline from the bytes plus the key.
 * A recipient needs that key: the receipt is not a public signature, and the
 * doc says so.
 */

const fs = require('fs');
const path = require('path');
const hash = require('./hash');
const encrypt = require('./encrypt');
const canonical = require('./state/canonical');
const { VantError } = require('./error');
const primitives = require('./primitives');

const VERSION = '1.1';
const CATEGORIES = Object.freeze(['brain', 'audit', 'travelers', 'messages']);
const RECEIPT_DIR = 'legal/subject-receipts';
const RESIDUAL = 'the audit ledger and the traveler index keep their rows; erasure is not silence';

/** Stores read as rows, per category. Absent = an honest empty with a reason. */
const ROW_STORES = Object.freeze({
    travelers: 'state/traveler-ledger.json',
    messages: 'state/msg-conversations.json'
});
const TRAVELER_BODY_DIR = 'state/travelers';

// `legal/` holds the erasure receipts, `state/` the stores read as their own
// categories, `tmp-space/` scratch, `node_modules/` is never a brain dir. A
// dot-directory (.locks, .git, .cache) is runtime infrastructure, never a note.
const SKIP_DIRS = Object.freeze(['legal', 'state', 'tmp-space', 'node_modules']);
const MAX_SCAN_BYTES = 512 * 1024;

function _err(message, code) {
    return new VantError(message, { code, retryable: false });
}

function _id(id) {
    if (typeof id !== 'string' || id.trim() === '') {
        throw _err('subject: --id must be a non-empty string', 'E_SUBJECT_ID');
    }
    return id.trim();
}

/** Reuse the erasure reference: one definition of "a subject, one way". */
function _ref(id) {
    return require('./erasure').subjectRef(id);
}

function _root(opts = {}) {
    return require('./erasure').resolveBrainRoot(opts);
}

function _readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

/** The ledger index rows, whatever wrapper the file uses. */
function _travelerIndex(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.travelers)) return data.travelers;
    if (data && Array.isArray(data.entries)) return data.entries;
    return [];
}

/**
 * An array of rows from any JSON shape a store may hold. The audit ledger is
 * `{version, entries:[...]}` (lib/audit.js), the state stores are arrays or
 * `{rows:[...]}`; a bare object is one row.
 */
function _rows(value) {
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.entries)) return value.entries;
    if (value && Array.isArray(value.rows)) return value.rows;
    if (value && typeof value === 'object' && Object.keys(value).length) return [value];
    return [];
}

function _names(value, id) {
    try { return JSON.stringify(value).indexOf(id) !== -1; } catch (e) { return false; }
}

function _walk(root, rel = '', out = []) {
    let entries = [];
    let error = null;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (e) {
        return { files: out, error: e && e.code === 'ENOENT' ? null : (e && e.message) };
    }
    for (const entry of entries) {
        const childRel = rel ? path.join(rel, entry.name) : entry.name;
        if (entry.name.startsWith('.')) continue;   // evidence files and runtime dot-dirs
        if (entry.isDirectory()) {
            if (SKIP_DIRS.indexOf(entry.name) !== -1) continue;
            // A nested unreadable directory is a degraded read, not an empty
            // one: keep the first error so the export reports it.
            const sub = _walk(root, childRel, out);
            if (!error && sub.error) error = sub.error;
            continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name.startsWith('.audit')) continue;   // the evidence trail
        out.push(childRel.split(path.sep).join('/'));
    }
    return { files: out, error };
}

/**
 * Read one walked file once: its text (up to MAX_SCAN_BYTES) and its digest.
 * One `statSync` plus one `readFileSync`, so the fs census does not grow per
 * caller that needs to match a file's bytes.
 */
function _candidate(root, rel) {
    const abs = path.join(root, rel);
    let stat = null;
    try { stat = fs.statSync(abs); } catch (e) { return null; }
    let buf = Buffer.alloc(0);
    try { buf = fs.readFileSync(abs); } catch (e) { return null; }
    const text = buf.length <= MAX_SCAN_BYTES ? buf.toString('utf8') : '';
    return { rel, bytes: stat.size, text, sha256: 'sha256:' + hash.sha256(buf) };
}

function _collectBrain(root, id) {
    const walked = _walk(root);
    const found = [];
    for (const rel of walked.files) {
        const file = _candidate(root, rel);
        if (!file) continue;
        if (rel.indexOf(id) === -1 && file.text.indexOf(id) === -1) continue;
        found.push({ path: rel, bytes: file.bytes, sha256: file.sha256 });
    }
    found.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { rows: found, error: walked.error };
}

function _ledgerPath(root) {
    const candidates = [
        path.join(root, '.audit.json'),
        path.join(path.dirname(root), '.audit.json'),
        path.join(path.dirname(path.dirname(root)), '.audit.json')
    ];
    for (const c of candidates) {
        try { if (fs.statSync(c).isFile()) return c; } catch (e) { /* next */ }
    }
    return null;
}

function _collectAudit(root, id) {
    const file = _ledgerPath(root);
    if (!file) return { rows: [], error: 'no .audit.json beside this brain' };
    const data = _readJson(file);
    if (!data) return { rows: [], error: '.audit.json could not be read' };
    return { rows: _rows(data).filter((r) => _names(r, id)), error: null };
}

function _storeData(root, rel) {
    const file = path.join(root, rel);
    let stat = null;
    try { stat = fs.statSync(file); } catch (e) {
        return { data: null, error: e && e.code === 'ENOENT' ? rel + ' is absent' : rel + ' could not be read' };
    }
    if (!stat.isFile()) return { data: null, error: rel + ' is not a file' };
    const data = _readJson(file);
    if (data === null) return { data: null, error: rel + ' does not parse as JSON' };
    return { data, error: null };
}

/**
 * Traveler rows: the ledger INDEX rows that name the subject, plus every
 * packet BODY under `state/travelers/` that names the subject. The body is
 * the personal payload; the index row is `{id, tr, from, seq, ts}`.
 */
function _collectTravelers(root, id) {
    const store = _storeData(root, ROW_STORES.travelers);
    const rows = store.data === null ? [] : _travelerIndex(store.data).filter((r) => _names(r, id));
    const bodies = [];
    const walked = _walk(root, TRAVELER_BODY_DIR);
    for (const rel of walked.files) {
        if (!rel.endsWith('.json')) continue;
        const file = _candidate(root, rel);
        if (!file || file.text.indexOf(id) === -1) continue;
        let body = null;
        try { body = JSON.parse(file.text); } catch (e) { body = file.text; }
        bodies.push({ path: rel, bytes: file.bytes, sha256: file.sha256, body });
    }
    bodies.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { rows: rows.concat(bodies), error: store.error || walked.error };
}

/**
 * Message rows: ONE ROW PER MESSAGE, so a conversation shared with a third
 * party carries only the subject's messages into the export. The store shape
 * is `{conversations:[{id, messages:[...], participants:[...]}]}`; a bare array
 * (an older fixture) is read as a list of messages.
 */
function _collectMessages(root, id) {
    const store = _storeData(root, ROW_STORES.messages);
    if (store.data === null) return { rows: [], error: store.error };
    const rows = [];
    if (Array.isArray(store.data)) {
        for (const m of store.data) if (_names(m, id)) rows.push(m);
        return { rows, error: null };
    }
    const conversations = store.data && Array.isArray(store.data.conversations)
        ? store.data.conversations : null;
    if (!conversations) return { rows: [], error: ROW_STORES.messages + ' has no conversations array' };
    for (const c of conversations) {
        if (!c || !Array.isArray(c.messages)) continue;
        for (const m of c.messages) {
            if (_names(m, id)) rows.push({ conversation: c.id === undefined ? null : c.id, message: m });
        }
    }
    return { rows, error: null };
}

/**
 * Everything held about one subject, as data. Read-only.
 * @param {{id: string, brainRoot?: string}} opts
 */
function exportSubject(opts = {}) {
    const id = _id(opts.id);
    const root = _root(opts);
    const ref = _ref(id);
    const brain = _collectBrain(root, id);
    const audit = _collectAudit(root, id);
    const travelers = _collectTravelers(root, id);
    const messages = _collectMessages(root, id);
    const sections = { brain, audit, travelers, messages };
    const notes = {};
    const counts = {};
    for (const name of CATEGORIES) {
        counts[name] = sections[name].rows.length;
        if (sections[name].error) notes[name] = sections[name].error;
    }
    return {
        version: VERSION,
        kind: 'subject-access-export',
        at: new Date().toISOString(),
        subjectRef: ref.ref,
        subjectRefMode: ref.mode,
        brainRoot: root,
        categories: CATEGORIES.slice(),
        brain: brain.rows,
        audit: audit.rows,
        travelers: travelers.rows,
        messages: messages.rows,
        counts,
        notes,
        residual: RESIDUAL
    };
}

/** Write the export where the reviewer can take it. */
function writeExport(opts = {}) {
    if (typeof opts.out !== 'string' || opts.out.trim() === '') {
        throw _err('subject export: --out must name a file', 'E_SUBJECT_OUT');
    }
    const data = exportSubject(opts);
    const out = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // The export is personal data: same crash-safe write every state file gets,
    // mode 0600 (a DSAR bundle is not world-readable).
    primitives.atomicWriteFile(out, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return { out, counts: data.counts, subjectRef: data.subjectRef, categories: data.categories };
}

function _key(key) {
    if (typeof key === 'string' && key.length) return key;
    if (process.env.VANT_TOKEN_SECRET) return process.env.VANT_TOKEN_SECRET;
    try {
        const config = require('./config');
        const k = typeof config.tokenSecret === 'function' ? config.tokenSecret() : null;
        return typeof k === 'string' && k.length ? k : null;
    } catch (e) { return null; }
}

function _canonicalBytes(body) {
    return canonical.encodeJson(body);
}

/**
 * The file targets an erasure walks: the subject's brain files and the packet
 * bodies under `state/travelers/`. The index rows stay (see RESIDUAL).
 */
function _fileTargets(data) {
    const rows = data.brain.map((b) => b.path);
    for (const row of data.travelers) if (row && typeof row.path === 'string') rows.push(row.path);
    return rows;
}

/**
 * Remove the subject's messages from the conversation store, keeping the other
 * party's messages and the conversation itself. The store is rewritten through
 * `lib/state-store.js`, so the write carries the brain lock, the kind marker,
 * the anchor and the audit row every state write has.
 * @returns {{erased: number, error: string|null}}
 */
function _eraseMessages(root, id) {
    const rel = ROW_STORES.messages;
    const data = _readJson(path.join(root, rel));
    if (data === null) return { erased: 0, error: null };
    let removed = 0;
    if (Array.isArray(data)) {
        const keep = data.filter((r) => !_names(r, id));
        removed = data.length - keep.length;
        if (removed) primitives.atomicWriteFile(path.join(root, rel), JSON.stringify(keep, null, 2) + '\n');
        return { erased: removed, error: null };
    }
    const conversations = data && Array.isArray(data.conversations) ? data.conversations : null;
    if (!conversations) return { erased: 0, error: null };
    let changed = false;
    for (const c of conversations) {
        if (!c || !Array.isArray(c.messages)) continue;
        const keep = c.messages.filter((m) => !_names(m, id));
        if (keep.length !== c.messages.length) {
            removed += c.messages.length - keep.length;
            c.messages = keep;
            changed = true;
        }
        if (Array.isArray(c.participants)) {
            const kept = c.participants.filter((p) => String(p).indexOf(id) === -1);
            if (kept.length !== c.participants.length) { c.participants = kept; changed = true; }
        }
    }
    if (!changed) return { erased: 0, error: null };
    const ok = require('./state-store').persist({ moduleName: 'msg', stateFile: rel, data });
    if (!ok) return { erased: 0, error: 'the message store refused the rewrite' };
    return { erased: removed, error: null };
}

function _receiptBody(plan, phase) {
    return {
        version: VERSION,
        kind: 'subject-erasure-receipt',
        phase,
        at: new Date().toISOString(),
        subjectRef: plan.subjectRef,
        subjectRefMode: plan.subjectRefMode,
        counts: plan.counts,
        targets: plan.targets,
        erased: 0,
        rows: { messages: 0, travelerBodies: 0 },
        eraseReceipt: null,
        tombstone: null,
        chain: null,
        retained: {
            audit: 'the hash-chained ledger keeps its rows; rewriting it would destroy the evidence',
            travelers: 'the traveler index rows keep {id, tr, from, seq, ts}; the packet bodies are erased'
        },
        residual: RESIDUAL
    };
}

/**
 * Delete everything the export found, through lib/erasure.js, and sign a
 * receipt. `apply: false` (default) only plans.
 *
 * NO RECEIPT, NO DELETE holds for the whole act: the signed receipt is written
 * to `legal/subject-receipts/` BEFORE the first file or row leaves, and refused
 * (nothing deleted) when it cannot be signed or written. The final receipt is
 * the same file, re-signed with what actually happened.
 */
function deleteSubject(opts = {}) {
    const id = _id(opts.id);
    const root = _root(opts);
    const key = _key(opts.key);
    const data = exportSubject({ id, brainRoot: root });
    const targets = _fileTargets(data);
    const plan = {
        version: VERSION,
        kind: 'subject-erasure-plan',
        at: new Date().toISOString(),
        subjectRef: data.subjectRef,
        subjectRefMode: data.subjectRefMode,
        brainRoot: root,
        targets,
        counts: data.counts,
        notes: data.notes,
        residual: RESIDUAL
    };
    if (!opts.apply) {
        return Object.assign({ applied: false, phase: 'planned', receipt: null }, plan);
    }
    // NO RECEIPT, NO DELETE: without a key there is no receipt, so nothing goes.
    if (!key) {
        return Object.assign({
            applied: false,
            phase: 'refused',
            refused: 'no-receipt-key',
            code: 'E_SUBJECT_NO_KEY',
            error: 'subject delete: no receipt key (set VANT_TOKEN_SECRET) - a delete '
                + 'that cannot be proven is refused before the first file leaves',
            receipt: null
        }, plan);
    }

    // 1. The receipt exists — signed — before anything is erased.
    let receiptRel = path.join(RECEIPT_DIR, 'subject-' + Date.now() + '.json').split(path.sep).join('/');
    let signed = null;
    try {
        const body = _receiptBody(plan, 'planned');
        signed = Object.assign({}, body, { signature: _sign(body, key) });
        fs.mkdirSync(path.join(root, RECEIPT_DIR), { recursive: true });
        primitives.atomicWriteFile(path.join(root, receiptRel), JSON.stringify(signed, null, 2) + '\n', { mode: 0o600 });
    } catch (e) {
        return Object.assign({
            applied: false,
            phase: 'refused',
            refused: 'receipt-unwritable',
            code: 'E_SUBJECT_RECEIPT',
            error: 'subject delete: the receipt could not be signed and written (' + (e && e.message) + ') - nothing was deleted',
            receipt: null,
            receiptRel: null
        }, plan);
    }

    // 2. The files, through the eraser (its own receipt comes first).
    let eraseResult = null;
    if (targets.length) {
        eraseResult = require('./erasure').erase({
            subject: id,
            files: targets,
            brainRoot: root,
            apply: true
        });
    }

    // 3. The message rows, then the receipt that names the whole act.
    const messages = _eraseMessages(root, id);

    let receiptError = null;
    try {
        const body = _receiptBody(plan, 'done');
        body.erased = eraseResult ? eraseResult.erased : 0;
        body.rows = {
            messages: messages.erased,
            travelerBodies: data.travelers.filter((r) => r && typeof r.path === 'string').length
        };
        body.eraseReceipt = eraseResult ? eraseResult.receipt : null;
        body.tombstone = eraseResult ? eraseResult.tombstone : null;
        body.chain = eraseResult ? { before: eraseResult.chainBefore, after: eraseResult.chainAfter } : null;
        if (messages.error) body.rowErrors = { messages: messages.error };
        signed = Object.assign({}, body, { signature: _sign(body, key) });
        primitives.atomicWriteFile(path.join(root, receiptRel), JSON.stringify(signed, null, 2) + '\n', { mode: 0o600 });
    } catch (e) {
        receiptError = e && e.message ? e.message : String(e);
    }

    return Object.assign({
        applied: true,
        phase: 'done',
        erased: eraseResult ? eraseResult.erased : 0,
        erase: eraseResult,
        messagesErased: messages.erased,
        messageError: messages.error || null,
        receipt: signed,
        receiptRel,
        receiptError
    }, plan, { targets });
}

function _sign(body, key) {
    return { alg: 'hmac-sha256', keyScope: 'vant/subject-receipt/v1', sig: encrypt.hmacSign(key, _canonicalBytes(body)) };
}

/**
 * Verify a receipt offline. Answers a verdict, never throws: an unreadable
 * receipt is `{valid:false, code}` like any other refusal.
 * @param {object} receipt the JSON that was signed (with its signature)
 * @param {string} key the HMAC key the install used
 */
function verifyReceipt(receipt, key) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
        return { valid: false, code: 'E_SUBJECT_RECEIPT_SHAPE' };
    }
    // No explicit key: fall back to the installed secret, the same one the
    // signer used, so `vant subject verify` needs no key on the command line.
    key = _key(key);
    if (!key) return { valid: false, code: 'E_SUBJECT_NO_KEY' };
    const sig = receipt.signature;
    if (!sig || typeof sig !== 'object' || typeof sig.sig !== 'string' || sig.alg !== 'hmac-sha256') {
        return { valid: false, code: 'E_SUBJECT_RECEIPT_UNSIGNED' };
    }
    const body = Object.assign({}, receipt);
    delete body.signature;
    let ok = false;
    try { ok = encrypt.hmacVerify(key, _canonicalBytes(body), sig.sig) === true; } catch (e) { ok = false; }
    if (!ok) return { valid: false, code: 'E_SUBJECT_RECEIPT_BAD_SIGNATURE' };
    if (receipt.kind !== 'subject-erasure-receipt') {
        return { valid: false, code: 'E_SUBJECT_RECEIPT_KIND' };
    }
    return { valid: true, code: null, subjectRef: receipt.subjectRef, counts: receipt.counts };
}

module.exports = {
    VERSION,
    CATEGORIES,
    RECEIPT_DIR,
    RESIDUAL,
    ROW_STORES,
    exportSubject,
    writeExport,
    deleteSubject,
    verifyReceipt
};
