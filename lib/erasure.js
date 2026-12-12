'use strict';
/**
 * Erasure, written down (vant#667, lane legal).
 *
 * THE CONFLICT, MEASURED ON THIS TREE. The brain holds personal data. The audit
 * ledger (`.audit.json`) is append-only and hash-chained: `verify()` recomputes
 * every row's digest from `{timestamp, action, data, seq, prev}`, so editing or
 * deleting a row breaks the link and the head anchor, on purpose. A right to
 * erasure asks for deletion. An evidence trail asks for immutability. Neither
 * cancels the other, so the policy has to choose per artefact:
 *
 *   1. PERSONAL DATA LIVES IN THE BRAIN, and the brain is erasable. A file the
 *      operator names is removed through the shared FileStorage, so the delete
 *      carries containment, the capability gate and the WAL like every other
 *      write.
 *   2. AUDIT ROWS CARRY A GRADED EXTRACT, NOT THE PAYLOAD. `audit.log(action,
 *      data)` used to write `data` whole; `lib/audit.js` `_gradePayload()` now
 *      redacts it before the row digest covers it, so a known credential shape
 *      or a secret-named key never reaches the file. The residual is shape-based
 *      - free-form prose about a person still lands, and this call cannot take
 *      it back without breaking the chain. See docs/security/erasure.md.
 *   3. AN ERASURE TOMBSTONE IS APPENDED. One `legal:erase` row names the
 *      subject by a one-way reference and names each erased file by its
 *      pre-erase digest. Nothing that was erased is copied into the row: a
 *      tombstone that carries the data it records is a second copy.
 *
 * ORDER OF OPERATIONS. NO RECEIPT, NO DELETE, the same law the archive prune
 * follows (`lib/audit.js`). The receipt is written first, in `legal/erasures/`,
 * naming every target and its digest; a receipt that cannot be written refuses
 * the erasure. The tombstone is appended last, because it must describe what
 * actually happened; a tombstone that cannot be appended is reported
 * (`recorded: false`), never hidden, because by then the data is already gone.
 *
 * WHAT ERASURE CANNOT DO, stated here and in docs/security/erasure.md:
 *   - the tombstone proves a record existed. Erasure is not silence.
 *   - a payload that already sits inside an audit row is NOT removed by this
 *     call: rewriting the ledger would destroy the evidence the same operator
 *     needs. The doc names the two ways out (turn on redaction at the writer,
 *     or rotate and retain according to policy).
 *   - the evidence files themselves are refused as targets: `.audit*` and
 *     anything under `legal/`.
 *   - a subject reference is unsalted by default and is therefore guessable for
 *     a low-entropy subject (an email). Set `VANT_ERASE_SALT` to make it a
 *     keyed digest; the receipt says which mode was used.
 */

const fs = require('fs');
const path = require('path');
const hash = require('./hash');
const { VantError } = require('./error');

const RECEIPT_DIR = 'legal/erasures';
const RESIDUAL = 'the tombstone proves a record existed; erasure is not silence';

function _err(message, code) {
    return new VantError(message, { code, retryable: false });
}

/** A one-way reference to the subject. The plaintext never reaches a receipt or
 * a ledger row: a tombstone that carries the erased data is a second copy. */
function subjectRef(subject, opts = {}) {
    if (typeof subject !== 'string' || subject.trim() === '') {
        throw _err('erase: subject must be a non-empty string', 'E_ERASE_SUBJECT');
    }
    const salt = typeof opts.salt === 'string' && opts.salt.length
        ? opts.salt
        : (process.env.VANT_ERASE_SALT || '');
    const mode = salt ? 'hmac-domain' : 'unsalted';
    return { ref: 'sha256:' + hash.sha256('vant/erase/v1:' + salt + ':' + subject), mode };
}

/** The brain root this call erases in, and the refusal when it is not the tree
 * the audit ledger belongs to. An erasure that deletes in one tree and records
 * in another leaves the operator with a receipt for the wrong brain. */
