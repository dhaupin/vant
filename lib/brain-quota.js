/**
 * Brain growth policy (vant#626).
 *
 * THE GAP this closes: every session appends to a per-brain tree and nothing
 * accounted for it. Measured on the pre-fix tree: 40 writes of 100 KB landed
 * 4,000,000 bytes with no warning, no refusal and no way to ask how big a
 * brain is. Two failures were silent - the context window fills with stale
 * memory, and the disk fills (a write failure at the worst moment).
 *
 * WHAT THIS IS, AND IS NOT:
 *   - `measure()` reports bytes, files and line counts per file. A line count
 *     needs the bytes, so files over `LINES_MAX_FILE` report `lines: null`
 *     instead of reading a whole archive into memory.
 *   - `checkWrite()` is the policy a write asks BEFORE it lands: soft warns,
 *     hard REFUSES with E_BRAIN_QUOTA. The hard ceiling refuses GROWTH over
 *     the line; it never deletes or rewrites content.
 *   - `plan()` is a DRY RUN compaction report: which files are large enough to
 *     summarize, and how many bytes that covers. It mutates nothing.
 *   - `compact()` is the reversible step: the ORIGINAL bytes of every candidate
 *     are archived in a dated batch, then the brain file is replaced by a
 *     digest that names its sha256 and the restore command. `restore()`
 *     re-reads the archive, verifies the sha256 and puts the exact bytes back.
 *     It never overwrites a file an agent edited after the compaction
 *     (E_BRAIN_COMPACT_CONFLICT), and a tampered archive is refused
 *     (E_BRAIN_ARCHIVE_MISMATCH).
 *
 * FAIL-CLOSED WHERE IT COUNTS, FAIL-SAFE WHERE IT DOES NOT: an unreadable root
 * is reported as `unmeasured`, and a measurement fault in the write path is
 * never allowed to block a write. A quota that cannot measure must not brick
 * the brain; it says so on `status()` instead.
 *
 * Knobs (registered in lib/config.js, read through it when available):
 *   VANT_BRAIN_SOFT_BYTES  default 8 MiB   - warn, never refuse
 *   VANT_BRAIN_HARD_BYTES  default 64 MiB  - refuse growth with E_BRAIN_QUOTA
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
    softBytes: 8 * 1024 * 1024,
    hardBytes: 64 * 1024 * 1024
};

/** Files larger than this report no line count (the read is the cost). */
const LINES_MAX_FILE = 1024 * 1024;

/** A file above this is a compaction candidate in `plan()`. */
const DIGEST_FILE_BYTES = 64 * 1024;

/** The usage cache: a write path must not walk the tree on every save. */
const CACHE_TTL_MS = 30 * 1000;
// (T1255-VANT-HGYZX) A 100k-file brain takes ~0.8 s to walk. Re-walking it
// every 30 s on every writer's save path made the write tail and RSS grow with
// other processes' writes. A large brain keeps its measured baseline for 15
// minutes; noteWrite() still adds every landed write in this process, so the
// ceiling stays enforced against this writer's growth.
const LARGE_BRAIN_FILES = 5000;
const LARGE_CACHE_TTL_MS = 15 * 60 * 1000;
const _cache = new Map();      // root -> { bytes, files, at, ttlMs }
const _warned = new Set();     // roots already warned in this process

/** Lazy config: lib/config.js requires lib/brain.js, so a top-level require
 *  here would close the cycle through a half-initialized module. */
function _config() {
    try { return require('./config'); } catch (e) { return null; }
}

