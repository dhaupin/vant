#!/usr/bin/env node
'use strict';

/**
 * evidence-bundle.js — hash a set of evidence artefacts and anchor the manifest
 * digest in the audit chain (vant#568).
 *
 * WHY THIS EXISTS. Several artefacts in this tree are called "evidence": the
 * capability matrix, the clause registry, the crashtest census, a release
 * tarball's digest. None of them carries a record of the bytes it had when a
 * reviewer looked at it, and nothing ties them to the trail that is meant to be
 * the record of what happened. So "the matrix says X" is a claim about a file
 * that can change after the claim is made.
 *
 * WHAT A BUNDLE IS. A manifest of `<sha256>  <path>` rows (sha256sum's format,
 * so `sha256sum -c` reads it) plus a JSON header that names the bundle, the
 * row count and the manifest's own digest. `build` also COPIES each artefact
 * under `artefacts/<path>`, so the bundle directory alone verifies on a clean
 * machine (vant#568). `verify` reads that copy first and falls back to the
 * tree, so a bundle built before the copy existed still verifies. A build also
 * writes `nonconformities.json`, the register snapshot a reviewer reads with
 * the bundle.
 *
 * `verify --strict` reads the LIVE nonconformity register: any row that is not
 * closed fails the bundle, and an integrity refusal opens a new dated row with
 * the typed code `E_EVIDENCE_BUNDLE_STRICT` (unless `--no-auto-nc`).
 *
 * THE ANCHOR. `build --anchor` appends one `evidence:bundle` row to the audit
 * ledger through `lib/audit.log`, carrying the manifest digest, the name, the
 * file count and the byte total. `verify --anchor` looks that row up and
 * compares. The ledger row is the durable half: the manifest file alone can be
 * rewritten with the artefact, the chain row cannot be changed without
 * breaking the chain (the digest of each row covers the previous one).
 *
 * WHAT IT REFUSES, and why each refusal is a finding and not a crash:
 *   - a path that is absolute, empty, or escapes the tree with `..` (a
 *     manifest and a CLI argument are both untrusted input)
 *   - the same path twice (two hashes, one file, no answer)
 *   - an empty set (a pin over nothing verifies nothing)
 *   - a missing artefact, a changed byte, a row count that disagrees with the
 *     header, or a manifest whose digest does not match its own rows
 *   - an anchor that does not exist, or one that names a different digest
 *
 * WHAT IT DOES NOT DO. It does not decide whether an artefact is GOOD, it does
 * not sign anything, and it does not prove the chain row was written by an
 * operator who could not rewrite the ledger. It pins bytes and it records the
 * pin; a signature over the anchor is a separate step.
 *
 * Usage:
 *   node scripts/evidence-bundle.js build <outDir> --name <id> <path>... [--anchor] [--nc-store <p>] [--json]
 *   node scripts/evidence-bundle.js verify <outDir> [--tree <dir>] [--anchor] [--strict] [--nc-store <p>] [--no-auto-nc] [--json]
 *
 * Exit: 0 clean, 1 a finding, 2 cannot measure (usage / unreadable input /
 * empty set).
 */

const fs = require('fs');
const path = require('path');

const hash = require(path.join(__dirname, '..', 'lib', 'hash'));

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_TEXT = 'manifest.sha256';
const MANIFEST_META = 'manifest.json';
const ARTEFACTS_DIR = 'artefacts';
const NC_SNAPSHOT = 'nonconformities.json';

const USAGE = [
    'usage: evidence-bundle build <outDir> --name <id> <path>... [--anchor] [--nc-store <p>] [--json]',
    '       evidence-bundle verify <outDir> [--tree <dir>] [--anchor] [--strict] [--nc-store <p>] [--no-auto-nc] [--json]'
].join('\n');

function usage(message) {
    if (message) process.stderr.write('evidence-bundle: ' + message + '\n');
    process.stderr.write(USAGE + '\n');
    process.exit(2);
}

