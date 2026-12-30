#!/usr/bin/env node
/**
 * Vant watch - watch module
 *
 * Usage: vant watch
 */
const vaf = require("../lib/vaf");

// -h/--help
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(`Usage: vant watch [--interval <seconds>] [--daemon]

Poll GitHub for new commits on an interval (default: 60 seconds).

Options:
  --interval <seconds>  Poll interval in seconds
  --daemon              Write .vant-watch.pid while running
  -h, --help            Show this help`);
    process.exit(0);
}
/**
 * Vant Watch
 * Monitor GitHub for changes
 * 
 * Usage: vant watch [--interval <seconds>] [--daemon]
 */

const { execSync } = require('child_process');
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
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'watch-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'watch-cli' }); }
const path = require('path');

// (pass 165) lib/logger.js does not exist and never has — the console
// shim below IS the live logger for this CLI. Keep the shim; do not
// "restore" the require (phantom-module hygiene, pass 160).
const logger = {
    info: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
};

const DEFAULT_INTERVAL = 60; // seconds
const PID_FILE = '.vant-watch.pid';

/**
 * Get current commit hash
 */
function getCurrentCommit() {
    try {
        return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
    } catch (e) {
        return null;
    }
}

/**
 * Get remote commit hash
 */
function getRemoteCommit() {
    try {
        execSync('git fetch origin', { encoding: 'utf8', stdio: 'pipe' });
        return execSync('git rev-parse origin/main', { encoding: 'utf8' }).trim();
    } catch (e) {
        return null;
    }
}

/**
 * Check for remote changes
 */
function checkForChanges() {
    const local = getCurrentCommit();
    const remote = getRemoteCommit();
    
    if (!local || !remote) return false;
    return local !== remote;
}

/**
 * Save PID for daemon mode
 */
function savePid() {
    _checkWrite();
    fs.writeFileSync(PID_FILE, process.pid.toString());
}

/**
 * Remove PID file
 */
function removePid() {
    if (fs.existsSync(PID_FILE)) {
        fs.unlinkSync(PID_FILE);
    }
}

/**
 * Notify (placeholder for stegoframe/email/etc)
 */
function notify(message) {
    console.log(`\n⚠ ${message}`);
    logger.warn(message);
}

/**
 * Main
 */
function main() { _checkRead(); 
    // slice(2), not slice(3): the dispatcher spawns [script, ...argv.slice(3)],
    // so the child's first USER argument is argv[2]. Parsing from argv[3]
    // dropped it, which made `vant watch --interval 30` run at the default
    // interval and `vant watch --daemon` never write a pid file (the same
    // bug pass 93 fixed in bin/summary.js). A leading `watch` token - the
    // subcommand shape - is skipped.
    const raw = process.argv.slice(2);
    const args = raw[0] === 'watch' ? raw.slice(1) : raw;
    let interval = DEFAULT_INTERVAL;
    let daemon = false;
    
    // Parse args
    // (round 54) Unknown arguments were ignored and the watcher started, so a
    // typo (`--intervl 30`) ran at the default rate forever. Usage is 2, and a
    // missing --interval value is the same mistake.
    const unknown = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--interval') {
            const intervalArg = args[i + 1];
            if (intervalArg === undefined || intervalArg.startsWith('-')) {
                console.error('Usage: vant watch [--interval <seconds>] [--daemon]');
                console.error('--interval needs a positive whole number of seconds');
                process.exit(2);
            }
            vaf.check(intervalArg, {type: "string", name: "interval", maxLength: 10});
            if (!/^[0-9]+$/.test(intervalArg)) {
                console.error('Usage: vant watch [--interval <seconds>] [--daemon]');
                console.error('--interval must be a positive whole number of seconds (1-86400), got ' + JSON.stringify(intervalArg));
                process.exit(2);
            }
            interval = Number(intervalArg);
            if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400) {
                console.error('Usage: vant watch [--interval <seconds>] [--daemon]');
                console.error('--interval must be a positive whole number of seconds (1-86400), got ' + JSON.stringify(intervalArg));
                process.exit(2);
            }
            i++;
        } else if (args[i] === '--daemon') {
            daemon = true;
        } else {
            unknown.push(args[i]);
        }
    }
    if (unknown.length) {
        console.error('Usage: vant watch [--interval <seconds>] [--daemon]');
        console.error('Unknown argument(s): ' + unknown.join(' '));
        process.exit(2);
    }
    
    if (daemon) {
        savePid();
    }
    
    console.log(`
╔═══════════════════════════════════════╗
║         Vant Watch                 ║
╚═══════════════════════════════════════╝

Watching for changes every ${interval} seconds...
(Ctrl+C to stop; --daemon writes .vant-watch.pid)
`);
    
    const local = getCurrentCommit();
    console.log(`Current: ${local}\n`);
    
    // Poll loop
    let dotCount = 0;
    const poll = () => {
        if (checkForChanges()) {
            notify(`Changes detected on remote! Run: vant sync pull`);
            dotCount = 0;
        } else {
            dotCount++;
            process.stdout.write('.');
            if (dotCount >= 60) {
                console.log('');
                dotCount = 0;
            }
        }
    };
    
    setInterval(poll, interval * 1000);
    
    // Cleanup on exit
    process.on('SIGINT', () => {
        console.log('\n\nStopping watch...');
        removePid();
        process.exit(0);
    });
}

main();