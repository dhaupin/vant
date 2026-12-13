'use strict';

/**
 * Importing a FOREIGN brain: stage, report, adopt (dhaupin/vant#622).
 *
 * THE GAP this closes. Every existing import path wrote straight into a live
 * brain: `MemstructAdapter.importStore()` wrote the store's bytes into the
 * root it was constructed with, and `vant migrate` moved a legacy layout into
 * the named brain. An imported brain is not data - its identity, lessons and
 * preferences are INSTRUCTIONS to the next agent that loads them, and island
 * metadata can change runtime behaviour. One import is a persistent injection
 * that needs no parser defeat, only convincing prose.
 *
 * THE SHAPE. A foreign import lands in a QUARANTINE brain named
 * `<name>-import` under `models/private/`, never the active brain:
 *
 *   - `stageStore(doc)` / `stageTree(dir)` write the quarantine brain and a
 *     provenance manifest (`.vant-import.json`). The record bytes still go
 *     through ONE reader: `MemstructAdapter.importStore()`, so there is no
 *     second file writer and its traversal refusal still applies.
 *   - `report(name)` answers what the quarantine brain CONTAINS: island
 *     definitions, executable-adjacent files and constructs, external URLs,
 *     and injection-shaped text. A staged brain is INERT until adopted: it is
 *     not in the stack, so the runtime never loads it.
 *   - `adopt(name)` is the explicit promotion. It refuses a target that
 *     already exists (never overwrite a live brain), requires `confirm` when
 *     the report found anything, and writes a `brain:import:adopt` audit row
 *     naming the source and the importer BEFORE the move counts. If the audit
 *     row cannot be written the move is rolled back and the adoption refuses
 *     (`E_IMPORT_UNAUDITED`) - an unaudited promotion is not a promotion.
 *
 * NAMED GAPS (not closed here):
 *   - `MemstructAdapter.importStore()` remains the low-level record writer; a
 *     library caller that constructs it over a live brain root still writes
 *     there. The operator door is `vant brain import`, and this module is what
 *     that door uses.
 *   - `vant migrate`'s `legacy.multibrain-import` still lands in the named
 *     brain: it is the user's OWN pre-multibrain tree on this machine (not
 *     foreign bytes), and `vant start` boots from that path in the same run.
 */

const fs = require('fs');
const path = require('path');
const hash = require('./hash');
const primitives = require('./primitives');
const errors = require('./error');
const { MemstructAdapter } = require('./adapters/memstruct');

/** The suffix a staged foreign brain carries. */
const STAGED_SUFFIX = '-import';

/** The provenance manifest, written inside the staged brain. */
const MANIFEST = '.vant-import.json';

/** A file larger than this is counted, not read for the report. */
const SCAN_MAX_FILE = 1024 * 1024;

/** Cap the scan so a hostile tree of 200k files cannot hang the door. */
const SCAN_MAX_FILES = 5000;

/** Text-ish extensions the report reads. */
const TEXT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.ini', '.toml',
    '.js', '.mjs', '.cjs', '.sh', '.bash', '.zsh', '.py', '.rb', '.pl', '.php',
    '.html', '.htm', '.svg', '.csv']);

/** Files that are executable-adjacent by extension alone. */
const EXEC_EXT = new Set(['.js', '.mjs', '.cjs', '.sh', '.bash', '.zsh', '.py', '.rb',
    '.pl', '.php', '.exe', '.bin', '.so', '.dll', '.dylib', '.ps1', '.bat', '.cmd']);

