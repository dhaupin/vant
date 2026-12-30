#!/usr/bin/env node
'use strict';

/**
 * artifact-digest.js — a sha256 manifest for a job-to-job handoff (vant#676).
 *
 * WHY THIS EXISTS. A job that uploads an artifact and a job that downloads it
 * are two processes agreeing on bytes through a store neither of them owns.
 * The store is mutable inside a run (a re-upload, a clobber, another workflow
 * with the same token), so "the artifact named X" is not "the bytes the build
 * produced". The consuming job must compare a digest it was given BEFORE the
 * handoff with the bytes it received, or it signs whatever is sitting there.
 *
 * THE FORMAT IS sha256sum's, deliberately: `<64 hex>  <relative path>`, LF,
 * sorted by path. That makes an externally produced manifest readable by this
 * tool and this tool's manifest readable by `sha256sum -c`, which is one less
 * private format in the supply chain.
 *
 * WHAT IT REFUSES, and why each refusal is a finding and not a crash:
 *   - a manifest line that is not the sha256sum shape (exit 2: unmeasurable)
 *   - a path that is absolute, escapes the directory with `..`, or is empty
 *     (exit 1: a manifest is untrusted input; a hostile one must not read
 *     /etc/passwd and report it as "verified")
 *   - the same path listed twice (exit 1: two hashes, one file, no answer)
 *   - a missing file, a byte mismatch, and (with --strict) a file in the
 *     directory that the manifest does not name (exit 1 each, named)
 *
 * WHAT IT DOES NOT DO: it does not fetch, sign, attest or remember anything.
 * A digest in an attestation is somebody else's step; this tool answers the
 * one question the consuming job asks.
 *
 * Usage:
 *   node scripts/artifact-digest.js manifest <dir> [--only <rel>]... [--out <file>] [--json]
 *   node scripts/artifact-digest.js verify <dir> <manifest> [--strict] [--json]
 *
 * Exit: 0 all entries match, 1 a finding, 2 cannot measure (usage / unreadable
 * input / empty set).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MANIFEST_LINE = /^([0-9a-f]{64}) {2}(.+)$/;

const USAGE = [
    'usage: artifact-digest manifest <dir> [--only <rel>]... [--out <file>] [--json]',
    '       artifact-digest verify <dir> <manifest> [--strict] [--json]'
].join('\n');

function usage(message) {
    if (message) process.stderr.write('artifact-digest: ' + message + '\n');
    process.stderr.write(USAGE + '\n');
    process.exit(2);
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Text(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

/** Relative, forward-slash paths of every regular file under `dir`. */
function walk(dir, prefix) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
        else if (entry.isFile()) out.push(rel);
    }
    return out;
}

/** Refuse a manifest path that would escape the handoff directory. */
function safeRel(raw) {
    if (!raw || raw === '.') throw new Error('an empty path is not a file');
    if (path.isAbsolute(raw) || raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) {
        throw new Error('absolute path `' + raw + '`');
    }
    const norm = path.normalize(raw);
    if (norm === '..' || norm.startsWith('..' + path.sep)) {
        throw new Error('path `' + raw + '` escapes the handoff directory');
    }
    return norm.split(path.sep).join('/');
}

function parseArgs(argv) {
    const args = { _: [], only: [], out: null, json: false, strict: false };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--only') {
            const v = argv[++i];
            if (!v || String(v).startsWith('-')) usage('--only needs a relative path');
            args.only.push(v);
        } else if (a === '--out') {
            const v = argv[++i];
            if (!v || String(v).startsWith('-')) usage('--out needs a file path');
            args.out = v;
        } else if (a === '--json') {
            args.json = true;
        } else if (a === '--strict') {
            args.strict = true;
        } else if (a.startsWith('-')) {
            usage('unknown option ' + a);
        } else {
            args._.push(a);
        }
    }
    return args;
}

// ---------------------------------------------------------------- manifest ---

