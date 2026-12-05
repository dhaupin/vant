#!/usr/bin/env node
/**
 * Audit round 30 pins - the MCP lockset door.
 *
 * `vant_lock` passed a caller-supplied `agentId` straight to
 * acquireBrainLock/releaseBrainLock. brain-lock's same-agent refresh returns
 * the FILE TOKEN, so:
 *
 *   victim holds  ->  mcp.execute('vant_lock',{action:'acquire',
 *                     agentId:'victim-agent'})
 *                 ->  { acquired: true, token: '<victim token>' }
 *                 ->  mcp.execute('vant_lock',{action:'release',
 *                     agentId:'victim-agent', token})
 *                 ->  { success: true, state: 'released' }
 *
 * The ownership model was a string the caller typed, and the default `human`
 * guest reached the verb (write-class, not in GUEST_AUTHORITY_TOOLS).
 *
 *   R30-L1  acquire naming another agent is refused typed, with NO token
 *   R30-L2  release naming another agent is refused; the holder still holds
 *   R30-L3  the classifier marks vant_lock admin and the handler repeats it
 *   R30-L4  CONTROL: this process acquires and releases its own lease
 *   R30-L5  a status/stack read never hands back the holder's token
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');

scratchBrain('r30lock-' + Date.now().toString(36));

const lock = require('../lib/brain-lock');
const mcp = require('../lib/mcp');
const guests = require('../lib/guests');

const VICTIM = 'r30-victim-agent';
let victimToken = null;

async function main() {
    const results = [];

    // A peer holds the lease (through the MODULE, i.e. a legitimate holder).
    victimToken = await lock.acquireBrainLock(VICTIM);
    assert.ok(victimToken, 'R30 setup: the victim agent could not take the lease');
    assert.strictEqual(lock.brainLockStatus().agentId, VICTIM, 'R30 setup: the lease holder is wrong');

    try {
        // ---- R30-L1: impersonating the holder must not refund his token ----
        const impersonate = await mcp.execute('vant_lock', { action: 'acquire', agentId: VICTIM });
        assert.strictEqual(impersonate && impersonate.token, undefined,
            'R30-L1: acquire-as-victim returned a token: ' + JSON.stringify(impersonate));
        assert.strictEqual(impersonate && impersonate.code, 'E_LOCK_IDENTITY',
            'R30-L1: refused with ' + (impersonate && impersonate.code) + ', expected E_LOCK_IDENTITY');
        results.push('R30-L1 ok (acquire naming another agent refuses typed, no token)');

        // ---- R30-L2: and must not release the holder's lease ----------------
        const spoofRelease = await mcp.execute('vant_lock', {
            action: 'release', agentId: VICTIM, token: victimToken
        });
        assert.strictEqual(spoofRelease && spoofRelease.code, 'E_LOCK_IDENTITY',
            'R30-L2: release-as-victim refused with ' + (spoofRelease && spoofRelease.code));
        const after = lock.brainLockStatus();
        assert.ok(after && after.agentId === VICTIM,
            'R30-L2: the victim\'s lease was released by a caller that does not hold it: ' +
            JSON.stringify(after));
        results.push('R30-L2 ok (release naming another agent refuses; holder still holds)');

        // ---- R30-L3: the two doors agree ------------------------------------
        assert.strictEqual(guests.classifyTool('vant_lock'), 'admin',
            'R30-L3: guests.classifyTool still classifies vant_lock as ' +
            guests.classifyTool('vant_lock'));
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'mcp.js'), 'utf8');
        assert.ok(src.includes("_assertNotGuestAuthority('vant_lock')"),
            'R30-L3: the handler does not repeat the guest-authority check');
        results.push('R30-L3 ok (classifier admin + handler guard)');

        // ---- R30-L5: reads redact the ownership token ------------------------
        const status = await mcp.execute('vant_lock', { action: 'status' });
        assert.ok(status && status.status && typeof status.status === 'object',
            'R30-L5: status did not answer a lease row: ' + JSON.stringify(status).slice(0, 200));
        assert.strictEqual(status.status.token, undefined,
            'R30-L5: status returned the holder token: ' + JSON.stringify(status.status));
        assert.strictEqual(status.status.tokenRedacted, true,
            'R30-L5: status did not say the token was redacted: ' + JSON.stringify(status.status));
        const stack = await mcp.execute('vant_lock', { action: 'stack' });
        assert.ok(!JSON.stringify(stack).includes(victimToken),
            'R30-L5: the stack view leaked the holder token');
        results.push('R30-L5 ok (status/stack redact the holder token)');

        // The victim releases its own lease (module path, as it acquired).
        const ownRelease = await lock.releaseBrainLock(VICTIM, victimToken);
        assert.strictEqual(ownRelease.success, true,
            'R30-L5 cleanup: the legitimate holder could not release: ' + JSON.stringify(ownRelease));
        victimToken = null;

        // ---- R30-L4: CONTROL - this process acquires/releases its own lease --
        const mine = await mcp.execute('vant_lock', { action: 'acquire' });
        assert.strictEqual(mine && mine.acquired, true,
            'R30-L4: a legitimate acquire failed: ' + JSON.stringify(mine));
        assert.ok(mine.token, 'R30-L4: a legitimate acquire returned no token');
        assert.strictEqual(mine.agentId, lock.getAgentId(),
            'R30-L4: the lease was taken for a different identity');
        const released = await mcp.execute('vant_lock', { action: 'release', token: mine.token });
        assert.strictEqual(released && released.success, true,
            'R30-L4: the legitimate holder could not release its own lease: ' + JSON.stringify(released));
        assert.strictEqual(lock.brainLockStatus(), null,
            'R30-L4: the lease survived its own release');
        results.push('R30-L4 ok (CONTROL: own acquire/release unchanged)');
    } finally {
        try { if (victimToken) await lock.releaseBrainLock(VICTIM, victimToken); } catch (e) { /* reaped */ }
        try { lock.forceReleaseBrainLock(); } catch (e) { /* reaped */ }
    }

    for (const line of results) console.log(line);
    console.log(`\n${results.length}/5 round-30 lock-door pins passed`);
}

main().catch((e) => {
    console.error('R30-LOCKDOOR FAIL:', e && e.message);
    process.exitCode = 1;
});
