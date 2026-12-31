/**
 * Vant Brain Layout Migrations (0.8.6)
 *
 * The axolotl refactor changed brain layout several times without a formal
 * upgrade path: multibrain directories, brain-scoped orgchart stores,
 * tmp-space anchoring, dropfile relocation. Brains created under older
 * layouts silently lose data or scatter artifacts (the reincarnation drill
 * found pre-session axolotl stubs; TASKS.md documents .agent_tmp and
 * ./storage stragglers).
 *
 * This registry versions the LAYOUT (distinct from package version):
 *
 *   v1  legacy      — flat models/private brain, .agent_tmp stores,
 *                     ./storage tmp-space, dropfiles inside the brain dir
 *   v2  axolotl     — current: multibrain dirs (models/private/<brain>),
 *                     brain-scoped orgchart/, models/tmp-space/<space>,
 *                     models/private/sudo/escalations.jsonl
 *
 * A marker file records the detected layout version per store root:
 *   models/private/.layout-version   → { version: 2, migratedAt, applied: [...] }
 *
 * Design rules (prd-storage.md migration-tool checklist):
 *   - Detection is content-based (filesystem evidence), never trust the
 *     marker alone; marker is written AFTER successful migration.
 *   - Every step is idempotent: apply() on an already-migrated layout
 *     must be a no-op.
 *   - dryRun:true reports what WOULD move without touching disk.
 *   - (vant#655) NOTHING WRITES WITHOUT `apply: true`. A pending migration is
 *     a PLAN until the caller names the intent; `migrate()` without `apply`
 *     touches no file, and bin/migrate.js requires `--apply` on the operator
 *     surface (bare `vant migrate` previews).
 *   - (vant#655) AN APPLY TAKES A VERIFIED SNAPSHOT FIRST. Every captured file
 *     is copied under models/.snapshots/migrations/<id>/tree/, hashed, re-read and
 *     hash-checked again, and the manifest is written LAST - so a snapshot
 *     that exists is a snapshot that verified. A snapshot that cannot be taken
 *     (or exceeds its byte ceiling) refuses the migration BEFORE the first
 *     write, and nothing moves.
 *   - (vant#655) ROLLBACK RESTORES BYTE-IDENTICALLY. It verifies the snapshot's
 *     own copies before touching the live tree, rewrites every captured file,
 *     removes files the migration created under the captured roots, hashes the
 *     result against the manifest and records the reversal in ROLLBACK.json
 *     (the snapshot itself is kept as evidence).
 *   - The audit ledger family (`.audit.json`, `.audit-head.json` and their
 *     corrupt copies) is EVIDENCE, not layout: it is neither snapshotted nor
 *     rolled back, so a rollback cannot destroy rows written after the
 *     snapshot. The layout roots are what a rollback restores.
 *   - All file operations route through FileStorage (security chain), except a
 *     snapshot copy and its restore: those must move BYTES unchanged, so they
 *     use plain fs on paths taken from the manifest we wrote (validated with
 *     the same containment rule: a captured root, no `..`, no absolute).
 *   - The layout is a ONE-WAY WINDOW (vant#656): this binary migrates
 *     forwards only. A marker that names a NEWER layout than this binary
 *     supports is refused by name and touched by nothing - an older binary
 *     that migrated (or re-marked) a newer tree would strand or drop the
 *     fields it does not know about.
 *
 * Usage:
 *   const migrations = require('./lib/migrations');
 *   migrations.status()                    // current version, pending steps
 *   await migrations.migrate({ dryRun: true })
 *   await migrations.migrate()             // apply pending steps in order
 */

const fs = require('fs');
const path = require('path');

// (pass 169) Backbone wiring: migration outcomes emit on the shared bus.
let _event = null;
function _emit(event, data) {
    if (!_event) { try { _event = require('./event'); } catch (e) { return; } }
    if (_event && _event.emit) { _event.emit(event, data); }
}

let _rootOverride = null;

/** Pin the project tree for one CLI run (bin/migrate.js sets the caller cwd). */
function setProjectRoot(root) {
    _rootOverride = root ? path.resolve(root) : null;
}

/** The project tree whose layout this module describes. Brain content paths are
 * cwd-anchored by design (`lib/brain.js` and `lib/audit.js` both resolve
 * `path.resolve(process.cwd(), 'models')`), so the layout marker that describes
 * that tree is cwd-anchored too: a `models/` directory beside the package
 * checkout says nothing about the project the operator is standing in.
 *
 * (fit-check #2) This default used to be MODULE_ROOT, and only bin/migrate.js
 * pinned the cwd - so `vant migrate --status` read the project (right) while
 * `vant onboard status`, `vant doctor` and the health migration row read the
 * package checkout (wrong). From an npm install that checkout has no
 * `.layout-version.json`, and the content detector then read the shipped
 * `models/public` template as a pre-multibrain brain: a fresh, correctly
 * migrated install was labelled LEGACY and told its brain was "invisible to
 * the loader". One root, one answer.
 *
 * Fixtures that load a copied tree pin theirs with setProjectRoot(). */
function _projectRoot() {
    if (_rootOverride) return path.resolve(_rootOverride);
    return path.resolve(process.cwd());
}
const MARKER_REL = path.join('models', 'private', '.layout-version.json');
const LAYOUT_VERSION = 3; // current target: v3 = v2 + pre-multibrain (main-style) import

// ---------- (vant#655) pre-migration snapshots ----------

/** Where snapshots live: the tree's own snapshot home (lib/storage/file.js uses
 * `<basePath>/.snapshots/<id>/` and treats any `.snapshots` segment as
 * internal, so it is never replicated, never captured inside another snapshot
 * and never removed by a restore). `models/.snapshots/` is already gitignored.
 * A sibling of the captured roots, never inside one. */
const SNAPSHOT_ROOT_REL = path.join('models', '.snapshots', 'migrations');
/** The roots a migration can move data between, and the ones a rollback
 * restores. The audit ledger family is deliberately absent: it is evidence. */
const SNAPSHOT_ROOTS = [
    'models/public', 'models/private', 'models/tmp-space', 'models/state.json',
    'storage', '.agent_tmp'
];
/** Refuse a snapshot larger than this instead of filling the disk. A constant,
 * not an env knob: a migration's safety envelope is not per-install tuning. */
const SNAPSHOT_MAX_BYTES = 1024 * 1024 * 1024;

/** Ephemeral runtime state: locks, WAL journals and the audit ledger family are
 * not layout. They are neither captured nor removed by a restore. */
function _snapshotSkipped(rel) {
    const parts = rel.split(path.sep);
    if (parts.includes('.locks') || parts.includes('.wal') || parts.includes('.snapshots')) return true;
    const name = parts[parts.length - 1];
    return name === '.audit.json' || name === '.audit-head.json' || name.startsWith('.audit.json.corrupt-');
}

function _sha256(buf) {
    return require('crypto').createHash('sha256').update(buf).digest('hex');
}

/** Files under the captured roots, relative to _projectRoot(), sorted. Symlinks are
 * skipped (never follow out of the tree), and the snapshot root itself is
 * never a target. */
function _snapshotTargets() {
    const out = [];
    const walk = (rel) => {
        if (rel === SNAPSHOT_ROOT_REL || _snapshotSkipped(rel)) return;
        const abs = path.join(_projectRoot(), rel);
        let st;
        try { st = fs.lstatSync(abs); } catch (e) { return; }
        if (st.isSymbolicLink()) return;
        if (st.isFile()) { out.push(rel); return; }
        if (!st.isDirectory()) return;
        let names = [];
        try { names = fs.readdirSync(abs); } catch (e) { return; }
        for (const name of names) walk(path.join(rel, name));
    };
    for (const rel of SNAPSHOT_ROOTS) walk(rel);
    return out.sort();
}

function _snapshotDir(id) {
    return path.join(_projectRoot(), SNAPSHOT_ROOT_REL, id);
}

/** Migration snapshots live under models/.snapshots, which doctor samples for
 * plaintext at rest. Seal their JSON metadata when encryption is on; plaintext
 * installs keep plaintext snapshots and legacy plaintext manifests still read. */
function _sealSnapshotText(text) {
    const shared = require('./storage/shared');
    if (!shared.storageEncryptMode().enabled) return text;
    return shared.sealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
}

function _openSnapshotText(raw) {
    const shared = require('./storage/shared');
    if (typeof raw === 'string' && raw.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        return shared.unsealBrainContent(raw, process.env.VANT_STORAGE_KEY || null);
    }
    return raw;
}

/** A snapshot id is a millisecond stamp, so ids sort by age and a name can
 * never carry a path segment out of the snapshot root. */
function _snapshotStamp() {
    return 'mig-' + new Date().toISOString().replace(/[:.]/g, '-');
}

const SNAPSHOT_ID_RE = /^mig-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

function _typedError(code, message, details) {
    const errors = require('./error');
    return new errors.VantError(message, { code, retryable: false, details: details || {} });
}

/**
 * (vant#655) Copy the captured roots under models/migration-backups/<id>/tree/
 * and verify every copy. The manifest is written LAST, so a directory without
 * one is a failed attempt (and every reader ignores it).
 *
 * @returns {{id, dir, at, files, bytes}}
 * @throws E_MIGRATION_SNAPSHOT_FAILED | E_MIGRATION_SNAPSHOT_TOO_LARGE
 */
