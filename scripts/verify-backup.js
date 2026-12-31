#!/usr/bin/env node
/**
 * `vant backup verify` (vant#589) — a backup is verified by restoring it.
 *
 *   node scripts/verify-backup.js <artifact> [--password PW] [--json]
 *   node scripts/verify-backup.js --latest [--dir models/backup] [--json]
 *
 * Exit 0 only when the verdict is `restorable`. It never writes into the live
 * brain: the verifier materialises a copy under the OS temp directory and
 * removes it.
 *
 * A fresh JSON backup taken from an encryption-at-rest install carries sealed
 * brain records (`vant-enc:v1:...`). The verifier unseals a temp copy with
 * VANT_STORAGE_KEY (or the safe cwd `.env` loader) so the existing restore
 * verifier can still check chunk digests, JSON parse, manifests, materialised
 * bytes and audit chains. The live artifact is never changed.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { verifyArtifact } = require('../lib/restore-verify');

const USAGE = `usage: verify-backup <artifact|--latest> [--password PW] [--dir DIR] [--json]

  --latest          verify the newest .svg/.json artifact in --dir (default models/backup)
  --password PW     password for an encrypted .svg stone (default: VANT_BRAIN_PASSWORD)
  --dir DIR         directory searched by --latest (default models/backup)
  --json            print the whole verdict as JSON
  -h, --help        show this help

Give one artifact or --latest, not both.
Exit codes: 0 restorable · 1 refused · 2 usage error`;

const SEAL_PREFIX = 'vant-enc:v1:'; // lib/storage/shared BRAIN_SEAL_PREFIX
const VERIFY_SCHEMA = 'vant.restore-verify/1';
const EMPTY_CHAIN = { ledgers: 0, rows: 0, digests: 0, linked: 0, broken: 0 };

function newestArtifact(dir) {
    const abs = path.resolve(dir);
    let names;
    try {
        names = fs.readdirSync(abs);
    } catch (e) {
        return null;
    }
    const candidates = names
        .filter((n) => /\.(svg|json)$/i.test(n))
        .map((n) => {
            const p = path.join(abs, n);
            try {
                const st = fs.lstatSync(p);
                return st.isFile() && !st.isSymbolicLink() ? { path: p, mtime: st.mtimeMs } : null;
            } catch (e) {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
    return candidates.length ? candidates[0].path : null;
}

function _payloadOf(doc) {
    return doc && typeof doc === 'object' && doc.payload && typeof doc.payload === 'object'
        ? doc.payload
        : doc;
}

function _brainsOf(doc) {
    const payload = _payloadOf(doc);
    const stone = payload && payload.brainStorage;
    return stone && typeof stone === 'object' && stone.brains && typeof stone.brains === 'object'
        ? stone.brains
        : null;
}

function _contentOf(rec) {
    return rec && typeof rec.content === 'string' ? rec.content : '';
}

/** Does any brain record (whole or a chunk group) carry an at-rest seal? */
function _hasSealedContent(doc) {
    const brains = _brainsOf(doc);
    if (!brains) return false;
    for (const brain of Object.values(brains)) {
        if (!brain || !Array.isArray(brain.files)) continue;
        const groups = new Map();
        for (const rec of brain.files) {
            if (!rec || typeof rec !== 'object') continue;
            if (rec.chunk && typeof rec.chunk === 'object') {
                const key = rec.chunk.of || rec.path;
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(rec);
            } else if (_contentOf(rec).startsWith(SEAL_PREFIX)) {
                return true;
            }
        }
        for (const recs of groups.values()) {
            const joined = recs.slice()
                .sort((a, b) => (a.chunk.index || 0) - (b.chunk.index || 0))
                .map(_contentOf)
                .join('');
            if (joined.startsWith(SEAL_PREFIX)) return true;
        }
    }
    return false;
}

function _storageKey() {
    let key = typeof process.env.VANT_STORAGE_KEY === 'string' ? process.env.VANT_STORAGE_KEY.trim() : '';
    if (key) return key;
    try {
        require('../lib/primitives').loadEnvFile();
    } catch (e) { /* .env is optional */ }
    key = typeof process.env.VANT_STORAGE_KEY === 'string' ? process.env.VANT_STORAGE_KEY.trim() : '';
    return key || null;
}

function _decodeFailure(message) {
    const err = new Error(message);
    err.code = 'E_ARTIFACT_UNDECODABLE';
    return err;
}

/**
 * Prepare a JSON artifact whose brain records are sealed at rest. The existing
 * verifier expects readable file bytes; unseal a temp copy while proving the
 * original chunk group digests and sizes before the copy is checked in full.
 * Returns the original path unchanged for plain JSON, SVG and unreadable files.
 */
