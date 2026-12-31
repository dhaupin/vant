#!/usr/bin/env node
/**
 * vant init — the First Five Minutes wizard (issue #182).
 *
 * One orchestrated path through everything a fresh install bounces on:
 *   a. config.ini           — written from setup.js's same template shape
 *                             (fields identical; the writer is not forked,
 *                             the TEMPLATE constant shape is mirrored —
 *                             setup.js runs its interactive flow on require,
 *                             so it cannot be imported without side effects)
 *   b. .env secrets         — minted token + at-rest keys (0600), plus
 *                             VANT_STORAGE_ENCRYPT=required; the CLI loads .env
 *   c. operator grant       — the persisted path (org config --set-operator-*)
 *                             a fresh write process actually hydrates (#119 path)
 *   d. cheatsheet           — the wake→work→sleep loop, printed at the end
 *   e. summary              — one line per step + remaining health warnings
 *
 * Modes:
 *   `vant init`          interactive (prompts for what users must choose)
 *   `vant init --yes`    non-interactive, machine-parseable, sane defaults
 *                        (agents are the majority first-runners)
 *   `vant init --encrypt-existing`
 *                        guided migration path for an existing plaintext
 *                        install: write the required posture, mint missing
 *                        keys, then seal the tree through brain.migrateAtRest()
 *                        (T1190-VANT-7QBTD). A plain rerun keeps a legacy
 *                        plaintext tree unchanged.
 *   `vant init --reanchor-audit-head`
 *                        guided migration for the legacy shared-token audit
 *                        head MAC (T1195-VANT-7G5NQ): verify the old anchor
 *                        under VANT_TOKEN_SECRET and re-sign the local head and
 *                        offsite sink records under the dedicated
 *                        VANT_AUDIT_HEAD_SECRET. Idempotent; refuses forged,
 *                        missing or mismatched anchors.
 *
 * Fresh installs mint VANT_TOKEN_SECRET, a distinct VANT_STORAGE_KEY and a
 * distinct VANT_AUDIT_HEAD_SECRET, default VANT_STORAGE_ENCRYPT to required,
 * and write VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 when the dedicated key is
 * distinct. Legacy install reruns keep their existing posture; VANT_GATE_STRICT,
 * memory expect-rev and model gateway strictness stay opt-in because they
 * change normal workflows, and `vant doctor --security` reports them.
 * config.ini records only a ${GITHUB_TOKEN} placeholder; other secrets are set
 * in the environment or added to .env by the operator.
 *
 * Run: node bin/init.js [--yes] [--encrypt-existing] [--reanchor-audit-head [--json]]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const version = require('../lib/version');
const { syncCheatSheetLines } = require('../lib/cli-text');

const CONFIG_FILE = 'config.ini';
const ENV_FILE = '.env';
const _args = process.argv.slice(2);
if (_args.includes('-h') || _args.includes('--help')) {
    console.log(`Usage: vant init [--yes] [--repo <owner/name>] [--encrypt-existing] [-h|--help]
       vant init --reanchor-audit-head [--json] [-h|--help]

First Five Minutes wizard. Writes config.ini, an .env skeleton, a persisted
operator grant, and a cheat sheet. --yes uses non-interactive defaults; a
non-terminal stdin also uses those defaults.

--repo <owner/name> (or --repo=owner/name) records the brain repo in
config.ini, which is what \`vant sync\` reads. Without it the non-interactive
path leaves GITHUB_REPO empty for a hand edit. On an existing config.ini the
flag updates just that line and leaves the rest of the file alone. Passing
--repo also selects the non-interactive defaults, so
\`vant init --repo you/your-brain\` is the complete scripted first run.

--encrypt-existing migrates an existing plaintext install: mints any missing
keys (never rotating existing ones), writes VANT_STORAGE_ENCRYPT=required when
unset, and seals the existing brain tree, audit archives and state pointer
through brain.migrateAtRest(). An explicit VANT_STORAGE_ENCRYPT=0/false/empty
value refuses the flag with exit 1 and changes nothing. Plain reruns keep a
legacy plaintext install unchanged.

--reanchor-audit-head migrates a legacy audit head anchor MACed with the shared
VANT_TOKEN_SECRET to the dedicated VANT_AUDIT_HEAD_SECRET (local head and any
configured offsite sink records), then records an audit:head-reanchored row.
It runs on its own (do not combine with --encrypt-existing), loads .env,
requires a valid distinct dedicated key, verifies the old token MAC and the
ledger binding, and refuses a forged, missing or mismatched anchor with exit 1
without changing anything. Rerunning after migration changes nothing (--yes is
accepted and ignored). --json prints the machine-readable result.

Secrets are never collected: set GITHUB_TOKEN and other secrets in the
environment. config.ini records only a placeholder.`);
    process.exit(0);
}
// (T1246-VANT-9Y099) Validate the whole argv before any write. init flags are
// booleans; unknown options, flag-like values and extra positionals refuse 2.
const _initUsage = 'Usage: vant init [--yes] [--repo <owner/name>] [--encrypt-existing] | vant init --reanchor-audit-head [--json]';
const _initAllowed = new Set(['--yes', '--encrypt-existing', '--reanchor-audit-head', '--json', '--repo']);
// --repo <owner/name> (or --repo=owner/name) completes the non-interactive
// path: `init --yes` writes an EMPTY GITHUB_REPO, and the only way to fill it
// used to be a hand edit of config.ini.
const _repoFlagIdx = _args.indexOf('--repo');
const _repoInline = _args.find((a) => String(a).startsWith('--repo='));
const REPO = _repoFlagIdx >= 0
    ? _args[_repoFlagIdx + 1]
    : (_repoInline ? String(_repoInline).slice('--repo='.length) : null);
const _repoValueIdx = _repoFlagIdx >= 0 ? _repoFlagIdx + 1 : -1;
if (_repoFlagIdx >= 0 && (REPO === undefined || String(REPO).startsWith('-'))) {
    console.error('Option --repo needs a value: --repo <owner/name>');
    console.error(_initUsage);
    process.exit(2);
}
if (REPO !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(String(REPO))) {
    console.error('Invalid --repo "' + REPO + '": expected <owner>/<name>, e.g. you/your-brain');
    console.error(_initUsage);
    process.exit(2);
}
const _badInitFlag = _args.find((a) => String(a).startsWith('-') && !_initAllowed.has(a) && !String(a).startsWith('--repo='));
if (_badInitFlag) {
    console.error('Unknown option: ' + _badInitFlag);
    console.error(_initUsage);
    console.error('Run `vant init --help` for usage.');
    process.exit(2);
}
const _extraInitArg = _args.find((a, i) => !String(a).startsWith('-') && i !== _repoValueIdx);
if (_extraInitArg) {
    console.error('Unexpected argument: ' + _extraInitArg);
    console.error(_initUsage);
    console.error('Run `vant init --help` for usage.');
    process.exit(2);
}
const YES = process.argv.includes('--yes');
const ENCRYPT_EXISTING = process.argv.includes('--encrypt-existing');
const REANCHOR_AUDIT_HEAD = process.argv.includes('--reanchor-audit-head');
// A piped or redirected stdin has no terminal to answer on: readline resolves
// every prompt as EOF, so the interactive path printed one question and exited
// 0 having written nothing. Run the --yes defaults instead and say which path
// ran, so `vant init < /dev/null` (and an agent driving the CLI) is never a
// silent no-op.
const NO_TTY = !YES && !process.stdin.isTTY;
const NON_INTERACTIVE = YES || NO_TTY || REPO !== null;

// setup.js's template fields, mirrored verbatim so config.ini written by
// either door parses identically (REPLACE_ME slots are intentionally
// resolvable-to-empty: they are opt-in transports, not requirements).
const CONFIG_TEMPLATE = `=== Vant CONFIG ===

# NOTE: bin/sync.js reads GITHUB_REPO from this file; bin/load.sh reads
# VANT_VERSION/MODEL_PATH. Every OTHER line is a reference default - the config
# layer never parses config.ini (it loads vant.config.js + VANT_* env), so set
# those with 'vant config set <KEY> <value>' instead of editing them here.

# Core
VANT_VERSION=v${version}
MODEL_PATH=models/private
# State now stored in brain
# STATE_PATH is deprecated

# Transport (stegoframe)
STEGOFRAME_URL=https://stegoframe.creadev.org
STEGOFRAME_ROOM=
STEGOFRAME_PASSPHRASE=
STEGOFRAME_MODE=svg

# GitHub
GITHUB_REPO=
GITHUB_BRANCH=main
GITHUB_TOKEN=\${GITHUB_TOKEN}

# Runtime
POLLING_INTERVAL=10000
MAX_REQUESTS_PER_HOUR=360
`;

const ENV_TEMPLATE = `# Vant environment (secrets live here, never in config.ini)
# Full variable reference: docs/security/environment.md
#
# \`vant init\` mints VANT_TOKEN_SECRET, VANT_STORAGE_KEY and
# VANT_AUDIT_HEAD_SECRET below and sets VANT_STORAGE_ENCRYPT=required on fresh
# installs, plus VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 when the audit-head key is
# distinct. The CLI loads this file; exported env wins.
#
# Required for sync (repo scope, git push/pull):
#   GITHUB_TOKEN=
#
# Optional integrations (set via "vant config set <key> <value>" or here):
#   TELEGRAM_BOT_TOKEN=
#   OPENAI_API_KEY=
#
# Never commit .env - it is gitignored by default.
`;

const CHEATSHEET = [
    '',
    '═══════════════════════════════════════════════',
    '  The wake → work → sleep loop (3 lines):',
    '═══════════════════════════════════════════════',
    '  1. WAKE   vant start          # load brain + health check',
    '  2. WORK   vant load / teams   # do things; every write audited',
    ...syncCheatSheetLines(),
    '',
    '  Reality check: vant health, then vant qc (the first-user self-check battery).',
    '═══════════════════════════════════════════════',
];

const summary = [];
const warnings = [];
/**
 * (2026-12-31, measured) `vant init` then `vant sync --push` pushed 1273 files,
 * `.env` (with VANT_TOKEN_SECRET, VANT_STORAGE_KEY, VANT_AUDIT_HEAD_SECRET) and
 * `node_modules/` among them: the ENV template said "it is gitignored by
 * default" and nothing wrote a .gitignore. A sync commits the brain, so this
 * file decides what leaves the machine.
 */