function takeSnapshot() {
    const id = _snapshotStamp();
    const dir = _snapshotDir(id);
    const tree = path.join(dir, 'tree');
    const targets = _snapshotTargets();
    let bytes = 0;
    for (const rel of targets) {
        try { bytes += fs.statSync(path.join(_projectRoot(), rel)).size; } catch (e) { /* sized below */ }
    }
    if (bytes > SNAPSHOT_MAX_BYTES) {
        throw _typedError('E_MIGRATION_SNAPSHOT_TOO_LARGE',
            'pre-migration snapshot refused: the captured tree is ' + bytes + ' bytes, over the ' +
            SNAPSHOT_MAX_BYTES + '-byte ceiling; nothing was migrated',
            { bytes, maxBytes: SNAPSHOT_MAX_BYTES, roots: SNAPSHOT_ROOTS.slice() });
    }
    const at = new Date().toISOString();
    const rows = [];
    try {
        // A previous crashed attempt can leave a directory with no manifest;
        // it is not a snapshot, so its name is free to reuse only by the clock.
        fs.mkdirSync(tree, { recursive: true });
        for (const rel of targets) {
            const buf = fs.readFileSync(path.join(_projectRoot(), rel));
            let mode = 0o600;
            try { mode = fs.statSync(path.join(_projectRoot(), rel)).mode & 0o777; } catch (e) { /* keep 0600 */ }
            const dest = path.join(tree, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            // (structural gate) lib never writes a final path bare: the copy
            // goes through the shared atomic write, so a short write cannot
            // leave a half snapshot that later verifies against itself.
            require('./primitives').atomicWriteFile(dest, buf, { mode });
            rows.push({ rel, bytes: buf.length, sha256: _sha256(buf), mode });
        }
        // Verify the COPIES, not the sources: a short write or a bad disk must
        // refuse here, while the live tree is still untouched.
        for (const row of rows) {
            const back = fs.readFileSync(path.join(tree, row.rel));
            if (_sha256(back) !== row.sha256) {
                throw _typedError('E_MIGRATION_SNAPSHOT_FAILED',
                    'snapshot copy does not match its source: ' + row.rel, { rel: row.rel });
            }
        }
        const manifestText = JSON.stringify({
            version: '1.0', id, at, roots: SNAPSHOT_ROOTS.slice(), files: rows, bytes
        }, null, 2) + '\n';
        require('./primitives').atomicWriteFile(path.join(dir, 'manifest.json'), _sealSnapshotText(manifestText));
    } catch (e) {
        throw _typedError('E_MIGRATION_SNAPSHOT_FAILED',
            'pre-migration snapshot failed (' + ((e && e.message) || e) +
            '); nothing was migrated - the tree is unchanged and this migration is blocked',
            { id, dir: path.relative(_projectRoot(), dir), cause: (e && e.code) || null });
    }
    return { id, dir: path.relative(_projectRoot(), dir), at, files: rows.length, bytes };
}

/**
 * A manifest must be a COMPLETE, self-consistent 1.0 manifest before any byte
 * of it is trusted. The old reader checked only `files` was an array, so a
 * torn manifest was silently ignored as a failed attempt and a malformed row
 * could throw a raw TypeError in the middle of rollback. Validate the whole
 * shape up front: id matches the directory, every row is an in-root path with
 * a full lowercase sha256, and no path is duplicated.
 */
function _manifestShapeError(id, manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return 'manifest is not a JSON object';
    }
    if (manifest.version !== '1.0') return 'manifest version is missing or unsupported';
    if (manifest.id !== id) return 'manifest id does not match its directory';
    if (!Array.isArray(manifest.files)) return 'manifest files is not an array';
    const seen = new Set();
    for (let i = 0; i < manifest.files.length; i++) {
        const row = manifest.files[i];
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            return 'manifest file row ' + i + ' is not an object';
        }
        if (typeof row.rel !== 'string' || !_snapshotRelOk(row.rel)) {
            return 'manifest file row ' + i + ' names an invalid path';
        }
        if (typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.sha256)) {
            return 'manifest file row ' + i + ' has an invalid sha256';
        }
        if (row.bytes !== undefined && (!Number.isFinite(row.bytes) || row.bytes < 0 || !Number.isInteger(row.bytes))) {
            return 'manifest file row ' + i + ' has an invalid byte count';
        }
        if (row.mode !== undefined && (!Number.isFinite(row.mode) || !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777)) {
            return 'manifest file row ' + i + ' has an invalid mode';
        }
        if (seen.has(row.rel)) return 'manifest lists ' + row.rel + ' more than once';
        seen.add(row.rel);
    }
    return null;
}

/**
 * Manifest read with an explicit verdict: `absent` is a failed snapshot
 * attempt (ignored), `corrupt` is a manifest that exists but cannot be trusted
 * (fail closed, never silently skipped), `ok` is a usable manifest.
 */
function _snapshotManifestVerdict(id) {
    let raw;
    try { raw = fs.readFileSync(path.join(_snapshotDir(id), 'manifest.json'), 'utf8'); }
    catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { state: 'absent' };
        return { state: 'corrupt', reason: 'manifest could not be read' };
    }
    try { raw = _openSnapshotText(raw); }
    catch (e) { return { state: 'corrupt', reason: 'manifest could not be opened' }; }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { return { state: 'corrupt', reason: 'invalid JSON' }; }
    const shapeError = _manifestShapeError(id, parsed);
    if (shapeError) return { state: 'corrupt', reason: shapeError };
    return { state: 'ok', manifest: parsed };
}

function _readSnapshotManifest(id) {
    const verdict = _snapshotManifestVerdict(id);
    return verdict.state === 'ok' ? verdict.manifest : null;
}