function _bytesFromEnv(env, fallback) {
    const n = Number(process.env[env] || NaN);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * The effective policy. Soft and hard are ordered, never inverted: an operator
 * (or a typo) that sets the hard ceiling BELOW the soft one gets the two
 * swapped rather than a policy that warns forever and never refuses.
 * @returns {{softBytes:number, hardBytes:number, adjusted:boolean, source:string}}
 */
function policy() {
    const cfg = _config();
    const soft = cfg && typeof cfg.brainSoftBytes === 'function'
        ? cfg.brainSoftBytes() : _bytesFromEnv('VANT_BRAIN_SOFT_BYTES', DEFAULTS.softBytes);
    const hard = cfg && typeof cfg.brainHardBytes === 'function'
        ? cfg.brainHardBytes() : _bytesFromEnv('VANT_BRAIN_HARD_BYTES', DEFAULTS.hardBytes);
    const source = (process.env.VANT_BRAIN_SOFT_BYTES || process.env.VANT_BRAIN_HARD_BYTES) ? 'env' : 'default';
    if (soft > hard) return { softBytes: hard, hardBytes: soft, adjusted: true, source };
    return { softBytes: soft, hardBytes: hard, adjusted: false, source };
}

const _TEXT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.ini']);

function _countLines(file) {
    try {
        const buf = fs.readFileSync(file);
        if (!buf.length) return 0;
        let lines = 0;
        for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) lines++;
        return buf[buf.length - 1] === 0x0a ? lines : lines + 1;
    } catch (e) {
        return null;
    }
}

/**
 * Walk a brain root and account for it. Symlinks are counted by neither bytes
 * nor files: a link is a pointer, and following one would count another
 * brain's content as this one's.
 *
 * @param {string} root absolute or cwd-relative brain directory
 * @param {{lines?:boolean, top?:number}} [opts]
 * @returns {{root:string, exists:boolean, files:number, bytes:number,
 *            lines:number|null, byFile:Array<{rel:string,bytes:number,lines:number|null}>,
 *            unmeasured:string|null, at:number}}
 */
function measure(root, opts = {}) {
    const rootPath = path.resolve(String(root || '.'));
    const wantLines = opts.lines === true;
    // `summary` is the write/health path: totals only, streamed one directory
    // entry at a time. It never allocates the per-file rows array (100k rows
    // was ~65 MB of retained heap per walk on the big-brain soak).
    const summary = opts.summary === true;
    const top = Number.isFinite(opts.top) && opts.top > 0 ? opts.top : 20;
    const out = { root: rootPath, exists: true, files: 0, bytes: 0, lines: wantLines ? 0 : null, byFile: [], unmeasured: null, at: Date.now() };
    const rows = summary ? null : [];
    const primitives = require('./primitives');
    const walk = (dir) => {
        let names;
        try {
            names = primitives.readdirSync(dir);
        } catch (e) {
            if (dir === rootPath) {
                out.exists = e.code !== 'ENOENT';
                out.unmeasured = e.code === 'ENOENT' ? null : e.message;
            }
            return;
        }
        if (dir === rootPath && names.length === 0) {
            let rootStat = null;
            try { rootStat = primitives.lstatSync(rootPath, { throwIfNoEntry: false }); } catch (e) { /* unknown */ }
            if (!rootStat) out.exists = false;
        }
        for (const name of names) {
            const full = path.join(dir, name);
            let st;
            try { st = primitives.lstatSync(full); } catch (e) { continue; }
            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) { walk(full); continue; }
            if (!st.isFile()) continue;
            const size = st.size;
            let lines = null;
            if (wantLines && size <= LINES_MAX_FILE && _TEXT_EXT.has(path.extname(name).toLowerCase())) {
                lines = _countLines(full);
                if (lines !== null) out.lines += lines;
            }
            out.files++;
            out.bytes += size;
            // `byFile` is the report surface: rows are collected only when
            // the caller asked for a full report, not a totals-only walk.
            if (rows) {
                const rel = path.relative(rootPath, full).split(path.sep).join('/');
                rows.push({ rel, bytes: size, lines });
            }
        }
    };
    walk(rootPath);
    if (rows) {
        rows.sort((a, b) => b.bytes - a.bytes || a.rel.localeCompare(b.rel));
        out.byFile = rows.slice(0, Number.isFinite(top) ? top : 20);
    }
    return out;
}

function _cachedUsage(root) {
    const key = path.resolve(String(root || '.'));
    const now = Date.now();
    const hit = _cache.get(key);
    if (hit && (now - hit.at) < (hit.ttlMs ?? CACHE_TTL_MS)) return hit;
    const m = measure(key, { summary: true });
    const ttlMs = m.files > LARGE_BRAIN_FILES ? LARGE_CACHE_TTL_MS : CACHE_TTL_MS;
    const rec = { bytes: m.bytes, files: m.files, at: now, ttlMs, unmeasured: m.unmeasured, exists: m.exists };
    _cache.set(key, rec);
    return rec;
}