const GITIGNORE_ENTRIES = [
    '# Written by `vant init` - local secrets and build residue stay out of the brain repo.',
    '.env',
    '.env.*',
    '!.env.example',
    'node_modules/',
    'logs/',
    '*.log',
    '.agent_tmp/',
    'tmp/',
    'secrets/',
    '*.pem',
    '*.key'
];

// The two rules that decide whether the leak can happen at all. A tree that
// already ignores both is not churned: the smoke batch runs `init` inside the
// checkout, and rewriting the project's own .gitignore would dirty it.
const GITIGNORE_REQUIRED = ['.env', 'node_modules/'];

function ensureGitignore() {
    const file = '.gitignore';
    let existing = null;
    try { existing = fs.readFileSync(file, 'utf8'); } catch (e) { existing = null; }
    const have = new Set((existing || '').split(/\r?\n/).map(l => l.trim()));
    if (existing !== null && GITIGNORE_REQUIRED.every(r => have.has(r))) {
        ok(file + ' already keeps .env and node_modules/ out of the repo - kept unchanged');
        return { written: false, added: 0 };
    }
    const missing = GITIGNORE_ENTRIES.filter(l => !have.has(l));
    if (existing === null) {
        fs.writeFileSync(file, GITIGNORE_ENTRIES.join('\n') + '\n');
        ok(file + ' written (' + (GITIGNORE_ENTRIES.length - 1) + ' rules: .env*, node_modules/, logs, secrets) - a sync will not publish them');
        return { written: true, added: GITIGNORE_ENTRIES.length - 1 };
    }
    if (missing.length === 0) {
        ok(file + ' already keeps .env, node_modules/ and logs out of the repo - kept unchanged');
        return { written: false, added: 0 };
    }
    const lead = existing.endsWith('\n') || existing === '' ? existing : existing + '\n';
    fs.writeFileSync(file, lead + missing.join('\n') + '\n');
    const named = missing.filter(l => !l.startsWith('#'));
    ok(file + ' updated - added ' + named.length + ' rule(s): ' + named.join(', ') + ' (existing lines kept)');
    return { written: true, added: named.length };
}