/** Snapshot directory names that match the id grammar, newest first. */
function _snapshotIdsNewestFirst() {
    let names = [];
    try { names = fs.readdirSync(path.join(_projectRoot(), SNAPSHOT_ROOT_REL)); } catch (e) { return []; }
    return names.filter((id) => SNAPSHOT_ID_RE.test(id)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

function _snapshotCorruptError(id, reason) {
    return _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
        'snapshot ' + id + ' has a malformed manifest (' + reason + '); refusing to restore',
        { id, reason });
}

/** Readable snapshots, newest first. A directory with no usable manifest is a
 * failed attempt, never a candidate. */
function listSnapshots() {
    const out = [];
    for (const id of _snapshotIdsNewestFirst()) {
        const m = _readSnapshotManifest(id);
        if (!m) continue;
        out.push({ id, at: m.at || null, files: m.files.length, bytes: Number.isFinite(m.bytes) ? m.bytes : null });
    }
    return out;
}

/** Drop directories the rollback's removals left empty (never a captured root
 * itself): a restore is the snapshot's tree, not its tree plus hollow husks. */
function _pruneEmptyDirs() {
    const dirs = [];
    const walk = (rel) => {
        const abs = path.join(_projectRoot(), rel);
        let st;
        try { st = fs.lstatSync(abs); } catch (e) { return; }
        if (!st.isDirectory()) return;
        dirs.push(rel);
        let names = [];
        try { names = fs.readdirSync(abs); } catch (e) { return; }
        for (const name of names) walk(path.join(rel, name));
    };
    for (const rel of SNAPSHOT_ROOTS) walk(rel);
    dirs.sort((a, b) => b.length - a.length);
    for (const rel of dirs) {
        if (SNAPSHOT_ROOTS.includes(rel)) continue;
        try { fs.rmdirSync(path.join(_projectRoot(), rel)); } catch (e) { /* not empty: keep */ }
    }
}

/** A manifest row's path is only usable when it stays inside a captured root. */
function _snapshotRelOk(rel) {
    if (typeof rel !== 'string' || rel.length === 0 || path.isAbsolute(rel)) return false;
    if (rel.split('/').includes('..') || rel.split(path.sep).includes('..')) return false;
    return SNAPSHOT_ROOTS.some((root) => rel === root || rel.startsWith(root + '/'));
}

/**
 * (vant#655) Restore a snapshot BYTE-IDENTICALLY and record the reversal.
 *
 * Verify first (the snapshot's own copies), then rewrite every captured file,
 * then remove the files the migration created under the captured roots. The
 * snapshot is kept: a rollback is a second piece of evidence, not a cleanup.
 *
 * @param {{id?: string}} [opts]
 * @returns {{ok, id, restored, removed, verified, receipt}}
 * @throws E_MIGRATION_NO_SNAPSHOT | E_MIGRATION_SNAPSHOT_CORRUPT | E_MIGRATION_ROLLBACK_FAILED
 */
function rollback(opts = {}) {
    // (vant#659 wiring) A restore rewrites the live tree: it takes the install
    // lock, so a second install cannot interleave with it.
    const installLock = require('./install-lock');
    const modelRoot = path.join(_projectRoot(), 'models');
    const hold = installLock.acquire({ modelRoot, waitMs: installLock.HOLD_WAIT_MS });
    if (!hold.ok) {
        throw _typedError(
            hold.reason === 'unavailable' ? 'E_INSTALL_LOCK_UNAVAILABLE' : 'E_INSTALL_LOCK_HELD',
            hold.detail,
            { holder: hold.holder ? { pid: hold.holder.pid, heldMs: hold.holder.heldMs } : null, path: hold.path }
        );
    }
    try {
        return _rollbackUnlocked(opts);
    } finally {
        installLock.release({ modelRoot });
    }
}

function _rollbackUnlocked(opts = {}) {
    const listed = listSnapshots();
    let id = opts.id;
    if (!id) {
        // Newest first: a directory with NO manifest is an incomplete failed
        // attempt and may be skipped, but a present malformed manifest is
        // corruption. Never silently fall back to an older snapshot over it.
        for (const candidate of _snapshotIdsNewestFirst()) {
            const verdict = _snapshotManifestVerdict(candidate);
            if (verdict.state === 'ok') { id = candidate; break; }
            if (verdict.state === 'corrupt') throw _snapshotCorruptError(candidate, verdict.reason);
        }
    }
    if (!id || !SNAPSHOT_ID_RE.test(id)) {
        throw _typedError('E_MIGRATION_NO_SNAPSHOT',
            id ? 'no such migration snapshot: ' + id : 'no migration snapshot to roll back to; `vant migrate --snapshots` lists them',
            { id: id || null, snapshots: listed.slice(0, 10) });
    }
    const verdict = _snapshotManifestVerdict(id);
    if (verdict.state === 'corrupt') throw _snapshotCorruptError(id, verdict.reason);
    if (verdict.state !== 'ok') {
        throw _typedError('E_MIGRATION_NO_SNAPSHOT',
            'snapshot ' + id + ' has no readable manifest; it is a failed attempt, not evidence',
            { id });
    }
    const manifest = verdict.manifest;
    const tree = path.join(_snapshotDir(id), 'tree');
    const snapshotStore = new (require('./storage').FileStorage)({ basePath: tree });
    // 1. The snapshot must be intact BEFORE the live tree is touched.
    for (const row of manifest.files) {
        if (!_snapshotRelOk(row.rel)) {
            throw _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
                'snapshot ' + id + ' names a path outside its captured roots (' + row.rel + '); refusing to restore',
                { id, rel: row.rel });
        }
        const copy = path.join(tree, row.rel);
        let copyStat;
        try { copyStat = snapshotStore._checkSymlink(copy); }
        catch (e) {
            throw _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
                'snapshot ' + id + ' copy at ' + row.rel + ' is not a regular file; refusing to restore',
                { id, rel: row.rel, cause: (e && e.code) || null });
        }
        if (!copyStat || (typeof copyStat.isFile === 'function' && !copyStat.isFile())) {
            throw _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
                copyStat ? 'snapshot ' + id + ' copy at ' + row.rel + ' is not a regular file; refusing to restore'
                    : 'snapshot ' + id + ' is missing ' + row.rel + '; refusing to restore',
                { id, rel: row.rel });
        }
        let back;
        try { back = fs.readFileSync(copy); }
        catch (e) {
            throw _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
                'snapshot ' + id + ' is missing ' + row.rel + '; refusing to restore',
                { id, rel: row.rel, cause: (e && e.code) || null });
        }
        if (_sha256(back) !== row.sha256) {
            throw _typedError('E_MIGRATION_SNAPSHOT_CORRUPT',
                'snapshot ' + id + ' no longer matches its own manifest at ' + row.rel + '; refusing to restore',
                { id, rel: row.rel });
        }
    }
    // 2. Rewrite every captured file, byte for byte.
    const restored = [];
    const failed = [];
    for (const row of manifest.files) {
        try {
            const dest = path.join(_projectRoot(), row.rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            require('./primitives').atomicWriteFile(dest, fs.readFileSync(path.join(tree, row.rel)),
                Number.isFinite(row.mode) ? { mode: row.mode } : {});
            if (Number.isFinite(row.mode)) { try { fs.chmodSync(dest, row.mode); } catch (e) { /* mode is best effort */ } }
            if (_sha256(fs.readFileSync(dest)) !== row.sha256) failed.push(row.rel);
            else restored.push(row.rel);
        } catch (e) { failed.push(row.rel); }
    }
    // 3. Remove what the migration created: a restore is the SNAPSHOT's tree,
    // not the snapshot's tree plus leftovers.
    const known = new Set(manifest.files.map((r) => r.rel));
    const removed = [];
    for (const rel of _snapshotTargets()) {
        if (known.has(rel)) continue;
        try { fs.unlinkSync(path.join(_projectRoot(), rel)); removed.push(rel); }
        catch (e) { failed.push(rel); }
    }
    _pruneEmptyDirs();
    // 4. Hash the result against the manifest, and prove no extra file survives.
    const extra = _snapshotTargets().filter((rel) => !known.has(rel));
    const verified = failed.length === 0 && extra.length === 0 && restored.length === manifest.files.length;
    const receiptRel = path.join(SNAPSHOT_ROOT_REL, id, 'ROLLBACK.json');
    const receipt = {
        version: '1.0', id, at: new Date().toISOString(), snapshotAt: manifest.at || null,
        restored: restored.length, removed: removed.length, verified,
        failed: failed.slice(), extra: extra.slice()
    };
    try {
        require('./primitives').atomicWriteFile(path.join(_projectRoot(), receiptRel), _sealSnapshotText(JSON.stringify(receipt, null, 2) + '\n'));
    } catch (e) { /* the restore already happened; the receipt is best effort */ }
    _emit('migration:rolled-back', { id, restored: restored.length, removed: removed.length, verified, timestamp: Date.now() });
    if (!verified) {
        throw _typedError('E_MIGRATION_ROLLBACK_FAILED',
            'rollback of ' + id + ' did not verify: ' + failed.length + ' file(s) could not be restored, '
            + extra.length + ' extra file(s) remain; the snapshot is kept at ' + path.relative(_projectRoot(), _snapshotDir(id)),
            { id, failed: failed.slice(0, 20), extra: extra.slice(0, 20), receipt: receiptRel });
    }
    return { ok: true, id, restored: restored.length, removed: removed.length, verified, receipt: receiptRel };
}

/**
 * (vant#656) DOWNGRADE PROTECTION. The marker is the one statement about the
 * layout this binary is allowed to trust, so it is also the place a NEWER
 * layout becomes visible. `version > LAYOUT_VERSION` is not "pending work":
 * it is a tree this binary does not know how to read, and every one of its
 * steps would judge that tree by an older map.
 *
 * Refuse, never migrate. The refusal is the whole fix: a downgrade is not a
 * failure to repair, it is an upgrade the operator has to make.
 *
 * @returns {{onDisk:number, supported:number, code:string, message:string, marker:string, remedy:string}|null}
 */
function _downgradeVerdict(read) {
    if (!read || read.state !== 'ok' || !read.marker) return null;
    const onDisk = read.marker.version;
    if (!Number.isFinite(onDisk) || onDisk <= LAYOUT_VERSION) return null;
    return {
        onDisk,
        supported: LAYOUT_VERSION,
        code: 'E_LAYOUT_DOWNGRADE',
        marker: MARKER_REL,
        remedy: 'upgrade the binary',
        message: 'brain layout ' + MARKER_REL + ' is v' + onDisk + ', but this binary supports up to v' +
            LAYOUT_VERSION + ': refusing to read or migrate a newer layout (an older binary would strand ' +
            'what it does not understand) - upgrade the binary to the version that wrote this tree'
    };
}

/**
 * (vant#656, the write half) The same one-way window, asked by a WRITER.
 *
 * `migrate()` already refuses to run steps over a newer tree. That covered the
 * migration gate only: a rolled-back binary still rewrote `models/state.json`
 * (the stack, the current pointer and the neuron map) with the older map, which
 * is the silent data loss this issue names. A writer asks this before it opens
 * the file for a write.
 *
 * Cheap by design: one small marker read, no lock and no state load. A marker
 * that is absent, corrupt or unreadable answers `null` ("cannot tell"); only a
 * readable marker ABOVE `LAYOUT_VERSION` refuses.
 *
 * @returns {{onDisk:number, supported:number, code:string, message:string, marker:string, remedy:string}|null}
 */
function writeRefusal() {
    return _downgradeVerdict(_markerRead());
}

/**
 * Throw the typed downgrade refusal when this tree is read-only to this binary.
 * Callers that can answer a result object (`brain`'s state writer) use
 * `writeRefusal()` instead; this is for the seams that are allowed to throw.
 *
 * @param {string} [where] - the writer's name, carried in `details`
 * @returns {null} when the tree is writable
 */
function assertWritable(where) {
    const newer = writeRefusal();
    if (!newer) return null;
    const errors = require('./error');
    throw new errors.VantError(newer.message, {
        code: errors.CODES.E_LAYOUT_DOWNGRADE,
        retryable: false,
        details: {
            marker: MARKER_REL,
            onDisk: newer.onDisk,
            supported: newer.supported,
            remedy: newer.remedy,
            where: where || 'write'
        }
    });
}

// ---------- helpers (all disk I/O through FileStorage) ----------

function _store(basePath) {
    const Storage = require('./storage');
    return new Storage.FileStorage({ basePath });
}

function _relStore() {
    return _store(_projectRoot());
}

/**
 * Read the layout marker with a VERDICT, not a nullable.
 *
 * (round 58) This used to answer `null` for absent, unparseable, empty and
 * unreadable alike, so `status()` reported "version 0, pending migrations" on
 * an already-migrated tree and `migrate()` re-ran every step over a marker it
 * could not read — corruption read as a fresh install. The four cases are now
 * distinct: `absent` (fresh tree: pending is the correct answer), `ok`,
 * `corrupt` (present but unusable: invalid JSON, empty, or no finite version)
 * and `unreadable` (permissions/IO: we cannot know, so we must not overwrite).
 *
 * @returns {{state:'ok'|'absent'|'corrupt'|'unreadable', marker:object|null, reason:string|null, code:string|null, detail:string|null}}
 */
