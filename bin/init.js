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
 *   b. .env skeleton        — commented placeholders, NO secrets collected
 *   c. operator grant       — the persisted path (org config --set-operator-*)
 *                             a fresh write process actually hydrates (#119 path)
 *   d. cheatsheet           — the wake→work→sleep loop, printed at the end
 *   e. summary              — one line per step + remaining health warnings
 *
 * Modes:
 *   `vant init`          interactive (prompts for what users must choose)
 *   `vant init --yes`    non-interactive, machine-parseable, sane defaults
 *                        (agents are the majority first-runners)
 *
 * The wizard never collects secrets: config.ini records ${GITHUB_TOKEN}
 * (env-injected at runtime per DEPLOY.md), .env gets commented placeholders
 * only. "VANT_* env or the config" is printed, not asked.
 *
 * Run: node bin/init.js [--yes]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const version = require('../lib/version');

const CONFIG_FILE = 'config.ini';
const ENV_FILE = '.env';
const _args = process.argv.slice(2);
if (_args.includes('-h') || _args.includes('--help')) {
    console.log(`Usage: vant init [--yes] [-h|--help]

First Five Minutes wizard. Writes config.ini, an .env skeleton, a persisted
operator grant, and a cheat sheet. --yes uses non-interactive defaults; a
non-terminal stdin also uses those defaults.

Secrets are never collected: set GITHUB_TOKEN and other secrets in the
environment. config.ini records only a placeholder.`);
    process.exit(0);
}
const YES = process.argv.includes('--yes');
// A piped or redirected stdin has no terminal to answer on: readline resolves
// every prompt as EOF, so the interactive path printed one question and exited
// 0 having written nothing. Run the --yes defaults instead and say which path
// ran, so `vant init < /dev/null` (and an agent driving the CLI) is never a
// silent no-op.
const NO_TTY = !YES && !process.stdin.isTTY;
const NON_INTERACTIVE = YES || NO_TTY;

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
    '  3. SLEEP  vant sync --push "message"   # commit + push the brain',
    '',
    '  Reality check: vant health, then vant qc (the first-user battery).',
    '═══════════════════════════════════════════════',
];

const summary = [];
const warnings = [];
function ok(line) { summary.push('  ✓ ' + line); }
function warn(line) { warnings.push(line); summary.push('  ⚠ ' + line); }

function question(rl, prompt) {
    return new Promise((resolve) => rl.question(prompt, resolve));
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
 * (#442) MINT THE SIGNING KEY EVERY INSTALL NEEDS ANYWAY.
 *
 * Without VANT_TOKEN_SECRET, lib/auth.js falls back to an EPHEMERAL in-memory
 * key: every token dies on restart (MCP HTTP door, guest access, habitat
 * tokens), and the operator only learns it from a warning at first use. init
 * already owns the file secrets live in, so it mints one here.
 *
 * IDEMPOTENT BY CONSTRUCTION: an existing value is never read past, rewritten
 * or rotated - a rerun must not invalidate live tokens. The file is 0600
 * because it now holds a key (writeFileSync's mode only applies on CREATE, so
 * an existing 0644 .env is chmod'd too).
 */
function mintTokenSecret() {
    try {
        let env = '';
        try { env = fs.readFileSync(ENV_FILE, 'utf8'); } catch (e) { env = ''; }
        if (/^\s*VANT_TOKEN_SECRET\s*=\s*\S+/m.test(env)) {
            ok('VANT_TOKEN_SECRET already in .env — kept (not rotated; live tokens stay valid)');
            try { fs.chmodSync(ENV_FILE, 0o600); } catch (e) { /* best effort */ }
            return;
        }
        const Encrypt = require('../lib/encrypt');
        const secret = typeof Encrypt.generateToken === 'function'
            ? Encrypt.generateToken()
            : require('crypto').randomBytes(32).toString('hex');
        const lead = env && !env.endsWith('\n') ? env + '\n' : env;
        fs.writeFileSync(ENV_FILE,
            lead + '\n# (#442) 32-byte token signing key minted by `vant init` - export it, and back it up.\n' +
            'VANT_TOKEN_SECRET=' + secret + '\n',
            { mode: 0o600 });
        try { fs.chmodSync(ENV_FILE, 0o600); } catch (e) { /* best effort */ }
        ok('VANT_TOKEN_SECRET minted into .env (32-byte signing key — tokens now survive a restart); export it from .env, and back it up');
    } catch (e) {
        warn('token signing key NOT minted (' + e.message.split('\n')[0] + ') — tokens stay ephemeral until you set VANT_TOKEN_SECRET');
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

async function main() {
    const banner = YES ? 'vant init --yes (non-interactive)'
        : NO_TTY ? 'vant init (no terminal — --yes defaults)'
        : 'vant init';
    console.log('\n┌─────────────────────────────────────────┐');
    console.log('│  First Five Minutes — ' + banner);
    console.log('└─────────────────────────────────────────┘\n');
    if (NO_TTY) {
        console.log('  No terminal detected (stdin is not a TTY) — running the --yes defaults.');
        console.log('  Rerun `vant init` in a terminal to answer the optional GitHub/transport questions.\n');
    }

    const rl = !NON_INTERACTIVE ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;

    // a. config.ini --------------------------------------------
    if (fs.existsSync(CONFIG_FILE)) {
        ok(CONFIG_FILE + ' exists — kept (rerun `vant setup` to rewrite it)');
    } else {
        const answers = NON_INTERACTIVE ? { repo: '', room: '', passphrase: '' } : await interactiveSteps(rl);
        writeConfig(answers.repo, answers.room, answers.passphrase);
        ok(CONFIG_FILE + ' written' + (answers.repo ? ' (repo: ' + answers.repo + ')' : ' (repo TBD — set `GITHUB_REPO` before syncing)'));
    }

    // b. .env skeleton ------------------------------------------
    if (fs.existsSync(ENV_FILE)) {
        ok(ENV_FILE + ' exists — kept');
    } else {
        // 0600 from the first write: this file is about to hold a signing key.
        fs.writeFileSync(ENV_FILE, ENV_TEMPLATE, { mode: 0o600 });
        ok(ENV_FILE + ' skeleton written (commented placeholders only — add keys via ' + (NON_INTERACTIVE ? 'VANT_* env or the config' : 'the config, never in config.ini') + ')');
    }
    // (#442) One key, minted once, never rotated by a rerun.
    mintTokenSecret();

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

    const fatal = warnings.some((w) => /NOT persisted|failed:/i.test(w));
    process.exit(fatal ? 1 : 0);
}

main().catch((e) => {
    console.error('init failed: ' + (e.stack || e.message));
    process.exit(1);
});
