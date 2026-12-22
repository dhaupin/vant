#!/usr/bin/env node
'use strict';

/**
 * Private-leak scan for a vant tree.
 *
 * The brain is private by design (models/private is gitignored), but nothing
 * checked that it STAYS private: a stray `git add -f`, a fixture that writes a
 * real token, a log that echoes a ring secret, or a world-readable secrets
 * file all leak the same way — silently, until someone looks.
 *
 *   node scripts/scan-leaks.js                 # scan this tree, human output
 *   node scripts/scan-leaks.js --json          # machine output (mesh agents)
 *   node scripts/scan-leaks.js --target <dir>  # scan another checkout
 *   node scripts/scan-leaks.js --dir <dir>     # scan a plain directory (a build artifact)
 *   node scripts/scan-leaks.js --fast          # STAGED content only (pre-commit)
 *
 * Exit 1 when any FAIL-severity finding exists, 0 otherwise.
 *
 * `--dir` grades an artifact that git does not track (vant#602): every regular
 * text file under the directory is read, the same secret patterns run, and a
 * private path inside the artifact fails. It never follows a symlink, skips a
 * file over 512 KiB or a binary file, and does not run the git-only checks
 * (`history-private`, `ignore-coverage`, `readable-secret`, `brain-in-tree`),
 * because a `dist/` has no history and no brain. This is the mode a post-build
 * step runs before the bundle is published.
 *
 * `--fast` is the pre-commit mode (vant#544). It reads the STAGED blob
 * (`git show :<path>`), not the working tree, so what it clears is what the
 * commit will actually contain. It runs only the per-file checks - staged
 * private paths and secret-shaped content - and skips the checks that need
 * full history or a tree walk (`history-private`, `ignore-coverage`,
 * `readable-secret`, `brain-in-tree`). Those stay in the full CI run.
 * No network, no writes, and it fails closed: any error exits 1.
 *
 * Checks
 *   tracked-private   a private path (models/private, secrets/, .env*, keys) is TRACKED
 *   ignore-coverage   models/private is not ignored (a `git add .` would commit the brain)
 *   secret-patterns   private-key blocks / AWS / GitHub / Slack / Google tokens in tracked text
 *   history-private   private paths still reachable in git history (deleted from HEAD, not from history)
 *   secret-assign     `key = "<long literal>"` assignments in tracked text
 *   home-paths        absolute /home/<user>/ or /Users/<user>/ paths in tracked text
 *   readable-secret   a secret-named file in the tree is world-readable
 *   brain-in-tree     how much private brain content sits untracked (INFO, never a fail)
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_FILE_BYTES = 512 * 1024;
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tgz', '.tar', '.wasm', '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.mp3', '.lock', '.bin', '.node']);

const PRIVATE_PATH = /(^|\/)(models\/private|private|secrets|\.env($|\.)|id_rsa|id_ed25519)(\/|$)|\.(pem|key|p12|pfx)$/i;

const PATTERNS = [
    // A header CONSTANT (agent-keys.js) is not a key: require a base64 body line.
    { id: 'private-key-block', severity: 'fail', re: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----$/, needsBody: true },
    { id: 'aws-access-key', severity: 'fail', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { id: 'github-token', severity: 'fail', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
    { id: 'slack-token', severity: 'fail', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
    { id: 'google-api-key', severity: 'fail', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    // (T1058) the three shapes lib/stone-secrets.js already refuses, plus jwt
    { id: 'provider-key', severity: 'fail', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
    { id: 'npm-token', severity: 'fail', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
    { id: 'bearer-token', severity: 'fail', re: /\bBearer\s+[A-Za-z0-9._~+/-]{40,}=*/ },
    { id: 'jwt', severity: 'fail', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
    { id: 'secret-assign', severity: 'warn', re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*(?:["'][A-Za-z0-9_\-.\/+=&%#@!]{16,}["']|(?=[A-Za-z0-9_\-.\/+=&%#@!]*\d)[A-Za-z0-9_\-.\/+=&%#@!]{16,})/i },
    { id: 'home-path', severity: 'warn', re: /(^|[\s'"`])(\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/)/ },
];

// Placeholders and env reads are not leaks. The exemption is the ONE law this
// scanner shares with the seal-time scan (lib/stone-secrets.js), so it lives
// there: it applies to the matched text, never to the whole line, or a sample
// URL in a comment blinds every secret beside it.
const { isPlaceholder, bodyFollows, PLACEHOLDER } = require('../lib/stone-secrets');

function arg(name, dflt) {
    const i = process.argv.indexOf(name);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const JSON_OUT = process.argv.includes('--json');
const FAST = process.argv.includes('--fast');
const TARGET = path.resolve(arg('--target', path.resolve(__dirname, '..')));
const DIR = arg('--dir', null);
const DIR_ROOT = DIR ? path.resolve(DIR) : null;

function git(args) {
    try {
        return execFileSync('git', args, { cwd: TARGET, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (_e) {
        return null;
    }
}

function isBinary(file) {
    if (BINARY_EXT.has(path.extname(file).toLowerCase())) return true;
    try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(1024);
        const n = fs.readSync(fd, buf, 0, 1024, 0);
        fs.closeSync(fd);
        return buf.subarray(0, n).includes(0);
    } catch (_e) {
        return true;
    }
}

const findings = [];
function add(id, severity, file, line, detail) {
    findings.push({ id, severity, file, line: line || null, detail });
}

function scanTrackedFiles() {
    const out = git(['ls-files', '-z']);
    if (out === null) {
        add('not-a-repo', 'warn', TARGET, null, 'not a git work tree — tracked-file checks skipped');
        return;
    }
    const files = out.split('\0').filter(Boolean);
    for (const rel of files) {
        if (PRIVATE_PATH.test(rel) && !/^(tests|docs)\//.test(rel)) {
            add('tracked-private', 'fail', rel, null, 'private path is tracked by git');
        }
        const abs = path.join(TARGET, rel);
        let stat;
        try { stat = fs.statSync(abs); } catch (_e) { continue; }
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES || isBinary(abs)) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        if (!text.includes('\n') && text.length > MAX_FILE_BYTES) continue;
        checkText(rel, text);
    }
}

/**
 * Directory pass (vant#602): grade a built artifact git cannot see.
 *
 * A bundle under web/<app>/dist is gitignored, so `git ls-files` never lists
 * it and a planted token there passed every scan. This walk reads every
 * regular text file under the root, applies the SAME patterns, and fails on a
 * private path inside the artifact. Symlinks are not followed: an artifact
 * that links outside its own tree is not the artifact this scan cleared.
 */
function scanDirectory(root) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        console.error('scan-leaks: --dir needs an existing directory');
        process.exit(2);
    }
    let seen = 0;
    const walk = (dir, depth) => {
        if (depth > 16) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            if (e.isSymbolicLink()) continue;
            if (e.isDirectory()) { walk(abs, depth + 1); continue; }
            if (!e.isFile()) continue;
            const rel = path.relative(root, abs).split(path.sep).join('/');
            if (PRIVATE_PATH.test(rel)) {
                add('tracked-private', 'fail', rel, null, 'private path is present in the artifact directory');
            }
            let stat;
            try { stat = fs.statSync(abs); } catch (_e) { continue; }
            if (stat.size > MAX_FILE_BYTES || isBinary(abs)) continue;
            let text;
            try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
            seen++;
            checkText(rel, text);
        }
    };
    walk(root, 0);
    if (!seen) add('empty-dir', 'info', root, null, 'no regular text files under the directory');
}

/** The per-file checks, shared by the full tree and the staged (pre-commit) run. */
function checkText(rel, text) {
    if (text.length > MAX_FILE_BYTES) return;
    const lines = text.split('\n');
    const offsets = [];
    let offset = 0;
    for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
    const inTests = /^(tests|docs|examples?|packs|scripts)\//.test(rel);
    for (const p of PATTERNS) {
        const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            re.lastIndex = 0;
            const m = re.exec(line);
            if (!m) continue;
            if (isPlaceholder(m[0])) continue;
            if (p.needsBody && !bodyFollows(text, offsets[i] + m.index, m[0].length)) continue;
            let severity = p.severity;
            // A fixture may carry obviously-fake values; a real key block never.
            if (inTests && p.id !== 'private-key-block') severity = 'info';
            add(p.id, severity, rel, i + 1, line.trim().slice(0, 160));
        }
    }
}

/**
 * Pre-commit pass: the STAGED content only (vant#544).
 *
 * A working-tree scan at commit time grades the wrong bytes: a clean file can
 * be staged while the tree holds a token, or the reverse. `git show :<path>`
 * is the blob git is about to record.
 */
function scanStagedFiles() {
    const out = git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']);
    if (out === null) {
        add('not-a-repo', 'fail', TARGET, null, 'not a git work tree - the pre-commit gate cannot read a staged list');
        return;
    }
    const files = out.split('\0').filter(Boolean);
    for (const rel of files) {
        if (PRIVATE_PATH.test(rel) && !/^(tests|docs)\//.test(rel)) {
            add('tracked-private', 'fail', rel, null, 'private path is staged for commit (`git add -f`?)');
        }
        let text;
        try {
            text = execFileSync('git', ['show', ':' + rel], {
                cwd: TARGET, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
            });
        } catch (_e) {
            continue; // a submodule or an unreadable blob: no text to grade
        }
        if (text.includes('\0')) continue; // binary blob
        checkText(rel, text);
    }
    if (!files.length) add('nothing-staged', 'info', TARGET, null, 'no staged text to grade');
}

function checkIgnoreCoverage() {
    // Resolve the work-tree TOP first: a --target that is a subdirectory
    // (models/, src/) would otherwise probe models/models/private/… and
    // report a phantom leak. The brain's ignore rule is a repo-root rule.
    const top = git(['rev-parse', '--show-toplevel']);
    if (top === null) return;
    const topDir = top.trim();
    const probe = path.join(topDir, 'models', 'private', '.scan-probe');
    try {
        execFileSync('git', ['check-ignore', '-q', probe], { cwd: topDir });
    } catch (_e) {
        add('ignore-coverage', 'fail', '.gitignore', null,
            'models/private/.scan-probe is NOT ignored — `git add .` would commit the brain');
    }
}

function checkReadableSecrets() {
    const roots = ['models/private', 'secrets'];
    const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            if (e.isDirectory()) { walk(abs, depth + 1); continue; }
            if (!PRIVATE_PATH.test(e.name)) continue;
            try {
                const mode = fs.statSync(abs).mode;
                if (mode & 0o004) {
                    add('readable-secret', 'warn', path.relative(TARGET, abs), null,
                        'mode ' + (mode & 0o777).toString(8) + ' — world-readable private file');
                }
            } catch (_e) { /* ignore */ }
        }
    };
    for (const r of roots) walk(path.join(TARGET, r), 0);
}

function countBrain() {
    let n = 0;
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            if (e.isDirectory()) walk(path.join(dir, e.name));
            else n++;
        }
    };
    walk(path.join(TARGET, 'models', 'private'));
    if (n) add('brain-in-tree', 'info', 'models/private', null, n + ' untracked private brain files present (expected; keep them out of git)');
}