function _markerRead() {
    // (pass 120) Marker I/O is fixed-path metadata read on EVERY detect
    // pass. Routing it through FileStorage dragged the storage->brain
    // require chain (and brain boot's lazy default-brain writes, e.g.
    // orgchart/escrow.json) into every status()/detect() call — on a legacy
    // tree that materialized models/private/vant/ BEFORE the import plan
    // ran, so the boot scaffold got planned as a source and nested INSIDE
    // the imported brain. Plain fs on the constant path: no user input,
    // no traversal.
    const abs = path.join(_projectRoot(), MARKER_REL);
    let raw;
    try {
        raw = fs.readFileSync(abs, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            return { state: 'absent', marker: null, reason: 'absent', code: null, detail: null };
        }
        return {
            state: 'unreadable', marker: null, reason: 'read_failed',
            code: (e && e.code) || 'E_MARKER_READ_FAILED', detail: (e && e.message) || String(e)
        };
    }
    if (!raw || !raw.trim()) {
        return { state: 'corrupt', marker: null, reason: 'empty_marker', code: 'E_LAYOUT_MARKER_CORRUPT', detail: 'the marker file is empty' };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { state: 'corrupt', marker: null, reason: 'invalid_json', code: 'E_LAYOUT_MARKER_CORRUPT', detail: (e && e.message) || String(e) };
    }
    if (!parsed || typeof parsed !== 'object' || !Number.isFinite(parsed.version)) {
        return { state: 'corrupt', marker: null, reason: 'invalid_version', code: 'E_LAYOUT_MARKER_CORRUPT', detail: 'no finite numeric version' };
    }
    return { state: 'ok', marker: parsed, reason: null, code: null, detail: null };
}

/** Backwards-compatible nullable view: the marker, or null when it is not usable. */
function _readMarker() {
    const read = _markerRead();
    return read.state === 'ok' ? read.marker : null;
}

/** The operator-facing marker verdict (no payload). */
function markerState() {
    const read = _markerRead();
    return { state: read.state, reason: read.reason, code: read.code, detail: read.detail, path: MARKER_REL };
}

/**
 * Keep the unusable marker's bytes before anything overwrites them.
 * Throws (never silently proceeds) when the copy cannot be written: the only
 * copy of a corrupt marker must not be destroyed by the repair.
 */
function _preserveMarkerEvidence(read) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rel = MARKER_REL + '.corrupt-' + stamp;
    try {
        fs.copyFileSync(path.join(_projectRoot(), MARKER_REL), path.join(_projectRoot(), rel));
    } catch (e) {
        const errors = require('./error');
        throw new errors.VantError(
            'layout marker is ' + read.state + ' (' + read.reason + ') and could not be preserved as evidence: ' + ((e && e.message) || e),
            {
                code: 'E_LAYOUT_MARKER_EVIDENCE', retryable: false,
                details: { marker: MARKER_REL, evidence: rel, reason: read.reason, cause: (e && e.code) || null }
            }
        );
    }
    return rel;
}

function _writeMarker(applied) {
    // (see _readMarker) primitives.atomicWriteFile is crash-safe AND sits
    // in the zero-Vant-requires tier, so the marker write is free of brain
    // boot side effects too.
    require('./primitives').atomicWriteFile(path.join(_projectRoot(), MARKER_REL), JSON.stringify({
        version: LAYOUT_VERSION,
        migratedAt: new Date().toISOString(),
        applied
    }, null, 2) + '\n');
}

// ---------- detection primitives (content-based evidence) ----------

function _dirExists(rel) {
    try { return fs.statSync(path.join(_projectRoot(), rel)).isDirectory(); } catch (e) { return false; }
}
function _fileExists(rel) {
    try { return fs.statSync(path.join(_projectRoot(), rel)).isFile(); } catch (e) { return false; }
}
function _listDir(rel) {
    try { return fs.readdirSync(path.join(_projectRoot(), rel)); } catch (e) { return []; }
}
function _listBrains() {
    // Private brains = subdirectories of models/private (multibrain layout)
    return _listDir('models/private').filter(f => {
        if (f.startsWith('.')) return false;
        try { return fs.statSync(path.join(_projectRoot(), 'models', 'private', f)).isDirectory(); } catch (e) { return false; }
    });
}

// ---------- layout v3 helpers: pre-multibrain (single public brain) import ----------

/**
 * Validate a brain name for the import step (segments only; the migration
 * must never be the vector that smuggles a traversal into models/).
 */
function _validBrainName(name) {
    return typeof name === 'string' &&
        /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name) &&
        !name.includes('..') && name !== '.';
}

/**
 * (pass 120) Shared legacy-tree detector: flat public/private brain content
 * with no real stack. Used by the v3 import step AND by the dropfiles
 * step's deferral guard: a pending import owns every flat entry, including
 * old-style state/ dirs — running dropfiles first scattered user state
 * files into tmp-space before the import could nest them into the named
 * brain. Reads plain fs only (never constructs a FileStorage, which would
 * boot the brain runtime onto the tree being measured).
 */
function _readStack() {
    try {
        return JSON.parse(fs.readFileSync(path.join(_projectRoot(), 'models', 'state.json'), 'utf8')).stack;
    } catch (e) { return null; }
}

function _sideBrains(side) {
    return (_listDir('models/' + side) || []).filter((name) =>
        !name.startsWith('.') && _dirExists(path.join('models', side, name)));
}

/**
 * Brain files sitting at the models ROOT (`models/identity.md`). A hand-copied
 * brain lands here, and nothing claimed it: the importer wanted the flat
 * `models/public|private/*.md` shape, so the tree read as fresh and `vant start`
 * seeded a starter brain that shadowed the real files on every read.
 */
function _rootBrainFiles() {
    return (_listDir('models') || []).filter((entry) =>
        String(entry).endsWith('.md') &&
        !entry.startsWith('.') &&
        !_importSkipEntry(entry) &&
        _fileExists(path.join('models', entry))).sort();
}

/**
 * ONE measurement of where brain content lives on this tree. Every decision
 * that asks "is there a brain here?" reads this: the v3 import's detect/plan,
 * and `vant start`'s seed guard (which used to carry its own predicates and
 * missed the models root entirely).
 *
 * Locations, in the order the loader reads them:
 *   brainDirs  models/<private|public>/<brain>/**
 * (round 442) The brain's own files — the same four `vant start` seeds. A
 * directory at the models root that holds one of them is a brain someone
 * placed one level too high (`models/mybrain/identity.md`), the directory twin
 * of the loose `models/identity.md` above. Anything else at the root is a user
 * directory we cannot claim, and `leftBehind` names it instead.
 */
const BRAIN_STEMS = new Set(['goals', 'identity', 'lessons', 'start']);
/** Directories the runtime owns at the models root: never brain content. */
const ROOT_RUNTIME_DIRS = new Set(['audit-rotate', 'backup', 'private', 'public', 'sudo', 'tmp-space']);