function cmdManifest(args) {
    if (args.strict) usage('--strict is only valid for verify');
    if (args._.length === 1) usage('manifest needs a directory');
    if (args._.length > 2) usage('manifest takes exactly one directory');
    const dir = args._[1];
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        process.stderr.write('artifact-digest: ' + dir + ' is not a directory\n');
        process.exit(2);
    }

    let files = walk(dir, '');
    if (args.only.length) {
        let wanted;
        try {
            wanted = args.only.map(safeRel);
        } catch (e) {
            usage(e.message);
        }
        const absent = wanted.filter((rel) => !files.includes(rel));
        if (absent.length) {
            process.stderr.write('artifact-digest: --only names a file that is not there: ' + absent.join(', ') + '\n');
            process.exit(2);
        }
        files = wanted;
    }
    files.sort();
    if (!files.length) {
        process.stderr.write('artifact-digest: no files under ' + dir + ' - an empty manifest cannot pin anything\n');
        process.exit(2);
    }

    const lines = files.map((rel) => sha256File(path.join(dir, rel)) + '  ' + rel);
    const text = lines.join('\n') + '\n';
    const digest = sha256Text(text);

    if (args.out) {
        fs.writeFileSync(args.out, text);
        process.stderr.write('artifact-digest: wrote ' + args.out + ' (' + files.length + ' file(s))\n');
    } else {
        process.stdout.write(text);
    }

    if (args.json) {
        process.stdout.write(JSON.stringify({ ok: true, dir, files: files.length, manifestSha256: digest, paths: files }) + '\n');
    }
}

// ------------------------------------------------------------------ verify ---

function cmdVerify(args) {
    if (args.only.length) usage('--only is only valid for manifest');
    if (args.out) usage('--out is only valid for manifest');
    if (args._.length < 3) usage('verify needs a directory and a manifest');
    if (args._.length > 3) usage('verify takes exactly a directory and a manifest');
    const dir = args._[1];
    const manifest = args._[2];

    let text;
    try {
        text = fs.readFileSync(manifest, 'utf8');
    } catch (e) {
        process.stderr.write('artifact-digest: cannot read the manifest ' + manifest + ': ' + e.message + '\n');
        process.exit(2);
    }
    if (!text.trim()) {
        process.stderr.write('artifact-digest: the manifest is empty - an empty pin verifies nothing\n');
        process.exit(2);
    }

    const findings = [];
    const entries = new Map();
    text.split('\n').forEach((line, idx) => {
        if (!line.trim()) return;
        const m = MANIFEST_LINE.exec(line);
        if (!m) {
            findings.push('line ' + (idx + 1) + ' is not a sha256sum line: ' + line.slice(0, 120));
            return;
        }
        let rel;
        try {
            rel = safeRel(m[2]);
        } catch (e) {
            findings.push('line ' + (idx + 1) + ': ' + e.message);
            return;
        }
        if (entries.has(rel)) {
            findings.push(rel + ' is listed more than once in the manifest');
            return;
        }
        entries.set(rel, m[1]);
    });

    for (const [rel, want] of entries) {
        const file = path.join(dir, rel);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
            findings.push(rel + ' is missing from the handoff directory');
            continue;
        }
        const got = sha256File(file);
        if (got !== want) {
            findings.push(rel + ' changed: manifest ' + want.slice(0, 12) + '..., handoff ' + got.slice(0, 12) + '...');
        }
    }

    if (args.strict) {
        const manifestReal = path.resolve(manifest);
        for (const rel of walk(dir, '')) {
            if (entries.has(rel)) continue;
            if (path.resolve(path.join(dir, rel)) === manifestReal) continue;
            findings.push(rel + ' is in the handoff directory but not in the manifest');
        }
    }

    const ok = findings.length === 0;
    if (args.json) {
        process.stdout.write(JSON.stringify({
            ok,
            dir,
            manifest,
            files: entries.size,
            manifestSha256: sha256Text(text),
            findings
        }) + '\n');
    } else if (ok) {
        process.stdout.write('artifact-digest: PASS ' + entries.size + ' file(s) match ' + manifest + '\n');
    } else {
        for (const f of findings) process.stderr.write('artifact-digest: FAIL ' + f + '\n');
    }
    process.exit(ok ? 0 : 1);
}

// -------------------------------------------------------------------- main ---

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
const command = parsed._[0];
if (command === 'manifest') cmdManifest(parsed);
else if (command === 'verify') cmdVerify(parsed);
else usage(command ? 'unknown command ' + command : 'no command');
