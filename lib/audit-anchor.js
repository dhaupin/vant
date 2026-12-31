'use strict';

/**
 * Audit anchor sinks (#593): publish the audit head where a local attacker
 * cannot lower it.
 *
 * Round 59 gave the trail a chain (`seq`/`prev`) and a head anchor
 * (`.audit-head.json`). Both live in the SAME brain directory as the ledger,
 * so an attacker with write access to the brain can cut rows off the end AND
 * rewrite the local anchor to match. Measured before this module: cut two rows
 * and lower `.audit-head.json` with a text editor, then `verify()` answers
 * `valid: true` and `healthCheck()` answers `ok` - the trail launders itself.
 *
 * The sink is the smallest durable fact that survives a brain-directory
 * rewrite: the head (`seq`, `hash`, `count`, `at`) written to a directory the
 * operator chooses, OUTSIDE the brain. Publishing nothing (the default) keeps
 * the round-59 posture exactly; publishing turns the offsite copy into the
 * fact a later `verify()` compares against.
 *
 * Shape:
 *   - `publish(head, {brainPath})` appends one record per audited head.
 *   - `latest()` answers the highest published head across every sink file.
 *   - `verifyAgainst({lastSeq, chained})` answers `truncated` (published ahead
 *     of the ledger), `forged` (a signed record fails its MAC) and `missing`
 *     (configured, but nothing was ever published for a chained trail).
 *
 * Sinks: only `file` is wired. `peer` and `timestamp` are named in the sink
 * interface and report `skipped: 'not-wired'` - a real peer publish needs the
 * mesh transport, and an RFC 3161 timestamp needs an outbound network client
 * with its own budget. Neither is silently pretended.
 *
 * Config (read per call, so a test or a long-lived process can change it):
 *   VANT_AUDIT_ANCHOR_DIR     directory for the offsite head (default: none)
 *   VANT_AUDIT_ANCHOR_SINKS   comma list, default `file`
 *   VANT_AUDIT_ANCHOR_MAX_BYTES  rotate a sink file past this size (1 MiB)
 *   VANT_AUDIT_HEAD_SECRET    dedicated audit-head MAC key (preferred)
 *   VANT_TOKEN_SECRET         legacy fallback when the dedicated key is unset;
 *                             a present but malformed VANT_AUDIT_HEAD_SECRET
 *                             fails closed instead of falling back
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const primitives = require('./primitives');
const errors = require('./error');

// The active sink file. Rotated files keep the same prefix so `latest()` reads
// them all; a rotation never lowers the highest visible head.
const ANCHOR_FILE = 'audit-anchor.jsonl';
const ANCHOR_PREFIX = 'audit-anchor';
const DEFAULT_MAX_BYTES = 1024 * 1024;
const KNOWN_SINKS = ['file', 'peer', 'timestamp'];

function _dir() {
    const raw = process.env.VANT_AUDIT_ANCHOR_DIR;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try { return path.resolve(trimmed); } catch (e) { return null; }
}

function _sinks() {
    const raw = process.env.VANT_AUDIT_ANCHOR_SINKS;
    const list = (typeof raw === 'string' && raw.trim() ? raw : 'file')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    return list.length ? list : ['file'];
}

function _maxBytes() {
    const n = Number(process.env.VANT_AUDIT_ANCHOR_MAX_BYTES);
    return Number.isFinite(n) && n >= 4096 ? Math.floor(n) : DEFAULT_MAX_BYTES;
}

function _anchorKey() {
    return require('./keys').resolveAuditHeadSecret(process.env);
}

function _invalidKey(info) {
    return new errors.VantError(
        'audit anchor: ' + info.reason + ' — refusing to sign or verify with a malformed audit-head key',
        { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_AUDIT_HEAD_SECRET' } });
}

/** What this install is configured to do. Pure; never touches the disk. */
function configured() {
    const dir = _dir();
    const sinks = _sinks();
    return {
        configured: !!dir,
        dir,
        sinks,
        unknownSinks: sinks.filter(s => !KNOWN_SINKS.includes(s))
    };
}