/** A .env already in the index has been published; init cannot unpublish it. */
function warnIfEnvTracked() {
    let tracked = [];
    try {
        tracked = require('child_process').execFileSync('git', ['ls-files', '.env', '.env.*'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
            .split('\n').map(l => l.trim()).filter(Boolean);
    } catch (e) { return; } // not a git checkout: nothing to warn about
    if (!tracked.length) return;
    warn(tracked.join(', ') + ' is already tracked by git - it was published. Run `git rm --cached ' + tracked[0] + '` and rotate VANT_TOKEN_SECRET, VANT_STORAGE_KEY, VANT_AUDIT_HEAD_SECRET');
}

function ok(line) { summary.push('  ✓ ' + line); }
function warn(line) { warnings.push(line); summary.push('  ⚠ ' + line); }

function question(rl, prompt) {
    return new Promise((resolve) => rl.question(prompt, resolve));
}

/** Rewrite just the GITHUB_REPO line of an existing config.ini. */
function setRepoInConfig(file, repo) {
    const body = fs.readFileSync(file, 'utf8');
    const next = /^GITHUB_REPO=/m.test(body)
        ? body.replace(/^GITHUB_REPO=.*$/m, 'GITHUB_REPO=' + repo)
        : body.replace(/\n?$/, '\nGITHUB_REPO=' + repo + '\n');
    if (next === body) return false;
    require('../lib/primitives').atomicWriteFile(file, next);
    return true;
}

function writeConfig(repo, room, passphrase) {
    let config = CONFIG_TEMPLATE;
    if (repo) config = config.replace('GITHUB_REPO=\n', 'GITHUB_REPO=' + repo + '\n');
    // Empty REPLACE_ME-style slots: fill only when answered (stegoframe is
    // opt-in transport; empty fields already parse as unset downstream).
    // (T1033) a truncated config.ini is a parse error on every later command
    require('../lib/primitives').atomicWriteFile(CONFIG_FILE, config);
    return CONFIG_FILE;
}

/**
 * (#442 + T1182-VANT-1YS3F) MINT THE SECRETS EVERY INSTALL NEEDS ANYWAY.
 *
 * Without VANT_TOKEN_SECRET, lib/auth.js falls back to an EPHEMERAL in-memory
 * key: every token dies on restart. Without VANT_STORAGE_KEY + required
 * encryption, a fresh brain is plaintext. Without VANT_AUDIT_HEAD_SECRET the
 * audit head MAC shares the bearer-token secret (ADR 0007's one shared pair).
 * init owns the file secrets live in, so it mints all three keys (distinct)
 * and sets VANT_STORAGE_ENCRYPT=required for fresh installs.
 *
 * IDEMPOTENT BY CONSTRUCTION: existing values and an existing explicit
 * VANT_STORAGE_ENCRYPT setting are never overwritten or rotated - a rerun
 * must not invalidate live tokens, sealed data, or an operator's posture.
 * The file is 0600 because it holds keys (chmod also fixes an existing 0644).
 */
function hasExistingModelContent() {
    const root = path.join(process.cwd(), 'models');
    try {
        if (!fs.existsSync(root)) return false;
        return fs.readdirSync(root, { recursive: true }).some((rel) => {
            const parts = String(rel).split(path.sep);
            // Lock, snapshot, WAL, tmp-space and audit-rotate infrastructure is
            // not brain content: a bare health run or scratch temp must not
            // make a fresh install look like a legacy plaintext tree.
            if (parts.some((p) => p.startsWith('.') || p === 'tmp-space' || p === 'audit-rotate')) return false;
            try { return fs.statSync(path.join(root, String(rel))).isFile(); } catch (e) { return false; }
        });
    } catch (e) {
        // An unreadable models tree is treated as an existing install: do not
        // switch it to a strict posture it may not be able to read.
        return true;
    }
}

// (T1190-VANT-7QBTD) Preflight for --encrypt-existing: an explicit posture that
// disables encryption is the operator's choice, so the flag refuses BEFORE any
// write (config.ini, .env or brain files) instead of overwriting it.
function encryptExistingPostureRefusal() {
    if (!ENCRYPT_EXISTING) return null;
    let env = '';
    try { env = fs.readFileSync(ENV_FILE, 'utf8'); } catch (e) { return null; }
    const m = /^\s*VANT_STORAGE_ENCRYPT\s*=\s*(.*?)\s*$/m.exec(env);
    if (!m) return null;
    const raw = m[1].trim();
    const norm = raw.toLowerCase();
    if (norm === 'required' || norm === '1' || norm === 'true') return null;
    return 'refusing --encrypt-existing: .env sets VANT_STORAGE_ENCRYPT='
        + (raw ? JSON.stringify(raw.slice(0, 40)) : '(empty)')
        + ' — set it to required (or 1) or remove the line and rerun; nothing was changed';
}

function mintInstallSecrets(options = {}) {
    const freshInstall = options.freshInstall === true;
    const encryptExisting = options.encryptExisting === true;
    try {
        let env = '';
        try { env = fs.readFileSync(ENV_FILE, 'utf8'); } catch (e) { env = ''; }
        const Encrypt = require('../lib/encrypt');
        const crypto = require('crypto');
        const generate = () => (typeof Encrypt.generateToken === 'function'
            ? Encrypt.generateToken()
            : crypto.randomBytes(32).toString('hex'));
        const lineValue = (key) => {
            const m = new RegExp('^\\s*' + key + '\\s*=\\s*(.*?)\\s*$', 'm').exec(env);
            return m ? m[1] : null;
        };
        const hasLine = (key) => new RegExp('^\\s*' + key + '\\s*=', 'm').test(env);
        const additions = [];

        let token = lineValue('VANT_TOKEN_SECRET');
        let tokenMinted = false;
        if (!token || !token.trim()) {
            token = generate();
            tokenMinted = true;
            additions.push('# (#442) 32-byte token signing key minted by `vant init` - back it up.');
            additions.push('VANT_TOKEN_SECRET=' + token);
        } else {
            token = token.trim();
        }

        let storage = lineValue('VANT_STORAGE_KEY');
        let storageMinted = false;
        if (!storage || !storage.trim()) {
            let next = generate();
            for (let tries = 0; next === token && tries < 20; tries++) next = generate();
            if (next === token) throw new Error('could not mint a storage key distinct from VANT_TOKEN_SECRET');
            storage = next;
            storageMinted = true;
            additions.push('# (T1182-VANT-1YS3F) 32-byte at-rest encryption key minted by `vant init` - back it up.');
            additions.push('VANT_STORAGE_KEY=' + storage);
        } else {
            storage = storage.trim();
        }

        // (T1185-VANT-C0RPB) Separate audit-head MAC key (ADR 0007): minted
        // idempotently for fresh and legacy installs, distinct from both the
        // bearer-token secret and the at-rest key.
        let auditHead = lineValue('VANT_AUDIT_HEAD_SECRET');
        let auditHeadMinted = false;
        if (!auditHead || !auditHead.trim()) {
            let next = generate();
            for (let tries = 0; (next === token || next === storage) && tries < 40; tries++) next = generate();
            if (next === token || next === storage) {
                throw new Error('could not mint an audit-head key distinct from VANT_TOKEN_SECRET and VANT_STORAGE_KEY');
            }
            auditHead = next;
            auditHeadMinted = true;
            additions.push('# (T1185-VANT-C0RPB) 32-byte audit-head MAC key minted by `vant init` - separate from bearer tokens; back it up.');
            additions.push('VANT_AUDIT_HEAD_SECRET=' + auditHead);
        } else {
            auditHead = auditHead.trim();
        }

        let encryptMinted = false;
        const encryptExists = hasLine('VANT_STORAGE_ENCRYPT');
        if (encryptExists && encryptExisting) {
            const rawPosture = (lineValue('VANT_STORAGE_ENCRYPT') || '').trim();
            const norm = rawPosture.toLowerCase();
            if (norm !== 'required' && norm !== '1' && norm !== 'true') {
                return {
                    ok: false, refused: true,
                    error: 'VANT_STORAGE_ENCRYPT=' + (rawPosture ? JSON.stringify(rawPosture.slice(0, 40)) : '(empty)')
                        + ' in .env refuses --encrypt-existing — set it to required (or 1) or remove the line and rerun'
                };
            }
        } else if (!encryptExists && (freshInstall || encryptExisting)) {
            encryptMinted = true;
            additions.push('VANT_STORAGE_ENCRYPT=required');
        }

        // (T1203-VANT-P6HD8) Fresh installs write the strict policy their
        // minted keys already satisfy. Legacy installs keep their posture on
        // rerun, and an explicit operator setting (including 0) is never
        // overwritten. VANT_GATE_STRICT stays opt-in: an untouched sandbox does
        // not run boot here, so enabling it would refuse init's own config and
        // storage writes. Memory expect-rev and model-gateway strictness also
        // remain opt-in because they change normal write/CLI workflows; doctor
        // reports all three as warnings until enabled.
        let auditHeadStrictMinted = false;
        const auditHeadStrictExists = hasLine('VANT_AUDIT_HEAD_REQUIRE_DEDICATED');
        const auditHeadDistinct = auditHead.length >= 16 && auditHead !== token;
        if (freshInstall && !auditHeadStrictExists && auditHeadDistinct) {
            auditHeadStrictMinted = true;
            additions.push('# (T1203-VANT-P6HD8) Fresh installs refuse the shared-token audit-head fallback.');
            additions.push('VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1');
        }

        if (additions.length) {
            const lead = env && !env.endsWith('\n') ? env + '\n' : env;
            fs.writeFileSync(ENV_FILE, lead + (lead ? '\n' : '') + additions.join('\n') + '\n', { mode: 0o600 });
        }
        try { fs.chmodSync(ENV_FILE, 0o600); } catch (e) { /* best effort */ }

        if (tokenMinted) ok('VANT_TOKEN_SECRET minted into .env (32-byte signing key — tokens now survive a restart; back it up)');
        else ok('VANT_TOKEN_SECRET already in .env — kept (not rotated; live tokens stay valid)');
        if (storageMinted) ok('VANT_STORAGE_KEY minted into .env (32-byte at-rest key — brain files and state are sealed; back it up)');
        else ok('VANT_STORAGE_KEY already in .env — kept (not rotated; sealed data stays readable)');
        if (auditHeadMinted) ok('VANT_AUDIT_HEAD_SECRET minted into .env (32-byte audit-head MAC key — separate from bearer tokens; back it up)');
        else ok('VANT_AUDIT_HEAD_SECRET already in .env — kept (not rotated; signed anchors stay readable)');
        if (encryptMinted) {
            ok(encryptExisting && !freshInstall
                ? 'VANT_STORAGE_ENCRYPT=required written (existing install switched to encryption at rest)'
                : 'VANT_STORAGE_ENCRYPT=required written (fresh installs encrypt at rest by default)');
        } else if (encryptExists) ok('VANT_STORAGE_ENCRYPT already in .env — kept');
        else ok('VANT_STORAGE_ENCRYPT left unset — existing plaintext install kept; run `vant init --encrypt-existing` to seal it (or brain.migrateAtRest() then set required)');
        if (auditHeadStrictMinted) ok('VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 written (fresh installs refuse the shared-token audit-head fallback)');
        else if (auditHeadStrictExists) ok('VANT_AUDIT_HEAD_REQUIRE_DEDICATED already in .env — kept');
        else if (freshInstall && !auditHeadDistinct) warn('VANT_AUDIT_HEAD_REQUIRE_DEDICATED left unset — VANT_AUDIT_HEAD_SECRET is not a valid distinct key; fix key separation before enabling strict audit-head writes');
        if (token === storage) warn('VANT_STORAGE_KEY equals VANT_TOKEN_SECRET — key separation refuses boot; set two distinct keys');
        if (auditHead.length < 16) warn('VANT_AUDIT_HEAD_SECRET in .env is shorter than 16 characters — audit anchor signing fails closed; set a 32-byte key');
        if (auditHead === token) warn('VANT_AUDIT_HEAD_SECRET equals VANT_TOKEN_SECRET — key separation refuses boot; set a distinct audit-head key');
        if (auditHead === storage) warn('VANT_AUDIT_HEAD_SECRET equals VANT_STORAGE_KEY — key separation refuses boot; set a distinct audit-head key');
        return { ok: true, refused: false, auditHeadMinted };
    } catch (e) {
        const message = e.message.split('\n')[0];
        warn('install secrets NOT minted (' + message + ') — tokens, encryption and audit-head signing stay unconfigured until you set VANT_TOKEN_SECRET, VANT_STORAGE_KEY and VANT_AUDIT_HEAD_SECRET');
        return { ok: false, refused: false, error: message };
    }
}

async function interactiveSteps(rl) {
    console.log('\n1. GitHub (optional now, required for brain sync)');
    const repo = (await question(rl, 'GitHub repo (username/repo, Enter to skip): ')).trim();
    console.log('\n2. Stegoframe transport (optional)');
    const room = (await question(rl, 'Stegoframe room (Enter to skip): ')).trim();
    const passphrase = (await question(rl, 'Stegoframe passphrase (Enter to skip): ')).trim();
    return { repo, room, passphrase };
}

async function runReanchorAuditHead() {
    const argv = process.argv.slice(2);
    const json = argv.includes('--json');
    const allowed = new Set(['--reanchor-audit-head', '--json', '--yes']);
    const unknown = argv.filter((a) => !allowed.has(a));
    if (unknown.length > 0) {
        console.error('init --reanchor-audit-head: unknown argument ' + unknown[0] + ' (allowed: --reanchor-audit-head, --json, --yes)');
        process.exit(2);
    }
    require('../lib/primitives').loadEnvFile();
    let result;
    try {
        result = require('../lib/audit').reanchorHead();
    } catch (e) {
        const out = { ok: false, code: e && e.code ? e.code : null, error: (e && e.message) || String(e) };
        if (json) console.log(JSON.stringify(out, null, 2));
        else console.error('  ✗ init --reanchor-audit-head: ' + out.error);
        process.exitCode = 1;
        return;
    }
    if (json) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.migrated) {
        console.log('  ✓ audit head re-anchored to the dedicated VANT_AUDIT_HEAD_SECRET (seq ' + result.seq + ')'
            + (result.offsite && result.offsite.configured ? ', offsite records rewritten: ' + result.offsite.migrated : '')
            + (result.auditRow ? '; audit row seq ' + result.auditRow.seq : ''));
    } else if (result.offsite && result.offsite.migrated > 0) {
        console.log('  ✓ audit head already used the dedicated key (seq ' + result.seq + '); offsite records rewritten: ' + result.offsite.migrated);
    } else {
        console.log('  ✓ audit head already uses the dedicated VANT_AUDIT_HEAD_SECRET (seq ' + result.seq + ') — nothing changed');
    }
    process.exitCode = 0;
}

async function main() {
    if (REANCHOR_AUDIT_HEAD) return await runReanchorAuditHead();
    const banner = YES ? 'vant init --yes (non-interactive)'
        : NO_TTY ? 'vant init (no terminal — --yes defaults)'
        : 'vant init';
    console.log('\n┌─────────────────────────────────────────┐');
    console.log('│  First Five Minutes — ' + banner);
    console.log('└─────────────────────────────────────────┘\n');
    if (NO_TTY) {
        console.log('  No terminal detected (stdin is not a TTY) — running the --yes defaults.');
        console.log('  Set the brain repo with `vant init --repo you/your-brain` (non-interactive), or run\n  `vant setup` in a terminal for the optional GitHub/transport values.\n');
    }

    // (T1190-VANT-7QBTD) Refuse an explicit disabling posture before any write.
    const postureRefusal = encryptExistingPostureRefusal();
    if (postureRefusal) {
        console.error('  ✗ ' + postureRefusal);
        process.exit(1);
    }

    const rl = !NON_INTERACTIVE ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;

    // a. config.ini --------------------------------------------
    if (fs.existsSync(CONFIG_FILE)) {
        if (REPO) {
            const changed = setRepoInConfig(CONFIG_FILE, REPO);
            ok(CONFIG_FILE + ' kept; GITHUB_REPO=' + REPO + (changed ? ' written' : ' (already set)'));
        } else {
            ok(CONFIG_FILE + ' exists — kept (run `vant setup` in a terminal to rewrite it, or `vant init --repo <owner/name>` to set just the repo)');
        }
    } else {
        const answers = NON_INTERACTIVE ? { repo: REPO || '', room: '', passphrase: '' } : await interactiveSteps(rl);
        writeConfig(answers.repo, answers.room, answers.passphrase);
        ok(CONFIG_FILE + ' written' + (answers.repo ? ' (repo: ' + answers.repo + ')' : ' (repo TBD — `vant init --repo you/your-brain`, or set GITHUB_REPO in config.ini, before syncing)'));
    }

    // b. .env skeleton ------------------------------------------
    if (fs.existsSync(ENV_FILE)) {
        ok(ENV_FILE + ' exists — kept');
    } else {
        // 0600 from the first write: this file is about to hold keys.
        fs.writeFileSync(ENV_FILE, ENV_TEMPLATE, { mode: 0o600 });
        ok(ENV_FILE + ' skeleton written (keys minted below; add other secrets in the environment or here, never in config.ini)');
    }

    // c. .gitignore - the file that decides what a sync publishes ----------
    ensureGitignore();
    warnIfEnvTracked();
    // Keys are minted once and never rotated by a rerun. The strict default
    // posture is written only for a truly fresh install (no existing model
    // files), so legacy plaintext installs are not broken by an init rerun.
    const secretsResult = mintInstallSecrets({
        freshInstall: !hasExistingModelContent(),
        encryptExisting: ENCRYPT_EXISTING
    });
    if (ENCRYPT_EXISTING && (!secretsResult || secretsResult.ok !== true)) {
        console.error('  ✗ init --encrypt-existing: ' + ((secretsResult && secretsResult.error) || 'install secrets could not be written'));
        process.exit(1);
    }
    // Load what init just wrote (after the write) so its own config write and
    // health child see the fresh install's real encryption posture.
    try { require('../lib/primitives').loadEnvFile(); } catch (e) { /* loader is best-effort and warns itself */ }

    // b2. (T1267-VANT-XJP6T) ADOPT A HEAD ANCHOR THAT PREDATES THE KEY.
    // On a fresh checkout there is no VANT_AUDIT_HEAD_SECRET, and an audited
    // write still writes the ledger AND its head anchor - with no MAC. `vant qc`
    // is the write the banner advertises, so running the battery before
    // `vant init` is the ordinary way in. The key minted a moment ago now makes
    // that unsigned anchor read as FORGED (correctly: an unsigned head could
    // hide a tail cut), which failed doctor's audit-chain row at critical and
    // left `--reanchor-audit-head` unable to help.
    //
    // THIS RUN IS THE ONLY PROCESS THAT CAN TELL "written before the key" FROM
    // "forged", because it is the process that introduced the key. So the
    // adoption happens here and only when THIS run minted the key: a rerun on an
    // install that already had one adopts nothing, and every later unsigned head
    // still fails closed.
    if (secretsResult && secretsResult.auditHeadMinted) {
        try {
            const audit = require('../lib/audit');
            let adopted = audit.adoptKeylessHead();
            // The same pre-key write can also be PLAINTEXT while this run turned
            // encryption at rest on, which makes the whole trail unreadable. That
            // is the one case where sealing is not optional: the install would
            // otherwise boot with an audit trail nobody can read. migrateAtRest()
            // is the remedy the refusal itself names, and it is idempotent.
            if (adopted && adopted.blocked === 'plaintext-at-rest') {
                const report = require('../lib/brain').migrateAtRest();
                if (report && Array.isArray(report.errors) && report.errors.length > 0) {
                    warn('audit trail could not be sealed (' + report.errors[0] + ') — run `vant init --encrypt-existing` then `vant doctor`');
                } else {
                    adopted = audit.adoptKeylessHead();
                }
            }
            if (adopted && adopted.adopted) {
                ok('audit head anchor adopted and signed (it carried no MAC — it was written before VANT_AUDIT_HEAD_SECRET existed; seq ' + adopted.seq + ')');
            } else if (adopted && !adopted.skip) {
                warn('audit head anchor not adopted (' + adopted.reason + ') — run `vant doctor` to see the audit rows');
            }
        } catch (e) {
            warn('audit head anchor could not be adopted (' + e.message.split('\n')[0] + ') — run `vant doctor` to see the audit rows');
        }
    }

    // c. persisted operator grant (the #119-cousin bounce killer) -----------
    try {
        const config = require('../lib/config');
        const brain = config.currentBrainName ? config.currentBrainName()
            : require('../lib/brain').getCurrentBrain();
        const existing = (config.loadBrainConfig ? config.loadBrainConfig(brain) : null) || {};
        const org = existing.orgchart || {};
        if (org.operatorScopes && org.operatorScopes.includes('write')) {
            ok('operator grant already persisted (orgchart.operatorScopes includes write)');
            if (org.operatorCapabilities && org.operatorCapabilities.canWrite) {
                const previous = org.operatorCapabilities;
                const migrated = require('../lib/operator-capabilities').migrateOperatorCapabilities(previous);
                if (migrated.changed) {
                    const gained = [];
                    if (migrated.capabilities.canDelete === true && previous.canDelete !== true) gained.push('canDelete for tmp delete/clear');
                    if (migrated.capabilities.canTrade === true && previous.canTrade !== true) gained.push('canTrade for market trade');
                    org.operatorCapabilities = migrated.capabilities;
                    config.saveBrainConfig(brain, Object.assign({}, existing, { orgchart: org }));
                    ok('operator capabilities upgraded (added ' + gained.join(', ') + ')');
                } else {
                    ok('operator capabilities already persisted (canWrite)');
                }
            } else {
                org.operatorCapabilities = Object.assign({}, org.operatorCapabilities, { canRead: true, canWrite: true, canSpawn: true, canDelete: true, canTrade: true });
                config.saveBrainConfig(brain, Object.assign({}, existing, { orgchart: org }));
                ok('operator capabilities persisted (canRead,canWrite,canSpawn,canDelete,canTrade — was missing canWrite)');
            }
        } else {
            org.operatorScopes = ['read', 'write', 'spawn', 'execute'];
            org.operatorCapabilities = { canRead: true, canWrite: true, canSpawn: true, canDelete: true, canTrade: true };
            const saved = config.saveBrainConfig(brain, Object.assign({}, existing, { orgchart: org }));
            if (!saved) warn('operator grant NOT persisted (brain config write failed) — run `vant org config --set-operator-scopes read,write,spawn,execute`');
            else ok('operator grant persisted (scopes read,write,spawn,execute + canWrite — fresh write processes no longer bounce)');
        }
    } catch (e) {
        warn('operator grant step failed: ' + e.message.split('\n')[0] + ' — run `vant org config --set-operator-scopes read,write,spawn,execute`');
    }

    // c2. (T1190-VANT-7QBTD) --encrypt-existing seals the existing plaintext tree
    // after .env carries the at-rest key and posture. Any migration error is a
    // failed run (exit 1) and is reported on stderr, never swallowed.
    let migrationError = null;
    if (ENCRYPT_EXISTING) {
        try {
            const report = require('../lib/brain').migrateAtRest();
            if (!report || (Array.isArray(report.errors) && report.errors.length > 0)) {
                const errs = (report && report.errors) || ['migrateAtRest returned no report'];
                migrationError = errs.length + ' error(s) sealing the existing tree';
                for (const line of errs) console.error('  ✗ migrateAtRest: ' + line);
            } else {
                ok('existing tree sealed under encryption at rest (scanned ' + (report.scanned || 0)
                    + ', sealed ' + (report.sealed || 0) + ', already sealed ' + (report.alreadySealed || 0)
                    + ', verified ' + (report.verified || 0) + ')');
            }
        } catch (e) {
            migrationError = (e && e.message) || String(e);
            console.error('  ✗ init --encrypt-existing: ' + migrationError);
        }
    }

    // d. echo the allow-by-default honesty callout (#182 sandbox honesty) --
    try {
        const sandbox = require('../lib/sandbox');
        if (!sandbox.canWrite() && !NON_INTERACTIVE) warn('sandbox: allowing-by-default this run — the persisted grant above fixes the NEXT process');
    } catch (e) { /* sandbox absent is itself honest */ }

    const hadRl = !!rl;
    if (hadRl) rl.close();

    // e. summary + remaining-warning count ---------------------------------
    try {
        const health = require('child_process').spawnSync('node', [path.join(__dirname, 'health.js')], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
            // one invocation, one advisory: the parent already printed it
            env: { ...process.env, VANT_GATE_QUIET: '1' }
        });
        const warnsFound = ((health.stdout || '').match(/⚠/g) || []).length;
        console.log('\n=== init summary ===');
        for (const s of summary) console.log(s);
        console.log('\n  health: ' + (health.status === 0 ? 'ran' : 'nonzero') + ', ' + warnsFound + ' warning line(s) remain');
        console.log('  (warnings about GITHUB_TOKEN and stegoframe are expected until you add secrets)');
    } catch (e) {
        console.log('\n=== init summary ===');
        for (const s of summary) console.log(s);
        warn('health validation step failed: ' + e.message);
    }

    // f. leave a real integrity baseline ----------------------------------
    // init WRITES brain content (models/private/<brain>/config.json), so a
    // health anchor taken before it no longer matches and the next `vant
    // health` on a brand-new install opened with DIVERGED. The command that
    // wrote the file owns the baseline; see lib/state/brain-verify
    // anchorBootstrapBaseline (it only fires while the install has none).
    try {
        const { anchorBootstrapBaseline } = require('../lib/state/brain-verify');
        anchorBootstrapBaseline(require('../lib/brain').getBrainPath(), 'vant init complete');
    } catch (e) { /* an anchor is a bonus; init never fails over it */ }

    // g. the cheatsheet (the wake→work→sleep loop, previously doc-implied only)
    for (const line of CHEATSHEET) console.log(line);

    if (migrationError) console.log('  ✗ encryption migration failed: ' + migrationError);
    const fatal = !!migrationError || warnings.some((w) => /NOT persisted|failed:/i.test(w));
    process.exit(fatal ? 1 : 0);
}

main().catch((e) => {
    console.error('init failed: ' + (e.stack || e.message));
    process.exit(1);
});
