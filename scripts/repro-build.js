#!/usr/bin/env node
/**
 * Reproducible-build check (vant#542).
 *
 * THE GAP: provenance proves WHO built an artifact; reproducibility proves
 * WHAT was built. Nothing here measured the second one, so "trust the builder"
 * was the only posture available - a compromised toolchain or a nondeterministic
 * pack step would leave no trace a consumer could check.
 *
 * THE RULE: export the same commit into two clean directories and run `npm
 * pack` in each, exactly as a release does. The two tarballs must hash to the
 * same SHA-256. A mismatch prints BOTH digests and exits 1, because a digest
 * nobody can reproduce is a claim, not evidence.
 *
 * Measured on this tree (2026-12-14, node 22, npm 11): two clean packs of
 * 7eef2e24 both hashed 328b9227b66b28ebdedf9f4e0902dd456eb9b1f89549b4ce6aa857829c08af9f.
 *
 * WHAT THIS DOES NOT COVER: the Docker image. Its base digest and layer
 * ordering are a separate recipe (the issue names it as the follow-up), and
 * this script does not pretend to grade it.
 *
 *   node scripts/repro-build.js                 # compare two clean builds of HEAD
 *   node scripts/repro-build.js --ref <sha>     # compare a committed ref
 *   node scripts/repro-build.js --json          # one machine row
 *   node scripts/repro-build.js --keep          # leave both trees for a look
 *
 * Exit 0: identical. Exit 1: mismatch (both digests printed). Exit 2: usage,
 * a git/exec failure, or a build that could not be made at all.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function argOf(argv, name, fallback) {
    const i = argv.indexOf(name);
    if (i === -1) return fallback;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
}

/** A git ref is a narrow alphabet; anything else is a shell accident waiting. */
function safeRef(ref) {
    return typeof ref === 'string' && /^[A-Za-z0-9._\/-]{1,200}$/.test(ref) && !ref.includes('..');
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Export one ref into a fresh directory. A clean tree is the whole point. */
function exportTree(ref, dir) {
    const archive = spawnSync('git', ['archive', '--format=tar', ref], {
        cwd: ROOT,
        timeout: 120000,
        maxBuffer: 1024 * 1024 * 512
    });
    if (archive.error || archive.status !== 0) {
        throw new Error('git archive ' + ref + ' failed: ' +
            String((archive.error && archive.error.message) || archive.stderr || '').trim());
    }
    const untar = spawnSync('tar', ['-x', '-C', dir], {
        input: archive.stdout,
        timeout: 120000,
        maxBuffer: 1024 * 1024 * 512
    });
    if (untar.error || untar.status !== 0) {
        throw new Error('tar failed: ' +
            String((untar.error && untar.error.message) || untar.stderr || '').trim());
    }
}

/** `npm pack` in a clean tree; answers { file, digest }. */
function packOnce(dir) {
    const res = spawnSync('npm', ['pack', '--pack-destination', dir], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 240000,
        maxBuffer: 1024 * 1024 * 64
    });
    if (res.status !== 0) {
        throw new Error('npm pack failed in ' + dir + ': ' + String(res.stderr || res.stdout || '').trim().split('\n').slice(-3).join(' '));
    }
    const tarballs = fs.readdirSync(dir).filter((f) => f.endsWith('.tgz'));
    if (tarballs.length !== 1) {
        throw new Error('expected exactly one tarball in ' + dir + ', found ' + tarballs.length);
    }
    const file = path.join(dir, tarballs[0]);
    return { name: tarballs[0], file, digest: sha256File(file) };
}

function build(ref) {
    const dirs = [0, 1].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'vant-repro-')));
    try {
        for (const dir of dirs) exportTree(ref, dir);
        const builds = dirs.map((dir) => packOnce(dir));
        return {
            ref,
            tarball: builds[0].name,
            digests: builds.map((b) => b.digest),
            dirs,
            ok: builds[0].name === builds[1].name && builds[0].digest === builds[1].digest
        };
    } catch (e) {
        for (const dir of dirs) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
        }
        throw e;
    }
}

function main() {
    const argv = process.argv.slice(2);
    const json = argv.includes('--json');
    const keep = argv.includes('--keep');
    const ref = argOf(argv, '--ref', 'HEAD');

    if (!safeRef(ref)) {
        console.error('repro-build: refusing ref "' + ref + '" (letters, digits, . _ / - only)');
        process.exit(2);
    }

    let out;
    try {
        out = build(ref);
    } catch (e) {
        console.error('repro-build: ' + (e && e.message ? e.message : String(e)));
        process.exit(2);
    }

    const npmVersion = probeNpmVersion();
    const nodeVersion = process.version;
    const row = {
        ok: out.ok,
        ref: out.ref,
        tarball: out.tarball,
        digests: out.digests,
        node: nodeVersion,
        npm: npmVersion
    };

    if (json) {
        console.log(JSON.stringify(row, null, 2));
    } else {
        console.log('repro-build: ' + out.tarball + ' from ' + out.ref + ' (node ' + nodeVersion + ', npm ' + npmVersion + ')');
        console.log('  build 1 sha256: ' + out.digests[0]);
        console.log('  build 2 sha256: ' + out.digests[1]);
        if (out.ok) {
            console.log('  REPRODUCIBLE: the two clean builds agree');
        } else {
            console.error('  NOT REPRODUCIBLE: two clean builds of ' + out.ref + ' disagree.');
            console.error('  build 1: ' + out.digests[0]);
            console.error('  build 2: ' + out.digests[1]);
            console.error('  A consumer cannot check this artifact; fix the nondeterminism before the cut.');
        }
    }

    if (!keep) {
        for (const dir of out.dirs) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
        }
    } else {
        console.log('  trees kept: ' + out.dirs.join(' '));
    }

    process.exit(out.ok ? 0 : 1);
}

/** Read the npm version with a deadline; a broken probe records 'unknown'. */
function probeNpmVersion() {
    const probe = spawnSync('npm', ['--version'], { encoding: 'utf8', timeout: 30000 });
    if (probe.error || probe.status !== 0 || !probe.stdout) return 'unknown';
    return String(probe.stdout).trim() || 'unknown';
}

if (require.main === module) main();

module.exports = { build, packOnce, exportTree, probeNpmVersion, safeRef, sha256File };
