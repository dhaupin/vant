const vaf = require("../lib/vaf");
const version = require('../lib/version');
/**
 * Vant Setup
 * Interactive configuration for new users
 * 
 * Usage: vant setup
 * 
 * SECURITY:
 * - Never save tokens to config.ini
 * - Use environment variables instead
 */

const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'setup-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'setup-cli' }); }
const path = require('path');
const readline = require('readline');

const CONFIG_FILE = 'config.ini';
const CONFIG_TEMPLATE = `=== Vant CONFIG ===

# NOTE: bin/sync.js reads GITHUB_REPO from this file; bin/load.sh reads
# VANT_VERSION/MODEL_PATH. Every OTHER line is a reference default - the config
# layer never parses config.ini (it loads vant.config.js + VANT_* env), so set
# those with 'vant config set <KEY> <value>' instead of editing them here.

# Core
VANT_VERSION=v' + version + '
MODEL_PATH=models/private
# State now stored in brain
# STATE_PATH is deprecated

# Transport (stegoframe)
STEGOFRAME_URL=https://stegoframe.creadev.org
STEGOFRAME_ROOM=REPLACE_ME
STEGOFRAME_PASSPHRASE=REPLACE_ME
STEGOFRAME_MODE=svg

# GitHub
GITHUB_REPO=REPLACE_ME
GITHUB_BRANCH=main
GITHUB_TOKEN=\${GITHUB_TOKEN}

# Runtime
POLLING_INTERVAL=10000
MAX_REQUESTS_PER_HOUR=360
`;

const _args = process.argv.slice(2);
if (_args.includes('-h') || _args.includes('--help') || _args.includes('help')) {
    console.log(`Usage: vant setup [-h|--help]

Interactive configuration for a new install. Writes config.ini with the
GitHub repo and optional stegoframe transport. Secrets stay in environment
variables such as GITHUB_TOKEN; config.ini never stores them.

Needs a terminal: the wizard asks questions. Without one, use
'vant init --yes' (writes config.ini, .env, the operator grant and a cheat
sheet with defaults; it leaves GITHUB_REPO empty for you to fill in).

Use vant init for the full first-run wizard.`);
    process.exit(0);
}

// Unknown flags are usage 2 before the wizard opens readline or writes
// anything. Plain words stay ignored by the prompt flow (cli-refusal census).
const setupFlags = _args.filter((a) => typeof a === 'string' && a.startsWith('-'));
if (setupFlags.length) {
    console.error('Unknown option(s): ' + setupFlags.join(' '));
    console.error('Usage: vant setup [-h|--help]');
    console.error('Run `vant setup --help` for usage.');
    process.exit(2);
}
const setupExtra = _args.find((a) => !String(a).startsWith('-'));
if (setupExtra !== undefined) {
    console.error('Unexpected argument: ' + setupExtra);
    console.error('Usage: vant setup [-h|--help]');
    console.error('Run `vant setup --help` for usage.');
    process.exit(2);
}

// Gate BEFORE the interactive wizard: a locked-down sandbox must refuse at
// once, not after the operator has typed a whole config to be thrown away.
_checkRead();

// Then the terminal. The capability verdict answers first (a locked sandbox
// refuses with its own typed code), and only an allowed caller learns that the
// wizard needs a TTY. With stdin piped or closed (CI, `< /dev/null`, a spawn)
// readline never settles on EOF: the wizard printed its first prompt, wrote
// nothing and exited 0, so a script read success from a no-op.
if (!process.stdin.isTTY) {
    console.error('vant setup needs a terminal (stdin is not a TTY) — nothing was written.');
    console.error('Non-interactive: `vant init --yes --repo you/your-brain` writes config.ini (with the repo), .env, the operator grant and a cheat sheet.');
    console.error('Without --repo it leaves GITHUB_REPO empty; `vant init --repo you/your-brain` fills just that line.');
    process.exit(2);
}

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