/**
 * Refuse an anchor directory that sits inside the brain it is meant to guard.
 * Anchoring next to the attacker is the defect, not the fix; naming it here
 * makes a misconfiguration visible instead of quietly useless.
 */
function _assertOutsideBrain(dir, brainPath) {
    if (!brainPath) return;
    let brain;
    try { brain = path.resolve(brainPath); } catch (e) { return; }
    const isInside = dir === brain || dir.startsWith(brain + path.sep);
    if (!isInside) return;
    throw new errors.VantError(
        'audit anchor directory is inside the brain it must survive (' + dir + '); ' +
        'choose a directory outside ' + brain,
        { code: errors.CODES.AUDIT_ANCHOR_INSIDE, retryable: false });
}

function _listFiles(dir) {
    let names = [];
    try {
        names = fs.readdirSync(dir)
            .filter(f => f === ANCHOR_FILE || (f.startsWith(ANCHOR_PREFIX + '-') && f.endsWith('.jsonl')))
            .sort();
    } catch (e) { return { names: [], readable: false, error: e.message }; }
    return { names, readable: true };
}

function _rotateIfLarge(dir, file) {
    let size = 0;
    try { size = fs.statSync(file).size; } catch (e) { return null; }
    if (size < _maxBytes()) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // A same-millisecond second rotation reused the name and renameSync
    // replaced the first rotated history; a random suffix keeps both.
    const suffix = crypto.randomBytes(4).toString('hex');
    const rotated = path.join(dir, ANCHOR_PREFIX + '-' + stamp + '-' + suffix + '.jsonl');
    try {
        fs.renameSync(file, rotated);
        return path.basename(rotated);
    } catch (e) {
        // A rotation that fails must not lose the publish: the append below
        // still lands in the active file.
        return null;
    }
}

function _sign(rec, key = _anchorKey()) {
    if (key.invalid) throw _invalidKey(key);
    const secret = key.secret;
    if (!secret) return rec;
    const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
    // (round 78) hmacSign(data, key). The order was swapped here (the same
    // defect as lib/audit.js): keyed on the public payload with the secret as
    // the message. _verifyMac still accepts a legacy record.
    try { rec.mac = require('./encrypt').hmacSign(JSON.stringify(payload), secret); }
    catch (e) { rec.mac = null; }
    return rec;
}

function _publishFile(head, dir, brainPath, key) {
    _assertOutsideBrain(dir, brainPath);
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch (e) { return { name: 'file', ok: false, error: e.message }; }
    const file = path.join(dir, ANCHOR_FILE);
    const rotatedFrom = _rotateIfLarge(dir, file);
    const record = _sign({
        version: '1.0',
        sink: 'file',
        seq: Number.isFinite(head.seq) ? head.seq : 0,
        hash: typeof head.hash === 'string' ? head.hash : null,
        count: Number.isFinite(head.count) ? head.count : null,
        at: head.at || new Date().toISOString(),
        publishedAt: new Date().toISOString()
    }, key);
    if (rotatedFrom) record.rotatedFrom = rotatedFrom;
    try {
        fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
        return { name: 'file', ok: true, seq: record.seq, file };
    } catch (e) {
        return { name: 'file', ok: false, error: e.message };
    }
}

/**
 * Publish one head to every configured sink.
 * @param {{seq:number, hash:string|null, count:number|null, at:string}} head
 * @param {{brainPath?:string}} [opts]
 * @returns {{configured:boolean, published:number, sinks:Array}}
 * @throws VantError (AUDIT_ANCHOR_INSIDE) when the directory is inside the brain
 */
function publish(head, opts = {}) {
    const cfg = configured();
    if (!cfg.configured) return { configured: false, published: 0, sinks: [] };
    // Validate the key BEFORE rotating or appending any sink file: a malformed
    // explicit key refuses to sign and must not leave a rotated-but-unsigned
    // history behind.
    const key = _anchorKey();
    if (key.invalid) throw _invalidKey(key);
    const results = [];
    for (const name of cfg.sinks) {
        if (name === 'file') results.push(_publishFile(head || {}, cfg.dir, opts.brainPath, key));
        else if (name === 'peer' || name === 'timestamp') results.push({ name, ok: false, skipped: 'not-wired' });
        else results.push({ name, ok: false, skipped: 'unknown-sink' });
    }
    return { configured: true, published: results.filter(r => r.ok).length, sinks: results };
}