function prepareArtifact(target) {
    const plain = { path: target, temp: false, unsealed: 0, chunkGroups: 0, bytes: 0, cleanup: () => {} };
    if (path.extname(target).toLowerCase() !== '.json') return plain;
    try {
        plain.bytes = fs.statSync(path.resolve(target)).size;
    } catch (e) { /* verifyArtifact names absence */ }
    let raw;
    let doc;
    try {
        raw = fs.readFileSync(target, 'utf8');
        doc = JSON.parse(raw);
    } catch (e) {
        return plain;
    }
    if (!_hasSealedContent(doc)) return plain;

    const key = _storageKey();
    if (!key) {
        throw _decodeFailure('sealed at-rest brain content requires VANT_STORAGE_KEY (set it in the environment or the install .env)');
    }
    const shared = require('../lib/storage/shared');
    const hash = require('../lib/hash');
    const out = JSON.parse(raw);
    const brains = _brainsOf(out);
    let unsealed = 0;
    let chunkGroups = 0;

    const unseal = (sealed, where) => {
        try {
            return shared.unsealBrainContent(sealed, key);
        } catch (e) {
            throw _decodeFailure('could not unseal ' + where + ' with VANT_STORAGE_KEY: ' + String((e && e.message) || e).split('\n')[0]);
        }
    };

    for (const [brainName, brain] of Object.entries(brains)) {
        if (!brain || !Array.isArray(brain.files)) continue;
        const files = brain.files;
        const groups = new Map();
        for (const rec of files) {
            if (!rec || typeof rec !== 'object') continue;
            if (rec.chunk && typeof rec.chunk === 'object') {
                const gkey = rec.chunk.of || rec.path;
                if (!groups.has(gkey)) groups.set(gkey, []);
                groups.get(gkey).push(rec);
            }
        }

        const conversions = new Map();
        for (const [gkey, recs] of groups) {
            const sorted = recs.slice().sort((a, b) => (a.chunk.index || 0) - (b.chunk.index || 0));
            const joined = sorted.map(_contentOf).join('');
            if (!joined.startsWith(SEAL_PREFIX)) continue;
            const first = sorted[0];
            const total = first.chunk.total;
            const indexesOk = Number.isInteger(total) && sorted.length === total
                && sorted.every((r, i) => r.chunk.index === i);
            // Leave malformed or tampered groups for the verifier's own
            // CHUNK_ORDER / CHUNK_DIGEST / CHUNK_SIZE refusals.
            if (!indexesOk) continue;
            if (hash.sha256(joined) !== first.chunk.sha256) continue;
            if (Number.isFinite(first.chunk.fileSize) && joined.length !== first.chunk.fileSize) continue;
            conversions.set(gkey, {
                plain: unseal(joined, 'brain:' + brainName + '/' + gkey),
                type: first.type,
                scope: first.scope
            });
            chunkGroups++;
            unsealed++;
        }
        if (conversions.size) {
            const emitted = new Set();
            const rebuilt = [];
            for (const rec of files) {
                if (rec && rec.chunk && typeof rec.chunk === 'object') {
                    const gkey = rec.chunk.of || rec.path;
                    const conv = conversions.get(gkey);
                    if (conv) {
                        if (!emitted.has(gkey)) {
                            emitted.add(gkey);
                            const item = { path: gkey, content: conv.plain, size: conv.plain.length, type: conv.type };
                            if (conv.scope) item.scope = conv.scope;
                            rebuilt.push(item);
                        }
                        continue;
                    }
                }
                rebuilt.push(rec);
            }
            brain.files = rebuilt;
        }

        // Whole-file accounts keep their position and metadata; only content
        // bytes and the recorded length change from sealed to readable.
        for (const rec of brain.files) {
            if (!rec || rec.chunk || !_contentOf(rec).startsWith(SEAL_PREFIX)) continue;
            const opened = unseal(rec.content, 'brain:' + brainName + '/' + String(rec.path));
            rec.content = opened;
            if (typeof rec.size === 'number') rec.size = opened.length;
            unsealed++;
        }
    }

    if (!unsealed) return plain;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-verify-backup-'));
    const tmp = path.join(dir, 'artifact.json');
    try {
        fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    } catch (e) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* tmp */ }
        throw e;
    }
    return {
        path: tmp,
        temp: true,
        unsealed,
        chunkGroups,
        bytes: plain.bytes,
        cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* tmp */ } }
    };
}

function _refusedVerdict(target, err) {
    let exists = false;
    let bytes = 0;
    try {
        const st = fs.statSync(path.resolve(target));
        exists = st.isFile();
        bytes = st.size;
    } catch (e) { /* absent */ }
    return {
        schema: VERIFY_SCHEMA,
        ok: false,
        verdict: 'refused',
        artifact: { path: target, exists, bytes, format: 'json', encrypted: true },
        restored: { brains: [], files: 0, bytes: 0 },
        checked: { decode: false, validation: false, manifest: false, json: 0, chunks: 0, chain: { ...EMPTY_CHAIN }, materialised: 0 },
        failures: [{ code: 'E_ARTIFACT_UNDECODABLE', where: target, message: 'decode failed (E_ARTIFACT_UNDECODABLE): ' + String((err && err.message) || err) }],
        warnings: []
    };
}