function _rootBrainDirs() {
    const out = [];
    for (const entry of (_listDir('models') || [])) {
        if (!entry || entry.startsWith('.')) continue;
        if (ROOT_RUNTIME_DIRS.has(entry) || _importSkipEntry(entry)) continue;
        if (/^v\d+(\.\d+)*$/i.test(entry)) continue;
        if (!_dirExists(path.join('models', entry))) continue;
        const files = _walkModels(entry).filter((f) => String(f).endsWith('.md'));
        if (!files.length) continue;
        const top = (_listDir(path.join('models', entry)) || [])
            .filter((f) => String(f).endsWith('.md') && _fileExists(path.join('models', entry, f)))
            .map((f) => String(f).replace(/\.md$/, ''));
        out.push({
            name: entry,
            dir: 'models/' + entry,
            files: files.length,
            brainShaped: top.some((stem) => BRAIN_STEMS.has(stem)),
        });
    }
    return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

/**.md   the multibrain layout
 *   flat       models/<private|public>/*.md            pre-multibrain
 *   root       models/*.md                             the location nothing claimed
 *   rootDirs   models/<dir>/*.md (brain-shaped)        a brain one level too high
 *
 * @param {{brainName?: string}} [opts] brain the import would target
 * @returns {{brainDirs: Array<{side: string, brain: string, location: string, files: string[]}>,
 *            flat: {public: string[], private: string[]},
 *            root: string[],
 *            hasContent: boolean}}
 */
function brainPresence(opts = {}) {
    const brainDirs = [];
    for (const side of ['private', 'public']) {
        for (const brain of _sideBrains(side)) {
            const files = _walkModels(path.join(side, brain)).filter((f) => f.endsWith('.md'));
            if (files.length) brainDirs.push({ side, brain, location: `models/${side}/${brain}`, files });
        }
    }
    const md = (side) => (_listDir('models/' + side) || [])
        .filter((f) => f.endsWith('.md') && !_importSkipEntry(f));
    const flat = { public: md('public'), private: md('private') };
    const root = _rootBrainFiles();
    const rootDirs = _rootBrainDirs();
    return {
        brainDirs,
        flat,
        root,
        rootDirs,
        hasContent: brainDirs.length > 0 || flat.public.length > 0 || flat.private.length > 0 ||
            root.length > 0 || rootDirs.some((d) => d.brainShaped),
    };
}

/**
 * Remove the empty source tree of a finished move. ONE path for both passes:
 * the flat/dir import and the models-root brain directory, so the fs census
 * counts a single removal site (the ratchet refuses a second).
 */
function _pruneMovedDir(mv, abs) {
    const rel = mv.from.replace(/\\/g, '/').split('/').slice(1).join('/');
    if (_walkModels(rel).length === 0) {
        try { fs.rmSync(abs, { recursive: true, force: true }); } catch (e) { /* leave */ }
    } else {
        try { fs.rmdirSync(abs); } catch (e) { /* non-empty: leave */ }
    }
}

function _legacyMainTree() {
    const presence = brainPresence();
    const publicMd = presence.flat.public.length;
    const privateMd = presence.flat.private.length;
    const rootMd = presence.root.length;
    const rootDirs = presence.rootDirs.filter((d) => d.brainShaped).length;
    // Thresholds: 3+ flat public .md is the pre-multibrain shape, 1+ flat private
    // is a brain someone kept private, and 1+ at the models root is a brain the
    // importer used to miss entirely — a single hand-copied identity.md counts.
    if (publicMd < 3 && privateMd < 1 && rootMd < 1 && rootDirs < 1) return false;
    const stack = _readStack();
    const stackIsDefault = Array.isArray(stack) && stack.length === 1 && stack[0] === 'vant';
    if (Array.isArray(stack) && !stackIsDefault) return false;
    return true;
}

/**
 * (pass 120) A directory whose every file is runtime scaffold (orgchart
 * stores, .locks, live state/*.json.md) is NOT user brain content. On a
 * warm legacy tree the default brain's runtime dirs materialize BEFORE the
 * import plan runs (any prior vant command boots the runtime); importing
 * them would nest runtime state inside the user's named brain. Such dirs
 * are left in place — the runtime re-owns them post-migration.
 */
function _runtimeOnlyDir(rootSeg, dirName) {
    const files = _walkModels(path.join(rootSeg, dirName));
    if (files.length === 0) return false; // empty/absent: no scaffold evidence either way
    return files.every(rel => {
        const tail = rel.replace(/\\/g, '/').split('/').slice(2).join('/'); // inside the dir
        if (tail === 'orgchart' || tail.startsWith('orgchart/')) return true;
        if (tail === '.locks' || tail.startsWith('.locks/')) return true;
        if (tail.startsWith('state/')) return tail.endsWith('.json.md');
        return false;
    });
}

/**
 * Recursively list FILES under a models/ subdir, paths relative to models/.
 * Directories are descended, not returned. Returns [] for missing paths.
 */
function _walkModels(rel, acc = []) {
    const abs = path.join(_projectRoot(), 'models', rel);
    let st;
    // lstat (not stat): never follow symlinks out of models/ — the import
    // copies CONTENT (safe) but deletes through store paths (a symlinked
    // dir would strand deletions outside the plan). Skip, don't follow.
    try { st = fs.lstatSync(abs); } catch (e) { return acc; }
    if (st.isSymbolicLink()) return acc;
    if (st.isFile()) { acc.push(rel); return acc; }
    if (!st.isDirectory()) return acc;
    for (const entry of _listDir(path.join('models', rel))) {
        _walkModels(path.join(rel, entry), acc);
    }
    return acc;
}

// Never imported into the brain dir (runtime/infrastructure, not brain content)
const _IMPORT_SKIP_ROOT = new Set(['.layout-version.json', 'state.json', 'sudo', 'tmp-space']);

/** Layout metadata beside the marker: the marker itself and the corrupt-bytes
 * evidence `--force` keeps. (vant#655) The evidence copy used to be a flat
 * entry like any other, so a forced migration imported it INTO the new brain
 * dir and the CLI's "kept beside it" stopped being true. Evidence is not brain
 * content and the import never moves it. */
function _importSkipEntry(entry) {
    return _IMPORT_SKIP_ROOT.has(entry) || entry.startsWith('.layout-version.json.corrupt-');
}

// ---------- migration steps (ordered; each idempotent) ----------

const STEPS = [
    {
        version: 2,
        id: 'orgchart.brain-scope',
        description: 'Move .agent_tmp orgchart stores (escrow/teams/agents) into models/private/<brain>/orgchart/',
        detect() {
            // Evidence: .agent_tmp store files exist
            const found = ['.agent_tmp/escrow.json', '.agent_tmp/teams.json', '.agent_tmp/agents.json']
                .filter(rel => _fileExists(rel));
            return { pending: found.length > 0, evidence: found };
        },
        plan() {
            const brain = _defaultBrainDir();
            return ['.agent_tmp/escrow.json', '.agent_tmp/teams.json', '.agent_tmp/agents.json']
                .filter(rel => _fileExists(rel))
                .map(rel => ({ from: rel, to: path.join(brain, 'orgchart', path.basename(rel)) }));
        },
        apply() {
            const store = _relStore();
            const moves = this.plan();
            let normalised = 0;
            for (const mv of moves) {
                const content = store.read(mv.from);
                if (content === null) continue;
                // (round 58) A legacy budget row is a bare NUMBER
                // (`{budgets:{fixture:5}}`). Copying it verbatim left the
                // brain's escrow ledger permanently unusable: since the escrow
                // honesty work a row without finite spent/limit is a health
                // FAIL, so the migration imported its own failure. The import
                // owns the shape change - normalise numeric rows to
                // `{spent:0, limit:n}` and say how many it converted. Anything
                // that does not parse is copied byte-for-byte (never lose data).
                let out = content;
                if (path.basename(mv.from) === 'escrow.json') {
                    try {
                        const parsed = JSON.parse(content);
                        const budgets = parsed && parsed.budgets;
                        if (budgets && typeof budgets === 'object' && !Array.isArray(budgets)) {
                            for (const [name, row] of Object.entries(budgets)) {
                                if (typeof row === 'number' && Number.isFinite(row)) {
                                    budgets[name] = { spent: 0, limit: row };
                                    normalised++;
                                }
                            }
                            out = JSON.stringify(parsed, null, 2);
                        }
                    } catch (e) { /* unparseable: copy verbatim */ }
                }
                store.write(mv.to, out);
                store.delete(mv.from);
            }
            return { moved: moves.length, normalised };
        }
    },
    {
        version: 2,
        id: 'tmpspace.models-anchor',
        description: 'Move legacy ./storage tmp-space dirs into models/tmp-space/ (workspace stays workspace; myStuff/yourStuff/dropbox/tmp become shared)',
        detect() {
            // Evidence: legacy ./storage dir with content, no overlapping
            // content already in models/tmp-space. Legacy personal/shared
            // spaces collapse into the single shared handoff space.
            const legacyMap = { workspace: 'workspace', myStuff: 'shared', yourStuff: 'shared', dropbox: 'shared', tmp: 'shared' };
            const found = [];
            if (_dirExists('storage')) {
                for (const [space, target] of Object.entries(legacyMap)) {
                    const from = path.join('storage', space);
                    if (_dirExists(from) && _listDir(from).length > 0) {
                        const to = path.join('models', 'tmp-space', target);
                        if (!_dirExists(to) || _listDir(to).length === 0) {
                            found.push({ from, to });
                        }
                    }
                }
            }
            return { pending: found.length > 0, evidence: found.map(f => f.from) };
        },
        plan() {
            const legacyMap = { workspace: 'workspace', myStuff: 'shared', yourStuff: 'shared', dropbox: 'shared', tmp: 'shared' };
            return this.detect().evidence.map(from => ({
                from,
                to: path.join('models', 'tmp-space', legacyMap[path.basename(from)] || 'shared')
            }));
        },
        apply() {
            const store = _relStore();
            const moves = this.plan();
            for (const mv of moves) {
                for (const f of _listDir(mv.from)) {
                    const fromRel = path.join(mv.from, f);
                    const content = store.read(fromRel);
                    if (content === null) continue;
                    store.write(path.join(mv.to, f), content);
                    store.delete(fromRel);
                }
                try { fs.rmdirSync(path.join(_projectRoot(), mv.from)); } catch (e) { /* non-empty: leave */ }
            }
            return { moved: moves.length };
        }
    },
    {
        version: 2,
        id: 'dropfiles.tmp-space',
        description: 'Relocate legacy dropfiles from models/private/<brain>/state/ into models/tmp-space/shared/',
        detect() {
            // (pass 120) Deferral: when the v3 legacy import is pending it
            // OWNS every flat entry, including old-style state/ dirs and the
            // flat root files this step would otherwise re-classify. Early-
            // out BEFORE any store read: constructing a FileStorage here
            // boots the brain runtime onto the tree being measured (its lazy
            // default-brain writes then pollute the import plan).
            if (_legacyMainTree()) return { pending: false, evidence: [], deferred: 'legacy.multibrain-import' };
            const found = [];
            for (const brain of _listBrains()) {
                const from = path.join('models', 'private', brain, 'state');
                if (!_dirExists(from)) continue;
                // CAUTION: <key>.json.md is the LIVE StateStorage layout
                // (brain tests/boots re-create those constantly) — those are
                // NOT legacy dropfiles and must stay. Only arbitrary-named
                // files (e.g. notes.md) are legacy drop content.
                // (pass 37) ALSO live: arch-A protocol state files written by
                // lib/state-store.js — they carry { kind: 'vant-protocol-state'
                // }. That marker makes them skippable without a JSON.parse
                // per file, and migrate() eating trust.json/registry state is
                // exactly the failure this avoids.
                const legacy = _listDir(from).filter(f => {
                    if (f.endsWith('.json.md')) return false;
                    // (pass 28x) A DIRECTORY is never a dropfile: the live
                    // state-store's .wal/ dir (and any other runtime dir)
                    // lists here and a stat-skip must precede the head read —
                    // readFileSync on a directory throws EISDIR, which the
                    // catch below mis-classifies as "not JSON → legacy",
                    // crashing every migrate() (and every auto-migrating
                    // boot) on any install whose live state carries dirs.
                    try {
                        if (fs.statSync(path.join(from, f)).isDirectory()) return false;
                    } catch (e) { /* unreadable → legacy candidate below */ }
                    // (pass 28x) the atomicWriteFile pin contract is LIVE: a
                    // file with a .sha256 sibling (and the sidecar itself) is
                    // brain-scoped durable state under the verifier's
                    // independent crosscheck, not legacy drop content.
                    if (f.endsWith('.sha256')) return false;
                    if (fs.existsSync(path.join(from, f + '.sha256'))) return false;
                    try {
                        const head = _relStore().read(path.join(from, f));
                        if (head) {
                            const parsed = JSON.parse(head);
                            if (parsed && parsed.kind === 'vant-protocol-state') return false;
                        }
                    } catch (e) { /* not JSON → legacy candidate */ }
                    return true;
                });
                if (legacy.length > 0) found.push(from);
            }
            return { pending: found.length > 0, evidence: found };
        },
        plan() {
            const moves = [];
            for (const from of this.detect().evidence) {
                for (const f of _listDir(from)) {
                    if (f.endsWith('.json.md')) continue; // live state files stay
                    // (pass 28x) never plan a directory move and never plan a
                    // pinned file (see detect: dirs and the .sha256 pin
                    // contract are runtime structure, not drop content)
                    try { if (fs.statSync(path.join(from, f)).isDirectory()) continue; } catch (e) {}
                    if (f.endsWith('.sha256')) continue;
                    if (fs.existsSync(path.join(from, f + '.sha256'))) continue;
                    moves.push({ from: path.join(from, f), to: path.join('models', 'tmp-space', 'shared', f) });
                }
            }
            return moves;
        },
        apply() {
            // (pass 120) Detect/apply raced (or detect was bypassed): never
            // scatter state files while the legacy import owns the tree.
            if (_legacyMainTree()) return { moved: 0, deferred: 'legacy.multibrain-import' };
            const store = _relStore();
            let moved = 0;
            for (const mv of this.plan()) {
                if (store.has(mv.to)) continue; // existing dropfile wins
                const content = store.read(mv.from);
                if (content === null) continue;
                store.write(mv.to, content);
                store.delete(mv.from);
                moved++;
            }
            // Drain the legacy dir if only (removed) dropfiles lived there;
            // never rmdir when live state files remain.
            for (const from of this.detect().evidence) {
                const remaining = _listDir(from).filter(f => !f.endsWith('.json.md'));
                if (remaining.length === 0) {
                    const stillThere = _listDir(from);
                    if (stillThere.length === 0) {
                        try { fs.rmdirSync(path.join(_projectRoot(), from)); } catch (e) { /* non-empty */ }
                    }
                }
            }
            return { moved };
        }
    },
    {
        version: 3,
        id: 'legacy.multibrain-import',
        description: 'Import pre-multibrain (single public brain) layout into models/{public,private}/<name>/ and synthesize the brain stack (merge-safety: old-style user brains stay readable)',
        /**
         * Detect a main-style tree — ALL of:
         *   1. no brain subdirs under models/private (multibrain not adopted)
         *   2. brain content at a documented location: flat models/public (>=3 .md),
         *      flat models/private (>=1 .md), or the models ROOT (>=1 .md) — the
         *      root is where a hand-copied brain lands, and it used to be claimed
         *      by nothing, so `vant start` seeded a starter brain over it
         *   3. state.json with no `stack` key
         * Conservative by design: axolotl trees with one stray flat file never trigger.
         */
        detect() {
            const evidence = [];
            // NOTE: we deliberately do NOT use private brain dirs as evidence
            // either way. Legacy trees have category subdirs (state/, canvas/)
            // whose .md files look like "brain content", and multibrain trees
            // can have runtime-created dirs (orgchart/) with none. The stack
            // in state.json is the discriminator, checked below.
            const presence = brainPresence();
            if (presence.flat.public.length) evidence.push(`models/public: ${presence.flat.public.length} flat .md`);
            if (presence.flat.private.length) evidence.push(`models/private: ${presence.flat.private.length} flat .md`);
            if (presence.root.length) evidence.push(`models root: ${presence.root.length} .md (${presence.root.join(', ')})`);
            const shaped = presence.rootDirs.filter((d) => d.brainShaped);
            if (shaped.length) evidence.push(`models root: brain directory ${shaped.map((d) => d.dir).join(', ')}`);
            if (!evidence.length) return { pending: false, evidence: [] };

            // (pass 120) Shared detector (see _legacyMainTree) — same rules,
            // one source of truth for the dropfiles deferral guard.
            if (!_legacyMainTree()) return { pending: false, evidence: [] };
            // (pass 120) stack evidence re-derived via _readStack: a stack of
            // just the default brain is NOT user intent (brain boot
            // auto-persists ['vant'] on legacy trees before migration).
            const evStack = _readStack();
            const evDefaultOnly = Array.isArray(evStack) && evStack.length === 1 && evStack[0] === 'vant';
            evidence.push(evDefaultOnly ? 'state.json: default-only stack (auto-persisted)' : 'state.json: no stack key');

            return { pending: true, evidence };
        },
        /**
         * Plan: every flat public/private entry moves under models/<root>/<name>/.
         * opts.brainName (via migrate({brainName})) names the brain; default 'vant'
         * (axolotl's default brain, so zero-config users land where the loader looks).
         */
        plan(opts = {}) {
            const brainName = _validBrainName(opts.brainName) ? opts.brainName : 'vant';
            const moves = [];
            for (const root of ['public', 'private']) {
                for (const entry of (_listDir('models/' + root) || [])) {
                    if (_importSkipEntry(entry)) continue;
                    // The destination brain dir itself is never a source: on a
                    // legacy tree it may pre-exist (brain boot artifacts), and
                    // planning it as a source makes the dir-pass re-import its
                    // own output into <name>/<name>/ — deleting files via the
                    // self-write + delete sequence. Case-insensitive compare:
                    // a flat 'Vant/' entry is the same dir as brain 'vant/' on
                    // macOS/Windows filesystems.
                    if (entry.toLowerCase() === brainName.toLowerCase()) continue;
                    moves.push({ from: path.join('models', root, entry), to: path.join('models', root, brainName, entry) });
                }
            }
            // A brain hand-copied to the models root lands on the PUBLIC side:
            // that is where the loader falls back when the private side has no
            // such file, so the import leaves it exactly where `onboard read`
            // looks. Same rule as the flat import (existing-wins, source moved).
            for (const file of brainPresence().root) {
                moves.push({ from: path.join('models', file), to: path.join('models', 'public', brainName, file) });
            }
            // (round 442) A brain DIRECTORY at the models root is the same claim
            // one level up — the loop above only sees loose files, so
            // `models/mybrain/identity.md` was neither imported nor named. Its
            // contents fold into the target brain (the flat import's rule), so
            // `onboard read identity` answers the user's file, not the starter's.
            for (const d of brainPresence().rootDirs) {
                if (!d.brainShaped) continue;
                moves.push({ from: d.dir, to: path.join('models', 'public', brainName), kind: 'root-dir' });
            }
            return moves;
        },
        apply(opts = {}) {
            const d = this.detect();
            if (!d.pending) return { imported: 0, reason: 'not pending', leftBehind: _leftovers() };

            const brainName = _validBrainName(opts.brainName) ? opts.brainName : 'vant';
            // (pass 120) Plan BEFORE opening the store: _relStore() boots the
            // brain runtime, whose lazy default-brain writes (orgchart etc.)
            // materialize models/private/vant/ on a legacy tree — planned as
            // a source, that scaffold got nested INSIDE the imported brain.
            // ONE plan for both passes: plan() re-lists the root, and the
            // file pass CREATES <name>/ — a second plan() would see the
            // destination dir as a new top-level entry and recurse it into
            // <name>/<name>/ (mid-migration detection drift).
            const moves = this.plan(opts);
            const store = _relStore();
            let imported = 0;
            let skippedExisting = 0;
            for (const mv of moves) {
                // Directories move as nested trees below; the per-entry loop
                // handles FILES only (store.read throws EISDIR on dirs).
                // lstat: a symlinked FILE is never source content — the
                // storage chain refuses it anyway ("Symlink attack"), and one
                // weird entry must not abort the whole import.
                try {
                    const st = fs.lstatSync(path.join(_projectRoot(), mv.from));
                    if (st.isDirectory() || st.isSymbolicLink()) continue;
                } catch (e) { continue; }
                // Existing-wins (matches the dropfiles step's guard): a
                // pre-existing multibrain tree with stray flat files must
                // never have its live brain content silently clobbered.
                if (store.has(mv.to)) { skippedExisting++; continue; }
                const content = store.read(mv.from);
                if (content === null) continue; // vanished mid-run; skip, don't crash
                store.write(mv.to, content);   // FileStorage: security chain + atomic
                store.delete(mv.from);
                imported++;
            }
            // (round 442) A brain directory at the models root folds in file by
            // file: same existing-wins rule, same "content landed" verdict, and
            // the empty source dir goes once nothing is left in it.
            for (const mv of moves) {
                if (mv.kind !== 'root-dir') continue;
                const srcRel = mv.from.replace(/\\/g, '/').split('/').slice(1).join('/');
                for (const rel of _walkModels(srcRel)) {
                    const tail = rel.replace(/\\/g, '/').split('/').slice(1).join('/');
                    if (!tail) continue;
                    const toRel = path.join(mv.to, tail);
                    if (store.has(toRel)) { skippedExisting++; continue; }
                    const content = store.read(path.join('models', rel));
                    if (content === null) continue;
                    try { store.write(toRel, content); } catch (e) { continue; }
                    try { store.delete(path.join('models', rel)); } catch (e) { /* dest has it */ }
                    imported++;
                }
                if (_walkModels(srcRel).length === 0) _pruneMovedDir(mv, path.join(_projectRoot(), mv.from));
            }

            // Recurse into flat subdirs (boot/, agents/, ...) the same way.
            // Two-pass: process dirs deepest-first-ish by handling only the
            // TOP-level plan entries here; _walkModels returns files relative
            // to models/, so strip the models/<root>/ prefix to get the path
            // INSIDE the brain dir. Guard mv.to not being inside mv.from.
            for (const mv of moves) {
                if (mv.kind === 'root-dir') continue; // handled above
                const abs = path.join(_projectRoot(), mv.from);
                let st; try { st = fs.statSync(abs); } catch (e) { continue; }
                if (!st.isDirectory()) continue;
                // (pass 120) Warm-tree guard: a top-level dir holding ONLY
                // runtime scaffold (orgchart, .locks, live state/*.json.md)
                // is not user content — leave it for the runtime instead of
                // nesting it inside the imported brain.
                const segs = mv.from.replace(/\\/g, '/').split('/');
                if (segs.length >= 3 && _runtimeOnlyDir(segs[1], segs[2])) continue;
                const rootSeg = segs[1]; // models/<root>/...
                for (const rel of _walkModels(path.join(rootSeg, path.basename(mv.from)))) {
                    const tail = rel.replace(/\\/g, '/').split('/').slice(2).join(path.sep); // drop <root>/<dirname>
                    if (!tail) continue;
                    const toRel = path.join(mv.to, tail);
                    if (store.has(toRel)) { skippedExisting++; continue; } // existing-wins
                    const content = store.read(path.join('models', rel));
                    if (content === null) continue;
                    // Belt-and-braces: a single refused file (weird symlink
                    // the walk missed, permission edge) is skipped — the
                    // migration continues, verify still judges the overall
                    // result. If the delete after a successful write fails,
                    // the file still counts as imported (content landed); a
                    // retry sees existing-wins and skips it.
                    try {
                        store.write(toRel, content);
                    } catch (e) { continue; }
                    try { store.delete(path.join('models', rel)); } catch (e) { /* dest has it */ }
                    imported++;
                }
                // All FILES were walked out; remove the leftover EMPTY dir
                // tree bottom-up (nested empty subdirs would make plain
                // rmdirSync fail with ENOTEMPTY). Guard: refuse if any file
                // unexpectedly remains.
                _pruneMovedDir(mv, abs);
            }

            // Synthesize the stack: preserve neurons, add multibrain fields
            const stateRel = path.join('models', 'state.json');
            // (round 20) A CORRUPT state.json is not an empty one: this synthesis
            // used to write `{}` + a stack over the operator's only copy, taking
            // lastSession/recentInsights and any custom key with it (lib/brain's
            // write seam had the same fault). Preserve the torn file beside
            // itself and say so loudly; a MISSING file stays the legitimate
            // silent default.
            let state = {};
            let stateFault = null;
            const rawState = store.read(stateRel);
            if (rawState !== null && rawState !== undefined && rawState !== '') {
                try {
                    const parsed = JSON.parse(rawState);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) state = parsed;
                    else stateFault = 'state.json is not a JSON object';
                } catch (e) {
                    stateFault = 'state.json is unparseable (' + e.message + ')';
                }
            }
            if (stateFault) {
                const absState = path.join(_projectRoot(), stateRel);
                const quarantine = absState + '.corrupt-' + Date.now();
                try {
                    fs.renameSync(absState, quarantine);
                    console.error('[migrations] ' + stateFault + ' — preserved as ' + path.basename(quarantine) + '; synthesizing a fresh stack');
                } catch (e) {
                    console.error('[migrations] ' + stateFault + ' — could not quarantine it (' + e.message + '); synthesizing a fresh stack');
                }
            }
            // Rewrite a MISSING stack AND a default-only one: ['vant'] is the
            // auto-persisted default (the same evidence detect() treats as
            // still-legacy), not user intent — leaving it would strand a
            // --brain-name import behind a stack pointing at a brain that
            // was never created.
            const stackIsDefault = Array.isArray(state.stack) &&
                state.stack.length === 1 && state.stack[0] === 'vant';
            if (!Array.isArray(state.stack) || state.stack.length === 0 || stackIsDefault) {
                state.stack = [brainName];
            }
            if (!state.currentBrain) state.currentBrain = brainName;
            if (!state.mode) state.mode = 'dual';
            store.write(stateRel, JSON.stringify(state, null, 2) + '\n');

            // Post-verify: the brain must be readable through the real loader,
            // else this migration reports failure instead of false success.
            // If brain.js was already loaded earlier in this process (e.g. via
            // migrations' own require chain), its stack/roots/corpus caches
            // still point at PRE-move paths — resync stack + invalidate, then
            // read. A fresh process needs no resync (root IIFE reads state.json).
            let verified = false;
            // Read through the brain this step just imported into, even when an
            // ambient VANT_BRAIN pins a different one: brain.js resolves the env
            // pin ahead of any switchBrain, so without this the verify lands in
            // the pinned brain and a successful import reports verified:false
            // (exit 1, layout marker withheld) - the flag is documented to win.
            const prevEnvBrain = process.env.VANT_BRAIN;
            process.env.VANT_BRAIN = brainName;
            try {
                const brain = require('./brain');
                brain.setMode('dual');
                // brain.js may have been loaded EARLIER in this process (its
                // module body is pulled in by storage's circular require chain
                // the first time _relStore() constructs a FileStorage — i.e.
                // BEFORE we synthesized the stack). Its in-memory _brainStack
                // is then stale ('vant' default). Resync stack from disk state
                // first, then switchBrain — else the stale default gets
                // appended and persisted over the chosen brain name.
                if (typeof brain.loadStack === 'function') {
                    brain.loadStack([brainName]);
                }
                if (typeof brain.switchBrain === 'function') {
                    brain.switchBrain(brainName, 'public');
                }
                brain.invalidateCorpusCache();
                const corpus = brain.loadCorpus({ sync: true });
                verified = corpus.length > 0;
            } catch (e) { verified = false; }
            finally {
                if (prevEnvBrain === undefined) delete process.env.VANT_BRAIN;
                else process.env.VANT_BRAIN = prevEnvBrain;
            }

            return { imported, skippedExisting, brain: brainName, stack: state.stack, verified, leftBehind: _leftovers() };
        }
    },
    {
        version: 2,
        id: 'marker.write',
        description: 'Write models/private/.layout-version.json marker (layout v' + LAYOUT_VERSION + ')',
        detect() {
            const marker = _readMarker();
            return { pending: !marker || marker.version < LAYOUT_VERSION, evidence: [MARKER_REL] };
        },
        plan() { return [{ from: null, to: MARKER_REL }]; },
        apply() {
            // Note: applied-step list is filled by run() below
            return { wrote: true };
        }
    }
];

