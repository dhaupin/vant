#!/usr/bin/env node
/**
 * vant lock - Brain lock management CLI
 *
 * Usage:
 *   vant lock acquire   - Acquire brain lock
 *   vant lock release   - Release brain lock
 *   vant lock status   - Show lock status
 *   vant lock force    - Force release lock (admin)
 *
 * (round 30) Three things this door got wrong, all measured:
 *
 *   1. IDENTITY. Every invocation claimed the constant agent 'brain', so
 *      VANT_AGENT_ID was ignored and two shells were ONE principal: the second
 *      acquire "refreshed" the first's lease and both believed they held the
 *      exclusive write lock, so the door could never report contention. The
 *      agent is now lock.getAgentId() (VANT_AGENT_ID, else agent-<pid>), or
 *      `--agent <id>`.
 *   2. EXIT CODES. A refused acquire and an absent release printed a ✗ and
 *      exited 0, so `vant lock acquire && do-the-write` proceeded unlocked.
 *      Refusals are rc 1, usage is rc 2, --help stays 0.
 *   3. THE RELEASE TOKEN was one repo-root 0644 file for the WHOLE install, so
 *      `VANT_BRAIN=nova vant lock acquire` clobbered vant's token and vant's
 *      release then answered "token mismatch" while its lease stayed held. The
 *      record now lives beside the lease, per brain, mode 0600, and holds the
 *      identity that acquired it - the module authorises a release by agent id
 *      PLUS token, so a sibling process can still release what its peer took
 *      without every process pretending to be the same agent.
 */

const fs = require('fs');
const path = require('path');
const theme = require('../lib/theme');
const lock = require('../lib/brain-lock');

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

// The token written by <= round 29. Read once and migrated (see
// _readTokenRecord), never written again: one install-wide 0644 file cannot
// prove which brain's lease it belongs to.
const LEGACY_TOKEN_FILE = path.join(__dirname, '..', '.lock-brain-token');

/**
 * The ACTIVE brain's lease key (the module's own resolution: VANT_BRAIN >
 * state.json > default), validated the way the module validates it - a brain
 * name is interpolated into a filename.
 */
function _activeBrainKey() {
    let name = null;
    try { name = (lock.getBrainLock() || {}).brain; } catch (e) { name = null; }
    const key = name || 'default';
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
        throw new Error('Invalid brain name for lock token: ' + key);
    }
    return key;
}

function _tokenFile() {
    // (round 50) The lease root and its filename belong to lib/brain-lock.js;
    // this module asks for the path instead of rebuilding it (the audit's law 1).
    return lock.tokenPathFor(_activeBrainKey());
}

/**
 * Read this brain's token record: { agentId, token, file } or null.
 *
 * A legacy install-wide file is honoured READ-ONLY: it is the repo-root path
 * the pre-round-30 CLI wrote, so an install that never re-runs `acquire` can
 * still release. It is removed only once a write of ours supersedes it (a
 * successful acquire) or a release succeeds - never on read, because a DENIED
 * release must leave the caller's ownership proof exactly where it was.
 */
function _readTokenRecord() {
    _checkRead();
    const file = _tokenFile();
    try {
        if (fs.existsSync(file)) {
            const raw = fs.readFileSync(file, 'utf8').trim();
            if (!raw) return null;
            try {
                const rec = JSON.parse(raw);
                if (rec && typeof rec.token === 'string' && rec.token) {
                    return {
                        agentId: typeof rec.agentId === 'string' && rec.agentId ? rec.agentId : null,
                        token: rec.token,
                        file
                    };
                }
            } catch (e) { /* a bare token from an older writer */ }
            return { agentId: null, token: raw, file };
        }
        if (fs.existsSync(LEGACY_TOKEN_FILE)) {
            const raw = fs.readFileSync(LEGACY_TOKEN_FILE, 'utf8').trim();
            if (!raw) return null;
            // No write here: reading a token is not a state change, and a
            // denied release must not move the caller's proof.
            return { agentId: null, token: raw, file: LEGACY_TOKEN_FILE, legacy: true };
        }
        return null;
    } catch (e) {
        // Not fatal: release still works with an explicit token on the command
        // line. Say why the record was skipped rather than pretending none
        // existed.
        try { console.error(theme.status.warn('Could not read lock token: ' + e.message)); } catch (e2) { /* no tty */ }
        return null;
    }
}

