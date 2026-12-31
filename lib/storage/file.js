// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { fs, path, sudo: _sudo, errors, metrics, STORAGE_VERSION, _recordStoreOp, _getVaf, _getPipeline, _getFormat, _checkWriteSafe, _checkReadSafe, _emit, atomicWrite, Wal } = require('./shared');
const primitives = require('../primitives');

// ==================== FILE STORAGE ====================
/**
 * WAL precedence: the per-store option, then the declared knob
 * (`wal.enabled` / VANT_WAL_ENABLED), then the legacy `VANT_WAL=1` alias,
 * then off. The declared knob used to be read by nothing at all.
 */
let _resolvingWal = false;
function _resolveWal(options) {
    if (options.wal === true) return true;
    if (options.wal === false) return false;
    // Re-entry guard. The knob reads the current brain's config, and that
    // reader constructs a FileStorage of its own - without this the inner
    // store asks for the knob, which reads the config, which builds another
    // store... an unbounded recursion that V8 survives on some versions and
    // aborts on others (RegExpCompiler OOM inside the YAML/JSON parse).
    if (_resolvingWal) return process.env.VANT_WAL === '1';
    _resolvingWal = true;
    let declared = null;
    try {
        const config = require('../config');
        if (typeof config.walEnabled === 'function') declared = config.walEnabled();
    } catch (e) { /* config unavailable: fall through to the alias */ }
    finally { _resolvingWal = false; }
    if (declared === true || declared === false) return declared;
    return process.env.VANT_WAL === '1';
}

// ==================== (vant#656, the file half) LAYOUT WRITE GUARD ========
/**
 * `lib/brain.js` refuses its own locked `models/state.json` write on a tree
 * written by a NEWER binary. That covered exactly one file. Every other brain
 * write - a neuron note, an escrow row, an orgchart row, a snapshot restore -
 * rides FileStorage and landed on the newer tree, which the older binary would
 * then read back with its older map. The guard therefore sits in the store's
 * write and delete paths, the two mutations that lose data.
 *
 * It measures the tree it is about to write, never this process's install: the
 * marker is read at `<nearest models ancestor>/private/.layout-version.json`.
 * A path with no `models` ancestor (a test temp dir, a web app store, a store
 * outside the brain) has no layout and is never refused. READS are never
 * refused - the issue's mode is read-only, not closed - and the explicit
 * `writeRaw`/`deleteRaw` bypasses stay bypasses, as they always were.
 *
 * Cheap by construction: the marker is small and changes only when a binary
 * upgrades the tree, so the verdict is memoised on (path, mtime, size) - one
 * stat per mutation, at most one parse per marker revision. A stat or parse
 * failure answers null ("cannot tell") rather than inventing a refusal.
 */
let _layoutMemo = null;

function _supportedLayout() {
    try {
        const v = require('../migrations').LAYOUT_VERSION;
        return Number.isFinite(v) ? v : null;
    } catch (e) { return null; }
}

function _brainLayoutRefusal(fullPath) {
    let dir = path.dirname(path.resolve(fullPath));
    let modelRoot = null;
    for (;;) {
        if (path.basename(dir) === 'models') { modelRoot = dir; break; }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
    }
    if (!modelRoot) return null;

    const markerPath = path.join(modelRoot, 'private', '.layout-version.json');
    let st;
    try { st = fs.statSync(markerPath, { throwIfNoEntry: false }); } catch (e) { return null; }
    if (!st || typeof st.mtimeMs !== 'number') return null;

    let version = null;
    if (_layoutMemo && _layoutMemo.markerPath === markerPath
        && _layoutMemo.mtimeMs === st.mtimeMs && _layoutMemo.size === st.size) {
        version = _layoutMemo.version;
    } else {
        try {
            const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
            version = parsed && Number.isFinite(parsed.version) ? parsed.version : null;
        } catch (e) { version = null; }
        _layoutMemo = { markerPath, mtimeMs: st.mtimeMs, size: st.size, version };
    }
    if (!Number.isFinite(version)) return null;

    const supported = _supportedLayout();
    if (!Number.isFinite(supported) || version <= supported) return null;
    return {
        onDisk: version,
        supported,
        marker: ['models', path.relative(modelRoot, markerPath)].join('/')
    };
}

