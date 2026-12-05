#!/usr/bin/env node
/**
 * vant lock - Brain lock management CLI
 * 
 * Usage:
 *   vant lock acquire   - Acquire brain lock
 *   vant lock release   - Release brain lock
 *   vant lock status   - Show lock status
 *   vant lock force    - Force release lock (admin)
 */

const fs = require('fs');
const theme = require('../lib/theme');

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
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'lock-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'lock-cli' }); }
const path = require('path');
const lock = require('../lib/brain-lock');

const LOCK_TOKEN_FILE = path.join(__dirname, '..', '.lock-brain-token');

const args = process.argv.slice(2);
const action = args[0];

/**
 * Save token to file for cross-process persistence
 */
function saveToken(token) {
    _checkWrite();

    if (token) {
        fs.writeFileSync(LOCK_TOKEN_FILE, token);
    }
}

/**
 * Load token from file
 */
function loadToken() {
    _checkRead();

    if (fs.existsSync(LOCK_TOKEN_FILE)) {
        return fs.readFileSync(LOCK_TOKEN_FILE, 'utf8').trim();
    }
    return null;
}

/**
 * Clear token file
 */
function clearToken() {
    _checkWrite();

    if (fs.existsSync(LOCK_TOKEN_FILE)) {
        fs.unlinkSync(LOCK_TOKEN_FILE);
    }
}

async function main() {
    switch (action) {
        case 'acquire':
        case 'acq':
            const token = await lock.acquireBrainLock('brain');
            if (token) {
                saveToken(token);
                console.log(theme.status.ok('Lock acquired'));
                console.log('Token:', token);
            } else {
                console.log(theme.status.fail('Could not acquire lock'));
                const status = lock.brainLockStatus();
                if (status) {
                    console.log(`Held by: ${status.agentId} (${status.age}ms old)`);
                }
            }
            break;
            
        case 'release':
        case 'rel':
            const inputToken = args[1] || loadToken();
            const result = await lock.releaseBrainLock('brain', inputToken);
            // (pass 105) releaseBrainLock ALWAYS returns an object; test the
            // `.success` flag, not truthiness — otherwise a DENIED release
            // printed "Lock released" and deleted the token file.
            if (result && result.success) {
                clearToken();
                console.log(theme.status.ok('Lock released'));
            } else {
                console.log(theme.status.fail((result && result.message) || 'Release failed'));
            }
            break;
            
        case 'status':
        case 'stat':
            const status = lock.brainLockStatus();
            if (status) {
                console.log('Lock Status:');
                // (lease states, 2026-12-04) Named states: an unreadable lease used
                // to print "Agent: null / Valid: false", which reads as a broken
                // lock rather than a lease we could not read.
                if (status.state && status.state !== 'valid') {
                    console.log('  State:', status.state + (status.reason ? ' (' + status.reason + ')' : ''));
                }
                if (status.agentId) {
                    console.log('  Agent:', status.agentId);
                    console.log('  Age:', status.age, 'ms');
                }
                console.log('  Valid:', status.valid);
                console.log('  Stale:', status.stale || false);
            } else {
                console.log(theme.status.warn('No lock held'));
            }
            // (pass 107, S3) Report the whole STACK too, not just the
            // process-active brain — mirrors MCP `vant_lock status|stack`.
            try {
                const stackStatus = lock.getStackLockStatus();
                const heldLocks = lock.listStackLocks();
                console.log('Stack:');
                for (const b of (stackStatus.brains || [])) {
                    const s = stackStatus.byBrain[b];
                    console.log('  - ' + b + ': ' + (s && s.valid ? 'held by ' + s.agentId : 'free'));
                }
                console.log('  Held across stack:', heldLocks.length);
            } catch (e) {
                console.log('  ' + theme.status.warn('Stack lock status unavailable: ' + e.message));
            }
            break;
            
        case 'force': {
            // (lease states, 2026-12-04) The door printed "Lock force released"
            // whether or not anything was removed; the result now says.
            const forced = typeof lock.forceReleaseBrainLockResult === 'function'
                ? lock.forceReleaseBrainLockResult()
                : { removed: !!lock.forceReleaseBrainLock(), state: 'legacy', reason: null };
            if (forced.removed) {
                console.log(theme.status.ok('Lock force released'));
            } else {
                console.log(theme.status.warn('No lock to force release' +
                    (forced.reason ? ' (' + forced.reason + ')' : '')));
            }
            break;
        }
            
        default:
            console.log(`
Vant Brain Lock Management

Usage: vant lock <command>

Commands:
  acquire (acq)   Acquire brain lock for writes
  release (rel)    Release brain lock [token]
  status (stat)    Show lock status (active brain + whole stack)
  force           Force release (admin)

Examples:
  vant lock acquire
  vant lock release abc123token
  vant lock status
  vant lock force
`);
            // (round 18) Unknown command: usage is rc 2, not a successful run.
            // (round 20) ...but a HELP request is not an unknown command: it
            // prints this same block and exits 0 (cli-smoke's standing
            // contract). Round 18's blanket rc 2 broke that here.
            process.exit(/^(-h|--help|help)$/.test(String(action || '')) ? 0 : 2);
    }
}

main().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});