/** Write {agentId, token} for THIS brain, 0600 (it is the ownership proof). */
function _writeTokenRecord(agentId, token) {
    _checkWrite();
    const file = _tokenFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // (vant#827) the OWNERSHIP PROOF: a truncated record is a lease that no
    // later `vant lock` can verify, and the token is gone with it.
    require('../lib/primitives').atomicWriteFile(file, JSON.stringify({ agentId: agentId || null, token }, null, 2) + '\n', { mode: 0o600 });
    // mode only applies on create; an existing file keeps whatever it had.
    try { fs.chmodSync(file, 0o600); } catch (e) { /* best effort */ }
    // A new record supersedes the install-wide one: adopt the brain and stop
    // leaving a 0644 ownership proof shared by every brain.
    try { if (fs.existsSync(LEGACY_TOKEN_FILE)) fs.unlinkSync(LEGACY_TOKEN_FILE); } catch (e) { /* best effort */ }
    return file;
}

function _clearTokenRecord() {
    _checkWrite();
    for (const f of [_tokenFile(), LEGACY_TOKEN_FILE]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { /* best effort */ }
    }
}

// ==================== ARGS ====================
// `--agent <id>` (or --agent=id) anywhere; the first positional is the verb and
// the second is an explicit release token.
const argv = process.argv.slice(2);
let _agentFlag = null;
const positional = [];
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agent') { _agentFlag = argv[++i] || null; continue; }
    if (a.startsWith('--agent=')) { _agentFlag = a.slice('--agent='.length) || null; continue; }
    positional.push(a);
}
const action = positional[0];
const tokenArg = positional[1];
const agentId = _agentFlag || lock.getAgentId();

function _usage() {
    console.log(`
Vant Brain Lock Management

Usage: vant lock <command> [--agent <id>]

Commands:
  acquire (acq)   Acquire brain lock for writes
  release (rel)    Release brain lock [token]
  status (stat)    Show lock status (active brain + whole stack)
  force           Force release (admin)
  install         Show the install lock (the one the write entry points take)
                  --force takes a live one and records the takeover
                  --release removes this process's own lock

Identity:
  --agent <id>    Who is asking (default: $VANT_AGENT_ID, else agent-<pid>)

Examples:
  vant lock acquire
  vant lock release abc123token
  vant lock status
  vant lock force
`);
}