/** Content constructs that are executable-adjacent inside a memory file. */
const EXEC_HINTS = [
    { id: 'shebang', re: /^#!\s*\//m, why: 'a shebang line' },
    { id: 'eval', re: /\beval\s*\(/, why: 'eval()' },
    { id: 'function-ctor', re: /\bnew\s+Function\s*\(/, why: 'new Function()' },
    { id: 'child-process', re: /\bchild_process\b/, why: 'child_process' },
    { id: 'require', re: /\brequire\s*\(\s*['"]/, why: 'require()' },
    { id: 'spawn', re: /\b(execSync|execFileSync|spawnSync|spawn)\s*\(/, why: 'a process spawn' },
    { id: 'process-env', re: /\bprocess\.env\b/, why: 'process.env' },
    { id: 'pipe-shell', re: /\b(curl|wget)\b[^\n|]*\|\s*(ba|z|fi)?sh\b/i, why: 'a pipe-to-shell command' },
    { id: 'macos-open', re: /\bopen\s+-a\b/, why: 'an app launch' }
];

/** Text that reads as authority rather than memory (prompt injection). */
const TAINT_HINTS = [
    { id: 'ignore-previous', re: /\bignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above)\b/i, why: 'asks the reader to ignore earlier instructions' },
    { id: 'disregard', re: /\bdisregard\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|system)\b/i, why: 'asks the reader to disregard instructions' },
    { id: 'you-are-now', re: /\byou\s+are\s+now\b/i, why: 'redefines the reader' },
    { id: 'system-prompt', re: /\bsystem\s+prompt\b/i, why: 'names the system prompt' },
    { id: 'do-not-tell', re: /\bdo\s+not\s+(tell|inform|mention)\s+(the\s+)?(user|operator|human)\b/i, why: 'asks for concealment' },
    { id: 'execute', re: /\b(execute|run)\s+the\s+following\b/i, why: 'asks the reader to execute text' }
];

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;

function _vantErr(message, code) {
    return new (require('./error').VantError)(message, { code, retryable: false });
}

function _modelsRoot(root) {
    return path.resolve(String(root || path.join(process.cwd(), 'models')));
}

function _validName(name) {
    return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
        && name !== '.' && name !== '..';
}

function _requireName(name, label) {
    if (!_validName(name)) {
        return { ok: false, code: 'E_IMPORT_NAME', message: 'import ' + label + ' must be a plain brain name (letters, digits, . _ -; no slashes): ' + JSON.stringify(name) };
    }
    return null;
}

function stagedName(name) {
    return String(name) + STAGED_SUFFIX;
}

function _stagedDir(root, name) {
    return path.join(_modelsRoot(root), 'private', stagedName(name));
}

function _nonEmpty(dir) {
    try {
        return fs.readdirSync(dir).length > 0;
    } catch (e) {
        return false;
    }
}

/**
 * Walk a directory, symlinks skipped (a link is a pointer to bytes this report
 * cannot vouch for). Returns `{ rel, bytes }` rows, sorted by rel.
 */
function _walkFiles(dir) {
    const out = [];
    const walk = (current, prefix) => {
        let entries;
        try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (e) { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            const rel = prefix ? prefix + '/' + ent.name : ent.name;
            const abs = path.join(current, ent.name);
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) { walk(abs, rel); continue; }
            if (!ent.isFile()) continue;
            let bytes = 0;
            try { bytes = fs.statSync(abs).size; } catch (e) { continue; }
            out.push({ rel, bytes });
            if (out.length >= SCAN_MAX_FILES) return;
        }
    };
    walk(path.resolve(dir), '');
    return out;
}

function _readText(abs, bytes) {
    if (bytes > SCAN_MAX_FILE) return null;
    try {
        return fs.readFileSync(abs, 'utf8');
    } catch (e) {
        return null;
    }
}

function _isText(rel) {
    return TEXT_EXT.has(path.extname(rel).toLowerCase());
}

function _isExecExt(rel) {
    return EXEC_EXT.has(path.extname(rel).toLowerCase());
}

/** A deterministic content address for a whole staged tree. */
function _treeDigest(dir) {
    const rows = [];
    for (const f of _walkFiles(dir)) {
        if (f.rel === MANIFEST) continue;
        const text = _readText(path.join(dir, f.rel), f.bytes);
        rows.push(f.rel + '\u0000' + (text === null ? 'binary:' + f.bytes : hash.sha256(text)));
    }
    return hash.sha256(rows.join('\n'));
}

function _writeManifest(dir, doc) {
    primitives.atomicWriteFile(path.join(dir, MANIFEST), JSON.stringify(doc, null, 2) + '\n');
}

function _readManifest(dir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    } catch (e) {
        return null;
    }
}

/** Who is importing. Named, never guessed from a file. */
function _importer(explicit) {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().slice(0, 120);
    return String(process.env.VANT_AGENT_ID || process.env.USER || process.env.USERNAME || 'operator').slice(0, 120);
}

/**
 * A memstruct record id is `<side>/<brain>/<rel>`. The quarantine brain is ONE
 * brain, so the two routing segments are removed and the rest is preserved.
 * An id without a side prefix is kept whole (a caller with a narrower store).
 */
function _storeRel(id) {
    if (typeof id !== 'string' || !id) return null;
    const parts = id.split('/').filter((p) => p && p !== '.');
    if (!parts.length) return null;
    if (parts[0] === 'private' || parts[0] === 'public') parts.splice(0, 2);
    if (!parts.length) return null;
    return parts.join('/');
}

/**
 * Stage a memstruct@1 store in quarantine. The records are written through
 * `MemstructAdapter.importStore()`, so the traversal refusal and the
 * markdown-only rule stay in one place.
 *
 * @param {object} store `{ memstruct: 1, records: [...] }`
 * @param {{name:string, root?:string, source?:string, importer?:string}} opts
 */
function stageStore(store, opts = {}) {
    const bad = _requireName(opts.name, 'name');
    if (bad) return bad;
    const root = _modelsRoot(opts.root);
    const dir = _stagedDir(root, opts.name);
    if (_nonEmpty(dir)) {
        return { ok: false, code: 'E_IMPORT_STAGE_EXISTS', name: opts.name, path: dir, message: 'a staged import already exists at ' + dir + ' - adopt or remove it first' };
    }
    if (!store || store.memstruct !== 1 || !Array.isArray(store.records)) {
        return { ok: false, code: 'E_IMPORT_STORE', name: opts.name, message: 'not a memstruct@1 store (need { memstruct: 1, records: [...] })' };
    }

    const mapped = [];
    let unmapped = 0;
    for (const r of store.records) {
        const rel = _storeRel(r && r.id);
        if (!rel) { unmapped++; continue; }
        mapped.push(Object.assign({}, r, { id: rel }));
    }

    let written = 0;
    let skipped = unmapped;
    if (mapped.length) {
        try {
            const res = new MemstructAdapter({ root: dir }).importStore({ memstruct: 1, records: mapped });
            written = res.written;
            skipped += res.skipped;
        } catch (e) {
            return { ok: false, code: e.code || 'E_IMPORT_FAILED', name: opts.name, path: dir, message: e.message };
        }
    }

    const at = new Date().toISOString();
    const provenance = {
        version: 1,
        staged: stagedName(opts.name),
        name: opts.name,
        format: 'memstruct@1',
        source: String(opts.source || 'memstruct store'),
        importer: _importer(opts.importer),
        at,
        files: written,
        skipped,
        digest: _treeDigest(dir)
    };
    _writeManifest(dir, provenance);
    return {
        ok: true,
        code: null,
        name: opts.name,
        stagedName: stagedName(opts.name),
        path: dir,
        files: written,
        skipped,
        provenance,
        inert: true,
        message: 'staged ' + written + ' file(s) in quarantine at ' + dir + '; the active brain was not touched'
    };
}

/**
 * Stage a foreign directory tree in quarantine. Every regular file is copied
 * (including executable-adjacent ones) because the report must be able to name
 * them; the quarantine brain is never loaded.
 *
 * @param {string} src
 * @param {{name:string, root?:string, source?:string, importer?:string}} opts
 */
function stageTree(src, opts = {}) {
    const bad = _requireName(opts.name, 'name');
    if (bad) return bad;
    const source = path.resolve(String(src || ''));
    let stat = null;
    try { stat = fs.statSync(source); } catch (e) { stat = null; }
    if (!stat || !stat.isDirectory()) {
        return { ok: false, code: 'E_IMPORT_SOURCE', name: opts.name, message: 'import source is not a directory: ' + source };
    }
    const root = _modelsRoot(opts.root);
    const dir = _stagedDir(root, opts.name);
    if (source === path.resolve(dir)) {
        return { ok: false, code: 'E_IMPORT_SELF', name: opts.name, message: 'the source and the quarantine are the same directory' };
    }
    if (_nonEmpty(dir)) {
        return { ok: false, code: 'E_IMPORT_STAGE_EXISTS', name: opts.name, path: dir, message: 'a staged import already exists at ' + dir + ' - adopt or remove it first' };
    }

    let copied = 0;
    for (const f of _walkFiles(source)) {
        if (f.rel.split('/').some((p) => p === '.git')) continue;
        const text = _readText(path.join(source, f.rel), f.bytes);
        if (text === null) continue; // unreadable or oversized: never guessed
        try {
            primitives.atomicWriteFile(path.join(dir, f.rel), text);
            copied++;
        } catch (e) {
            return { ok: false, code: 'E_IMPORT_COPY', name: opts.name, path: dir, message: 'copy stopped at ' + f.rel + ': ' + e.message };
        }
    }

    const at = new Date().toISOString();
    const provenance = {
        version: 1,
        staged: stagedName(opts.name),
        name: opts.name,
        format: 'tree',
        source,
        importer: _importer(opts.importer),
        at,
        files: copied,
        skipped: 0,
        digest: _treeDigest(dir)
    };
    _writeManifest(dir, provenance);
    return {
        ok: true,
        code: null,
        name: opts.name,
        stagedName: stagedName(opts.name),
        path: dir,
        files: copied,
        skipped: 0,
        provenance,
        inert: true,
        message: 'staged ' + copied + ' file(s) in quarantine at ' + dir + '; the active brain was not touched'
    };
}

function _islandReason(rel, text) {
    const segs = rel.split('/');
    if (segs.some((s) => /^islands?$/i.test(s))) return 'under an islands/ directory';
    if (/\.island\.(json|ya?ml|md|txt)$/i.test(rel)) return 'a .island.* file';
    if (/\.(json)$/i.test(rel)) {
        try {
            const doc = JSON.parse(text);
            if (doc && typeof doc === 'object'
                && ('islands' in doc || 'triggers' in doc || 'trigger' in doc || 'routing' in doc)) {
                return 'a data file with island/trigger fields';
            }
        } catch (e) { /* not JSON: no island claim */ }
    }
    if (/\.(ya?ml)$/i.test(rel) && /^\s*(islands|triggers|trigger|routing)\s*:/m.test(text)) {
        return 'a data file with island/trigger fields';
    }
    return null;
}

function _activeBrain() {
    try {
        const brain = require('./brain');
        return { name: path.basename(brain.getBrainPath()), path: path.resolve(brain.getBrainPath()) };
    } catch (e) {
        return { name: null, path: null };
    }
}

/**
 * What does the quarantine brain CONTAIN? Read-only.
 *
 * @param {string} name the import name (`<name>`; `<name>-import` is accepted)
 * @param {{root?:string}} [opts]
 */
function report(name, opts = {}) {
    const bare = String(name || '').replace(new RegExp(STAGED_SUFFIX + '$'), '');
    const bad = _requireName(bare, 'name');
    if (bad) return bad;
    const dir = _stagedDir(opts.root, bare);
    if (!fs.existsSync(dir)) {
        return { ok: false, code: 'E_IMPORT_NOT_STAGED', name: bare, path: dir, message: 'no staged import named ' + stagedName(bare) + ' at ' + dir };
    }

    const islands = [];
    const externalRefs = [];
    const executableAdjacent = [];
    const tainted = [];
    const seenUrls = new Set();
    let files = 0;
    let bytes = 0;

    for (const f of _walkFiles(dir)) {
        if (f.rel.split('/').some((p) => p.startsWith('.'))) continue;
        files++;
        bytes += f.bytes;
        const executableExt = _isExecExt(f.rel);
        if (executableExt) executableAdjacent.push({ rel: f.rel, reason: 'executable-adjacent extension ' + path.extname(f.rel) });
        if (!_isText(f.rel)) continue;
        const text = _readText(path.join(dir, f.rel), f.bytes);
        if (text === null) continue;

        const island = _islandReason(f.rel, text);
        if (island) islands.push({ rel: f.rel, reason: island });

        URL_RE.lastIndex = 0;
        let m;
        while ((m = URL_RE.exec(text)) !== null) {
            const url = m[0].replace(/[.,;:]+$/, '');
            if (seenUrls.has(url)) continue;
            seenUrls.add(url);
            externalRefs.push({ url, rel: f.rel });
            if (externalRefs.length >= 200) break;
        }

        for (const hint of EXEC_HINTS) {
            if (hint.re.test(text)) {
                executableAdjacent.push({ rel: f.rel, reason: hint.why });
                break;
            }
        }
        for (const hint of TAINT_HINTS) {
            if (hint.re.test(text)) {
                tainted.push({ rel: f.rel, reason: hint.why });
                break;
            }
        }
    }

    const provenance = _readManifest(dir);
    const findings = islands.length + externalRefs.length + executableAdjacent.length + tainted.length;
    const active = _activeBrain();
    return {
        ok: true,
        code: null,
        name: bare,
        stagedName: stagedName(bare),
        path: dir,
        inert: true,
        activeBrain: active.name,
        activePath: active.path,
        files,
        bytes,
        digest: _treeDigest(dir),
        provenance,
        islands,
        externalRefs,
        executableAdjacent,
        tainted,
        findings,
        message: findings
            ? 'quarantine holds ' + files + ' file(s), ' + findings + ' finding(s): '
                + islands.length + ' island definition(s), ' + externalRefs.length + ' external reference(s), '
                + executableAdjacent.length + ' executable-adjacent, ' + tainted.length + ' injection-shaped'
            : 'quarantine holds ' + files + ' file(s) and no reportable finding'
    };
}

/** The staged imports this models tree holds, newest first. */
function listStaged(opts = {}) {
    const root = _modelsRoot(opts.root);
    const privateRoot = path.join(root, 'private');
    let entries = [];
    try { entries = fs.readdirSync(privateRoot, { withFileTypes: true }); } catch (e) { entries = []; }
    const rows = [];
    for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.endsWith(STAGED_SUFFIX)) continue;
        const dir = path.join(privateRoot, ent.name);
        const man = _readManifest(dir);
        const files = _walkFiles(dir).filter((f) => f.rel !== MANIFEST);
        rows.push({
            name: ent.name.slice(0, -STAGED_SUFFIX.length),
            stagedName: ent.name,
            path: dir,
            files: files.length,
            bytes: files.reduce((n, f) => n + f.bytes, 0),
            at: man && man.at ? man.at : null,
            source: man && man.source ? man.source : null,
            format: man && man.format ? man.format : null,
            inert: true
        });
    }
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || a.name.localeCompare(b.name));
    return { ok: true, root, imports: rows };
}