function _defaultBrainDir() {
    // Default brain for store relocation: current brain from state, else first
    try {
        const state = JSON.parse(fs.readFileSync(path.join(_projectRoot(), 'models', 'state.json'), 'utf8'));
        if (state.currentBrain && _dirExists(path.join('models', 'private', state.currentBrain))) {
            return path.join('models', 'private', state.currentBrain);
        }
    } catch (e) { /* fall through */ }
    const brains = _listBrains();
    if (brains.length > 0) return path.join('models', 'private', brains[0]);
    return path.join('models', 'private', 'vant');
}

// ---------- public API ----------

function currentVersion() {
    const marker = _readMarker();
    return marker ? marker.version : 0;
}

/**
 * (upgrade walk, measured) A 0.8.4-era brain lives in models/v<version>/ with
 * category dirs (identity.yaml, learnings/, memories/, decisions/, todos/).
 * The v3 import only knows the flat public/private shape, so those dirs stay
 * on disk, un-imported and unreadable through the brain - and nothing named
 * them: the banner said "Nothing was lost" while a whole category tree sat
 * beside it. This reports them; it does not migrate them (no step owns that
 * shape, and inventing one on release week is how data moves twice).
 */
/**
 * (round 442) Everything the import leaves on disk that a person must see by
 * name: pre-0.8.5 `models/v<version>/` trees, and a models-root directory that
 * holds .md but none of the brain's own files (we cannot claim it as a brain,
 * so we name it — content is never both unread and unreported).
 */