/** Record a landed write so the next check does not need a full walk. A
 *  rewrite of an existing file overshoots by the old size until the TTL
 *  expires; the ceiling is a growth guard, not an exact byte meter. */
function noteWrite(root, bytes) {
    const key = path.resolve(String(root || '.'));
    const now = Date.now();
    const rec = _cache.get(key) || { bytes: 0, files: 0, at: now, ttlMs: CACHE_TTL_MS };
    rec.bytes += Math.max(0, Number(bytes) || 0);
    rec.files += 1;
    rec.at = now;
    _cache.set(key, rec);
}

/** Drop the cache (tests, and an operator who just cleaned the tree). */
function resetCache() { _cache.clear(); _warned.clear(); }

/**
 * The operator's answer: how big is this brain, against what ceiling?
 * @param {string} root
 */
function status(root, opts = {}) {
    const pol = policy();
    // A health probe reads the disk, never a 30-second-old cache: a report that
    // answers with the pre-write number is a report an operator cannot trust.
    let usage;
    if (opts && opts.fresh === true) {
        const m = measure(root, { summary: true });
        usage = { bytes: m.bytes, files: m.files, unmeasured: m.unmeasured, exists: m.exists };
    } else {
        usage = _cachedUsage(root);
    }
    const level = usage.bytes > pol.hardBytes ? 'hard' : usage.bytes > pol.softBytes ? 'soft' : 'ok';
    return {
        root: path.resolve(String(root || '.')),
        exists: usage.exists !== false,
        files: usage.files,
        bytes: usage.bytes,
        softBytes: pol.softBytes,
        hardBytes: pol.hardBytes,
        level,
        unmeasured: usage.unmeasured || null,
        policySource: pol.source,
        policyAdjusted: pol.adjusted === true
    };
}

/**
 * THE WRITE GATE. Asked before a brain write lands; it never mutates.
 *
 * - over the hard ceiling -> `{ ok:false, code:'E_BRAIN_QUOTA' }`
 * - over the soft ceiling, first time this process -> `{ ok:true, warn:true }`
 * - otherwise -> `{ ok:true, warn:false }`
 *
 * @param {{root:string, incomingBytes?:number}} opts
 * @returns {{ok:boolean, level:string, warn:boolean, message:string,
 *            code:string|null, details:object}}
 */
function checkWrite(opts = {}) {
    const pol = policy();
    const root = path.resolve(String(opts.root || '.'));
    const incoming = Math.max(0, Math.floor(Number(opts.incomingBytes) || 0));
    let usage;
    try {
        usage = _cachedUsage(root);
    } catch (e) {
        // A measurement fault must not block a write; status() carries it.
        return { ok: true, level: 'unmeasured', warn: false, code: null, message: 'brain quota: usage could not be measured (' + e.message + '); the write is allowed', details: { root } };
    }
    const projected = usage.bytes + incoming;
    const base = { root, bytes: usage.bytes, incomingBytes: incoming, projectedBytes: projected, softBytes: pol.softBytes, hardBytes: pol.hardBytes };
    if (projected > pol.hardBytes) {
        return {
            ok: false,
            level: 'hard',
            warn: false,
            code: 'E_BRAIN_QUOTA',
            message: 'brain quota: this write (' + incoming + ' bytes) would grow ' + root + ' to ' + projected + ' bytes, over the '
                + pol.hardBytes + '-byte ceiling (VANT_BRAIN_HARD_BYTES) - the write is refused, nothing was written. '
                + 'Compact or archive the brain, or raise the ceiling.',
            details: base
        };
    }
    if (projected > pol.softBytes && !_warned.has(root)) {
        _warned.add(root);
        return {
            ok: true,
            level: 'soft',
            warn: true,
            code: null,
            message: 'brain quota: ' + root + ' passed ' + projected + ' bytes (soft ceiling ' + pol.softBytes
                + ', hard ' + pol.hardBytes + ') - writes continue, but the brain needs a compaction pass',
            details: base
        };
    }
    return { ok: true, level: projected > pol.softBytes ? 'soft' : 'ok', warn: false, code: null, message: 'brain quota: within the soft ceiling', details: base };
}