/** One relative, forward-slash path, or a refusal. */
function safeRel(raw, label) {
    if (typeof raw !== 'string' || !raw.trim() || raw === '.') {
        throw new Error((label || 'a path') + ' is empty');
    }
    if (path.isAbsolute(raw) || raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) {
        throw new Error((label || 'a path') + ' `' + raw + '` is absolute');
    }
    const norm = path.normalize(raw);
    if (norm === '..' || norm.startsWith('..' + path.sep)) {
        throw new Error((label || 'a path') + ' `' + raw + '` escapes the tree');
    }
    return norm.split(path.sep).join('/');
}

function sha256File(file) {
    return hash.sha256(fs.readFileSync(file));
}

/** Relative paths of the files under `dir`, recursing, sorted. */
function walk(dir, prefix, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel, out);
        else if (entry.isFile()) out.push(rel);
    }
    return out;
}

/**
 * Resolve a tree-relative path WITHOUT following a symlink in any component.
 * Returns { full, stat }; stat is null when a component is missing or not a
 * directory. A symlink refuses: an evidence bundle must not read bytes outside
 * its tree through a link planted inside it.
 */
function _treeEntry(root, rel) {
    let cur = root;
    const parts = String(rel).split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
        cur = path.join(cur, parts[i]);
        let st;
        try { st = fs.lstatSync(cur); } catch (e) {
            if (e && e.code === 'ENOENT') return { full: cur, stat: null };
            throw e;
        }
        if (st.isSymbolicLink()) {
            throw new Error('`' + rel + '` is a symbolic link - evidence bundle paths must stay inside the tree');
        }
        if (i < parts.length - 1 && !st.isDirectory()) return { full: cur, stat: null };
        if (i === parts.length - 1) return { full: cur, stat: st };
    }
    return { full: cur, stat: null };
}

/** Expand one CLI argument into relative file paths under `tree`. */
function expand(tree, arg) {
    const rel = safeRel(arg, 'argument');
    const target = _treeEntry(tree, rel);
    if (!target.stat) throw new Error('`' + rel + '` is not in the tree');
    if (target.stat.isDirectory()) return walk(target.full, rel, []);
    if (!target.stat.isFile()) throw new Error('`' + rel + '` is not a regular file');
    return [rel];
}

function manifestText(rows) {
    return rows.map((r) => r.sha256 + '  ' + r.path).join('\n') + '\n';
}

/** The digest a bundle is known by: sha256 over its sorted sha256sum rows. */
function manifestDigest(rows) {
    return hash.sha256(manifestText(rows));
}

function parseArgs(argv) {
    const args = {
        _: [], name: null, anchor: false, json: false, tree: null,
        strict: false, ncStore: null, noAutoNc: false
    };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        const valueFor = (flag, label) => {
            const raw = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
            if (raw === undefined || raw === '' || (!a.includes('=') && String(raw).startsWith('-'))) {
                usage(flag + ' needs ' + label);
            }
            return raw;
        };
        if (a === '--name' || a.startsWith('--name=')) {
            args.name = valueFor('--name', 'an id');
        } else if (a === '--tree' || a.startsWith('--tree=')) {
            args.tree = valueFor('--tree', 'a directory');
        } else if (a === '--nc-store' || a.startsWith('--nc-store=')) {
            args.ncStore = valueFor('--nc-store', 'a path');
        } else if (a === '--anchor') {
            args.anchor = true;
        } else if (a === '--strict') {
            args.strict = true;
        } else if (a === '--no-auto-nc') {
            args.noAutoNc = true;
        } else if (a === '--json') {
            args.json = true;
        } else if (a.startsWith('-')) {
            usage('unknown option ' + a);
        } else {
            args._.push(a);
        }
    }
    return args;
}