function _parseLines(text) {
    const out = [];
    let malformed = 0;
    for (const line of String(text).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const rec = JSON.parse(trimmed);
            if (rec && typeof rec === 'object' && Number.isFinite(rec.seq)) out.push(rec);
            else malformed++;
        } catch (e) { malformed++; }
    }
    return { records: out, malformed };
}

function _verifyMacWithSecret(rec, secret) {
    if (!rec || typeof rec !== 'object' || typeof rec.mac !== 'string' || !rec.mac) return false;
    if (typeof secret !== 'string' || secret.length < 16) return false;
    const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
    const body = JSON.stringify(payload);
    try {
        const enc = require('./encrypt');
        if (enc.hmacVerify(body, secret, rec.mac) === true) return true;
        // A sink record published before the round-78 order fix stays
        // verifiable; it is authentic, just created under the weak keying.
        return enc.hmacVerify(secret, body, rec.mac) === true;
    } catch (e) { return false; }
}

function _verifyMac(rec) {
    const key = _anchorKey();
    if (key.invalid) return false; // an invalid or strict-missing key fails closed
    const secret = key.secret;
    if (!secret) return null; // unverifiable without an operator secret
    if (typeof rec.mac !== 'string') return false; // a signed install expected one
    return _verifyMacWithSecret(rec, secret);
}

/**
 * The highest head published to the sinks. Reads every anchor file (rotated
 * ones included) so deleting the active file cannot lower the answer.
 */
function latest() {
    const cfg = configured();
    if (!cfg.configured) return { configured: false, present: false, truncated: false };
    const listing = _listFiles(cfg.dir);
    if (!listing.readable) {
        return { configured: true, dir: cfg.dir, present: false, readable: false, reason: 'anchor directory unreadable', error: listing.error };
    }
    let best = null;
    let malformed = 0;
    for (const name of listing.names) {
        let text;
        try { text = fs.readFileSync(path.join(cfg.dir, name), 'utf8'); }
        catch (e) { continue; }
        const parsed = _parseLines(text);
        malformed += parsed.malformed;
        for (const rec of parsed.records) {
            if (!best || rec.seq > best.seq) best = rec;
        }
    }
    if (!best) {
        return { configured: true, dir: cfg.dir, present: false, readable: true, files: listing.names, malformed };
    }
    return {
        configured: true,
        dir: cfg.dir,
        present: true,
        readable: true,
        seq: best.seq,
        hash: typeof best.hash === 'string' ? best.hash : null,
        count: Number.isFinite(best.count) ? best.count : null,
        at: best.at || null,
        verified: _verifyMac(best),
        ...(() => {
            const key = _anchorKey();
            return {
                keySource: key.source,
                sharedKey: key.shared === true,
                ...(key.invalid ? { keyInvalid: true, keyError: key.reason } : {})
            };
        })(),
        files: listing.names,
        malformed
    };
}

/**
 * (T1195-VANT-7G5NQ) Re-anchor legacy sink records from the shared token key
 * to the dedicated audit-head key. Every record must verify under the new key
 * (left unchanged) or under the legacy token secret (re-MACed); an unverified
 * record refuses the whole migration before any file is rewritten. Dry-run
 * validates the same way and reports what would change without writing.
 */
