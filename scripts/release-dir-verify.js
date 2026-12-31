#!/usr/bin/env node
/**
 * release-dir-verify - grade a RELEASE DIRECTORY offline (vant#612).
 *
 * WHY: the cut is documented as an ordered list of steps, and three of them
 * run inside `.github/workflows/release.yml`. A step that is skipped leaves no
 * trace after the fact, so a release can be published without its SBOM, or with
 * an attestation that names different bytes than the tarball it ships, and no
 * consumer finds out until they verify. This script is the offline half of the
 * checklist: it grades the FILES a release publishes, with no network, no
 * token, and no registry.
 *
 * WHAT IT PROVES (each finding names the fix):
 *   1. PRESENCE   the tarball, the CycloneDX SBOM, SHA256SUMS, a provenance
 *                 (in-toto) statement and the release notes are all there.
 *   2. DIGESTS    every SHA256SUMS row is recomputed over the file it names;
 *                 the tarball and the SBOM must be listed.
 *   3. VERSION    the tarball filename, the SBOM's component version and the
 *                 expected version agree.
 *   4. BINDING    the provenance subject names the tarball AND carries its
 *                 sha256 - the attestation is about these bytes, not just
 *                 any bytes.
 *   5. NOTES      the notes name the version and are not empty.
 *   6. CONTAINMENT the directory is a flat set of regular files. A symlink
 *                 entry, a SHA256SUMS row that escapes the directory, a row
 *                 through a symlinked parent and a duplicate row are refused
 *                 by name (F_SYMLINK, F_SUMS_PATH_ESCAPE, F_SUMS_SYMLINK,
 *                 F_SUMS_DUPLICATE).
 *
 * WHAT IT DOES NOT CLAIM (stated, not papered over):
 *   - It does not verify a signature. Git tags are not signed (vant#539), so a
 *     signature file is OPTIONAL; when one is present it must be listed in
 *     SHA256SUMS (so it cannot be swapped), and its absence is reported,
 *     never counted as a signature check.
 *   - It does not inspect the tarball's CONTENTS. `scripts/verify-release.cjs`
 *     already owns that ladder (forbidden paths, served set == npm pack).
 *   - It does not judge whether the advisories were reconciled. That step is
 *     manual and the checklist page says so.
 *
 * USAGE
 *   node scripts/release-dir-verify.js <dir>                  # human summary
 *   node scripts/release-dir-verify.js <dir> --json           # machine result
 *   node scripts/release-dir-verify.js <dir> --version 0.8.6  # pin the version
 *   node scripts/release-dir-verify.js --help                 # show this usage
 *
 * EXIT  0 verified · 1 findings (named) · 2 cannot measure or bad usage (no
 *       directory, an empty one - an unmeasured release is never a pass).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const hashlib = require('../lib/hash');

const SUMS_NAMES = ['SHA256SUMS', 'sha256sums', 'SHA256SUMS.txt', 'sha256sums.txt'];
const NOTES_NAMES = ['notes.md', 'RELEASE_NOTES.md', 'release-notes.md'];

function parseArgs(argv) {
    const out = { dir: null, json: false, version: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') out.json = true;
        else if (a === '--version') {
            const v = argv[++i];
            if (!v || v.startsWith('-')) throw new Error('--version needs a value like 1.2.3');
            out.version = v;
        }
        else if (a === '--help' || a === '-h') out.help = true;
        else if (a.startsWith('--')) throw new Error('unknown flag: ' + a);
        else if (!out.dir) out.dir = a;
        else throw new Error('unexpected argument: ' + a + ' (one release directory at a time)');
    }
    if (out.version !== null && !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(out.version)) {
        throw new Error('--version must look like 1.2.3, got: ' + out.version);
    }
    return out;
}

function listDir(dir) {
    try {
        return fs.readdirSync(dir).sort();
    } catch (e) {
        return null;
    }
}

function bySuffix(files, suffixes) {
    return files.filter((f) => suffixes.some((s) => f.endsWith(s)));
}

function firstOf(files, names) {
    for (const n of names) if (files.includes(n)) return n;
    return null;
}

function readJson(file) {
    try {
        return { value: JSON.parse(fs.readFileSync(file, 'utf8')), error: null };
    } catch (e) {
        return { value: null, error: e.message };
    }
}

/** In-toto subjects from a statement or from a JSONL bundle. */
function subjectsOf(file) {
    const raw = fs.readFileSync(file, 'utf8');
    const docs = [];
    if (file.endsWith('.jsonl')) {
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t) continue;
            docs.push(JSON.parse(t));
        }
    } else {
        docs.push(JSON.parse(raw));
    }
    const subjects = [];
    for (const d of docs) {
        const list = d && Array.isArray(d.subject) ? d.subject : [];
        for (const s of list) subjects.push(s);
    }
    return subjects;
}