/** Record one row in the audit chain. Answers the row's digest or null. */
function anchor(digest, meta) {
    const audit = require(path.join(__dirname, '..', 'lib', 'audit'));
    audit.log('evidence:bundle', {
        name: meta.name,
        manifestSha256: digest,
        files: meta.files,
        bytes: meta.bytes,
        builtAt: meta.builtAt
    });
    return digest;
}

/** The register options a verify/build uses (env and default live in the module). */
function ncOptions(args) {
    return args.ncStore ? { store: args.ncStore } : {};
}

/** The register snapshot: counts plus every row that is not closed. */
function nonconformitySnapshot(args) {
    const nc = require('./nonconformity');
    const store = nc.loadStore(ncOptions(args));
    return {
        counts: nc.counts(store.records),
        open: store.records.filter((r) => r.status !== 'closed')
    };
}

/** Find the newest anchored digest for `name` in the ledger. */
function readAnchor(name) {
    const audit = require(path.join(__dirname, '..', 'lib', 'audit'));
    const ledger = audit.getLedger();
    const rows = Array.isArray(ledger) ? ledger : (ledger && ledger.entries) || [];
    let found = null;
    for (const row of rows) {
        if (row && row.action === 'evidence:bundle' && row.data && row.data.name === name) found = row.data;
        else if (row && row.action === 'evidence:bundle' && !name) found = row.data;
    }
    return found;
}

// ------------------------------------------------------------------- build ---

function cmdBuild(args) {
    const outDir = args._[1];
    if (!outDir) usage('build needs an output directory');
    if (!args.name) usage('build needs --name <id>');
    const inputs = args._.slice(2);
    if (!inputs.length) usage('build needs at least one path');

    const tree = args.tree ? path.resolve(args.tree) : ROOT;
    const seen = new Set();
    const files = [];
    for (const arg of inputs) {
        for (const rel of expand(tree, arg)) {
            if (seen.has(rel)) throw new Error('`' + rel + '` is named twice - two hashes, one file');
            seen.add(rel);
            files.push(rel);
        }
    }
    files.sort();
    if (!files.length) {
        process.stderr.write('evidence-bundle: the set is empty - a pin over nothing verifies nothing\n');
        process.exit(2);
    }

    let bytes = 0;
    const rows = files.map((rel) => {
        const target = _treeEntry(tree, rel);
        if (!target.stat || !target.stat.isFile()) {
            throw new Error('`' + rel + '` is no longer a regular file in the tree');
        }
        const size = target.stat.size;
        bytes += size;
        return { path: rel, bytes: size, sha256: sha256File(target.full) };
    });
    const digest = manifestDigest(rows);
    const meta = {
        name: args.name,
        tree,
        files: rows.length,
        bytes,
        manifestSha256: digest,
        builtAt: new Date().toISOString(),
        rows
    };

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, MANIFEST_TEXT), manifestText(rows));
    fs.writeFileSync(path.join(outDir, MANIFEST_META), JSON.stringify(meta, null, 2) + '\n');

    // (vant#568 line 2) Copy the bytes IN, so copying this directory to a clean
    // machine is enough to verify. The manifest still names the tree-relative
    // path; the copy is an implementation detail of the bundle.
    for (const rel of files) {
        const target = _treeEntry(tree, rel);
        if (!target.stat || !target.stat.isFile()) {
            throw new Error('`' + rel + '` is no longer a regular file in the tree');
        }
        const dest = path.join(outDir, ARTEFACTS_DIR, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(target.full, dest);
    }

    // The reviewer's copy of the register travels with the evidence.
    try {
        fs.writeFileSync(path.join(outDir, NC_SNAPSHOT), JSON.stringify(nonconformitySnapshot(args), null, 2) + '\n');
    } catch (e) {
        process.stderr.write('evidence-bundle: cannot snapshot the nonconformity register: ' + e.message + '\n');
    }

    if (args.anchor) anchor(digest, meta);

    if (args.json) {
        process.stdout.write(JSON.stringify({ ok: true, name: args.name, dir: outDir, files: rows.length, bytes, manifestSha256: digest, anchored: args.anchor }) + '\n');
    } else {
        process.stdout.write('evidence-bundle: built "' + args.name + '" ' + rows.length + ' file(s), ' + bytes + ' bytes, digest ' + digest + (args.anchor ? ' (anchored)' : '') + '\n');
    }
}