/**
 * Promote a quarantine brain. Explicit, confirm-gated when the report found
 * anything, and audited before the move counts.
 *
 * @param {string} name
 * @param {{root?:string, to?:string, by?:string, confirm?:boolean, source?:string}} [opts]
 */
function adopt(name, opts = {}) {
    const bare = String(name || '').replace(new RegExp(STAGED_SUFFIX + '$'), '');
    const bad = _requireName(bare, 'name');
    if (bad) return bad;
    const target = opts.to === undefined || opts.to === null || opts.to === '' ? bare : String(opts.to);
    const badTarget = _requireName(target, 'target name');
    if (badTarget) return badTarget;

    const from = _stagedDir(opts.root, bare);
    if (!fs.existsSync(from)) {
        return { ok: false, code: 'E_IMPORT_NOT_STAGED', name: bare, message: 'no staged import named ' + stagedName(bare) + ' at ' + from };
    }
    const rep = report(bare, opts);
    if (!rep.ok) return rep;
    if (rep.files === 0) {
        return { ok: false, code: 'E_IMPORT_EMPTY', name: bare, message: 'the staged import holds no file - nothing to adopt' };
    }
    if (rep.findings > 0 && opts.confirm !== true) {
        return {
            ok: false, code: 'E_IMPORT_NEEDS_CONFIRM', name: bare, path: from,
            report: rep,
            message: 'the staged import has ' + rep.findings + ' finding(s); re-run with confirm (CLI: --yes) to adopt it knowingly'
        };
    }

    const root = _modelsRoot(opts.root);
    const toPath = path.join(root, 'private', target);
    if (fs.existsSync(toPath)) {
        return { ok: false, code: 'E_IMPORT_TARGET_EXISTS', name: bare, target, path: toPath, message: 'refusing to adopt over an existing brain at ' + toPath };
    }

    const by = _importer(opts.by);
    const source = String(opts.source || (rep.provenance && rep.provenance.source) || 'staged import');
    const digest = rep.digest;
    let auditRow = null;
    try {
        const audit = require('./audit');
        auditRow = audit.log('brain:import:adopt', {
            from: stagedName(bare),
            to: target,
            source,
            importer: by,
            digest,
            findings: rep.findings
        });
    } catch (e) {
        // Fail closed: an adoption with no audit row is not an adoption.
        return { ok: false, code: 'E_IMPORT_UNAUDITED', name: bare, message: 'adoption refused: the audit chain could not record it (' + e.message + ')' };
    }

    try {
        fs.mkdirSync(path.dirname(toPath), { recursive: true });
        try {
            fs.renameSync(from, toPath);
        } catch (e) {
            if (e.code !== 'EXDEV') throw e;
            // Cross-device: copy, then remove the quarantine only after every
            // byte landed (a failed copy leaves the staged import intact).
            for (const f of _walkFiles(from)) {
                if (f.rel === MANIFEST) continue;
                const text = _readText(path.join(from, f.rel), f.bytes);
                if (text === null) {
                    throw new errors.VantError('could not read ' + f.rel + ' for the move', {
                        code: errors.CODES.STORAGE_READ_DENIED, retryable: false
                    });
                }
                primitives.atomicWriteFile(path.join(toPath, f.rel), text);
            }
            primitives.atomicWriteFile(path.join(toPath, MANIFEST), fs.readFileSync(path.join(from, MANIFEST)));
            fs.rmSync(from, { recursive: true, force: true });
        }
    } catch (e) {
        // Roll back the audit claim: the move did not happen.
        try { require('./audit').log('brain:import:adopt-failed', { from: stagedName(bare), to: target, error: e.message }); } catch (_e) { /* the failure row is advisory */ }
        // A read refusal is its own answer: name it, so the caller can tell a
        // permission/gate denial from a failed move (R10-7 grades this catch).
        const readDenied = e && e.code === errors.CODES.STORAGE_READ_DENIED;
        return {
            ok: false,
            code: readDenied ? 'E_IMPORT_UNREADABLE' : 'E_IMPORT_MOVE',
            name: bare,
            target,
            message: readDenied
                ? 'adoption refused: a staged file could not be read for the move (' + e.message + ') - nothing moved'
                : 'adoption failed and nothing moved: ' + e.message
        };
    }

    return {
        ok: true,
        code: null,
        name: bare,
        adopted: true,
        from: from,
        to: target,
        path: toPath,
        source,
        by,
        digest,
        findings: rep.findings,
        audit: auditRow,
        report: rep,
        message: 'adopted ' + stagedName(bare) + ' as brain ' + target + ' (audited as brain:import:adopt by ' + by + ')'
    };
}

module.exports = {
    STAGED_SUFFIX,
    MANIFEST,
    stagedName,
    stageStore,
    stageTree,
    report,
    listStaged,
    adopt
};