function question(prompt) {
    // Settle on EOF too: readline emits 'close' without ever calling the
    // pending question's callback, so the promise used to hang and the process
    // exited 0 with a half-answered wizard. `null` means "input ended".
    if (rl.closed) return Promise.resolve(null);
    return new Promise(resolve => {
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            rl.removeListener('close', onClose);
            resolve(value);
        };
        const onClose = () => done(null);
        rl.once('close', onClose);
        rl.question(prompt, (answer) => done(answer));
    });
}

class EofAbort extends Error {}

async function ask(prompt) {
    const answer = await question(prompt);
    if (answer === null) throw new EofAbort();
    return answer;
}

/**
 * Validate user input - log warning but don't block
 */
function validateInput(value, type, name, options = {}) {
    try {
        vaf.check(value, { type, name, ...options });
    } catch (e) {
        console.log(`  ⚠️  ${name} validation warning: ${e.message}`);
    }
}

async function setup() {
    console.log('\n╔═══════════════════════════════════════╗');
    console.log('║         Vant Setup v' + version + '            ║');
    console.log('╚═══════════════════════════════════════╝\n');

    // Check existing config
    if (fs.existsSync(CONFIG_FILE)) {
        const overwrite = await ask('config.ini exists. Overwrite? (y/N): ');
        if (overwrite.toLowerCase() !== 'y') {
            console.log('Setup cancelled.');
            rl.close();
            return;
        }
    }

    console.log('\n1. GitHub Setup');
    console.log('   Create token: https://github.com/settings/tokens');
    console.log('   Required: repo scope');
    console.log('   IMPORTANT: Set as GITHUB_TOKEN env var, NOT in config.ini\n');
    const githubRepo = await ask('GitHub repo (username/repo): ');
    validateInput(githubRepo, "string", "githubRepo", { maxLength: 100 });
    
    console.log('\n2. Stegoframe Setup (optional)');
    console.log('   URL: https://stegoframe.creadev.org\n');
    const roomId = await ask('Room ID (or press Enter to skip): ');
    validateInput(roomId, "string", "roomId", { maxLength: 50 });
    const passphrase = await ask('Passphrase (or press Enter to skip): ');
    validateInput(passphrase, "string", "passphrase", { maxLength: 100 });

    // Build config. The room slot is its own placeholder: a bare
    // `.replace('REPLACE_ME', repo)` hits the FIRST occurrence, which is
    // STEGOFRAME_ROOM, so the repo used to land in the room field.
    let config = CONFIG_TEMPLATE
        .replace('GITHUB_REPO=REPLACE_ME', `GITHUB_REPO=${githubRepo || 'your-username/vant'}`);

    if (roomId) {
        config = config.replace('STEGOFRAME_ROOM=REPLACE_ME', `STEGOFRAME_ROOM=${roomId}`);
    }
    if (passphrase) {
        config = config.replace('STEGOFRAME_PASSPHRASE=REPLACE_ME', `STEGOFRAME_PASSPHRASE=${passphrase}`);
    }

    // Write config
    _checkWrite();
    // (T1033) a truncated config.ini is a parse error on every later command
    require('../lib/primitives').atomicWriteFile(CONFIG_FILE, config);
    console.log(`\n✓ Written to ${CONFIG_FILE}`);

    console.log('\n═══════════════════════════════════════════');
    console.log('Setup complete! Run: vant health');
    console.log('IMPORTANT: Set GITHUB_TOKEN as env var, NOT in config');
    console.log('═══════════════════════════════════════════\n');

    rl.close();
}

setup().catch((e) => {
    if (e instanceof EofAbort) {
        console.error('\nvant setup: input ended before every question was answered — nothing was written.');
        console.error('Non-interactive: `vant init --yes --repo you/your-brain` writes config.ini (with the repo), .env, the operator grant and a cheat sheet.');
        process.exit(1);
    }
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});