// ------------------------------------------------------------------ verify ---

function cmdVerify(args) {
    const outDir = args._[1];
    if (!outDir) usage('verify needs a bundle directory');
    if (args._.length > 2) usage('verify takes one bundle directory (unexpected ' + args._[2] + ')');
    const textPath = path.join(outDir, MANIFEST_TEXT);
    const metaPath = path.join(outDir, MANIFEST_META);

    let meta;
    try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch (e) {
        process.stderr.write('evidence-bundle: cannot read ' + metaPath + ': ' + e.message + '\n');
        process.exit(2);
    }
    const rows = Array.isArray(meta.rows) ? meta.rows : [];
    if (!rows.length) {
        process.stderr.write('evidence-bundle: the manifest names no files - it pins nothing\n');
        process.exit(2);
    }

    const findings = [];
    const tree = args.tree ? path.resolve(args.tree) : (meta.tree || ROOT);

    // 1. The manifest must agree with itself.
    const recomputed = manifestDigest(rows);
    if (meta.manifestSha256 !== recomputed) {
        findings.push('the manifest digest does not match its own rows: header ' + String(meta.manifestSha256).slice(0, 12) + '..., rows ' + recomputed.slice(0, 12) + '...');
    }
    if (Number(meta.files) !== rows.length) {
        findings.push('the header names ' + meta.files + ' file(s), the rows name ' + rows.length);
    }
    let diskText = null;
    try {
        diskText = fs.readFileSync(textPath, 'utf8');
    } catch (e) {
        findings.push('cannot read ' + MANIFEST_TEXT + ': ' + e.message);
    }
    if (diskText !== null && diskText !== manifestText(rows)) {
        findings.push(MANIFEST_TEXT + ' does not match the rows in ' + MANIFEST_META);
    }

    // 2. Every row must name a real file with the recorded bytes.
    // A bundle that shipped copies must keep them: a deleted copy is a missing
    // artefact, not a reason to reach back to the tree. A bundle built before
    // copies existed has no `artefacts/` at all and reads its tree.
    const artefactsDir = path.join(outDir, ARTEFACTS_DIR);
    let hasCopies = false;
    try {
        const ast = fs.lstatSync(artefactsDir);
        if (ast.isSymbolicLink()) {
            findings.push(ARTEFACTS_DIR + ' is a symbolic link - bundle artefacts must stay inside the bundle');
        } else if (ast.isDirectory()) {
            hasCopies = true;
        } else {
            findings.push(ARTEFACTS_DIR + ' is not a directory');
        }
    } catch (e) {
        if (!e || e.code !== 'ENOENT') findings.push('cannot read ' + ARTEFACTS_DIR + ': ' + e.message);
    }
    const copyRoot = hasCopies ? artefactsDir : tree;
    const seen = new Set();
    let bytes = 0;
    for (const row of rows) {
        let rel;
        try {
            rel = safeRel(row && row.path, 'manifest row');
        } catch (e) {
            findings.push(e.message);
            continue;
        }
        if (seen.has(rel)) {
            findings.push(rel + ' is listed more than once');
            continue;
        }
        seen.add(rel);
        // Prefer the in-bundle copy (vant#568). A bundle built before copies
        // existed has no `artefacts/` directory, so it reads the tree it names.
        let target;
        try {
            target = _treeEntry(copyRoot, rel);
        } catch (e) {
            findings.push(e.message);
            continue;
        }
        if (!target.stat || !target.stat.isFile()) {
            findings.push(rel + ' is missing' + (hasCopies ? ' from the bundle' : ''));
            continue;
        }
        const got = sha256File(target.full);
        bytes += target.stat.size;
        if (got !== row.sha256) {
            findings.push(rel + ' changed: manifest ' + String(row.sha256).slice(0, 12) + '..., disk ' + got.slice(0, 12) + '...');
        }
    }

    // 3. The chain, when asked, must hold this digest.
    let anchored = null;
    if (args.anchor) {
        const row = readAnchor(meta.name);
        if (!row) findings.push('no evidence:bundle row for "' + meta.name + '" is in the audit chain');
        else {
            anchored = row.manifestSha256;
            if (row.manifestSha256 !== meta.manifestSha256) {
                findings.push('the chain anchors ' + String(row.manifestSha256).slice(0, 12) + '... but this manifest is ' + String(meta.manifestSha256).slice(0, 12) + '...');
            }
        }
    }

    // 4. The live nonconformity register, under --strict. An open row is a
    // finding ("a bundle over known failures is not evidence of control"), and
    // an integrity refusal opens a dated row so the failure is not transient.
    const integrityCount = findings.length;
    let nc = { counts: null, open: [] };
    let ncReadError = null;
    try {
        nc = nonconformitySnapshot(args);
    } catch (e) {
        ncReadError = e && e.message ? e.message : String(e);
    }
    let openedNc = null;
    if (args.strict) {
        if (ncReadError) findings.push('cannot read the nonconformity register: ' + ncReadError);
        for (const row of nc.open) {
            findings.push('open nonconformity ' + row.id + ' (' + row.status + '): ' + row.summary);
        }
        if (integrityCount > 0 && !ncReadError && !args.noAutoNc) {
            try {
                const ncModule = require('./nonconformity');
                openedNc = ncModule.open({
                    summary: 'evidence-bundle verify refused: ' + String(findings[0]).slice(0, 200),
                    owner: process.env.VANT_NC_OWNER || 'unassigned',
                    source: 'scripts/evidence-bundle.js',
                    clause: 'A.5.15',
                    code: 'E_EVIDENCE_BUNDLE_STRICT',
                    severity: 'major'
                }, ncOptions(args));
            } catch (e) {
                findings.push('cannot record the nonconformity: ' + (e && e.message ? e.message : String(e)));
            }
        }
    }

    const ok = findings.length === 0;
    const ncOut = {
        counts: nc.counts,
        open: nc.open.map((r) => ({ id: r.id, status: r.status, code: r.code || null, summary: r.summary })),
        opened: openedNc ? openedNc.id : null
    };
    if (args.json) {
        process.stdout.write(JSON.stringify({ ok, name: meta.name, dir: outDir, files: rows.length, bytes, manifestSha256: meta.manifestSha256, anchored, nonconformities: ncOut, findings }) + '\n');
    } else if (ok) {
        process.stdout.write('evidence-bundle: PASS "' + meta.name + '" ' + rows.length + ' file(s) match ' + meta.manifestSha256 + (args.anchor ? ' (anchored)' : '') + '\n');
    } else {
        for (const f of findings) process.stderr.write('evidence-bundle: FAIL ' + f + '\n');
    }
    process.exit(ok ? 0 : 1);
}

// -------------------------------------------------------------------- main ---

// Operator CLI: this script is an explicit entrypoint and needs read/write for
// the bundle and audit ledger. Libraries keep the default-deny posture.
try {
    require(path.join(__dirname, '..', 'lib', 'sandbox')).defaultSandbox
        .setCapabilities({ canRead: true, canWrite: true });
} catch (e) { /* sandbox unavailable: the gate will report the real refusal */ }

const parsed = parseArgs(process.argv.slice(2));
const command = parsed._[0];
try {
    if (command === 'build') cmdBuild(parsed);
    else if (command === 'verify') cmdVerify(parsed);
    else usage(command ? 'unknown command ' + command : 'no command');
} catch (e) {
    process.stderr.write('evidence-bundle: FAIL ' + (e && e.message ? e.message : String(e)) + '\n');
    process.exit(1);
}
