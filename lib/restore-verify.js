/**
 * Restore verification (vant#589) — `vant.restore-verify/1`
 *
 * THE GAP: a backup was graded by existence and by a decode that returns bytes.
 * "The file is there and it opens" is not "this backup restores". The measured
 * class this closes: round-21 restored a JSON body clipped at 100 000 bytes, so
 * the artifact opened, listed, and could not be read back by its own reader.
 * Nothing was checking the two things that make a stone a backup — that every
 * file it claims to hold reassembles to the bytes its digest names, and that
 * the brain inside it still parses.
 *
 * WHAT THIS DOES, in this order, on a COPY in a temp directory:
 *   1. decode the artifact (svg steganography or plain json) and validate it
 *   2. reassemble every chunked file and prove its sha256 against the stone's
 *      own digest (a length check is not a byte check)
 *   3. parse every JSON file it holds (the reader that would fail later)
 *   4. compare the file counts against the stone's own manifest
 *   5. write the whole tree to a temp directory and read it back
 *   6. re-verify the audit chain over the restored rows
 *
 * WHAT IT DOES NOT DO: it never writes into the live brain tree, and it does
 * not apply a restore. `transform.restore` is the applier; this answers whether
 * that call would have anything whole to apply. An encrypted artifact needs its
 * password (or `VANT_BRAIN_PASSWORD`); a wrong password is a refusal, never a
 * pass, and the verifier says which of the two it was.
 *
 * A verdict is never a bare boolean: `ok` plus `checked`, `restored`, and a
 * `failures` array where every entry names a code, a place and a message.
 */

'use strict';

const fs = require('fs');
const { VantError } = require('./error');
const { atomicWriteFile } = require('./primitives');
const os = require('os');
const path = require('path');

const SCHEMA = 'vant.restore-verify/1';

const CODES = Object.freeze({
    ABSENT: 'E_ARTIFACT_ABSENT',
    DECODE: 'E_ARTIFACT_UNDECODABLE',
    VALIDATION: 'E_ARTIFACT_INVALID',
    NO_STONE: 'E_NO_BRAIN_TREE',
    UNSAFE_PATH: 'E_RESTORE_PATH_UNSAFE',
    COUNT: 'E_FILE_COUNT_MISMATCH',
    JSON: 'E_RESTORED_JSON_UNPARSEABLE',
    CHUNK_ORDER: 'E_CHUNK_ORDER',
    CHUNK_DIGEST: 'E_CHUNK_DIGEST',
    CHUNK_SIZE: 'E_CHUNK_SIZE',
    MANIFEST: 'E_MANIFEST_DISAGREES',
    CHAIN: 'E_AUDIT_CHAIN_BROKEN',
    MATERIALISE: 'E_MATERIALISE_FAILED'
});

/** Digest over one restored file, matching lib/hash (the one sha256 surface). */
function _sha256(text) {
    return require('./hash').sha256(text);
}

/** The ledger's own row digest (lib/audit.js hashEntry), rebuilt here on purpose. */
function _auditRowDigest(row) {
    const hashlib = require('./hash');
    const canon = { timestamp: row.timestamp, action: row.action, data: row.data };
    if (Number.isFinite(row.seq)) canon.seq = row.seq;
    if (typeof row.prev === 'string' || row.prev === null) canon.prev = row.prev;
    canon.hash = '';
    return hashlib.sha256H().update(JSON.stringify(canon)).digest('hex').substring(0, 16);
}

function _safeRel(p) {
    if (typeof p !== 'string' || !p.trim()) return false;
    if (p.includes('\0')) return false;
    if (path.isAbsolute(p) || /^[a-z]:[/\\]/i.test(p)) return false;
    return !p.split(/[/\\]+/).includes('..');
}