function resolveBrainRoot(opts = {}) {
    let active = null;
    try { active = path.resolve(require('./brain').getBrainPath()); } catch (e) { active = null; }
    if (active && opts.brainRoot) {
        const named = path.resolve(opts.brainRoot);
        if (named !== active) {
            throw _err('erase: ' + named + ' is not the brain this process writes (' + active
                + '): an erasure must delete and record in the SAME tree', 'E_ERASE_TREE_MISMATCH');
        }
        return named;
    }
    if (active) return active;
    if (opts.brainRoot) return path.resolve(opts.brainRoot);
    throw _err('erase: no brain root to erase in', 'E_ERASE_NO_BRAIN');
}

function _isEvidence(rel) {
    const base = path.basename(rel);
    if (base.startsWith('.audit')) return true;          // ledger, head anchor, tamper journal
    if (base === '.audit-pruned.json') return true;      // the archive prune receipt
    if (rel === 'legal' || rel.startsWith('legal/')) return true; // erasure receipts themselves
    return false;
}

function _normalise(raw, brainRoot) {
    if (typeof raw !== 'string' || raw.trim() === '') {
        throw _err('erase: a target must be a non-empty path', 'E_ERASE_PATH');
    }
    const rel = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const abs = path.resolve(brainRoot, rel);
    const inside = abs !== brainRoot && abs.startsWith(brainRoot + path.sep);
    if (!inside || path.isAbsolute(rel)) {
        throw _err('erase: target escapes the brain root: ' + raw, 'E_ERASE_PATH');
    }
    if (_isEvidence(rel)) {
        throw _err('erase: ' + rel + ' is part of the evidence trail, so it is never an erasure'
            + ' target: the ledger and the receipts stay (E_ERASE_EVIDENCE)', 'E_ERASE_EVIDENCE');
    }
    return { rel, abs };
}

function _digestOf(abs) {
    const buf = fs.readFileSync(abs);
    return { bytes: buf.length, sha256: 'sha256:' + hash.sha256(buf) };
}

/**
 * What an erasure WOULD do. Read-only: no delete, no receipt, no ledger row.
 * @param {{subject: string, files: string[], brainRoot?: string, salt?: string}} opts
 */
function planErase(opts = {}) {
    const ref = subjectRef(opts.subject, opts);
    const brainRoot = resolveBrainRoot(opts);
    const files = Array.isArray(opts.files) ? opts.files : [];
    if (files.length === 0) {
        throw _err('erase: name at least one --file target', 'E_ERASE_NO_TARGET');
    }
    const seen = new Set();
    const targets = [];
    for (const raw of files) {
        const { rel, abs } = _normalise(raw, brainRoot);
        if (seen.has(rel)) continue;
        seen.add(rel);
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {
            if (e.code !== 'ENOENT') throw e;
        }
        if (st && st.isDirectory()) {
            throw _err('erase: ' + rel + ' is a directory; name the files to erase', 'E_ERASE_PATH');
        }
        const facts = st ? _digestOf(abs) : { bytes: null, sha256: null };
        targets.push({ path: rel, exists: !!st, bytes: facts.bytes, sha256: facts.sha256 });
    }
    return { subjectRef: ref.ref, subjectRefMode: ref.mode, brainRoot, targets };
}

function _chainFacts(v) {
    return {
        valid: v.valid === true,
        entries: v.entries,
        chained: v.chained,
        truncated: v.truncated === true,
        tampered: v.tampered === true
    };
}

function _receiptRel(store, at) {
    let stamp = Date.now();
    for (;;) {
        const rel = path.join(RECEIPT_DIR, 'erase-' + stamp + '.json');
        if (!store.has(rel)) return rel;
        stamp++;
        if (stamp > at + 10000) throw _err('erase: cannot choose a free receipt name', 'E_ERASE_RECEIPT');
    }
}

/**
 * Erase the named files, append the tombstone and write the receipt.
 *
 * `apply: false` (the default) is the plan: nothing is deleted and nothing is
 * written. Deletion is irreversible, so it is an explicit act.
 *
 * @param {{subject: string, files: string[], brainRoot?: string, salt?: string,
 *          apply?: boolean, dryRun?: boolean}} opts
 */