class FileStorage {
    constructor(options = {}) {
        this.basePath = options.basePath || process.cwd();
        this.version = STORAGE_VERSION;

        // (prd-storage: encryption at rest) Opt-in AES-256-GCM at the store
        // level. Key source, in order: options.encryptKey, env
        // VANT_STORAGE_KEY. Encrypted files carry a `vant-enc:v1:` prefix so
        // read() can distinguish them from plaintext (mixed stores OK).
        const storageMode = _.assertStorageEncryptConfig();
        this._encrypt = options.encrypt === true || storageMode.enabled;
        this._encryptKey = options.encryptKey || process.env.VANT_STORAGE_KEY || null;
        if (this._encrypt && !this._encryptKey && (options.encrypt === true || !storageMode.required)) {
            throw new errors.VantError('Encryption enabled but no key: pass encryptKey or set VANT_STORAGE_KEY', { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false });
        }

        // (prd-storage: compression) Transparent gzip for large blobs.
        // Off by default; enable per store (compressAbove bytes) or env
        // VANT_STORAGE_COMPRESS_ABOVE. Compressed files carry a
        // `vant-gz:v1:` prefix. Pipeline order: compress THEN encrypt, so
        // ciphertext (high entropy) is never fed to the compressor.
        const envAbove = parseInt(process.env.VANT_STORAGE_COMPRESS_ABOVE, 10);
        this._compressAbove = Number.isFinite(options.compressAbove)
            ? options.compressAbove
            : (Number.isFinite(envAbove) ? envAbove : 0);
        // compressWhenEncrypted keeps plaintext stores byte-compatible with
        // direct-JSON readers while still shrinking encrypted hot files (the
        // audit ledger is megabytes of repetitive JSON rewritten per append).
        this._compress = this._compressAbove > 0 && (!options.compressWhenEncrypted || this._encrypt);

        // (prd-storage: snapshots) max retained snapshots; oldest pruned on overflow
        const envMaxSnap = parseInt(process.env.VANT_STORAGE_MAX_SNAPSHOTS, 10);
        // (round 15) `> 0` mirrors the env knob: maxSnapshots:0 accepted 0,
        // then snapshot() pruned the snapshot it had just written and returned
        // an id that restoreSnapshot() answered STORAGE_SNAPSHOT_NOT_FOUND for.
        this._maxSnapshots = Number.isFinite(options.maxSnapshots) && options.maxSnapshots > 0
            ? options.maxSnapshots
            : (Number.isFinite(envMaxSnap) && envMaxSnap > 0 ? envMaxSnap : 20);

        // (prd-storage: WAL crash recovery) Opt-in per-store intent journal
        // (.wal/ inside basePath). Replay on open: intents without DONE/ABORT
        // whose target is missing or OLDER than the intent are re-applied
        // (idempotent via the mtime rule — a newer target means the write
        // landed before the crash). Best-effort: journal failures never
        // throw; writeRaw stays WAL-free BY DESIGN (race-sensitive callers).
        // (round 16) An encrypted store journals the SEALED payload: the
        // journal is a durable copy of what is being written, so without the
        // codec .wal/wal.log held up to 4 MB of recent PLAINTEXT (and blobs
        // named by the plaintext's own hash) for data encrypted at rest.
        const _walEnabled = _resolveWal(options);
        this._wal = new Wal(this.basePath, {
            enabled: _walEnabled,
            seal: this._encrypt ? (s) => this._encodeOutbound(s) : null,
            open: this._encrypt ? (s) => this._decodeInbound(s) : null
        });
        const _replayStats = this._wal.replay((op, file, payload) => {
            const target = path.resolve(this.basePath, file);
            if (op === 'write') atomicWrite(target, this._encodeOutbound(payload));
            else if (op === 'delete' && fs.existsSync(target)) fs.unlinkSync(target);
        });
        if (_replayStats && _replayStats.replayed > 0) {
            metrics.inc('vant_wal_replays_total', { store: path.basename(this.basePath) }, _replayStats.replayed);
        }

        // (prd-storage: mirror replication) Best-effort per-op replication to
        // configured mirror store(s) (options.mirror or env
        // VANT_STORAGE_MIRROR, path.delimiter-separated). Mirrors are plain
        // FileStorage instances (no WAL, no nested mirrors) — mutations are
        // replayed via mirror.write()/delete() so each side encodes per its
        // own config. Failures are counted, never thrown into primary callers.
        this._isMirror = options._isMirror === true;
        this._mirrorStats = { writes: 0, deletes: 0, errors: 0 };
        this._mirrors = [];
        if (!this._isMirror) {
            const raw = [];
            if (options.mirror) raw.push(...(Array.isArray(options.mirror) ? options.mirror : [options.mirror]));
            if (process.env.VANT_STORAGE_MIRROR) {
                raw.push(...process.env.VANT_STORAGE_MIRROR.split(path.delimiter).filter(Boolean));
            }
            for (const m of raw) {
                try {
                    // (round 17) The mirror used to be constructed with NO
                    // codec: an encrypted primary wrote its mirror in
                    // PLAINTEXT and reported a healthy replication write. A
                    // mirror must honour the same at-rest policy as its source.
                    this._mirrors.push(new FileStorage({
                        basePath: path.resolve(String(m)),
                        wal: false,
                        _isMirror: true,
                        encrypt: this._encrypt,
                        encryptKey: this._encryptKey,
                        compressAbove: this._compressAbove
                    }));
                } catch (e) { this._mirrorStats.errors++; }
            }
        }

        // (round 15) Replay wrote the PRIMARY directly — the callback above
        // bypasses _replicate — so after a crash every mirror diverged. A
        // replayed DELETE is the dangerous half: the mirror still holds bytes
        // the primary removed, so restoring FROM the mirror resurrects them.
        // Heal once, after the mirrors exist.
        if (_replayStats && _replayStats.replayed > 0 && this._mirrors.length) {
            try { this.replicateAll(); } catch (e) { this._mirrorStats.errors++; }
        }
        // Keep the open-time journal verdict readable. A DENIED journal (#163:
        // unreadable/denied) was previously visible only on stderr, so health
        // and the CLI could not tell 'clean replay' from 'journal unreadable,
        // state may be stale'.
        this._walReplay = _replayStats || null;

        // (round 19) A journal left by an earlier configuration (WAL now off)
        // still holds the plaintext that install wrote before round 16.
        // replay() only scrubs when the journal is enabled, so an encrypted
        // store cleans a leftover journal here even with the journal closed.
        if (this._encrypt && !_walEnabled) {
            try { this._wal.scrubPlaintext(); } catch (e) { /* best effort */ }
        }
    }

    /** The journal verdict from open() ({replayed, denied, ...}) or null. */
    walReplay() { return this._walReplay || null; }

    static get ENCRYPT_PREFIX() { return _.BRAIN_SEAL_PREFIX; }
    static get GZIP_PREFIX() { return _.BRAIN_GZIP_PREFIX; }

    _compressContent(content) {
        if (!this._compress || typeof content !== 'string' || content.length < this._compressAbove) {
            return content;
        }
        const zlib = require('zlib');
        // Level 1 compresses repetitive JSON ledger rows ~25x in a few ms;
        // the default level 6 costs twice the CPU for <5% fewer bytes.
        return FileStorage.GZIP_PREFIX + zlib.gzipSync(Buffer.from(content, 'utf8'), { level: 1 }).toString('base64');
    }

    _decompressContent(content) {
        if (typeof content !== 'string' || !content.startsWith(FileStorage.GZIP_PREFIX)) return content;
        const zlib = require('zlib');
        return zlib.gunzipSync(Buffer.from(content.slice(FileStorage.GZIP_PREFIX.length), 'base64')).toString('utf8');
    }

    _encryptContent(content, opts = {}) {
        if (!this._encrypt) return content;
        if (!this._encryptKey) {
            throw new errors.VantError('VANT_STORAGE_ENCRYPT=required but VANT_STORAGE_KEY is not set: refusing to write plaintext', { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false });
        }
        const Encrypt = require('../encrypt');
        if (typeof Encrypt.encrypt !== 'function') {
            throw new errors.VantError('encrypt.js unavailable for storage encryption', { code: 'STORAGE_ENCRYPT_UNAVAILABLE', retryable: false });
        }
        // (T1250-VANT-0Z51Z) An explicit per-store salt lets a hot append-only
        // surface (the audit ledger) reuse one derived key with fresh random
        // 96-bit nonces. Ordinary callers omit it and keep a random salt per
        // message, exactly as before.
        const encryptOpts = opts && opts.salt ? { salt: opts.salt } : undefined;
        return FileStorage.ENCRYPT_PREFIX + Encrypt.encrypt(String(content), this._encryptKey, encryptOpts);
    }

