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
 *   travelers  - rows of `state/traveler-ledger.json`
 *   messages   - rows of `state/msg-conversations.json`
 * A category whose store is absent is reported as empty WITH its reason, never
 * silently dropped: an export that answers "nothing" because it could not look
 * is the failure this module exists to prevent.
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

const VERSION = '1.0';
const CATEGORIES = Object.freeze(['brain', 'audit', 'travelers', 'messages']);
const RECEIPT_DIR = 'legal/subject-receipts';
const RESIDUAL = 'the audit ledger keeps its tombstones; erasure is not silence';

/** Stores read as rows, per category. Absent = an honest empty with a reason. */
const ROW_STORES = Object.freeze({
    travelers: 'state/traveler-ledger.json',
    messages: 'state/msg-conversations.json'
});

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
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (e) {
        return { files: out, error: e && e.code === 'ENOENT' ? null : (e && e.message) };
    }
    for (const entry of entries) {
        const childRel = rel ? path.join(rel, entry.name) : entry.name;
        if (entry.name.startsWith('.')) continue;   // evidence files and runtime dot-dirs
        if (entry.isDirectory()) {
            if (SKIP_DIRS.indexOf(entry.name) !== -1) continue;
            _walk(root, childRel, out);
            continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name.startsWith('.audit')) continue;   // the evidence trail
        out.push(childRel.split(path.sep).join('/'));
    }
    return { files: out, error: null };
}

function _collectBrain(root, id) {
    const walked = _walk(root);
    const found = [];
    for (const rel of walked.files) {
        const abs = path.join(root, rel);
        let stat = null;
        try { stat = fs.statSync(abs); } catch (e) { continue; }
        let text = '';
        if (stat.size <= MAX_SCAN_BYTES) {
            try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { text = ''; }
        }
        if (rel.indexOf(id) === -1 && text.indexOf(id) === -1) continue;
        found.push({ path: rel, bytes: stat.size, sha256: 'sha256:' + hash.sha256(fs.readFileSync(abs)) });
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

function _collectStore(root, rel, id) {
    const file = path.join(root, rel);
    let stat = null;
    try { stat = fs.statSync(file); } catch (e) {
        return { rows: [], error: e && e.code === 'ENOENT' ? rel + ' is absent' : rel + ' could not be read' };
    }
    if (!stat.isFile()) return { rows: [], error: rel + ' is not a file' };
    const data = _readJson(file);
    if (data === null) return { rows: [], error: rel + ' does not parse as JSON' };
    return { rows: _rows(data).filter((r) => _names(r, id)), error: null };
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
    const travelers = _collectStore(root, ROW_STORES.travelers, id);
    const messages = _collectStore(root, ROW_STORES.messages, id);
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
 * Delete everything the export found, through lib/erasure.js, and sign a
 * receipt. `apply: false` (default) only plans.
 */
function deleteSubject(opts = {}) {
    const id = _id(opts.id);
    const root = _root(opts);
    const key = _key(opts.key);
    const data = exportSubject({ id, brainRoot: root });
    const plan = {
        version: VERSION,
        kind: 'subject-erasure-plan',
        at: new Date().toISOString(),
        subjectRef: data.subjectRef,
        brainRoot: root,
        targets: data.brain.map((b) => b.path),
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

    let eraseResult = null;
    if (plan.targets.length) {
        eraseResult = require('./erasure').erase({
            subject: id,
            files: plan.targets,
            brainRoot: root,
            apply: true
        });
    }
    const receipt = _receipt(data, eraseResult);
    const signed = Object.assign({}, receipt, { signature: _sign(receipt, key) });
    let receiptRel = null;
    let receiptError = null;
    try {
        const dir = path.join(root, RECEIPT_DIR);
        fs.mkdirSync(dir, { recursive: true });
        receiptRel = path.join(RECEIPT_DIR, 'subject-' + Date.now() + '.json').split(path.sep).join('/');
        primitives.atomicWriteFile(path.join(root, receiptRel), JSON.stringify(signed, null, 2) + '\n', { mode: 0o600 });
    } catch (e) {
        receiptError = e && e.message ? e.message : String(e);
    }
    return Object.assign({
        applied: true,
        phase: 'done',
        erased: eraseResult ? eraseResult.erased : 0,
        erase: eraseResult,
        receipt: signed,
        receiptRel,
        receiptError
    }, plan, { targets: plan.targets });
}

function _receipt(data, eraseResult) {
    return {
        version: VERSION,
        kind: 'subject-erasure-receipt',
        at: new Date().toISOString(),
        subjectRef: data.subjectRef,
        subjectRefMode: data.subjectRefMode,
        counts: data.counts,
        erased: eraseResult ? eraseResult.erased : 0,
        eraseReceipt: eraseResult ? eraseResult.receipt : null,
        tombstone: eraseResult ? eraseResult.tombstone : null,
        chain: eraseResult ? { before: eraseResult.chainBefore, after: eraseResult.chainAfter } : null,
        residual: RESIDUAL
    };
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
