#!/usr/bin/env node
/**
 * Audit round 32 pins - the ownership token is not public data.
 *
 * `brainLockStatus()` returned the lease's raw `token` to every caller. That
 * token is exactly what authorises `releaseBrainLock`, so any direct/REST
 * consumer of lib/brain-lock held the same authority as the holder (round 30
 * only redacted the MCP door's own copy). Status now omits it and says
 * `tokenRedacted: true`; the holder may ask via
 * `{ includeToken: true, agentId: <holder> }`; verification for
 * `security.validateLock` goes through `verifyLeaseToken()`, which never
 * returns the file token.
 *
 *   R32-1  a held lease's status (and every stack/held row) carries NO token
 *          and reports tokenRedacted          -- DISCRIMINATING
 *   R32-2  the HOLDER can still get the token, and release works (module)
 *   R32-3  a non-holder asking for includeToken gets nothing usable
 *          (tokenWithheld), and verifyLeaseToken refuses it -- DISCRIMINATING
 *   R32-4  security.validateLock still validates the holder's token (the
 *          consumer that used to read status.token) -- DISCRIMINATING
 *   R32-5  CONTROL: contention is refused and `vant lock status` still exits 0
 *          without printing the token
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');

scratchBrain('r32lease' + Date.now().toString(36));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
    assert(Object.is(actual, expected), msg + ' (got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
}

function runCli(args, env) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js')].concat(args), {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, env || {})
    });
    return { status: r.status, signal: r.signal, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

(async () => {
    const lock = require('../lib/brain-lock');
    const security = require('../lib/security');

    const HOLDER = 'agent-r32-holder';
    const OTHER = 'agent-r32-other';

    let holderToken = null;
    const acquired = await lock.acquireBrainLockResult(HOLDER, 60000);
    holderToken = acquired.token;
    assert(holderToken, 'setup: the holder could not take the lease: ' + JSON.stringify(acquired));

    try {
        await check('R32-1 a held lease never returns its token on a status surface', async () => {
            const s = lock.brainLockStatus();
            assert(s && s.agentId === HOLDER, 'status did not name the holder: ' + JSON.stringify(s));
            assert(!('token' in s) || s.token === undefined || s.token === null,
                'status still carries the ownership token: ' + JSON.stringify(s));
            eq(s.tokenRedacted, true,
                'status does not say the token was withheld: ' + JSON.stringify(s));

            const stack = lock.getStackLockStatus();
            for (const [brain, row] of Object.entries(stack.byBrain || {})) {
                if (!row) continue;
                assert(!row.token, 'stack row for ' + brain + ' carries a token: ' + JSON.stringify(row));
            }
            const held = lock.listStackLocks();
            for (const row of held) {
                assert(!row.token, 'held row carries a token: ' + JSON.stringify(row));
                eq(row.tokenRedacted, true, 'held row is not marked redacted: ' + JSON.stringify(row));
            }
        });

        await check('R32-2 the holder can still get the token (holder-only opt-in)', async () => {
            const s = lock.brainLockStatus({ includeToken: true, agentId: HOLDER });
            eq(s.token, holderToken,
                'the HOLDER could not retrieve its own token: ' + JSON.stringify(s));
            eq(s.tokenRedacted, false, 'a holder token is marked redacted');
            const verified = lock.verifyLeaseToken(HOLDER, holderToken);
            eq(verified.valid, true,
                'the holder token did not verify: ' + JSON.stringify(verified));
        });

        await check('R32-3 a non-holder gets nothing usable', async () => {
            const s = lock.brainLockStatus({ includeToken: true, agentId: OTHER });
            assert(!s.token, 'a non-holder was handed the ownership token: ' + JSON.stringify(s));
            eq(s.tokenWithheld, 'not-holder',
                'the withholding is not named: ' + JSON.stringify(s));
            const noId = lock.brainLockStatus({ includeToken: true });
            assert(!noId.token, 'an anonymous includeToken returned the token: ' + JSON.stringify(noId));
            eq(noId.tokenWithheld, 'agent-id-required',
                'an anonymous includeToken is not named: ' + JSON.stringify(noId));

            const wrongAgent = lock.verifyLeaseToken(OTHER, holderToken);
            eq(wrongAgent.valid, false, 'a non-holder token verified');
            eq(wrongAgent.reason, 'wrong_agent', 'wrong reason: ' + JSON.stringify(wrongAgent));
            const wrongToken = lock.verifyLeaseToken(HOLDER, 'not-the-token');
            eq(wrongToken.valid, false, 'a wrong token verified');
            eq(wrongToken.reason, 'invalid_token', 'wrong reason: ' + JSON.stringify(wrongToken));
        });

        await check('R32-4 security.validateLock still validates the holder token', async () => {
            const ok = await security.validateLock(holderToken, HOLDER);
            eq(ok.valid, true,
                'validateLock refused the HOLDER with its own token: ' + JSON.stringify(ok));
            const bad = await security.validateLock('r32-wrong-token', HOLDER);
            eq(bad.valid, false, 'validateLock accepted a wrong token');
            eq(bad.reason, 'invalid_token',
                'validateLock named ' + JSON.stringify(bad.reason) + ' for a wrong token');
            const spoof = await security.validateLock(holderToken, OTHER);
            eq(spoof.valid, false, 'validateLock accepted a spoofed agent');
        });

        // The holder release must still work with the redaction in place.
        const released = await lock.releaseBrainLock(HOLDER, holderToken);
        eq(released.success, true,
            'the holder could not release after redaction: ' + JSON.stringify(released));
        eq(lock.brainLockStatus(), null, 'the lease survived its own release');

        await check('R32-5 CONTROL: contention refused; CLI status exits 0 and prints no token', async () => {
            // (vant#640) The contention half needs a LIVE holder. A CLI child
            // that acquired and exited owns nothing a writer could trust, and
            // its lease is now reclaimable at once (reason owner-gone), so
            // contending against it would grade liveness, not contention.
            // Take the lease in THIS process first, then let the CLI part run.
            const live = await lock.acquireBrainLockResult('agent-r32-live', 60000);
            eq(!!live && typeof live.token === 'string' && live.token.length > 0, true,
                'could not take the live lease for the contention half: ' + JSON.stringify(live));
            const contendedLive = await lock.acquireBrainLockResult('agent-r32-second', 60000);
            eq(contendedLive.token, null,
                'a second agent acquired a live holder\'s lease: ' + JSON.stringify(contendedLive));
            eq(contendedLive.state, 'held',
                'contention answered ' + contendedLive.state + ': ' + JSON.stringify(contendedLive));
            const liveRelease = await lock.releaseBrainLock('agent-r32-live', live.token);
            eq(liveRelease.success, true, 'the live holder could not release: ' + JSON.stringify(liveRelease));

            const a = runCli(['lock', 'acquire', '--agent', 'agent-r32-cli']);
            eq(a.status, 0,
                'CLI acquire exited ' + a.status + ': ' + a.stdout + a.stderr);
            const cliToken = (a.stdout.match(/Token:\s*([A-Za-z0-9_-]+)/) || [])[1];
            assert(cliToken, 'CLI acquire printed no token: ' + a.stdout);

            try {
                const s = runCli(['lock', 'status']);
                eq(s.status, 0, 'CLI status exited ' + s.status + ': ' + s.stdout + s.stderr);
                assert(/Lock Status/.test(s.stdout), 'CLI status printed no status block: ' + s.stdout);
                assert(!s.stdout.includes(cliToken),
                    'CLI status printed the ownership token: ' + s.stdout);

                const rel = runCli(['lock', 'release'], { VANT_AGENT_ID: 'agent-r32-cli' });
                eq(rel.status, 0,
                    'CLI release exited ' + rel.status + ': ' + rel.stdout + rel.stderr);
                assert(/released/i.test(rel.stdout), 'CLI release printed no success: ' + rel.stdout);
                eq(lock.brainLockStatus(), null, 'the lease survived the CLI release');
            } finally {
                lock.forceReleaseBrainLock();
            }
        });
    } finally {
        try { lock.forceReleaseBrainLock(); } catch (e) { /* best effort */ }
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('R32 FAIL:', e && e.message);
    process.exit(1);
});