/** Read a plain-json artifact, or decode an svg stone through transform. */
async function _decode(absPath, options = {}) {
    const ext = path.extname(absPath).toLowerCase();
    if (ext === '.json') {
        const raw = fs.readFileSync(absPath, 'utf8');
        const hverify = require('./horcrux-verify');
        const password = options.password || process.env.VANT_BRAIN_PASSWORD || null;
        const opened = hverify.openJsonStone(raw, password);
        if (!opened.ok) {
            if (opened.code === 'HORCRUX_NO_PAYLOAD' && !password) {
                throw new VantError('Password required for this encrypted JSON backup (set VANT_BRAIN_PASSWORD or pass the password)', { code: 'VAF_REQUIRED_FIELD', retryable: false });
            }
            throw new VantError(opened.error || 'Invalid JSON backup', { code: opened.code === 'HORCRUX_NOT_JSON' ? 'VAF_FILE_TYPE' : 'CONFIG_INVALID', retryable: false });
        }
        return { data: opened.wrapper, format: 'json', encrypted: opened.encrypted };
    }
    const transform = require('./transform');
    const data = await transform.fromHorcrux(absPath, options.password
        ? { password: options.password }
        : {});
    return { data, format: ext === '.svg' ? 'steganography' : 'unknown', encrypted: ext === '.svg' };
}

/** `{type:'vant-horcrux', payload:{...}}` is the only wrapper the validator accepts. */
function _unwrap(data) {
    if (data && typeof data === 'object' && data.type === 'vant-horcrux' &&
        data.payload && typeof data.payload === 'object') {
        return data.payload;
    }
    return data;
}

/**
 * Reassemble one brain's records into whole files.
 * A chunked file is held as ordered records; the digest on every record covers
 * the WHOLE file, so an out-of-order or missing part cannot be papered over.
 */
function _reassemble(brainName, records, failures) {
    const whole = new Map();
    const groups = new Map();

    for (const rec of records || []) {
        if (!rec || typeof rec !== 'object') {
            failures.push({ code: CODES.MANIFEST, where: brainName + '/(empty record)', message: 'a non-object record is in the file list' });
            continue;
        }
        if (!_safeRel(rec.path)) {
            failures.push({ code: CODES.UNSAFE_PATH, where: brainName + '/' + String(rec.path), message: 'path is absolute, empty, or carries a traversal segment' });
            continue;
        }
        if (rec.chunk && typeof rec.chunk === 'object') {
            const key = rec.chunk.of || rec.path;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(rec);
            continue;
        }
        whole.set(rec.path, {
            path: rec.path,
            content: String(rec.content === undefined ? '' : rec.content),
            size: rec.size,
            type: rec.type,
            emptyDir: rec.emptyDir === true,
            scope: rec.scope || null
        });
    }

    for (const [key, parts] of groups) {
        const sorted = parts.slice().sort((a, b) => (a.chunk.index || 0) - (b.chunk.index || 0));
        const total = sorted[0].chunk.total;
        const indexes = sorted.map((p) => p.chunk.index);
        const expected = Array.from({ length: total }, (_, i) => i);
        if (indexes.length !== expected.length || indexes.some((v, i) => v !== expected[i])) {
            failures.push({
                code: CODES.CHUNK_ORDER,
                where: brainName + '/' + key,
                message: 'chunks are not 0..' + (total - 1) + ' exactly once (got ' + JSON.stringify(indexes) + ')'
            });
            continue;
        }
        const content = sorted.map((p) => String(p.content === undefined ? '' : p.content)).join('');
        const digest = _sha256(content);
        const claimed = sorted[0].chunk.sha256;
        if (digest !== claimed) {
            failures.push({
                code: CODES.CHUNK_DIGEST,
                where: brainName + '/' + key,
                message: 'reassembled sha256 ' + digest.slice(0, 16) + ' does not match the stone\'s ' + String(claimed).slice(0, 16)
            });
            continue;
        }
        if (Number.isFinite(sorted[0].chunk.fileSize) && content.length !== sorted[0].chunk.fileSize) {
            failures.push({
                code: CODES.CHUNK_SIZE,
                where: brainName + '/' + key,
                message: 'reassembled length ' + content.length + ' is not the recorded fileSize ' + sorted[0].chunk.fileSize
            });
            continue;
        }
        whole.set(key, { path: key, content, size: content.length, type: sorted[0].type, chunked: true, scope: sorted[0].scope || null });
    }

    return { files: [...whole.values()], chunkGroups: groups.size };
}