function versionFromTarball(name) {
    const m = /^(.*)-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\.tgz$/.exec(name);
    return m ? { pkg: m[1], version: m[2] } : null;
}

/**
 * Grade one release directory. Answer every finding, never throw: a file that
 * does not parse is a finding about that file.
 * @returns {{ok:boolean, exit:number, findings:Array, facts:Object}}
 */
function verifyDir(dir, opts = {}) {
    const findings = [];
    const facts = { signature: 'absent', provenance: 'absent' };
    const add = (code, message) => findings.push({ code, message });

    const entries = listDir(dir);
    if (entries === null) {
        return { ok: false, exit: 2, findings: [{ code: 'E_DIR', message: 'cannot read the release directory: ' + dir }], facts };
    }

    // A release directory is a flat set of regular files. A symlink entry is
    // refused by name before any byte is read: following one would let a
    // release verify bytes outside the directory (or a moved target after the
    // manifest was written). This is a finding, not a pass.
    const files = [];
    for (const name of entries) {
        let st;
        try {
            st = fs.lstatSync(path.join(dir, name));
        } catch (e) {
            add('F_ENTRY_UNREADABLE', 'cannot stat release entry ' + name + ': ' + e.message);
            continue;
        }
        if (st.isSymbolicLink()) {
            add('F_SYMLINK', 'release entry ' + name + ' is a symbolic link; a release directory must contain regular files, not links');
            continue;
        }
        if (!st.isFile()) {
            add('F_NON_FILE', 'release entry ' + name + ' is not a regular file');
            // Keep the name in files so a directory named SHA256SUMS or
            // notes.md still reaches the named readers below and reports its
            // unreadable finding instead of a bare nothing-to-measure exit.
        }
        files.push(name);
    }

    const tarballs = bySuffix(files, ['.tgz']);
    const sboms = bySuffix(files, ['.cdx.json', '.sbom.json']);
    const sumsName = firstOf(files, SUMS_NAMES);
    const notesName = firstOf(files, NOTES_NAMES);
    const provName = firstOf(files, ['provenance.json', 'attestation.json'])
        || bySuffix(files, ['.provenance.json', '.intoto.jsonl'])[0]
        || null;
    const signatures = bySuffix(files, ['.sig', '.sigstore', '.sigstore.json', '.bundle']);

    if (tarballs.length === 0 && sboms.length === 0 && !sumsName && !notesName && !provName) {
        return {
            ok: false,
            exit: 2,
            findings: [{ code: 'E_NOTHING', message: 'no tarball, SBOM, checksums, provenance or notes in ' + dir + ' (nothing to measure)' }],
            facts,
        };
    }

    if (tarballs.length === 0) add('F_TARBALL_MISSING', 'no .tgz tarball in the release directory');
    if (tarballs.length > 1) add('F_TARBALL_MULTIPLE', 'more than one tarball: ' + tarballs.join(', ') + ' (a release ships one)');

    const tarball = tarballs.length === 1 ? tarballs[0] : null;
    const parsed = tarball ? versionFromTarball(tarball) : null;
    const version = opts.version || (parsed && parsed.version) || null;
    if (!version) {
        add('F_VERSION_UNKNOWN', 'cannot derive the version from ' + (tarball || 'the directory') + '; pass --version');
    } else if (parsed && parsed.version !== version) {
        add('F_VERSION_MISMATCH', 'tarball ' + tarball + ' carries ' + parsed.version + ', expected ' + version);
    }

    let tarballDigest = null;
    if (tarball) {
        try {
            tarballDigest = hashlib.sha256(fs.readFileSync(path.join(dir, tarball)));
        } catch (e) {
            add('F_TARBALL_UNREADABLE', 'cannot read ' + tarball + ': ' + e.message);
        }
    }

    // ---- SBOM -------------------------------------------------------------
    let sbomVersion = null;
    if (sboms.length === 0) add('F_SBOM_MISSING', 'no CycloneDX SBOM (*.cdx.json or *.sbom.json) in the release directory');
    else if (sboms.length > 1) add('F_SBOM_MULTIPLE', 'more than one SBOM: ' + sboms.join(', '));
    else {
        const { value, error } = readJson(path.join(dir, sboms[0]));
        if (error) add('F_SBOM_UNREADABLE', 'SBOM ' + sboms[0] + ' does not parse: ' + error);
        else {
            const comp = (value && value.metadata && value.metadata.component) || {};
            sbomVersion = comp.version === undefined ? null : String(comp.version);
            if (value && value.bomFormat !== 'CycloneDX') {
                add('F_SBOM_FORMAT', 'SBOM ' + sboms[0] + ' is not CycloneDX (bomFormat=' + String(value && value.bomFormat) + ')');
            }
            if (!sbomVersion) add('F_SBOM_VERSION', 'SBOM ' + sboms[0] + ' has no metadata.component.version');
            else if (version && sbomVersion !== version) {
                add('F_VERSION_MISMATCH', 'SBOM ' + sboms[0] + ' says ' + sbomVersion + ', expected ' + version);
            }
        }
    }

    // ---- SHA256SUMS -------------------------------------------------------
    let sums = null;
    if (!sumsName) add('F_SUMS_MISSING', 'no SHA256SUMS file (nothing binds a file name to its bytes)');
    else {
        let sumsText = null;
        try {
            sumsText = fs.readFileSync(path.join(dir, sumsName), 'utf8');
        } catch (e) {
            add('F_SUMS_UNREADABLE', 'cannot read ' + sumsName + ': ' + e.message);
        }
        if (sumsText !== null) {
            sums = new Map();
            const rows = sumsText.split('\n');
            rows.forEach((line, i) => {
                const t = line.trim();
                if (!t || t.startsWith('#')) return;
                const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(t);
                if (!m) {
                    add('F_SUMS_BAD_LINE', sumsName + ' line ' + (i + 1) + ' is not "<sha256>  <file>": ' + t.slice(0, 80));
                    return;
                }
                const fileName = m[2].trim();
                if (sums.has(fileName)) {
                    add('F_SUMS_DUPLICATE', sumsName + ' lists ' + fileName + ' more than once; the manifest is ambiguous');
                    return;
                }
                sums.set(fileName, m[1].toLowerCase());
            });
            if (sums.size === 0) add('F_SUMS_EMPTY', sumsName + ' lists no files');

            const dirResolved = path.resolve(dir);
            for (const [name, want] of sums.entries()) {
                const p = path.resolve(dirResolved, name);
                const rel = path.relative(dirResolved, p);
                if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
                    add('F_SUMS_PATH_ESCAPE', sumsName + ' lists ' + name + ', which escapes the release directory');
                    continue;
                }
                // Check every parent component too: lstat on the final path
                // alone would follow a symlinked subdirectory out of the
                // release directory and read bytes behind it.
                const segments = rel.split(path.sep).filter(Boolean);
                let parent = dirResolved;
                let parentProblem = null;
                for (let si = 0; si < segments.length - 1; si++) {
                    parent = path.join(parent, segments[si]);
                    try {
                        const stParent = fs.lstatSync(parent);
                        if (stParent.isSymbolicLink()) { parentProblem = 'F_SUMS_SYMLINK'; break; }
                        if (!stParent.isDirectory()) { parentProblem = 'F_SUMS_NOT_FILE'; break; }
                    } catch (e) {
                        parentProblem = e && e.code === 'ENOENT' ? 'F_SUMS_MISSING_FILE' : 'F_SUMS_UNREADABLE';
                        break;
                    }
                }
                if (parentProblem) {
                    add(parentProblem, sumsName + ' lists ' + name + ', which traverses a symlink, non-directory or missing parent');
                    continue;
                }
                let st;
                try {
                    st = fs.lstatSync(p);
                } catch (e) {
                    if (e && e.code === 'ENOENT') {
                        add('F_SUMS_MISSING_FILE', sumsName + ' lists ' + name + ', which is not in the directory');
                    } else {
                        add('F_SUMS_UNREADABLE', 'cannot stat ' + name + ': ' + e.message);
                    }
                    continue;
                }
                if (st.isSymbolicLink()) {
                    add('F_SUMS_SYMLINK', sumsName + ' lists ' + name + ', which is a symbolic link');
                    continue;
                }
                if (!st.isFile()) {
                    add('F_SUMS_NOT_FILE', sumsName + ' lists ' + name + ', which is not a regular file');
                    continue;
                }
                let got;
                try {
                    got = hashlib.sha256(fs.readFileSync(p));
                } catch (e) {
                    add('F_SUMS_UNREADABLE', 'cannot read ' + name + ': ' + e.message);
                    continue;
                }
                if (got !== want) {
                    add('F_SUMS_MISMATCH', name + ' hashes to ' + got.slice(0, 16) + '..., ' + sumsName + ' says ' + want.slice(0, 16) + '... (the file changed after the manifest was written)');
                }
            }
            if (tarball && !sums.has(tarball)) add('F_TARBALL_NOT_LISTED', sumsName + ' does not list the tarball ' + tarball);
            if (sboms.length === 1 && !sums.has(sboms[0])) add('F_SBOM_NOT_LISTED', sumsName + ' does not list the SBOM ' + sboms[0]);
        }
    }

    // ---- provenance -------------------------------------------------------
    if (!provName) {
        add('F_PROVENANCE_MISSING', 'no provenance statement (provenance.json, attestation.json, *.provenance.json or *.intoto.jsonl)');
    } else {
        facts.provenance = 'present';
        let subjects;
        try {
            subjects = subjectsOf(path.join(dir, provName));
        } catch (e) {
            subjects = null;
            add('F_PROVENANCE_UNREADABLE', provName + ' does not parse: ' + e.message);
        }
        if (subjects) {
            if (subjects.length === 0) add('F_SUBJECT_MISSING', provName + ' carries no in-toto subject');
            else if (tarball && tarballDigest) {
                const named = subjects.filter((s) => s && (s.name === tarball || String(s.name || '').endsWith('/' + tarball)));
                if (named.length === 0) {
                    add('F_SUBJECT_NAME', provName + ' names ' + subjects.map((s) => String(s && s.name)).join(', ') + ', not the tarball ' + tarball);
                } else {
                    const bound = named.some((s) => s.digest && String(s.digest.sha256 || '').toLowerCase() === tarballDigest);
                    if (!bound) {
                        add('F_SUBJECT_DIGEST', provName + ' names ' + tarball + ' but its sha256 is not ' + tarballDigest.slice(0, 16) + '... (the attestation is about different bytes)');
                    }
                }
            }
        }
    }

    // ---- notes ------------------------------------------------------------
    if (!notesName) add('F_NOTES_MISSING', 'no release notes (notes.md, RELEASE_NOTES.md or release-notes.md)');
    else {
        let notes = null;
        try {
            notes = fs.readFileSync(path.join(dir, notesName), 'utf8');
        } catch (e) {
            add('F_NOTES_UNREADABLE', 'cannot read ' + notesName + ': ' + e.message);
        }
        if (notes !== null) {
            if (notes.trim().length === 0) add('F_NOTES_EMPTY', notesName + ' is empty');
            else if (version && !notes.includes(version)) add('F_NOTES_VERSION', notesName + ' never names ' + version);
        }
    }

    // ---- signatures (optional until #539 lands) ---------------------------
    if (signatures.length) {
        facts.signature = 'present';
        if (sums) {
            for (const sig of signatures) {
                if (!sums.has(sig)) add('F_SIGNATURE_UNLISTED', 'signature ' + sig + ' is not listed in ' + sumsName + ' (it can be swapped)');
            }
        }
    }

    const ok = findings.length === 0;
    return { ok, exit: ok ? 0 : 1, findings, facts, version };
}