    _decryptContent(content) {
        if (typeof content !== 'string' || !content.startsWith(FileStorage.ENCRYPT_PREFIX)) return content;
        if (!this._encryptKey) {
            throw new errors.VantError('Encrypted file encountered but store has no key (VANT_STORAGE_KEY?)', { code: 'STORAGE_DECRYPT_KEY_REQUIRED', retryable: false });
        }
        // (F8, #189/A5) decrypt() now has ONE shape: plaintext string or
        // typed throw (the {error} object shape is gone). The old reader
        // (`out.error`) would never fire again — map the THROW to the same
        // typed refusal this caller already defined.
        const Encrypt = require('../encrypt');
        try {
            return Encrypt.decrypt(content.slice(FileStorage.ENCRYPT_PREFIX.length), this._encryptKey);
        } catch (e) {
            throw new errors.VantError('Storage decrypt failed: ' + (e.message || e), { code: 'STORAGE_DECRYPT_FAILED', retryable: false });
        }
    }

    // Write-side pipeline: serialize → compress → encrypt. Read-side is the
    // reverse, each step prefix-detected so any mix of file vintages in one
    // store reads back correctly.
    _encodeOutbound(content, opts = {}) {
        return this._encryptContent(this._compressContent(content), opts);
    }

    _decodeInbound(content) {
        // Reverse of _encodeOutbound: strip encryption first, then decompress
        return this._decompressContent(this._decryptContent(content));
    }
    _checkContainment(fullPath) {
        // (pass 22) Exact-segment containment: the old startsWith check matched
        // the prefix bug class (/repo-evil passes /repo), and the write path
        // never called this at all. path.relative + '..' detection rejects
        // any target that resolves OUTSIDE the store's basePath, and is
        // insensitive to separator quirks and prefix collisions.
        const resolved = path.resolve(fullPath);
        const baseResolved = path.resolve(this.basePath);
        const rel = path.relative(baseResolved, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new errors.VantError('Security: Path escape detected', { code: errors.CODES.SECURITY_PATH_ESCAPE, retryable: false });
        }
        // (round-2 audit) path.relative is LEXICAL. A symlinked DIRECTORY
        // inside the store — models/private/vant/link -> /etc — passed the
        // check above and the write landed outside the store (the post-write
        // lstat only inspects the FINAL component, not the dirs it was
        // reached through). Walk the INTERMEDIATE components and refuse any
        // symlink; the final component is deliberately left alone, because
        // atomicWrite's temp+rename replaces a symlinked file rather than
        // writing through it (the P1-16 contract).
        const segs = rel.split(path.sep).filter((s) => s !== '' && s !== '.');
        let cur = baseResolved;
        for (let i = 0; i < segs.length - 1; i++) {
            cur = path.join(cur, segs[i]);
            try {
                if (fs.lstatSync(cur).isSymbolicLink()) {
                    throw new errors.VantError('Security: Symlinked path component detected', { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
                }
            } catch (e) {
                if (e.code === 'ENOENT') break; // rest absent — nothing to follow
                throw e;
            }
        }
    }

    // Helper: Check for symlink attack
    _checkSymlink(fullPath) {
        // FIRST: Check containment (path escape) - do this regardless of file existence
        this._checkContainment(fullPath);

        // SECOND: Check if file is a symlink (only if file exists)
        // Returns what the lstat saw so callers can skip a second existence
        // syscall: the Stats (present, not a symlink), undefined (ENOENT -
        // absent; throwIfNoEntry avoids building an error per miss), or null
        // (any other lstat error, ignored as before - caller must re-probe).
        try {
            const stats = fs.lstatSync(fullPath, { throwIfNoEntry: false });
            if (stats && stats.isSymbolicLink()) {
                throw new errors.VantError('Security: Symlink attack detected', { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
            }
            return stats;
        } catch(e) {
            if (e.code === 'ENOENT') {
                // File doesn't exist, but we already checked containment above - that's okay
            } else if (e.message.includes('Security')) {
                throw e;
            }
            // Other errors - ignore, containment check already passed
            return null;
        }
    }

    read(filePath) {
        // 0.8.6: SECURE BY DEFAULT. Capability check inline before
        // touching the filesystem. For the explicit bypass, use readRaw().
        _checkReadSafe();

        // (prd-storage: metrics)
        const _t0 = process.hrtime.bigint();
        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                throw new errors.VantError('Security: Path blocked', { code: 'VAF_PATH_BLOCKED', retryable: false });
            }
        }
        const fullPath = path.join(this.basePath, filePath);
        // Security: Block absolute paths - can read anything!
        // (vant#587) AGENT ISOLATION: a crew caller may not read another
        // agent's private brain. Operator seat (no agent id) owns every brain,
        // so a stock install is unchanged; a live `agents.share` opens a path.
        this._assertAgentScope(fullPath, 'read');

        // EVIL FIX: Check containment FIRST (before checking existence)
        // This catches path escapes like ../test even if file doesn't exist
        const st = this._checkSymlink(fullPath);

        // lstat already answered for a present (Stats) or absent (undefined)
        // final component; only an ignored lstat error re-probes.
        if (st === undefined || (st === null && !fs.existsSync(fullPath))) {
            _recordStoreOp(this.basePath, 'read', true, 0, _t0);
            return null;
        }
        // A directory is not a readable file: return null like an absent path
        // instead of letting readFileSync throw EISDIR into the MCP door.
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
            _recordStoreOp(this.basePath, 'read', true, 0, _t0);
            return null;
        }

        // (prd-storage: encryption/compression) decode transparently based
        // on the file's prefix; plaintext passes through untouched
        try {
            const raw = fs.readFileSync(fullPath, 'utf8');
            if (this._encrypt && !this._encryptKey) {
                throw new errors.VantError('VANT_STORAGE_ENCRYPT=required but VANT_STORAGE_KEY is not set: refusing to read at-rest files without a key', { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false });
            }
            // (known-gaps encryption-at-rest) Under encryption-on posture a
            // plaintext file in a brain tree, rotated audit archive, prune
            // receipt or the models/state.json pointer refuses typed instead of
            // being served in the clear. All have a migration path
            // (brain.migrateAtRest()); stores outside those surfaces keep the
            // documented mixed-store compatibility rule.
            if (this._encrypt && !raw.startsWith(FileStorage.ENCRYPT_PREFIX)
                && _.isAtRestFailClosedPath(fullPath) && _.BRAIN_SEALABLE_RE.test(fullPath)) {
                throw _.brainPlaintextMigrationError(fullPath);
            }
            const content = this._decodeInbound(raw);
            _recordStoreOp(this.basePath, 'read', true, content ? content.length : 0, _t0);
            return content;
        } catch (e) {
            _recordStoreOp(this.basePath, 'read', false, undefined, _t0);
            throw e;
        }
    }

    readRaw(filePath) {
        // 0.8.6: explicit bypass. Caller asserts they have
        // already validated inputs. NO capability or VAF checks inline.
        return this._readUnsafe(filePath);
    }

    _readUnsafe(filePath) {
        const _t0 = process.hrtime.bigint();
        const fullPath = path.isAbsolute(filePath) ? filePath : path.join(this.basePath, filePath);
        if (!fs.existsSync(fullPath)) {
            _recordStoreOp(this.basePath, 'read', true, 0, _t0, true);
            return null;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        _recordStoreOp(this.basePath, 'read', true, content ? content.length : 0, _t0, true);
        return content;
    }

    write(filePath, content, opts = {}) {
        // 0.8.6: SECURE BY DEFAULT. Capability check inline.
        _checkWriteSafe();

        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                _recordStoreOp(this.basePath, 'write', false);
                throw new errors.VantError('Security: Path blocked', { code: 'VAF_PATH_BLOCKED', retryable: false });
            }
        }
        // Security: Block absolute paths - can write anywhere!
        const fullPath = path.join(this.basePath, filePath);
        // (pass 22) Containment PRE-CHECK on write: the read path had this
        // (via _checkSymlink) but write didn't — a cwd-anchored relative path
        // like '../../tmp/x' collapsed via path.join and silently wrote
        // OUTSIDE the store (escrow store escape, pass 22). Fail before the
        // WAL intent, before any dir creation, before any bytes land.
        this._checkContainment(fullPath);
        // (vant#587) The write half of the same isolation rule, before the WAL
        // intent and before any bytes land.
        this._assertAgentScope(fullPath, 'write');
        // (vant#656, the file half) A newer layout is read-only HERE too, before
        // the WAL intent and before any bytes land.
        this._assertLayoutWritable(fullPath, 'write');

        // NEW (v0.8.6): Auto-serialize if format specified
        let finalContent = content;
        if (opts.format && typeof content === 'object') {
            const format = _getFormat();
            if (format?.serialize) {
                finalContent = format.serialize(content, opts.format, opts);
            } else {
                // Fallback to JSON
                finalContent = JSON.stringify(content, null, 2);
            }
        }

        // T1249-VANT-BY8Y4: refuse to replace an unreadable/unwritable target
        // (a rename would otherwise discard the old bytes) and fail before the
        // WAL intent. The message names the chmod fix.
        try {
            primitives.assertExistingFileWritable(fullPath);
        } catch (e) {
            _recordStoreOp(this.basePath, 'write', false, undefined, null);
            throw e;
        }

        // (prd-storage: WAL) intent before the mutation lands; DONE ack
        // after, ABORT tombstone if the write fails
        const _walSeq = this._wal.intent('write', filePath, finalContent);
        const _t0 = process.hrtime.bigint();
        try {
            atomicWrite(fullPath, this._encodeOutbound(finalContent, opts), opts.mode !== undefined ? { mode: opts.mode } : {});
        } catch (e) {
            if (_walSeq) this._wal.abort(_walSeq, filePath);
            _recordStoreOp(this.basePath, 'write', false, undefined, _t0);
            throw primitives.annotateFsError(e, filePath);
        }
        if (_walSeq) this._wal.done(_walSeq, filePath);
        _recordStoreOp(this.basePath, 'write', true, typeof finalContent === 'string' ? finalContent.length : undefined, _t0);
        this._replicate('write', filePath, finalContent);

        // Verify what was actually written - not a symlink to escape
        try {
            const stats = fs.lstatSync(fullPath);
            if (stats.isSymbolicLink()) {
                // Dangerous! Remove it
                fs.unlinkSync(fullPath);
                _recordStoreOp(this.basePath, 'write', false);
                throw new errors.VantError('Security: Detected symlink attack', { code: errors.CODES.SECURITY_SYMLINK_ATTACK, retryable: false });
            }
        } catch(e) {
            if (e.code === 'ENOENT') {
                // (round 70) The post-write verification could not SEE the
                // file, and the old code called that "file wasn't written -
                // that's fine" and answered true. A write whose target is
                // absent right after the write is not a landed write: refuse
                // by name instead of reporting success for bytes nobody can
                // read back.
                _recordStoreOp(this.basePath, 'write', false);
                throw new errors.VantError(
                    'Storage write did not land: ' + filePath + ' is absent after the write',
                    { code: errors.CODES.STORAGE_ERROR, retryable: true }
                );
            }
            throw e;
        }

        return true;
    }