/** Walk a restored tree: every json parses, and nothing lands outside the temp root. */
function _materialise(root, brains) {
    let written = 0;
    let bytes = 0;
    for (const brain of brains) {
        const scope = brain.scope === 'public' ? 'public' : 'private';
        const base = path.join(root, 'models', scope, brain.name);
        for (const f of brain.files) {
            const target = path.join(base, f.path);
            const rel = path.relative(root, target);
            if (rel.startsWith('..') || path.isAbsolute(rel)) {
                throw new VantError('restore: refusing to write outside the temp root: ' + f.path,
                    { code: CODES.UNSAFE_PATH, details: { path: f.path } });
            }
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
            // T1251-VANT-ZHT2A: materialised backup bytes are plaintext brain
            // content in a temp tree; keep files owner-only even if a caller
            // supplied a tempRoot with a looser mode.
            atomicWriteFile(target, f.content, { mode: 0o600 });
            const back = fs.readFileSync(target, 'utf8');
            if (back.length !== f.content.length) {
                throw new VantError('restore: read-back length ' + back.length + ' != written ' +
                    f.content.length + ' for ' + f.path,
                    { code: CODES.COUNT, details: { path: f.path } });
            }
            written++;
            bytes += Buffer.byteLength(back, 'utf8');
        }
    }
    return { written, bytes };
}

/**
 * Verify one artifact. Never throws for a bad artifact: the failure is the
 * answer. A programmer error (no path) still throws.
 *
 * @param {string} artifactPath
 * @param {{password?: string, tempRoot?: string, keepTemp?: boolean}} [options]
 * @returns {Promise<object>} verdict
 */
