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
 * row count and the manifest's own digest. The artefacts are NOT copied: the
 * manifest pins the bytes where they live, and `verify` re-reads them.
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
 *   node scripts/evidence-bundle.js build <outDir> --name <id> <path>... [--anchor] [--json]
 *   node scripts/evidence-bundle.js verify <outDir> [--tree <dir>] [--anchor] [--json]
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

const USAGE = [
    'usage: evidence-bundle build <outDir> --name <id> <path>... [--anchor] [--json]',
    '       evidence-bundle verify <outDir> [--tree <dir>] [--anchor] [--json]'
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

/** Expand one CLI argument into relative file paths under `tree`. */
function expand(tree, arg) {
    const rel = safeRel(arg, 'argument');
    const full = path.join(tree, rel);
    if (!fs.existsSync(full)) throw new Error('`' + rel + '` is not in the tree');
    const stat = fs.statSync(full);
    if (stat.isDirectory()) return walk(full, rel, []);
    if (!stat.isFile()) throw new Error('`' + rel + '` is not a regular file');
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
    const args = { _: [], name: null, anchor: false, json: false, tree: null };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--name') {
            const v = argv[++i];
            if (!v) usage('--name needs an id');
            args.name = v;
        } else if (a === '--tree') {
            const v = argv[++i];
            if (!v) usage('--tree needs a directory');
            args.tree = v;
        } else if (a === '--anchor') {
            args.anchor = true;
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
        const full = path.join(tree, rel);
        const size = fs.statSync(full).size;
        bytes += size;
        return { path: rel, bytes: size, sha256: sha256File(full) };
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
        const full = path.join(tree, rel);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
            findings.push(rel + ' is missing');
            continue;
        }
        const got = sha256File(full);
        bytes += fs.statSync(full).size;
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

    const ok = findings.length === 0;
    if (args.json) {
        process.stdout.write(JSON.stringify({ ok, name: meta.name, dir: outDir, files: rows.length, bytes, manifestSha256: meta.manifestSha256, anchored, findings }) + '\n');
    } else if (ok) {
        process.stdout.write('evidence-bundle: PASS "' + meta.name + '" ' + rows.length + ' file(s) match ' + meta.manifestSha256 + (args.anchor ? ' (anchored)' : '') + '\n');
    } else {
        for (const f of findings) process.stderr.write('evidence-bundle: FAIL ' + f + '\n');
    }
    process.exit(ok ? 0 : 1);
}

// -------------------------------------------------------------------- main ---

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