function _restoreVerdict(verdict, target, prepared) {
    if (!prepared || !prepared.temp) return verdict;
    const remap = (entry) => entry && entry.where === prepared.path
        ? { ...entry, where: target }
        : entry;
    const warnings = verdict.warnings.map(remap);
    warnings.push({
        code: 'AT_REST_SEALED',
        where: target,
        message: 'unsealed ' + prepared.unsealed + ' at-rest sealed record(s) with VANT_STORAGE_KEY for verification'
    });
    return {
        ...verdict,
        artifact: {
            ...verdict.artifact,
            path: target,
            bytes: prepared.bytes,
            encrypted: Boolean(verdict.artifact.encrypted || prepared.unsealed > 0)
        },
        checked: { ...verdict.checked, chunks: verdict.checked.chunks + prepared.chunkGroups },
        failures: verdict.failures.map(remap),
        warnings
    };
}

function printVerdict(verdict, json) {
    if (json) {
        console.log(JSON.stringify(verdict, null, 2));
        return;
    }
    console.log('\nRESTORE VERIFICATION — ' + verdict.schema);
    console.log('  artifact  ' + verdict.artifact.path);
    console.log('  bytes     ' + verdict.artifact.bytes + '  format ' + verdict.artifact.format +
        (verdict.artifact.encrypted ? ' (encrypted)' : ''));
    console.log('  verdict   ' + verdict.verdict.toUpperCase() +
        (verdict.ok ? '' : '  <- exists is not restorable'));
    console.log('  brains    ' + verdict.restored.brains.length + ' (' +
        verdict.restored.brains.map((b) => b.name + ':' + b.files.length).join(', ') + ')');
    console.log('  files     ' + verdict.restored.files + ' held, ' + verdict.checked.json + ' json parsed, ' +
        verdict.checked.chunks + ' chunk group(s), ' + verdict.checked.materialised + ' materialised, ' +
        verdict.restored.bytes + ' bytes');
    const c = verdict.checked.chain || EMPTY_CHAIN;
    console.log('  chain     ' + c.ledgers + ' ledger(s), ' + c.rows + ' rows, ' + c.digests + ' digests match, ' +
        c.linked + ' linked, ' + c.broken + ' broken');
    for (const w of verdict.warnings) console.log('  warning   [' + w.code + '] ' + w.where + ': ' + w.message);
    for (const f of verdict.failures) console.log('  FAIL      [' + f.code + '] ' + f.where + ': ' + f.message);
    console.log('');
}

async function main(argv) {
    const args = argv.slice(0);
    let target = null;
    let latest = false;
    let dir = 'models/backup';
    let password = process.env.VANT_BRAIN_PASSWORD;
    let json = false;

    const valueFor = (a, nextIndex) => {
        const eq = a.indexOf('=');
        if (eq !== -1) return a.slice(eq + 1);
        const v = args[nextIndex];
        return v;
    };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--latest') latest = true;
        else if (a === '--json') json = true;
        else if (a === '--password' || a.startsWith('--password=')) {
            const v = valueFor(a, i + 1);
            if (v === undefined || v === '' || (a === '--password' && String(v).startsWith('-'))) {
                console.error('--password needs a value\n' + USAGE); return 2;
            }
            password = v;
            if (!a.includes('=')) i++;
        }
        else if (a === '--dir' || a.startsWith('--dir=')) {
            const v = valueFor(a, i + 1);
            if (v === undefined || v === '' || (a === '--dir' && String(v).startsWith('-'))) {
                console.error('--dir needs a value\n' + USAGE); return 2;
            }
            dir = v;
            if (!a.includes('=')) i++;
        }
        else if (a === '-h' || a === '--help') { console.log(USAGE); return 0; }
        else if (a.startsWith('-')) { console.error('unknown flag: ' + a + '\n' + USAGE); return 2; }
        else if (!target) target = a;
        else { console.error('one artifact at a time\n' + USAGE); return 2; }
    }

    if (latest && target) {
        // Two targets in one call is ambiguous: silently preferring --latest
        // verifies a different artifact than the one the caller named.
        console.error('verify-backup: give one artifact or --latest, not both\n' + USAGE);
        return 2;
    }

    if (latest) {
        const found = newestArtifact(dir);
        if (!found) {
            console.error('no .svg or .json artifact under ' + path.resolve(dir) + '; pass an artifact path or --dir <dir>');
            return 1;
        }
        target = found;
    }
    if (!target) {
        console.error(USAGE);
        return 2;
    }

    let prepared;
    let verdict;
    try {
        prepared = prepareArtifact(target);
    } catch (e) {
        printVerdict(_refusedVerdict(target, e), json);
        return 1;
    }
    try {
        verdict = await verifyArtifact(prepared.path, { password });
        verdict = _restoreVerdict(verdict, target, prepared);
    } finally {
        prepared.cleanup();
    }
    printVerdict(verdict, json);
    return verdict.ok ? 0 : 1;
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
        console.error('verify-backup failed: ' + ((e && e.message) || e));
        process.exitCode = 1;
    });
}

module.exports = { main, newestArtifact, prepareArtifact };