async function verifyArtifact(artifactPath, options = {}) {
    const failures = [];
    const warnings = [];
    const artifact = { path: artifactPath, exists: false, bytes: 0, format: null, encrypted: null };
    const checked = {
        decode: false, validation: false, manifest: false, json: 0,
        chunks: 0, chain: null, materialised: 0
    };
    const restored = { brains: [], files: 0, bytes: 0 };

    const absPath = path.resolve(String(artifactPath || ''));
    try {
        const st = fs.statSync(absPath);
        artifact.exists = st.isFile();
        artifact.bytes = st.size;
    } catch (e) { /* named below */ }

    if (!artifact.exists) {
        failures.push({ code: CODES.ABSENT, where: artifactPath, message: 'no file at this path — absence is not a pass' });
        return _verdict(artifact, restored, checked, failures, warnings);
    }
    if (artifact.bytes === 0) {
        failures.push({ code: CODES.DECODE, where: artifactPath, message: 'zero bytes: the file exists and holds nothing' });
        return _verdict(artifact, restored, checked, failures, warnings);
    }

    let decoded;
    try {
        decoded = await _decode(absPath, options);
    } catch (e) {
        const detail = String((e && e.message) || e).split('\n')[0];
        const hint = /password|decrypt/i.test(detail)
            ? ' Check the artifact password (VANT_BRAIN_PASSWORD) and retry.'
            : ' Check that the artifact is a complete Vant backup and retry.';
        failures.push({
            code: CODES.DECODE,
            where: artifactPath,
            message: 'decode failed (' + (e && e.code ? e.code : 'no code') + '): ' + detail + hint
        });
        return _verdict(artifact, restored, checked, failures, warnings);
    }
    artifact.format = decoded.format;
    artifact.encrypted = decoded.encrypted;
    checked.decode = true;

    // The framework's own validator first: a payload it refuses is not a backup.
    try {
        const transform = require('./transform');
        const validation = transform.validateHorcruxData(decoded.data);
        checked.validation = validation.valid === true;
        if (!checked.validation) {
            failures.push({
                code: CODES.VALIDATION,
                where: artifactPath,
                message: 'the payload fails the backup validator: ' + (validation.errors || []).join('; ')
            });
        }
        for (const w of validation.warnings || []) warnings.push({ code: 'VALIDATION_WARNING', where: artifactPath, message: w });
    } catch (e) {
        failures.push({ code: CODES.VALIDATION, where: artifactPath, message: 'validator threw: ' + String((e && e.message) || e) });
    }

    const payload = _unwrap(decoded.data);
    const stone = payload && payload.brainStorage;
    if (!stone || typeof stone !== 'object' || !stone.brains || typeof stone.brains !== 'object' ||
        Object.keys(stone.brains).length === 0) {
        failures.push({
            code: CODES.NO_STONE,
            where: artifactPath,
            message: 'the payload carries no brain tree — this artifact cannot restore a brain'
        });
        return _verdict(artifact, restored, checked, failures, warnings);
    }

    const full = [];
    let manifestFiles = 0;
    for (const [name, brain] of Object.entries(stone.brains)) {
        const { files, chunkGroups } = _reassemble(name, brain && brain.files, failures);
        checked.chunks += chunkGroups;

        const claimed = Number.isFinite(brain && brain.count) ? brain.count : null;
        if (claimed !== null && claimed !== files.length) {
            failures.push({
                code: CODES.COUNT,
                where: 'brain:' + name,
                message: 'the stone claims ' + claimed + ' file(s) and holds ' + files.length + ' whole file(s)'
            });
        }
        if (files.length === 0) {
            warnings.push({ code: 'EMPTY_BRAIN', where: 'brain:' + name, message: 'no file held for this brain (a name with no content)' });
        }

        for (const f of files) {
            const isJson = f.type === 'json' || /\.json$/i.test(f.path);
            if (!isJson || f.emptyDir) continue;
            try {
                JSON.parse(f.content);
                checked.json++;
            } catch (e) {
                failures.push({
                    code: CODES.JSON,
                    where: 'brain:' + name + '/' + f.path,
                    message: 'restored JSON does not parse: ' + String((e && e.message) || e).split('\n')[0]
                });
            }
        }

        const scope = (brain && (brain.type || 'private')) === 'public' ? 'public' : 'private';
        full.push({ name, scope, files });
        restored.brains.push({
            name,
            scope,
            files: files.map((f) => ({ path: f.path, size: f.content.length, chunked: !!f.chunked })),
            chunkGroups
        });
        restored.files += files.length;
        manifestFiles += files.length;
    }

    if (Number.isFinite(stone.totalFiles) && stone.totalFiles !== manifestFiles) {
        failures.push({
            code: CODES.MANIFEST,
            where: 'brainStorage.totalFiles',
            message: 'the stone claims ' + stone.totalFiles + ' file(s) across all brains and holds ' + manifestFiles
        });
    }
    for (const c of stone.chunked || []) {
        const brain = restored.brains.find((b) => b.name === c.brain);
        const held = brain && brain.files.find((f) => f.path === c.path);
        if (!held) {
            failures.push({
                code: CODES.MANIFEST,
                where: String(c.brain) + '/' + String(c.path),
                message: 'the manifest names a chunked file that is not held'
            });
        }
    }
    checked.manifest = !failures.some((f) => f.code === CODES.COUNT || f.code === CODES.MANIFEST);

    // Restore into a temp tree and read it back: a count in memory is not bytes
    // on a disk, and "restores" is a claim about a filesystem.
    const tempRoot = options.tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'vant-restore-verify-'));
    const ownedRoot = !options.tempRoot;
    try {
        const m = _materialise(tempRoot, full);
        checked.materialised = m.written;
        restored.bytes = m.bytes;
        if (m.written !== restored.files) {
            failures.push({ code: CODES.MATERIALISE, where: tempRoot, message: 'wrote ' + m.written + ' of ' + restored.files + ' files' });
        }
    } catch (e) {
        failures.push({ code: CODES.MATERIALISE, where: tempRoot, message: String((e && e.message) || e) });
    } finally {
        if (ownedRoot && options.keepTemp !== true) {
            try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (e) { /* tmp */ }
        }
    }

    checked.chain = _verifyAuditChains(full, failures);
    return _verdict(artifact, restored, checked, failures, warnings);
}