function _leftovers() {
    const out = _legacyVersionDirs().map((r) => ({ ...r, kind: 'version' }));
    for (const d of _rootBrainDirs()) {
        if (d.brainShaped) continue; // claimed by the import
        out.push({ dir: d.dir, files: d.files, kind: 'dir', why: 'a models-root directory holding .md but no brain file (' + [...BRAIN_STEMS].join(', ') + ')' });
    }
    return out;
}

function _legacyVersionDirs() {
    const out = [];
    for (const entry of (_listDir('models') || [])) {
        if (!/^v\d+(\.\d+)*$/i.test(entry)) continue;
        const files = _walkModels(entry);
        if (!files.length) continue;
        out.push({ dir: 'models/' + entry, files: files.length });
    }
    return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

function status() {
    const read = _markerRead();
    const marker = read.state === 'ok' ? read.marker : null;
    const markerV = marker ? marker.version : 0;
    // (vant#656) A newer layout is reported as itself, never as "pending
    // migrations": the pending map belongs to THIS binary's steps, and none of
    // them apply to a tree written after it.
    const newer = _downgradeVerdict(read);
    if (newer) {
        return {
            markerState: read.state,
            markerCorrupt: false,
            markerUnreadable: false,
            markerVersion: newer.onDisk,
            markerReason: null,
            markerCode: null,
            targetVersion: LAYOUT_VERSION,
            upToDate: false,
            pendingKnown: false,
            downgrade: newer,
            pending: [{
                id: 'layout.downgrade',
                synthetic: true,
                blocked: true,
                description: newer.message,
                evidence: [MARKER_REL]
            }],
            evidence: [MARKER_REL]
        };
    }
    // (round 58) A marker we cannot use proves nothing: do NOT report version 0
    // with content-detected pending steps as if this were a fresh tree. The
    // verdict names the marker's state and one actionable item so `vant migrate
    // --status` (which prints pending rows) tells the operator what to do.
    if (read.state === 'corrupt' || read.state === 'unreadable') {
        return {
            markerState: read.state,
            markerCorrupt: read.state === 'corrupt',
            markerUnreadable: read.state === 'unreadable',
            markerVersion: null,
            markerReason: read.reason,
            markerCode: read.code,
            targetVersion: LAYOUT_VERSION,
            upToDate: false,
            pendingKnown: false,
            pending: [{
                id: 'layout.marker',
                synthetic: true,
                blocked: true,
                description: 'layout marker is ' + read.state + ' (' + read.reason + '): move ' + MARKER_REL +
                    ' aside to migrate again (the library option { force: true } keeps its bytes as .corrupt-<ts> evidence first)',
                evidence: [MARKER_REL + (read.detail ? ' (' + read.detail + ')' : '')]
            }],
            evidence: [MARKER_REL]
        };
    }
    const pending = [];
    for (const step of STEPS) {
        // (pass 120) Marker-supersedes: a completed marker proves this
        // step's era was migrated. Pure content re-detection made settled
        // trees report pending forever (a brain's own state/*.json re-looks
        // like legacy dropfiles after the import) and re-apply on every
        // start. Crash recovery is unaffected: with NO marker, detection
        // still runs on content alone.
        if (markerV >= step.version) continue;
        const d = step.detect();
        if (d.pending) pending.push({ id: step.id, description: step.description, evidence: d.evidence });
    }
    return {
        markerState: read.state,
        markerCorrupt: false,
        markerUnreadable: false,
        markerVersion: marker ? marker.version : null,
        markerReason: null,
        markerCode: null,
        targetVersion: LAYOUT_VERSION,
        upToDate: pending.length === 0,
        pendingKnown: true,
        pending
    };
}

/**
 * Run pending migrations.
 *
 * (vant#655) THE WRITE INTENT IS NAMED. `migrate()` and `migrate({dryRun:true})`
 * answer the same plan and touch no file; only `apply:true` writes, and it takes
 * a verified snapshot first. A caller that forgets `apply` gets a plan, which is
 * the safe wrong answer - the opposite of a migration nobody asked for.
 *
 * @param {object} opts - { apply: boolean, dryRun: boolean, brainName, force }
 * @returns {object} { ok, dryRun, preview, applied: [{id, result|plan}], skipped, snapshot }
 */
/**
 * (vant#659 wiring) THE MIGRATION ENTRY POINT TAKES THE INSTALL LOCK.
 *
 * `--apply` rewrites a whole tree, so it is the one verb where a second
 * install's interleaved write is unrecoverable. A preview (`--dry-run` or no
 * flag) writes nothing and takes nothing: a reader must never be refused by a
 * writer's presence. The lock is released in the `finally`, so a failed step
 * (a snapshot refusal, a verify fault) does not leave the tree closed.
 */
async function migrate(opts = {}) {
    if (opts.apply !== true) return _migrateUnlocked(opts);
    const installLock = require('./install-lock');
    const modelRoot = path.join(_projectRoot(), 'models');
    const hold = installLock.acquire({ modelRoot, waitMs: installLock.HOLD_WAIT_MS });
    if (!hold.ok) {
        throw _typedError(
            hold.reason === 'unavailable' ? 'E_INSTALL_LOCK_UNAVAILABLE' : 'E_INSTALL_LOCK_HELD',
            hold.detail,
            { holder: hold.holder ? { pid: hold.holder.pid, heldMs: hold.holder.heldMs } : null, path: hold.path }
        );
    }
    try {
        return await _migrateUnlocked(opts);
    } finally {
        installLock.release({ modelRoot });
    }
}

async function _migrateUnlocked(opts = {}) {
    const apply = opts.apply === true;
    const dryRun = opts.dryRun === true || !apply;
    const force = opts.force === true;
    const applied = [];
    const skipped = [];
    let markerWritten = false;
    let failedVerify = false;

    const read0 = _markerRead();

    // (vant#656) THE REFUSAL COMES FIRST - before --force, before any step
    // detect, before any write. A downgrade has no repair: the only party that
    // can migrate a v4 tree is the binary that wrote it.
    const newer0 = _downgradeVerdict(read0);
    if (newer0) {
        try {
            _emit('migration:refused', {
                reason: 'layout-downgrade', onDisk: newer0.onDisk,
                supported: newer0.supported, marker: MARKER_REL, timestamp: Date.now()
            });
        } catch (e) { /* telemetry: a bus fault must not mask the refusal */ }
        const errors = require('./error');
        throw new errors.VantError(newer0.message, {
            code: errors.CODES.E_LAYOUT_DOWNGRADE,
            retryable: false,
            details: {
                marker: MARKER_REL,
                onDisk: newer0.onDisk,
                supported: newer0.supported,
                remedy: newer0.remedy,
                dryRun
            }
        });
    }

    let markerEvidence = null;
    let snapshot = null;
    const markerBroken = read0.state === 'corrupt' || read0.state === 'unreadable';
    if (markerBroken) {
        // (round 58) A marker we cannot read is not a fresh tree. Re-running
        // every step over it claims a migration the tree may already have, and
        // rewriting it destroys the only copy of whatever went wrong. Refuse by
        // name in EVERY mode (a preview of magic numbers is not a plan);
        // `force` preserves the bytes first (and refuses if it cannot), then
        // migrates as if absent.
        if (!force) {
            const errors = require('./error');
            throw new errors.VantError(
                'layout marker ' + MARKER_REL + ' is ' + read0.state + ' (' + read0.reason + '); refusing to migrate over it. ' +
                'Move it aside to migrate again; the library option { force: true } keeps its bytes as .corrupt-<ts> evidence first.',
                {
                    code: 'E_LAYOUT_MARKER_CORRUPT', retryable: false,
                    details: { marker: MARKER_REL, state: read0.state, reason: read0.reason, detail: read0.detail }
                }
            );
        }
    }

    const marker0 = read0.state === 'ok' ? read0.marker : null;
    const markerV0 = marker0 ? marker0.version : 0;

    // (vant#655) SNAPSHOT AT THE FIRST WRITE, BEFORE IT. Lazy, so an `--apply`
    // with nothing pending copies nothing; the first write (a step, the marker,
    // or --force's marker evidence) is guarded by a verified snapshot that
    // throws before touching the tree.
    const ensureSnapshot = () => {
        if (dryRun || snapshot) return snapshot;
        snapshot = takeSnapshot();
        _emit('migration:snapshot-taken', {
            id: snapshot.id, dir: snapshot.dir, files: snapshot.files, bytes: snapshot.bytes, timestamp: Date.now()
        });
        if (markerBroken) {
            markerEvidence = _preserveMarkerEvidence(read0);
            _emit('migration:marker-corrupt', {
                marker: MARKER_REL, state: read0.state, reason: read0.reason, evidence: markerEvidence, timestamp: Date.now()
            });
        }
        return snapshot;
    };
    // --force's preserve is itself a write: it happens only after the snapshot.
    if (markerBroken) ensureSnapshot();

    for (const step of STEPS) {
        // (pass 120) Marker-supersedes (see status()): a settled marker
        // skips its era's steps entirely — apply() on already-imported
        // content re-fired the dropfiles step against the imported brain's
        // own state/ dir on every subsequent run.
        if (markerV0 >= step.version) {
            skipped.push({ id: step.id, reason: 'marker v' + markerV0 + ' supersedes' });
            continue;
        }
        const d = step.detect();
        if (!d.pending) { skipped.push({ id: step.id, reason: 'not pending' }); continue; }

        if (dryRun) {
            applied.push({ id: step.id, dryRun: true, plan: step.plan(opts) });
            continue;
        }

        let result;
        if (step.id === 'marker.write') {
            // marker last, carrying the ids actually applied this run
            ensureSnapshot();
            _writeMarker(applied.map(a => a.id));
            markerWritten = true;
            result = { wrote: true };
        } else {
            ensureSnapshot();
            result = step.apply(opts);
        }
        // A verify-bearing step that reports verified:false is a FAILED
        // migration, not a successful one: withhold the marker so the next
        // start re-runs detection/apply, and let migrate() report failure so
        // callers (start banner, exit codes) treat it as one. Without this,
        // one bad run writes the v3 marker and every retry is a silent no-op
        // with the brain still invisible.
        if (result && result.verified === false) {
            applied.push({ id: step.id, result });
            _emit('migration:applied', { id: step.id, result, timestamp: Date.now() });
            failedVerify = true;
            break;
        }
        applied.push({ id: step.id, result });
    }

    // Dry-run left nothing written; report what a real run would record
    if (dryRun && applied.length > 0) {
        return { ok: true, dryRun: true, preview: true, applied, skipped, markerWritten: false, markerEvidence, snapshot };
    }

    // If everything was already applied but the marker is missing (crashed
    // mid-migration previously), write it now so status() settles.
    if (!dryRun && !markerWritten && applied.length === 0) {
        const marker = _readMarker();
        if (!marker) {
            ensureSnapshot();
            _writeMarker(['(no-op)']);
        }
    }

    return { ok: !failedVerify, dryRun: false, preview: false, applied, skipped, failedVerify, markerEvidence, snapshot };
}

/**
 * (upgrade walk) `leftBehind` rides every status answer: a 0.8.4-era
 * models/v<version>/ tree is invisible to the v3 import, and an
 * operator asking "what does my upgrade need" must see it by name.
 */
function statusWithLeftovers() {
    const s = status();
    s.leftBehind = _leftovers();
    return s;
}

module.exports = {
    setProjectRoot,
    currentVersion,
    status: statusWithLeftovers,
    _statusRaw: status,
    markerState,
    migrate,
    takeSnapshot,
    listSnapshots,
    rollback,
    SNAPSHOT_ROOT_REL,
    SNAPSHOT_ROOTS,
    SNAPSHOT_MAX_BYTES,
    LAYOUT_VERSION,
    // exposed for tests
    _readMarker,
    _markerRead,
    _downgradeVerdict,
    brainPresence,
    writeRefusal,
    assertWritable,
    STEPS
};