    /**
     * (vant#587) Agent isolation at the storage seam. Cheap fast path: a path
     * outside `models/private` is never isolated, and the operator seat is
     * always allowed, so ordinary stores pay one string scan. The policy and
     * the share registry live in lib/agent-isolation.js.
     */
    _assertAgentScope(fullPath, op) {
        const p = String(fullPath).replace(/\\/g, '/');
        if (!p.includes('/models/private/')) return true;
        require('../agent-isolation').checkPath(fullPath, { op });
        return true;
    }

    /**
     * Throw the typed downgrade refusal when the tree this path belongs to was
     * written by a newer binary. `where` names the operation for `details`.
     * The verdict is memoised module-wide, so this is one stat per mutation.
     */
    _assertLayoutWritable(fullPath, where) {
        const newer = _brainLayoutRefusal(fullPath);
        if (!newer) return;
        throw new errors.VantError(
            'brain layout ' + newer.marker + ' is v' + newer.onDisk + ', but this binary supports up to v'
            + newer.supported + ': refusing to ' + where + ' on a tree this binary does not understand'
            + ' (reads still work; use the binary that wrote the tree)',
            {
                code: errors.CODES.E_LAYOUT_DOWNGRADE,
                retryable: false,
                details: {
                    marker: newer.marker,
                    onDisk: newer.onDisk,
                    supported: newer.supported,
                    remedy: 'upgrade the binary',
                    where
                }
            }
        );
    }