/**
 * DRY-RUN compaction report: the files a digest pass would summarize, by size,
 * and the bytes they cover. Nothing is read into a summary, nothing is
 * archived and nothing is deleted - the reversible digest+archive step is the
 * named follow-up, and this is its input.
 *
 * @param {string} root
 * @param {{minBytes?:number}} [opts]
 * @returns {{dryRun:true, root:string, candidates:Array, reclaimableBytes:number,
 *            files:number, bytes:number, note:string}}
 */
function plan(root, opts = {}) {
    const minBytes = Number.isFinite(opts.minBytes) && opts.minBytes > 0 ? opts.minBytes : DIGEST_FILE_BYTES;
    const full = measure(root, { top: Number.MAX_SAFE_INTEGER });
    const candidates = full.byFile.filter((f) => f.bytes >= minBytes);
    return {
        dryRun: true,
        root: full.root,
        candidates,
        reclaimableBytes: candidates.reduce((n, f) => n + f.bytes, 0),
        files: full.files,
        bytes: full.bytes,
        note: 'dry run: no file was read into a digest, archived or removed. Run `vant brain compact` (lib/brain-quota compact()) to perform it.'
    };
}

// ==================== REVERSIBLE COMPACTION (vant#626) ====================
//
// The archive lives BESIDE the brain root, not inside it: a compaction that
// added its own archive to the tree it measures would grow the number it is
// meant to shrink, and the next quota check would count the evidence.
//
// Every batch is a directory with `manifest.json` and `files/<rel>`. The
// manifest carries each original's sha256, so a restore can prove it put back
// the exact bytes. The manifest is rewritten after each row, so a compaction
// that dies halfway still leaves a restorable batch.

const ARCHIVE_DIRNAME = '.brain-archive';

/** The digest marker: also the "this file was compacted" test a restore uses. */
const DIGEST_MARKER = '<!-- vant:brain-digest ';

function archiveRoot(root, opts = {}) {
    if (opts && opts.archiveDir) return path.resolve(String(opts.archiveDir));
    const abs = path.resolve(String(root || '.'));
    return path.join(path.dirname(abs), ARCHIVE_DIRNAME, path.basename(abs));
}

function _batchStamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

function _safeRel(rel) {
    if (typeof rel !== 'string' || !rel) return false;
    const norm = rel.split('\\').join('/');
    if (path.isAbsolute(norm)) return false;
    return norm.split('/').every((p) => p && p !== '.' && p !== '..');
}