function erase(opts = {}) {
    const plan = planErase(opts);
    const audit = require('./audit');
    const chainBefore = _chainFacts(audit.verify());
    const base = Object.assign({ applied: false, phase: 'planned' }, plan, { chainBefore });
    if (!opts.apply || opts.dryRun) {
        return Object.assign(base, {
            erased: 0,
            missing: plan.targets.filter((t) => !t.exists).length,
            failed: [],
            receipt: null,
            tombstone: null,
            against: plan.targets.map((t) => t.path),
            chainAfter: null,
            residual: RESIDUAL
        });
    }

    const Storage = require('./storage');
    const store = new Storage.FileStorage({ basePath: plan.brainRoot });
    const receiptRel = _receiptRel(store, Date.now());
    const receipt = {
        version: '1.0',
        kind: 'erasure-receipt',
        phase: 'planned',
        at: new Date().toISOString(),
        subjectRef: plan.subjectRef,
        subjectRefMode: plan.subjectRefMode,
        brain: plan.brainRoot,
        targets: plan.targets,
        erased: 0,
        missing: plan.targets.filter((t) => !t.exists).map((t) => t.path),
        failed: [],
        tombstone: null,
        chain: { before: chainBefore, after: null },
        residual: RESIDUAL
    };

    // NO RECEIPT, NO DELETE. A record of what was about to go exists before the
    // first unlink; a receipt that cannot be written refuses the whole erasure.
    try {
        store.write(receiptRel, JSON.stringify(receipt, null, 2));
    } catch (e) {
        return Object.assign(base, {
            erased: 0,
            missing: receipt.missing.length,
            failed: [],
            receipt: null,
            refused: 'receipt-unwritable',
            receiptError: e && e.message ? e.message : String(e),
            tombstone: null,
            chainAfter: null,
            residual: RESIDUAL
        });
    }

    const erased = [];
    const failed = [];
    for (const target of plan.targets) {
        if (!target.exists) continue;
        let ok = false;
        try { ok = store.delete(target.path) === true; } catch (e) {
            failed.push({ path: target.path, reason: e && e.message ? e.message : String(e) });
        }
        if (ok) erased.push(target.path);
        else if (!failed.some((f) => f.path === target.path)) {
            failed.push({ path: target.path, reason: 'the store refused the delete (path blocked?)' });
        }
    }

    // The tombstone describes what HAPPENED: references only, never payloads.
    let tombstone = null;
    let recordError = null;
    try {
        const row = audit.log('legal:erase', {
            subjectRef: plan.subjectRef,
            subjectRefMode: plan.subjectRefMode,
            erased,
            targets: plan.targets.filter((t) => erased.indexOf(t.path) !== -1)
                .map((t) => ({ path: t.path, bytes: t.bytes, sha256: t.sha256 })),
            failed: failed.map((f) => f.path),
            receipt: receiptRel
        });
        tombstone = { action: row.action, seq: row.seq, hash: row.hash, prev: row.prev, at: row.timestamp };
    } catch (e) {
        recordError = e && e.message ? e.message : String(e);
    }

    const chainAfter = _chainFacts(audit.verify());
    receipt.phase = 'done';
    receipt.erased = erased.length;
    receipt.doneAt = new Date().toISOString();
    receipt.failed = failed;
    receipt.tombstone = tombstone;
    receipt.recorded = !!tombstone;
    receipt.chain.after = chainAfter;
    if (recordError) receipt.recordError = recordError;
    let receiptError = recordError;
    try {
        store.write(receiptRel, JSON.stringify(receipt, null, 2));
    } catch (e) {
        receiptError = (e && e.message ? e.message : String(e)) + (receiptError ? '; ' + receiptError : '');
    }

    return Object.assign(base, {
        applied: true,
        phase: 'done',
        erased: erased.length,
        erasedPaths: erased,
        missing: receipt.missing.length,
        failed,
        receipt: receiptRel,
        receiptError: receiptError || null,
        tombstone,
        recorded: !!tombstone,
        chainAfter,
        residual: RESIDUAL
    });
}

module.exports = {
    RECEIPT_DIR,
    RESIDUAL,
    subjectRef,
    resolveBrainRoot,
    planErase,
    erase
};
