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
 *
 * Exit 1 when any FAIL-severity finding exists, 0 otherwise.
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
    { id: 'secret-assign', severity: 'warn', re: /\b(api[_-]?key|secret|token|password|passwd|private[_-]?key)\b\s*[:=]\s*['"][A-Za-z0-9_\-./+=]{16,}['"]/i },
    { id: 'home-path', severity: 'warn', re: /(^|[\s'"`])(\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/)/ },
];

// Placeholders and env reads are not leaks.
const PLACEHOLDER = /(example|placeholder|dummy|sample|your[-_]?|xxx+|<[a-z-]+>|\.\.\.|redacted|changeme|test[-_]?token|fake)/i;

function arg(name, dflt) {
    const i = process.argv.indexOf(name);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const JSON_OUT = process.argv.includes('--json');
const TARGET = path.resolve(arg('--target', path.resolve(__dirname, '..')));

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
        const lines = text.split('\n');
        const inTests = /^(tests|docs|examples?|packs|scripts)\//.test(rel);
        for (const p of PATTERNS) {
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!p.re.test(line)) continue;
                if (PLACEHOLDER.test(line)) continue;
                if (p.needsBody && !/[A-Za-z0-9+/=]{40,}/.test((lines[i + 1] || '') + (lines[i + 2] || ''))) continue;
                let severity = p.severity;
                // A fixture may carry obviously-fake values; a real key block never.
                if (inTests && p.id !== 'private-key-block') severity = 'info';
                add(p.id, severity, rel, i + 1, line.trim().slice(0, 160));
            }
        }
    }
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

scanTrackedFiles();
checkHistory();
checkIgnoreCoverage();
checkReadableSecrets();
countBrain();

const fails = findings.filter((f) => f.severity === 'fail');
const warns = findings.filter((f) => f.severity === 'warn');

if (JSON_OUT) {
    process.stdout.write(JSON.stringify({
        ok: fails.length === 0,
        target: TARGET,
        counts: { fail: fails.length, warn: warns.length, info: findings.length - fails.length - warns.length },
        findings
    }, null, 2) + '\n');
} else {
    console.log('\n\ud83d\udd0e private-leak scan: ' + TARGET + '\n');
    if (!findings.length) console.log('  clean — nothing to report');
    for (const f of findings) {
        const mark = f.severity === 'fail' ? '\u2717' : f.severity === 'warn' ? '!' : '\u00b7';
        console.log(`  ${mark} [${f.severity}] ${f.id} ${f.file}${f.line ? ':' + f.line : ''} — ${f.detail}`);
    }
    console.log(`\n  ${fails.length} fail, ${warns.length} warn, ${findings.length - fails.length - warns.length} info\n`);
}
process.exit(fails.length ? 1 : 0);