/** A deterministic summary: the markdown headings of the original, in order. */
function _headings(text) {
    const out = [];
    for (const line of text.split('\n')) {
        const m = line.match(/^(#{1,6})\s+(.+)$/);
        if (!m) continue;
        out.push(m[1] + ' ' + m[2].trim().slice(0, 120));
        if (out.length >= 40) { out.push('(more headings omitted)'); break; }
    }
    return out;
}

function _lineCount(text) {
    if (!text.length) return 0;
    let n = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
    return text.endsWith('\n') ? n : n + 1;
}

function _digestBody(row, batch) {
    const out = [];
    out.push(DIGEST_MARKER + JSON.stringify({ rel: row.rel, sha256: row.sha256, bytes: row.bytes, at: row.at }) + ' -->');
    out.push('');
    out.push('# Compacted digest: ' + row.rel);
    out.push('');
    out.push('- original size: ' + row.bytes + ' bytes, ' + row.lines + ' line(s)');
    out.push('- sha256: ' + row.sha256);
    out.push('- archived: ' + row.archived);
    out.push('- restore: vant brain restore ' + batch + ' --file ' + row.rel);
    out.push('');
    if (row.headings.length) {
        out.push('## Headings');
        out.push('');
        for (const h of row.headings) out.push('- ' + h);
        out.push('');
    }
    return out.join('\n');
}

/**
 * Compact a brain, reversibly.
 *
 * Archives each large text file's original bytes, then replaces the file with
 * a dated digest. `opts.dryRun` returns the same plan and writes nothing.
 *
 * @param {string} root
 * @param {{dryRun?:boolean, minBytes?:number, archiveDir?:string}} [opts]
 * @returns {{ok:boolean, dryRun:boolean, code:string|null, root:string,
 *            bytesBefore:number, bytesAfter:number, entries:Array, skipped:Array,
 *            archive:string|null, batch?:string, archiveRoot:string, message:string}}
 */
function compact(root, opts = {}) {
    const abs = path.resolve(String(root || '.'));
    const dryRun = opts.dryRun === true;
    const minBytes = Number.isFinite(opts.minBytes) && opts.minBytes > 0 ? opts.minBytes : DIGEST_FILE_BYTES;
    const full = measure(abs, { top: Number.MAX_SAFE_INTEGER, lines: true });
    const base = {
        dryRun,
        root: abs,
        minBytes,
        bytesBefore: full.bytes,
        files: full.files,
        archiveRoot: archiveRoot(abs, opts),
        bytesAfter: full.bytes,
        entries: [],
        skipped: [],
        archive: null
    };
    if (!full.exists) {
        return Object.assign(base, {
            ok: false, code: 'E_BRAIN_COMPACT_ROOT',
            message: 'brain root does not exist: ' + abs
        });
    }

    const candidates = full.byFile.filter((f) => f.bytes >= minBytes && _TEXT_EXT.has(path.extname(f.rel).toLowerCase()));
    const planRows = [];
    const skipped = [];
    const hash = require('./hash');
    for (const f of candidates) {
        let raw;
        try { raw = fs.readFileSync(path.join(abs, f.rel)); }
        catch (e) { skipped.push({ rel: f.rel, reason: 'could not read: ' + e.message }); continue; }
        const text = raw.toString('utf8');
        if (text.startsWith(DIGEST_MARKER)) { skipped.push({ rel: f.rel, reason: 'already a digest' }); continue; }
        planRows.push({ rel: f.rel, bytes: raw.length, lines: _lineCount(text), sha256: hash.sha256(raw), headings: _headings(text), content: raw });
    }
    if (!planRows.length) {
        return Object.assign(base, {
            ok: true, code: null, skipped,
            message: candidates.length
                ? 'nothing to compact: every large text file is already a digest'
                : 'nothing to compact: no text file is ' + minBytes + ' bytes or larger'
        });
    }
    if (dryRun) {
        const entries = planRows.map((r) => ({ rel: r.rel, bytes: r.bytes, lines: r.lines, sha256: r.sha256 }));
        return Object.assign(base, {
            ok: true, code: null, skipped, entries,
            archivedBytes: entries.reduce((n, r) => n + r.bytes, 0),
            archive: base.archiveRoot,
            message: 'dry run: ' + entries.length + ' file(s) would be digested and archived; nothing was written'
        });
    }

    let batch = _batchStamp();
    let batchDir = path.join(base.archiveRoot, batch);
    for (let i = 2; fs.existsSync(batchDir); i++) {
        batch = _batchStamp() + '-' + i;
        batchDir = path.join(base.archiveRoot, batch);
    }
    const at = new Date().toISOString();
    const rows = [];
    const primitives = require('./primitives');
    const writeManifest = () => primitives.atomicWriteFile(
        path.join(batchDir, 'manifest.json'),
        JSON.stringify({ version: 1, tool: 'vant brain compact', root: abs, at, batch, minBytes, rows }, null, 2) + '\n'
    );

    for (const r of planRows) {
        const row = {
            rel: r.rel, bytes: r.bytes, lines: r.lines, sha256: r.sha256,
            archived: 'files/' + r.rel,
            at
        };
        try {
            const body = _digestBody(Object.assign({}, row, { headings: r.headings }), batch);
            primitives.atomicWriteFile(path.join(batchDir, 'files', r.rel), r.content);
            primitives.atomicWriteFile(path.join(abs, r.rel), body);
            row.digestBytes = Buffer.byteLength(body);
            rows.push(row);
            writeManifest();
        } catch (e) {
            // The archive copies already written stay restorable; the manifest
            // names them, so the operator can run restore on this batch.
            _cache.delete(abs);
            return Object.assign(base, {
                ok: false, code: 'E_BRAIN_COMPACT_FAILED',
                batch, archive: batchDir, entries: rows, skipped,
                bytesAfter: measure(abs).bytes,
                message: 'compaction stopped at ' + r.rel + ': ' + e.message + ' - restored rows stay in ' + batchDir
            });
        }
    }

    _cache.delete(abs);
    const after = measure(abs);
    _cache.set(abs, { bytes: after.bytes, files: after.files, at: Date.now(), unmeasured: after.unmeasured, exists: after.exists });
    return Object.assign(base, {
        ok: true, code: null, batch, archive: batchDir, skipped, entries: rows,
        bytesAfter: after.bytes,
        archivedBytes: rows.reduce((n, r) => n + r.bytes, 0),
        digestBytes: rows.reduce((n, r) => n + r.digestBytes, 0),
        message: 'compacted ' + rows.length + ' file(s): ' + base.bytesBefore + ' -> ' + after.bytes
            + ' bytes; originals archived at ' + batchDir
    });
}

/** List the archive batches recorded beside a brain root. */
function archives(root, opts = {}) {
    const dir = archiveRoot(root, opts);
    const out = [];
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
        return {
            ok: false, archiveRoot: dir, batches: [],
            code: e.code === 'ENOENT' ? 'E_BRAIN_ARCHIVE_NONE' : 'E_BRAIN_ARCHIVE_UNREADABLE',
            message: e.code === 'ENOENT' ? 'no archive for this brain (' + dir + ')' : 'archive unreadable: ' + e.message
        };
    }
    for (const ent of names) {
        if (!ent.isDirectory()) continue;
        let man;
        try { man = JSON.parse(fs.readFileSync(path.join(dir, ent.name, 'manifest.json'), 'utf8')); } catch (e) { continue; }
        if (!man || !Array.isArray(man.rows)) continue;
        out.push({
            batch: man.batch || ent.name,
            at: man.at || null,
            rows: man.rows.length,
            bytes: man.rows.reduce((n, r) => n + (Number(r.bytes) || 0), 0),
            files: man.rows.map((r) => r.rel)
        });
    }
    out.sort((a, b) => String(b.batch).localeCompare(String(a.batch)));
    return { ok: true, archiveRoot: dir, batches: out };
}

/**
 * Put the archived originals back.
 *
 * Verifies the archive copy against the manifest sha256 before writing, and
 * refuses to overwrite a target that no longer carries the digest marker (an
 * agent may have written new content since the compaction).
 *
 * @param {string} root
 * @param {{batch?:string, file?:string, dropArchive?:boolean, archiveDir?:string}} [opts]
 * @returns {{ok:boolean, code:string|null, root:string, archiveRoot:string,
 *            restored:Array, failed:Array, message:string}}
 */
function restore(root, opts = {}) {
    const abs = path.resolve(String(root || '.'));
    const dirRoot = archiveRoot(abs, opts);
    const hash = require('./hash');
    const primitives = require('./primitives');
    const restored = [];
    const failed = [];
    let names = [];

    if (opts.batch !== undefined && opts.batch !== null && opts.batch !== '') {
        const name = String(opts.batch);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
            return { ok: false, code: 'E_BRAIN_ARCHIVE_BATCH', root: abs, archiveRoot: dirRoot, restored, failed: [{ batch: name, reason: 'invalid batch name' }], message: 'invalid batch name: ' + name };
        }
        names = [name];
    } else {
        try {
            names = fs.readdirSync(dirRoot, { withFileTypes: true })
                .filter((e) => e.isDirectory()).map((e) => e.name)
                .sort().reverse();
        } catch (e) {
            return { ok: false, code: e.code === 'ENOENT' ? 'E_BRAIN_ARCHIVE_NONE' : 'E_BRAIN_ARCHIVE_UNREADABLE', root: abs, archiveRoot: dirRoot, restored, failed, message: 'no archive for this brain (' + dirRoot + ')' };
        }
    }
    if (!names.length) {
        return { ok: false, code: 'E_BRAIN_ARCHIVE_NONE', root: abs, archiveRoot: dirRoot, restored, failed, message: 'no archive for this brain (' + dirRoot + ')' };
    }

    for (const name of names) {
        const dir = path.join(dirRoot, name);
        let man;
        try { man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); }
        catch (e) { failed.push({ batch: name, rel: null, reason: 'manifest unreadable: ' + e.message }); continue; }
        const all = Array.isArray(man.rows) ? man.rows : [];
        const rows = opts.file ? all.filter((r) => r.rel === opts.file) : all;
        if (!rows.length) {
            failed.push({ batch: name, rel: opts.file || null, reason: opts.file ? 'the batch does not carry that file' : 'the batch has no rows' });
            continue;
        }
        for (const row of rows) {
            const label = { batch: name, rel: row.rel };
            if (!_safeRel(row.rel) || !_safeRel(row.archived)) {
                failed.push(Object.assign(label, { reason: 'unsafe path in the manifest - refused' }));
                continue;
            }
            let buf;
            try { buf = fs.readFileSync(path.join(dir, row.archived)); }
            catch (e) { failed.push(Object.assign(label, { reason: 'archive copy unreadable: ' + e.message })); continue; }
            if (hash.sha256(buf) !== row.sha256) {
                failed.push(Object.assign(label, { code: 'E_BRAIN_ARCHIVE_MISMATCH', reason: 'archived bytes do not match the manifest sha256 - not restored' }));
                continue;
            }
            const target = path.join(abs, row.rel);
            let current = null;
            try { current = fs.readFileSync(target).toString('utf8'); }
            catch (e) {
                if (e.code !== 'ENOENT') { failed.push(Object.assign(label, { reason: 'target unreadable: ' + e.message })); continue; }
            }
            if (current !== null && !current.startsWith(DIGEST_MARKER)) {
                failed.push(Object.assign(label, { code: 'E_BRAIN_COMPACT_CONFLICT', reason: 'the file changed after compaction - left alone' }));
                continue;
            }
            try { primitives.atomicWriteFile(target, buf); }
            catch (e) { failed.push(Object.assign(label, { reason: 'restore write failed: ' + e.message })); continue; }
            let back;
            try { back = fs.readFileSync(target); }
            catch (e) { failed.push(Object.assign(label, { reason: 'read-back failed: ' + e.message })); continue; }
            if (hash.sha256(back) !== row.sha256) {
                failed.push(Object.assign(label, { code: 'E_BRAIN_RESTORE_VERIFY', reason: 'restored bytes do not match the recorded sha256' }));
                continue;
            }
            restored.push({ batch: name, rel: row.rel, bytes: row.bytes, sha256: row.sha256 });
        }
        if (opts.dropArchive === true && all.length
            && all.every((r) => restored.some((x) => x.batch === name && x.rel === r.rel))) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* keep the evidence */ }
        }
    }

    _cache.delete(abs);
    const ok = failed.length === 0 && restored.length > 0;
    return {
        ok, code: ok ? null : (restored.length ? 'E_BRAIN_RESTORE_PARTIAL' : (failed.length ? 'E_BRAIN_RESTORE_FAILED' : 'E_BRAIN_ARCHIVE_NONE')),
        root: abs, archiveRoot: dirRoot, restored, failed,
        message: restored.length
            ? 'restored ' + restored.length + ' file(s)' + (failed.length ? ' (' + failed.length + ' refused)' : '')
            : 'nothing restored'
    };
}

module.exports = {
    ARCHIVE_DIRNAME,
    DIGEST_MARKER,
    compact,
    restore,
    archives,
    archiveRoot,
    DEFAULTS,
    LINES_MAX_FILE,
    DIGEST_FILE_BYTES,
    policy,
    measure,
    status,
    checkWrite,
    noteWrite,
    resetCache,
    plan
};