const USAGE = 'usage: node scripts/release-dir-verify.js <dir> [--version X.Y.Z] [--json] [-h|--help]\n  exit 0 verified · 1 findings · 2 cannot measure or bad usage';

function main() {
    let args;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (e) {
        console.error('release-dir-verify: ' + e.message);
        console.error(USAGE);
        return 2;
    }
    if (args.help || !args.dir) {
        console.log(USAGE);
        return args.help ? 0 : 2;
    }

    const result = verifyDir(args.dir, { version: args.version });

    if (args.json) {
        console.log(JSON.stringify({
            ok: result.ok,
            exitCode: result.exit,
            dir: args.dir,
            version: result.version || null,
            facts: result.facts,
            findings: result.findings,
        }, null, 2));
        return result.exit;
    }

    console.log('\nRELEASE VERIFY: ' + args.dir + (result.version ? ' (version ' + result.version + ')' : ''));
    for (const f of result.findings) console.log('  FAIL ' + f.code + ': ' + f.message);
    if (result.exit === 2) {
        console.log('RELEASE VERIFY: cannot measure (exit 2) - this is never a pass\n');
        return 2;
    }
    console.log('  provenance: ' + result.facts.provenance);
    console.log('  signature: ' + result.facts.signature + (result.facts.signature === 'absent' ? ' (no signature file; git tags are not signed - vant#539; this line is not a signature check)' : ''));
    console.log('RELEASE VERIFY: ' + (result.ok ? 'verified, 0 findings' : result.findings.length + ' findings') + '\n');
    return result.exit;
}

if (require.main === module) process.exit(main());

module.exports = { verifyDir, parseArgs, versionFromTarball, subjectsOf };