function checkHistory() {
    const out = git(['log', '--all', '--name-only', '--pretty=format:']);
    if (out === null) return;
    const seen = new Set();
    for (const line of out.split('\n')) {
        const p = line.trim();
        if (!p || !PRIVATE_PATH.test(p)) continue;
        if (/^(tests|docs|examples?|packs|scripts)\//.test(p)) continue;
        seen.add(p);
    }
    if (!seen.size) return;
    add('history-private', 'warn', '(git history)', null,
        seen.size + ' private path(s) are still in history (deleted from HEAD but fetchable). ' +
        'Remediate: git filter-repo --path models/private --path secrets --invert-paths, then force-push.');
}

if (DIR_ROOT) {
    scanDirectory(DIR_ROOT);
} else if (FAST) {
    scanStagedFiles();
} else {
    scanTrackedFiles();
    checkHistory();
    checkIgnoreCoverage();
    checkReadableSecrets();
    countBrain();
}

const fails = findings.filter((f) => f.severity === 'fail');
const warns = findings.filter((f) => f.severity === 'warn');

if (JSON_OUT) {
    process.stdout.write(JSON.stringify({
        ok: fails.length === 0,
        target: TARGET,
        mode: DIR_ROOT ? 'dir' : FAST ? 'staged' : 'tree',
        counts: { fail: fails.length, warn: warns.length, info: findings.length - fails.length - warns.length },
        findings
    }, null, 2) + '\n');
} else {
    console.log('\n\ud83d\udd0e private-leak scan' + (DIR_ROOT ? ' (artifact directory)' : FAST ? ' (staged content)' : '') + ': ' + (DIR_ROOT || TARGET) + '\n');
    if (!findings.length) console.log('  clean — nothing to report');
    for (const f of findings) {
        const mark = f.severity === 'fail' ? '\u2717' : f.severity === 'warn' ? '!' : '\u00b7';
        console.log(`  ${mark} [${f.severity}] ${f.id} ${f.file}${f.line ? ':' + f.line : ''} — ${f.detail}`);
    }
    console.log(`\n  ${fails.length} fail, ${warns.length} warn, ${findings.length - fails.length - warns.length} info\n`);
}
process.exit(fails.length ? 1 : 0);