    readJson(filePath) {
        // (round-11 audit) This was the ONE read entry that ran neither the
        // capability gate nor the containment/symlink walk the rest of the
        // class enforces: `read()` refused SECURITY_SYMLINK_ATTACK while
        // readJson() of the same path answered a JSON file from OUTSIDE the
        // store through a symlinked directory (probe: models/link -> /tmp/x,
        // readJson('link/secret.json')). The read/write pair now rides the
        // exact chain its siblings do. Pinned in
        // tests/audit-round11-storage.test.js.
        _checkReadSafe();
        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                throw new errors.VantError('Security: Path blocked', { code: 'VAF_PATH_BLOCKED', retryable: false });
            }
        }
        const fullPath = path.join(this.basePath, filePath);
        // Containment + intermediate-symlink refusal (identical to read()).
        this._checkSymlink(fullPath);
        // (round 17) readJson went AROUND the codec: it read the raw file, so
        // a ciphertext written by write() was unparseable here (answered null,
        // indistinguishable from absent) — silent data loss for any caller
        // that writes with write() and reads with readJson(). Ride read().
        // (round 70) A parse failure answered null, the SAME answer as an
        // absent file (`lib/storage/island.js` documents this triple-null as
        // the class the campaign keeps finding). Corruption now refuses typed;
        // absence still answers null.
        const raw = this.read(filePath);
        if (raw === null) return null;
        try {
            return JSON.parse(raw);
        } catch (e) {
            throw new errors.VantError(
                'Storage JSON is not parseable at ' + filePath + ': ' + (e.message || e),
                { code: errors.CODES.STORAGE_FORMAT_INVALID, retryable: false }
            );
        }
    }

    writeJson(filePath, data) {
        // (round-11 audit) Same asymmetry as readJson: an explicit
        // canWrite:false deny did not reach this entry, and a symlinked dir
        // inside the store let writeJson land a JSON file outside the store
        // root (`link/pwn.json` in the probe).
        _checkWriteSafe();
        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                throw new errors.VantError('Security: Path blocked', { code: 'VAF_PATH_BLOCKED', retryable: false });
            }
        }
        const fullPath = path.join(this.basePath, filePath);
        // Containment + intermediate-symlink refusal (identical to write()).
        this._checkSymlink(fullPath);
        // (round 17) writeJson wrote the raw file, so on an encrypted store it
        // landed PLAINTEXT beside ciphertext siblings (and lost the WAL intent,
        // the mirror fan-out and the compression). Ride write().
        this.write(filePath, JSON.stringify(data, null, 2));
        return true;
    }

    has(filePath) {
        // (round-13) Every sibling entry (`read`, `write`, `delete`,
        // `readJson`, `writeJson`) starts with its capability gate; `has`
        // started with vaf only, so under an explicit `canRead:false` the
        // store still answered which files exist — an existence oracle, and
        // the one place the round-11 contract comment was wrong.
        _checkReadSafe();
        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                return false;
            }
        }
        const fullPath = path.join(this.basePath, filePath);
        // (round-2 audit) has() skipped containment entirely: a symlinked dir
        // inside the store answered `true` for a path outside it (an existence
        // oracle), and the final-component lstat never ran. Fail closed like
        // read(): a refused path simply reads as absent.
        let st;
        try { st = this._checkSymlink(fullPath); } catch (e) { return false; }
        // Stats -> present, undefined -> ENOENT; only an ignored lstat error
        // falls back to the existence probe.
        const exists = st === null ? fs.existsSync(fullPath) : st !== undefined;
        // Not-found is a normal `has()` outcome, not an error — record ok
        // with the existence flag in the bytes slot (1=found, 0=absent).
        _recordStoreOp(this.basePath, 'has', true, exists ? 1 : 0);
        return exists;
    }

    delete(filePath) {
        // 0.8.6: SECURE BY DEFAULT.
        _checkReadSafe();
        _checkWriteSafe();

        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(filePath);
            if (check.blocked) {
                return false;
            }
        }
        const fullPath = path.join(this.basePath, filePath);
        // (pass 22) Same containment guard as write — delete() could unlink
        // anything the join collapses to, including outside the store.
        this._checkContainment(fullPath);
        // (vant#587) Removing another agent's private state is the destructive
        // half of the same read/write rule.
        this._assertAgentScope(fullPath, 'delete');
        // (vant#656, the file half) A removal loses the newer tree's data just
        // as a write does, so it asks the same guard.
        this._assertLayoutWritable(fullPath, 'delete');
        if (fs.existsSync(fullPath)) {
            const _walSeq = this._wal.intent('delete', filePath);
            try {
                fs.unlinkSync(fullPath);
            } catch (e) {
                // (round 17) A failed unlink (EISDIR, EACCES, EBUSY) left a
                // delete intent that could never resolve: every open replayed
                // and re-dropped it, and pending intents block compaction, so
                // the journal grew without bound.
                if (_walSeq) this._wal.abort(_walSeq, filePath);
                throw e;
            }
            if (_walSeq) this._wal.done(_walSeq, filePath);
            this._replicate('delete', filePath);
            _recordStoreOp(this.basePath, 'delete', true);

            // EVENT: storage:deleted
            _emit('storage:deleted', { path: fullPath, timestamp: Date.now() });

            return true;
        }
        _recordStoreOp(this.basePath, 'delete', true, 0);
        return false;
    }

    list(pattern, opts = {}) {
        // 0.8.6: SECURE BY DEFAULT.
        _checkReadSafe();

        // SECURITY: Use vaf for path validation
        const vaf = _getVaf();
        if (vaf?.checkPathTraversal) {
            const check = vaf.checkPathTraversal(pattern);
            if (check.blocked) {
                return [];
            }
        }
        // Simple glob - just prefix matching
        const dir = path.dirname(pattern);
        const base = path.basename(pattern).replace('*', '');
        const fullDir = path.join(this.basePath, dir);

        // (round-2 audit) list() never checked containment: a symlinked dir
        // inside the store enumerated files OUTSIDE it. Refuse fail-closed
        // (empty list), matching read()/delete().
        try { this._checkSymlink(fullDir); } catch (e) { return []; }

        if (!fs.existsSync(fullDir)) return [];

        const out = fs.readdirSync(fullDir)
            .filter(f => f.includes(base))
            .map(f => path.join(fullDir, f));
        // (round 19) Documented contract split: FileStorage answers ABSOLUTE
        // paths (callers depend on it) while RemoteStorage answers
        // store-relative keys. {absolute:false} opts into the relative shape
        // instead of each caller guessing with path.relative().
        const result = opts && opts.absolute === false
            ? out.map(p => path.relative(this.basePath, p).split(path.sep).join('/'))
            : out;
        _recordStoreOp(this.basePath, 'list', true, result.length);
        return result;
    }

    // ==================== (prd-storage) MIRROR REPLICATION ====================
    // Per-op best-effort fan-out (write/delete) plus explicit full resync and
    // verify. Internal dirs (.wal, .snapshots) are never replicated.
    _replicate(op, filePath, content) {
        try {
            if (this._isMirror || !this._mirrors.length) return;
            const rel = String(filePath || '');
            if (this._isInternalRel(rel)) return;
            for (const m of this._mirrors) {
                try {
                    if (op === 'write') m.write(rel, content);
                    else if (op === 'delete') m.delete(rel);
                    if (op === 'write') this._mirrorStats.writes++; else this._mirrorStats.deletes++;
                    metrics.inc('vant_storage_mirror_ops_total', { op, outcome: 'ok' });
                } catch (e) {
                    this._mirrorStats.errors++;
                    metrics.inc('vant_storage_mirror_ops_total', { op, outcome: 'error' });
                }
            }
        } catch (e) { /* never throw into primary callers */ }
    }

    getReplicationStatus() {
        return {
            enabled: this._mirrors.length > 0,
            isMirror: this._isMirror,
            mirrors: this._mirrors.map(m => m.basePath),
            stats: { ...this._mirrorStats }
        };
    }

    /** Full resync: primary tree → mirrors (or the one named mirror path). */
    replicateAll(onlyPath) {
        const targets = onlyPath
            ? this._mirrors.filter(m => m.basePath === path.resolve(String(onlyPath)))
            : this._mirrors;
        const files = this._walkRel().filter(f => !this._isInternalRel(f));
        const mirrors = [];
        for (const m of targets) {
            const r = { basePath: m.basePath, written: 0, deleted: 0, errors: 0 };
            for (const rel of files) {
                try { m.write(rel, this.read(rel)); r.written++; }
                catch (e) { r.errors++; }
            }
            for (const rel of m._walkRel().filter(f => !this._isInternalRel(f))) {
                if (!files.includes(rel)) {
                    try { m.delete(rel); r.deleted++; }
                    catch (e) { r.errors++; }
                }
            }
            mirrors.push(r);
        }
        return { files: files.length, mirrors };
    }

    /** Compare primary vs one mirror: counts + file lists (CLI verify). */
    verifyMirror(mirrorPath) {
        const resolved = path.resolve(String(mirrorPath));
        const m = this._mirrors.find(x => x.basePath === resolved)
            || new FileStorage({
                basePath: resolved,
                wal: false,
                _isMirror: true,
                // read through the SAME codec, or an encrypted mirror reads
                // as ciphertext and every file is reported as differing
                encrypt: this._encrypt,
                encryptKey: this._encryptKey,
                compressAbove: this._compressAbove
            });
        const out = { basePath: m.basePath, match: 0, missing: [], differing: [], extra: [] };
        const files = this._walkRel().filter(f => !this._isInternalRel(f));
        for (const rel of files) {
            const b = m.read(rel);
            if (b === null) { out.missing.push(rel); continue; }
            if (this.read(rel) !== b) { out.differing.push(rel); continue; }
            out.match++;
        }
        for (const rel of m._walkRel().filter(f => !this._isInternalRel(f))) {
            if (!files.includes(rel)) out.extra.push(rel);
        }
        return out;
    }

    // ==================== (prd-storage) POINT-IN-TIME SNAPSHOTS ====================
    // Snapshots capture the store tree at a moment and can restore it later.
    // Layout: <basePath>/.snapshots/<id>/data/<relpath> + <id>/manifest.json
    //   - id = <ISO timestamp>-<label> (label charset-validated)
    //   - .snapshots/ is EXCLUDED from snapshotting and from restore deletion
    //   - every file copy goes through this.read()/this.write()/this.delete()
    //     (capability + vaf + containment chain), so a hand-edited manifest
    //     with traversal paths is refused by the same gates as normal writes
    //   - count capped at VANT_STORAGE_MAX_SNAPSHOTS (default 20); the oldest
    //     snapshot is pruned on overflow
    _snapshotRoot() { return path.join('.snapshots'); }

    /** Internal (journal / snapshot) relative path — never restorable data. */
    _isInternalRel(rel) {
        // Internal at ANY depth: a nested .wal/.snapshots belongs to a
        // sub-store, not to the payload this snapshot/restore is about.
        const parts = String(rel || '').replace(/\\/g, '/').split('/');
        return parts.includes('.wal') || parts.some(p => p.startsWith('.snapshots'));
    }

    _validSnapshotLabel(label) {
        const str = String(label || '');
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(str)) {
            throw new errors.VantError('Invalid snapshot label (use [a-zA-Z0-9._-], max 64): ' + str.slice(0, 40), { code: 'STORAGE_SNAPSHOT_LABEL_INVALID', retryable: false });
        }
        return str;
    }

    // Recursive relative-path walk of the store tree (enumeration stays on fs
    // per prd-storage standard #7 — pattern-glob limitation). Never follows
    // symlinks; always excludes the snapshots dir itself.
    _walkRel(dirRel = '') {
        // (round 14) The WAL is the store's JOURNAL, not store data. Capturing
        // .wal/wal.log put the journal inside every snapshot, and restoring
        // wrote those records back THROUGH this.write() — appending the old
        // journal to the live one, so a "point-in-time restore" rewound the
        // tree while duplicating the history that describes it.
        const out = [];
        const walk = (rel) => {
            const full = path.join(this.basePath, rel);
            let entries;
            try {
                entries = fs.readdirSync(full, { withFileTypes: true });
            } catch (e) {
                // (round 70) A directory that could not be enumerated was
                // silently skipped, so snapshot() captured fewer files and
                // still answered {files:n} - and restoreSnapshot() treated the
                // unreadable subtree as EXTRA and deleted it. A vanished dir
                // (ENOENT) is a walk race and stays quiet; any other failure
                // (EACCES, EISDIR, ENOTDIR) refuses the walk by name.
                if (e && e.code === 'ENOENT') return;
                throw new errors.VantError(
                    'Storage walk could not enumerate ' + (rel || '.') + ': ' + ((e && (e.code || e.message)) || e),
                    { code: errors.CODES.STORAGE_READ_DENIED, retryable: false }
                );
            }
            for (const ent of entries) {
                const childRel = rel ? path.join(rel, ent.name) : ent.name;
                // (round 17) The exclusion was ROOT-ONLY: a nested .wal (a
                // sub-store inside the tree) was captured into the snapshot and
                // written back on restore THROUGH this.write(), replaying
                // journal records into the live log — duplicated history and a
                // rewound tree. Internal dirs are excluded at ANY depth.
                if (ent.name === '.wal' || ent.name.startsWith('.snapshots')) continue;
                if (ent.isSymbolicLink()) continue; // never follow
                if (ent.isDirectory()) walk(childRel);
                else if (ent.isFile()) out.push(childRel);
            }
        };
        walk(dirRel);
        return out.sort();
    }

    snapshot(label = 'manual') {
        this._validSnapshotLabel(label);
        _checkWriteSafe();
        const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + label;
        const files = this._walkRel();
        let bytes = 0;
        const manifest = { id, label, createdAt: new Date().toISOString(), files: [] };
        for (const rel of files) {
            const content = this.read(rel); // full security chain, decoded
            if (content === null) continue; // vanished mid-walk
            bytes += Buffer.byteLength(String(content), 'utf8');
            this.write(path.join(this._snapshotRoot(), id, 'data', rel), content);
            manifest.files.push({ path: rel, size: Buffer.byteLength(String(content), 'utf8') });
        }
        this.write(path.join(this._snapshotRoot(), id, 'manifest.json'), JSON.stringify(manifest, null, 2));

        // Cap: prune oldest beyond the limit
        const all = this.listSnapshots();
        let pruned = 0;
        while (all.length > this._maxSnapshots) {
            // (round 16) Never prune the snapshot we just took: at the cap with
            // a same-millisecond peer in the list, `shift()` could select the
            // new one and return an id that no longer exists.
            const idx = all.findIndex(s => s.id !== id);
            if (idx < 0) break;
            const oldest = all.splice(idx, 1)[0];
            this.deleteSnapshot(oldest.id);
            pruned++;
        }
        return { id, label, files: manifest.files.length, bytes, pruned };
    }

    _readSnapshotManifest(id) {
        // id is charset-validated before path use (traversal guard)
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(String(id || ''))) {
            throw new errors.VantError('Invalid snapshot id', { code: 'STORAGE_SNAPSHOT_LABEL_INVALID', retryable: false });
        }
        const raw = this.read(path.join(this._snapshotRoot(), id, 'manifest.json'));
        if (raw === null) {
            throw new errors.VantError('Snapshot not found: ' + id, { code: 'STORAGE_SNAPSHOT_NOT_FOUND', retryable: false });
        }
        try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.files)) {
                throw new errors.VantError('manifest.files missing', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            // The manifest id must match the addressed directory (and the
            // label/createdAt must be the values snapshot() writes). A
            // hand-edited id like '../../x' otherwise entered listSnapshots()
            // and made pruning call deleteSnapshot() with a forged id.
            if (typeof parsed.id !== 'string' || parsed.id !== String(id)) {
                throw new errors.VantError('manifest.id does not match snapshot directory', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            if (typeof parsed.label !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(parsed.label)) {
                throw new errors.VantError('manifest.label is invalid', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            if (typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt))) {
                throw new errors.VantError('manifest.createdAt is invalid', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            // Validate every row before restore/delete touch a path. A
            // malformed row (files: [{}]) used to reach path helpers and
            // throw a raw ERR_INVALID_ARG_TYPE instead of a typed refusal.
            const seenPaths = new Set();
            for (const f of parsed.files) {
                if (!f || typeof f !== 'object' || Array.isArray(f)) {
                    throw new errors.VantError('manifest.files entry is not an object', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
                }
                // A manifest path must stay a relative path inside the snapshot
                // data dir. restore/delete join it under that dir; '..', an
                // absolute path, or a NUL byte must refuse before any join
                // (deleteSnapshot had no path gate of its own).
                if (typeof f.path !== 'string' || f.path.length === 0
                    || f.path.includes('\0') || path.isAbsolute(f.path)
                    || f.path.split(/[\\/]+/).some((seg) => seg === '..')) {
                    throw new errors.VantError('manifest.files entry has an invalid or escaping path', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
                }
                // Duplicate rows (including './a.md' vs 'a.md') made
                // deleteSnapshot count the same file twice, report ok:false
                // after removing it, and restore the same path twice.
                const norm = f.path.replace(/\\/g, '/').split('/')
                    .filter((seg) => seg !== '' && seg !== '.').join('/');
                if (!norm || seenPaths.has(norm)) {
                    throw new errors.VantError('manifest.files has an empty or duplicate path', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
                }
                seenPaths.add(norm);
                if (f.size !== undefined && (typeof f.size !== 'number' || !Number.isFinite(f.size) || f.size < 0)) {
                    throw new errors.VantError('manifest.files entry has an invalid size', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
                }
            }
            return parsed;
        } catch (e) {
            throw new errors.VantError('Snapshot manifest corrupt: ' + e.message, { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
        }
    }

    listSnapshots() {
        const root = path.join(this.basePath, this._snapshotRoot());
        let ids;
        try { ids = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return []; }
        const out = [];
        for (const ent of ids) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            try {
                const m = this._readSnapshotManifest(ent.name);
                out.push({ id: m.id, label: m.label, createdAt: m.createdAt, files: m.files.length });
            } catch (e) { /* unreadable entry: skip */ }
        }
        // (round 16) createdAt has millisecond resolution, so two snapshots in
        // the same millisecond tied and directory order decided — "oldest" was
        // not a fact. Tie-break on the id (content-addressed) for a stable
        // order.
        out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
        return out;
    }

    restoreSnapshot(id) {
        const manifest = this._readSnapshotManifest(id);
        _checkWriteSafe();

        // Fail fast on hostile manifest paths: validate every rel path BEFORE
        // touching the tree. (path.join would silently normalize '../../x'
        // into the snapshots dir — containment holds, but a hand-edited
        // manifest must be REFUSED, not quietly skipped.)
        const vaf = _getVaf();
        for (const f of manifest.files) {
            if (this._isInternalRel(f.path)) {
                throw new errors.VantError('Security: snapshot manifest names an INTERNAL store path (' + String(f.path).slice(0, 60) + ') — refusing to replay the journal or the snapshot tree', { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            if (vaf?.checkPathTraversal) {
                const check = vaf.checkPathTraversal(f.path);
                if (check.blocked) {
                    throw new errors.VantError('Security: Snapshot manifest contains blocked path: ' + f.path, { code: 'VAF_PATH_BLOCKED', retryable: false });
                }
            }
        }

        // Snapshot target set (rel paths); write through the full chain.
        const target = new Set();
        for (const f of manifest.files) target.add(f.path);

        // Current tree minus snapshots dir = candidates for removal
        const current = this._walkRel();
        let restored = 0, removed = 0, refused = 0;
        for (const rel of manifest.files) {
            const content = this.read(path.join(this._snapshotRoot(), id, 'data', rel.path));
            if (content === null) {
                // (round 15) This skipped a file whose data copy was gone and still
                // answered {restored, removed} — a PARTIAL restore indistinguishable
                // from a complete one, leaving post-snapshot content in place. The
                // manifest is a promise about a tree; if the bytes are gone, refuse.
                throw new errors.VantError('Snapshot ' + id + ' is incomplete: no data copy for ' + rel.path, { code: 'STORAGE_SNAPSHOT_CORRUPT', retryable: false });
            }
            this.write(rel.path, content); // chain: vaf blocks traversal from a hand-edited manifest
            restored++;
        }
        for (const rel of current) {
            if (!target.has(rel)) {
                if (this.delete(rel)) removed++;
                else refused++;
            }
        }
        _emit('storage:snapshot_restored', { id, restored, removed, refused, timestamp: Date.now() });
        return { id, restored, removed, refused };
    }

    deleteSnapshot(id) {
        const manifest = this._readSnapshotManifest(id); // validates id charset
        _checkWriteSafe();
        let removed = 0;
        for (const f of manifest.files) {
            if (this.delete(path.join(this._snapshotRoot(), id, 'data', f.path))) removed++;
        }
        this.delete(path.join(this._snapshotRoot(), id, 'manifest.json'));
        // Remove the leftover dir skeleton (nested empty dirs survive plain
        // rmdir). Contained + charset-validated id ⇒ recursive rm is safe.
        const idDir = path.resolve(this.basePath, this._snapshotRoot(), id);
        const rootResolved = path.resolve(this.basePath, this._snapshotRoot());
        if (idDir.startsWith(rootResolved + path.sep)) {
            fs.rmSync(idDir, { recursive: true, force: true });
        }
        // (round 15) `return removed >= 0` was a tautology: a refused per-file
        // delete was counted and then reported as success, and bin/storage
        // printed '✓ Snapshot deleted' over a tree it had not fully removed.
        const total = manifest.files.length;
        const ok = removed === total;
        if (!ok) _emit('storage:snapshot_delete_refused', { id, removed, total, timestamp: Date.now() });
        return { ok, id, removed, total };
    }

    // ==================== 0.8.6 RAW (UNSAFE) BYPASS ====================
    // Explicit, named unsafe variants for the rare case when a caller has
    // already validated inputs and needs to skip the inline capability
    // check. Use sparingly; the safe-by-default read/write/delete/list
    // is preferred.

    writeRaw(filePath, content, opts = {}) {
        const fullPath = path.isAbsolute(filePath) ? filePath : path.join(this.basePath, filePath);
        let finalContent = content;
        if (opts.format && typeof content === 'object') {
            const format = _getFormat();
            if (format?.serialize) {
                finalContent = format.serialize(content, opts.format, opts);
            } else {
                finalContent = JSON.stringify(content, null, 2);
            }
        }
        atomicWrite(fullPath, finalContent);
        return true;
    }

    deleteRaw(filePath) {
        const fullPath = path.isAbsolute(filePath) ? filePath : path.join(this.basePath, filePath);
        if (fs.existsSync(fullPath)) {
            fs.unlinkSync(fullPath);
            _recordStoreOp(this.basePath, 'delete', true, undefined, null, true);
            _emit('storage:deleted', { path: fullPath, timestamp: Date.now() });
            return true;
        }
        _recordStoreOp(this.basePath, 'delete', true, 0, null, true);
        return false;
    }

    listRaw(pattern) {
        const dir = path.dirname(pattern);
        const base = path.basename(pattern).replace('*', '');
        const fullDir = path.isAbsolute(pattern) ? dir : path.join(this.basePath, dir);
        if (!fs.existsSync(fullDir)) { _recordStoreOp(this.basePath, 'list', true, 0, null, true); return []; }
        const out = fs.readdirSync(fullDir)
            .filter(f => f.includes(base))
            .map(f => path.join(fullDir, f));
        _recordStoreOp(this.basePath, 'list', true, out.length, null, true);
        return out;
    }

    // ==================== 0.8.6 PIPELINE-BACKED VARIANTS ====================
    // Async versions of the methods above that route every call through the
    // unified security pipeline (sandbox -> vaf -> qos -> escrow). New code
    // should prefer these over the sync variants.
    //
    // Per prd-sudo.md, writes here escalate via sudo first (service:
    // 'storage' auto-approves 'write' with a TTL). When sudo/boot is not
    // active the escalation resolves against the 'default' task, which is
    // created on demand below.
    async _escalateStorage(scope) {
        try {
            // (install-graph) was './sudo' — that resolves to
            // lib/storage/sudo.js, which does not exist, so storage escalation
            // never ran and the catch kept it silent.
            const sudo = require('../sudo');
            if (!sudo) return;
            if (!sudo.getTask('default')) sudo.createTask('default', ['read']);
            await sudo.escalate(null, scope, { service: 'storage', reason: 'storage ' + scope + ' via *Secured' });
        } catch (e) { /* locked or unavailable - pipeline will enforce */ }
    }

    async readSecured(filePath) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.read(filePath);
        return pipeline.run(
            { name: 'storage.read', operation: 'read', input: filePath, filePath },
            async () => this.read(filePath),
            { mode: pipeline.PUBLIC }
        );
    }

    async writeSecured(filePath, content, opts = {}) {
        await this._escalateStorage('write');
        const pipeline = _getPipeline();
        if (!pipeline) return this.write(filePath, content, opts);
        return pipeline.run(
            { name: 'storage.write', operation: 'write', input: filePath, filePath },
            async () => this.write(filePath, content, opts),
            { mode: pipeline.PRIVATE }
        );
    }

    async deleteSecured(filePath) {
        await this._escalateStorage('write');
        const pipeline = _getPipeline();
        if (!pipeline) return this.delete(filePath);
        return pipeline.run(
            { name: 'storage.delete', operation: 'delete', input: filePath, filePath },
            async () => this.delete(filePath),
            { mode: pipeline.PRIVATE }
        );
    }

    async listSecured(pattern) {
        const pipeline = _getPipeline();
        if (!pipeline) return this.list(pattern);
        return pipeline.run(
            { name: 'storage.list', operation: 'read', input: pattern, pattern },
            async () => this.list(pattern),
            { mode: pipeline.PUBLIC }
        );
    }
}


module.exports = { FileStorage: FileStorage };