/**
 * The audit chain over the RESTORED rows: every row's digest matches itself,
 * every chained row names its predecessor's digest, and `seq` only climbs.
 * A row that was cut, reordered or edited is named with its index — the
 * evidence substrate of every conformance claim is not exempt from "does it
 * restore".
 */
function _verifyAuditChains(full, failures) {
    const report = { ledgers: 0, rows: 0, digests: 0, linked: 0, broken: 0 };
    for (const brain of full) {
        for (const f of brain.files) {
            if (!/\.audit\.json$/i.test(f.path)) continue;
            report.ledgers++;
            let ledger;
            try {
                ledger = JSON.parse(f.content);
            } catch (e) {
                continue; // already named as E_RESTORED_JSON_UNPARSEABLE
            }
            const rows = Array.isArray(ledger && ledger.entries) ? ledger.entries : null;
            if (!rows) {
                failures.push({
                    code: CODES.CHAIN,
                    where: brain.name + '/' + f.path,
                    message: 'an audit ledger with no entries array cannot be read back'
                });
                report.broken++;
                continue;
            }
            report.rows += rows.length;
            let prevHash = null;
            let prevSeq = null;
            let broke = false;
            rows.forEach((row, i) => {
                if (!row || typeof row !== 'object') {
                    failures.push({ code: CODES.CHAIN, where: brain.name + '/' + f.path + '#' + i, message: 'row is not an object' });
                    broke = true;
                    return;
                }
                if (typeof row.hash === 'string' && row.hash.length) {
                    const recomputed = _auditRowDigest(row);
                    if (recomputed === row.hash) report.digests++;
                    else {
                        failures.push({
                            code: CODES.CHAIN,
                            where: brain.name + '/' + f.path + '#' + i,
                            message: 'row digest ' + String(row.hash).slice(0, 16) + ' does not match its own bytes (' + recomputed + ')'
                        });
                        broke = true;
                    }
                }
                if (Number.isFinite(row.seq) && row.prev !== undefined) {
                    if (prevSeq === null) {
                        if (row.prev !== null && row.prev !== undefined) {
                            // The first chained row of a rotated ledger names a
                            // predecessor that lives in an archive; that is legal.
                            report.linked++;
                        }
                    } else if (row.prev === prevHash) {
                        report.linked++;
                    } else {
                        failures.push({
                            code: CODES.CHAIN,
                            where: brain.name + '/' + f.path + '#' + i,
                            message: 'row prev ' + JSON.stringify(row.prev) + ' is not the previous row\'s hash ' + JSON.stringify(prevHash)
                        });
                        broke = true;
                    }
                    if (prevSeq !== null && Number.isFinite(prevSeq) && row.seq !== prevSeq + 1) {
                        failures.push({
                            code: CODES.CHAIN,
                            where: brain.name + '/' + f.path + '#' + i,
                            message: 'seq jumps from ' + prevSeq + ' to ' + row.seq + ' (a row is missing or out of order)'
                        });
                        broke = true;
                    }
                    prevSeq = Number.isFinite(row.seq) ? row.seq : prevSeq;
                }
                prevHash = typeof row.hash === 'string' ? row.hash : prevHash;
            });
            if (broke) report.broken++;
        }
    }
    return report;
}

function _verdict(artifact, restored, checked, failures, warnings) {
    return Object.freeze({
        schema: SCHEMA,
        ok: failures.length === 0,
        verdict: failures.length === 0 ? 'restorable' : 'refused',
        artifact: Object.freeze({ ...artifact }),
        restored: Object.freeze({ brains: Object.freeze(restored.brains), files: restored.files, bytes: restored.bytes }),
        checked: Object.freeze({ ...checked }),
        failures: Object.freeze(failures.map((f) => Object.freeze({ ...f }))),
        warnings: Object.freeze(warnings.map((w) => Object.freeze({ ...w })))
    });
}

module.exports = { SCHEMA, CODES, verifyArtifact, _auditRowDigest, _safeRel };
