#!/usr/bin/env node
/**
 * Wave v24 hunt fixes (T1257-VANT-B2EB6).
 *
 * H1  scripts/release-dir-verify.js followed a SHA256SUMS row that escaped the
 *     release directory (`../outside.txt`) and hashed the outside file. Before
 *     the fix that row passed; now it is F_SUMS_PATH_ESCAPE.
 * H2  scripts/release-dir-verify.js followed a symbolic link inside the
 *     release directory (notes.md -> outside file) and verified its bytes.
 *     Before the fix the release passed; now F_SYMLINK refuses it unread.
 * H3  a SHA256SUMS file with the same name listed twice (a wrong hash first,
 *     a right hash second) silently passed because the Map kept the last row.
 *     Now F_SUMS_DUPLICATE refuses the ambiguous manifest.
 * H4  a SHA256SUMS row through a symlinked subdirectory (sub/secret.txt where
 *     sub points outside) still reached outside bytes because lstat followed
 *     the parent component. Now F_SUMS_SYMLINK refuses the row unread.
 * H5  scripts/verify-backup.js accepted `<artifact> --latest` and silently
 *     dropped the named artifact. Before the fix it printed a verdict for the
 *     named file (exit 1 refused, not usage); now it exits 2 naming the clash.
 *
 * All four pins fail on the pre-fix tree and pass after the fixes. Isolated
 * temp directories only; children have deadlines via tests/_child.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const RELEASE_VERIFY = path.join(ROOT, 'scripts', 'release-dir-verify.js');
const VERIFY_BACKUP = path.join(ROOT, 'scripts', 'verify-backup.js');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let pass = 0, fail = 0;
async function check(name, fn) {
    try {
        await fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]);
    }
}

async function runCode(script, args, timeoutMs = 20000) {
    try {
        const r = await spawnCollect(process.execPath, [script].concat(args), {
            cwd: ROOT,
            timeoutMs,
            label: path.basename(script)
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
    } catch (e) {
        return {
            code: e.code === undefined ? 1 : e.code,
            stdout: String(e.stdout || ''),
            stderr: String(e.stderr || ''),
            out: String(e.stdout || '') + String(e.stderr || '') + String(e.message || '')
        };
    }
}

function makeRelease(over = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v24-release-'));
    const version = '0.8.6';
    const tar = 'vant-os-' + version + '.tgz';
    const sbom = 'vant-os.cdx.json';
    const notes = 'notes.md';
    fs.writeFileSync(path.join(dir, tar), 'tarball-bytes');
    fs.writeFileSync(path.join(dir, sbom), JSON.stringify({
        bomFormat: 'CycloneDX',
        metadata: { component: { version } }
    }));
    fs.writeFileSync(path.join(dir, notes), '# vant-os 0.8.6\n\n- one change\n');
    fs.writeFileSync(path.join(dir, 'provenance.json'), JSON.stringify({
        subject: [{ name: tar, digest: { sha256: sha256(fs.readFileSync(path.join(dir, tar))) } }]
    }));
    if (over.mutate) over.mutate(dir, { tar, sbom, notes });
    if (!over.skipSums) {
        const listed = [];
        for (const name of fs.readdirSync(dir).sort()) {
            if (name === 'SHA256SUMS') continue;
            const full = path.join(dir, name);
            try {
                const st = fs.lstatSync(full);
                if (st.isDirectory()) continue;
                if (st.isSymbolicLink() && fs.statSync(full).isDirectory()) continue;
            } catch (e) { continue; }
            listed.push(sha256(fs.readFileSync(full)) + '  ' + name);
        }
        if (over.extraSums) listed.push(...over.extraSums(dir));
        fs.writeFileSync(path.join(dir, 'SHA256SUMS'), listed.join('\n') + '\n');
    }
    return dir;
}

const dirs = [];
function made(over) {
    const d = makeRelease(over);
    dirs.push(d);
    return d;
}

async function main() {
    console.log('\n=== T1257-VANT-B2EB6 wave v24 hunt fixes ===\n');

    await check('H1 SHA256SUMS row escaping the release directory is refused, not hashed', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v24-escape-'));
        dirs.push(root);
        const outsideDir = path.join(root, 'outside');
        fs.mkdirSync(outsideDir);
        const outside = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(outside, 'bytes outside the release directory');
        const d = made({
            extraSums: () => [sha256(fs.readFileSync(outside)) + '  ../outside/secret.txt']
        });
        const r = await runCode(RELEASE_VERIFY, [d, '--json']);
        let body = null;
        try { body = JSON.parse(r.stdout); } catch (e) { /* named below */ }
        if (r.code !== 1 || !body || !body.findings.some((f) => f.code === 'F_SUMS_PATH_ESCAPE')) {
            throw new Error('escape row not refused (exit ' + r.code + '): ' + r.out.slice(-500));
        }
        if (body.ok) throw new Error('listing an outside file still reported ok');
    });

    await check('H2 symlinked release entry is refused instead of reading the outside target', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v24-symlink-'));
        dirs.push(root);
        const outside = path.join(root, 'outside-notes.md');
        fs.writeFileSync(outside, '# vant-os 0.8.6\n\n- outside bytes\n');
        const d = made({
            mutate: (dir, names) => {
                fs.rmSync(path.join(dir, names.notes));
                fs.symlinkSync(outside, path.join(dir, names.notes));
            }
        });
        const r = await runCode(RELEASE_VERIFY, [d, '--json']);
        let body = null;
        try { body = JSON.parse(r.stdout); } catch (e) { /* named below */ }
        if (r.code !== 1 || !body || !body.findings.some((f) => f.code === 'F_SYMLINK')) {
            throw new Error('symlinked notes not refused (exit ' + r.code + '): ' + r.out.slice(-500));
        }
    });

    await check('H3 duplicate SHA256SUMS entry is refused, not last-wins overwritten', async () => {
        const d = made({
            extraSums: () => ['0'.repeat(64) + '  notes.md']
        });
        const r = await runCode(RELEASE_VERIFY, [d, '--json']);
        let body = null;
        try { body = JSON.parse(r.stdout); } catch (e) { /* named below */ }
        if (r.code !== 1 || !body || !body.findings.some((f) => f.code === 'F_SUMS_DUPLICATE')) {
            throw new Error('duplicate sums row not refused (exit ' + r.code + '): ' + r.out.slice(-500));
        }
    });

    await check('H4 SHA256SUMS row through a symlinked subdirectory is refused unread', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v24-subdir-'));
        dirs.push(root);
        const outsideDir = path.join(root, 'outside');
        fs.mkdirSync(outsideDir);
        const outside = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(outside, 'bytes outside through a directory link');
        const d = made({
            mutate: (dir) => { fs.symlinkSync(outsideDir, path.join(dir, 'sub')); },
            extraSums: () => [sha256(fs.readFileSync(outside)) + '  sub/secret.txt']
        });
        const r = await runCode(RELEASE_VERIFY, [d, '--json']);
        let body = null;
        try { body = JSON.parse(r.stdout); } catch (e) { /* named below */ }
        if (r.code !== 1 || !body || !body.findings.some((f) => f.code === 'F_SUMS_SYMLINK')) {
            throw new Error('symlinked parent row not refused (exit ' + r.code + '): ' + r.out.slice(-500));
        }
    });

    await check('H5 verify-backup refuses both a named artifact and --latest', async () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'v24-vb-'));
        dirs.push(d);
        const artifact = path.join(d, 'artifact.json');
        fs.writeFileSync(artifact, '{}');
        const r = await runCode(VERIFY_BACKUP, [artifact, '--latest', '--dir', d]);
        if (r.code !== 2 || !/not both/.test(r.out)) {
            throw new Error('artifact+--latest was not a usage refusal (exit ' + r.code + '): ' + r.out.slice(-400));
        }
    });

    console.log('\n=== T1257-VANT-B2EB6 wave v24 hunt fixes: ' + pass + ' passed, ' + fail + ' failed ===\n');
}

main().finally(() => {
    for (const d of dirs) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}).then(() => process.exit(fail ? 1 : 0));