function reanchorLegacy(opts = {}) {
    const cfg = configured();
    const key = opts.key || _anchorKey();
    if (!key || key.invalid) {
        throw _invalidKey(key || { reason: 'audit-head key is invalid' });
    }
    if (typeof key.secret !== 'string' || key.secret.length < 16) {
        throw new errors.VantError(
            'audit anchor: a dedicated audit-head key is required to re-anchor legacy records',
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_AUDIT_HEAD_SECRET' } });
    }
    if (!cfg.configured) return { configured: false, present: false, migrated: 0, files: [], changed: [], malformed: 0 };
    const listing = _listFiles(cfg.dir);
    if (!listing.readable) {
        throw new errors.VantError(
            'audit anchor directory is unreadable: ' + (listing.error || 'read error'),
            { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
    }
    const previous = typeof opts.previousSecret === 'string' && opts.previousSecret.length >= 16 ? opts.previousSecret : null;
    const plans = [];
    let present = false;
    let migrated = 0;
    let malformed = 0;
    for (const name of listing.names) {
        const file = path.join(cfg.dir, name);
        let text;
        try { text = primitives.readFileSync(file, 'utf8'); }
        catch (e) {
            throw new errors.VantError(
                'audit anchor file ' + name + ' is unreadable: ' + ((e && e.message) || e),
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false, details: { file: name } });
        }
        const hadTrailing = text.endsWith('\n');
        const lines = text.split('\n');
        if (hadTrailing) lines.pop();
        let changed = false;
        const outLines = lines.map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            let rec;
            try { rec = JSON.parse(trimmed); } catch (e) { malformed++; return line; }
            if (!rec || typeof rec !== 'object' || !Number.isFinite(rec.seq)) { malformed++; return line; }
            present = true;
            if (_verifyMacWithSecret(rec, key.secret)) return line;
            if (!previous) {
                throw new errors.VantError(
                    'audit anchor file ' + name + ' has a legacy record that does not verify under the dedicated key and VANT_TOKEN_SECRET is not usable; refusing migration',
                    { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { file: name } });
            }
            if (!_verifyMacWithSecret(rec, previous)) {
                throw new errors.VantError(
                    'audit anchor file ' + name + ' has a record that verifies under neither the dedicated key nor the legacy VANT_TOKEN_SECRET — refusing to rewrite an unverified anchor',
                    { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false, details: { file: name, seq: rec.seq } });
            }
            const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
            const next = Object.assign({}, rec, {
                mac: require('./encrypt').hmacSign(JSON.stringify(payload), key.secret),
                reanchoredAt: new Date().toISOString()
            });
            changed = true;
            migrated++;
            return JSON.stringify(next);
        });
        if (changed) plans.push({ file, name, text: outLines.join('\n') + (outLines.length ? '\n' : '') });
    }
    const changedNames = plans.map((p) => p.name);
    if (!present) return { configured: true, present: false, migrated: 0, files: listing.names, changed: [], malformed };
    if (opts.dryRun === true) {
        return { configured: true, present: true, migrated, files: listing.names, changed: changedNames, malformed, dryRun: true };
    }
    for (const plan of plans) {
        const mode = primitives.lstatSync(plan.file).mode & 0o777;
        try {
            primitives.atomicWriteFile(plan.file, plan.text, { mode });
        } catch (e) {
            throw new errors.VantError(
                'audit anchor file ' + plan.name + ' could not be rewritten: ' + ((e && e.message) || e),
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: true, details: { file: plan.name } });
        }
    }
    return { configured: true, present: true, migrated, files: listing.names, changed: changedNames, malformed, dryRun: false };
}

/**
 * Compare the local ledger position with the published head.
 * @param {{lastSeq:number, chained:boolean}} local
 */
function verifyAgainst(local = {}) {
    const cfg = configured();
    if (!cfg.configured) return { configured: false, present: false, truncated: false, missing: false, forged: false };
    const head = latest();
    const localSeq = Number.isFinite(local.lastSeq) ? local.lastSeq : 0;
    if (!head.present) {
        return {
            configured: true,
            dir: cfg.dir,
            present: false,
            readable: head.readable !== false,
            truncated: false,
            missing: local.chained === true,
            forged: false,
            reason: head.reason || 'no-head-published'
        };
    }
    const truncated = head.seq > localSeq;
    return {
        configured: true,
        dir: cfg.dir,
        present: true,
        seq: head.seq,
        hash: head.hash,
        count: head.count,
        at: head.at,
        verified: head.verified,
        localSeq,
        truncated,
        missing: false,
        missingRows: truncated ? (head.seq - localSeq) : 0,
        forged: head.verified === false,
        malformed: head.malformed || 0,
        files: head.files || []
    };
}

module.exports = {
    ANCHOR_FILE,
    KNOWN_SINKS,
    configured,
    publish,
    latest,
    reanchorLegacy,
    verifyAgainst
};
