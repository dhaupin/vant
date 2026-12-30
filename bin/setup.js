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

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

function question(prompt) {
    return new Promise(resolve => rl.question(prompt, resolve));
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
        const overwrite = await question('config.ini exists. Overwrite? (y/N): ');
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
    const githubRepo = await question('GitHub repo (username/repo): ');
    validateInput(githubRepo, "string", "githubRepo", { maxLength: 100 });
    
    console.log('\n2. Stegoframe Setup (optional)');
    console.log('   URL: https://stegoframe.creadev.org\n');
    const roomId = await question('Room ID (or press Enter to skip): ');
    validateInput(roomId, "string", "roomId", { maxLength: 50 });
    const passphrase = await question('Passphrase (or press Enter to skip): ');
    validateInput(passphrase, "string", "passphrase", { maxLength: 100 });

    // Build config
    let config = CONFIG_TEMPLATE
        .replace('REPLACE_ME', githubRepo || 'your-username/vant')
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

setup().catch(console.error);