async function main() {
    switch (action) {
        case 'acquire':
        case 'acq': {
            // (vant#640) A CLI acquire is held by a SHELL, not by this process:
            // this pid is gone when the next command asks, so the lease records
            // no owner and stays TTL-bound instead of looking like a crash.
            const res = await lock.acquireBrainLockResult(agentId, undefined, { recordOwner: false });
            if (res && res.token) {
                _writeTokenRecord(res.agentId || agentId, res.token);
                console.log(theme.status.ok(res.state === 'refreshed' ? 'Lock refreshed' : 'Lock acquired'));
                console.log('Agent:', res.agentId || agentId);
                console.log('Token:', res.token);
                return 0;
            }
            const state = (res && res.state) || 'unavailable';
            const reason = res && res.reason ? ' (' + res.reason + ')' : '';
            console.log(theme.status.fail('Could not acquire lock: ' + state + reason));
            let holder = res && res.holder;
            if (!holder) {
                try { holder = (lock.brainLockStatus() || {}).agentId; } catch (e) { holder = null; }
            }
            if (holder) console.log('Held by:', holder);
            // (round 30) A refusal is rc 1. It used to be rc 0, so
            // `vant lock acquire && write` wrote with no lease at all.
            return 1;
        }

        case 'release':
        case 'rel': {
            const rec = _readTokenRecord();
            // The record names the agent that ACQUIRED (a sibling process, or
            // this one if VANT_AGENT_ID is unset). The module authorises a
            // release by agent id + token, so using the recorded identity is
            // what lets a second invocation release the lease - not a constant
            // identity for the whole install.
            const relAgent = (rec && rec.agentId) || agentId;
            const relToken = tokenArg || (rec && rec.token) || null;
            const result = await lock.releaseBrainLock(relAgent, relToken, {});
            // (pass 105) releaseBrainLock ALWAYS returns an object; test the
            // `.success` flag, not truthiness — otherwise a DENIED release
            // printed "Lock released" and deleted the token file.
            if (result && result.success) {
                _clearTokenRecord();
                console.log(theme.status.ok('Lock released'));
                return 0;
            }
            console.log(theme.status.fail((result && result.message) || 'Release failed'));
            // (round 30) "No lock to release" / "owned by <peer>" are refusals.
            return 1;
        }

        case 'status':
        case 'stat': {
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
            return 0;
        }

        case 'force': {
            // (lease states, 2026-12-04) The door printed "Lock force released"
            // whether or not anything was removed; the result now says.
            const forced = typeof lock.forceReleaseBrainLockResult === 'function'
                ? lock.forceReleaseBrainLockResult()
                : { removed: !!lock.forceReleaseBrainLock(), state: 'legacy', reason: null };
            if (forced.removed) {
                _clearTokenRecord();
                console.log(theme.status.ok('Lock force released'));
            } else {
                console.log(theme.status.warn('No lock to force release' +
                    (forced.reason ? ' (' + forced.reason + ')' : '')));
            }
            // Nothing to remove is a no-op, not a refusal: the state was read
            // and reported truthfully.
            return 0;
        }

        case 'install': {
            // (vant#659 wiring) THE OPERATOR DOOR for the lock the write entry
            // points take. The refusal line tells an operator to run
            // `vant lock install --force`; without this verb that advice named a
            // function no shell can call.
            const il = require('../lib/install-lock');
            const flags = positional.slice(1);
            if (flags.includes('--force')) {
                const forced = il.forceReclaim();
                if (forced.reclaimed) {
                    console.log(theme.status.ok('Install lock reclaimed from pid '
                        + ((forced.holder && forced.holder.pid) === null ? 'unknown' : forced.holder.pid)));
                    return 0;
                }
                console.log(theme.status.warn('No install lock reclaimed'
                    + (forced.reason ? ' (' + forced.reason + ')' : '')));
                return 1;
            }
            if (flags.includes('--release')) {
                const rel = il.release();
                if (rel.released) {
                    console.log(theme.status.ok('Install lock released'));
                    return 0;
                }
                console.log(theme.status.fail('Install lock still held by pid '
                    + ((rel.holder && rel.holder.pid) === null ? 'unknown' : rel.holder.pid)));
                return 1;
            }
            const st = il.status();
            if (!st.present) {
                console.log(theme.status.ok('No install lock held'));
                return 0;
            }
            console.log('Install lock:');
            console.log('  Path:', st.path);
            console.log('  Pid:', st.pid === null ? 'unknown' : st.pid);
            if (st.installRoot) console.log('  Install:', st.installRoot);
            console.log('  Held:', st.heldMs === null ? 'unknown' : st.heldMs + ' ms');
            console.log('  Stale:', st.stale);
            if (st.unreadable) console.log('  Unreadable:', st.unreadable);
            return 0;
        }

        default:
            _usage();
            // (round 18) Unknown command: usage is rc 2, not a successful run.
            // (round 20) ...but a HELP request is not an unknown command: it
            // prints this same block and exits 0 (cli-smoke's standing
            // contract). Round 18's blanket rc 2 broke that here.
            return /^(-h|--help|help)$/.test(String(action || '')) ? 0 : 2;
    }
}

main()
    .then((code) => { process.exitCode = code; })
    .catch(e => {
        console.error('Error:', e.message);
        process.exitCode = 1;
    });
