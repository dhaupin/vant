#!/usr/bin/env node
/**
 * Round 62 lane 3 pins - the STATIC canWrite() verdict is not the enforcement
 * verdict (forum unpublish, brain-lock write warning).
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round62-forumbrainlock.test.js
 *
 * THE CLASS (refusal read as absence / corruption read as success):
 *
 *   D1 - lib/forum.js `unpublish()` asked `sandbox.canWrite()` - the STATIC
 *        capability flag. It is FALSE on every untouched default install, so a
 *        stock tree could not unpublish a single publication (measured: the
 *        call answered `{unpublished:false,reason:'sandbox_write_denied'}`).
 *        The same verdict ignores sudo tasks and durable grants, a probe that
 *        THREW was graded as a denial, and the refusal carried no code, so a
 *        caller could not tell "denied" from "could not ask".
 *   D2 - lib/brain-lock.js `_checkWrite()` emitted
 *        `brain-lock:writePermissionMissing` on the same static verdict, so
 *        every lease acquire in a stock install announced a missing write
 *        permission (and a granted write never cleared it).
 *
 *   P1  an explicitly granted canWrite still unpublishes (CONTROL)
 *   P2  the untouched default posture can unpublish                  (was: denied)
 *   P3  a configured canWrite:false refuses with a NAMED code and leaves the
 *       publication live                                             (was: no code)
 *   P4  the untouched default posture emits NO missing-write event   (was: emitted)
 *   P5  a configured canWrite:false emits the event WITH the gate code
 *                                                                    (was: no code)
 *   P6  a denied write still lets the lease acquire run (no throw) (CONTROL)
 *
 * P2/P3 are behavioural on the real forum API; P4/P5 drive the real lease
 * acquire and subscribe to the real event bus. P1/P6 are the no-over-reach
 * controls. The pre-fix proof is a copy-swap of lib/forum.js + lib/brain-lock.js
 * from HEAD (see the lane report): P2/P3/P4/P5 must fail there.
 */

'use strict';

process.env.VANT_GATE_QUIET = '1'; // silence the untouched-stub advisory; this suite grades verdicts

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const sb = sandboxMod.defaultSandbox;
const event = require(path.join(ROOT, 'lib', 'event'));
const forumMod = require(path.join(ROOT, 'lib', 'forum'));
const brainLock = require(path.join(ROOT, 'lib', 'brain-lock'));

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

// ==================== SANDBOX POSTURE SWAP ====================
// The sandbox is a process singleton. Each pin takes a snapshot, configures the
// posture it grades, and restores it in a finally. agentId is pinned to a name
// with no sudo task so the verdict is exactly the static capability floor (a
// stray task for 'default' would widen it and make the denial pin vacuous).
const NO_TASK_AGENT = 'r62-lane3-no-sudo-task';

function snapshot() {
    return {
        capabilities: { ...sb.capabilities },
        explicitly: sb._explicitlyConfigured,
        agentId: sb.agentId
    };
}

function restore(s) {
    sb.capabilities = { ...s.capabilities };
    sb._explicitlyConfigured = s.explicitly;
    sb.agentId = s.agentId;
}

async function withPosture(caps, fn) {
    const was = snapshot();
    try {
        if (caps) {
            sb.agentId = NO_TASK_AGENT;
            sb.setCapabilities(caps);
        }
        return await fn();
    } finally {
        restore(was);
    }
}

// ==================== FORUM ====================
function seed(f) {
    const barcode = 'PUB-R62L3-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    f.publications.set(barcode, {
        id: barcode,
        author: 'r62-lane3',
        title: 'round 62 pin',
        content: 'body that must survive a refusal',
        createdAt: Date.now(),
        encrypted: false,
        tags: []
    });
    return barcode;
}

(async () => {
    await check('P1 an explicitly granted canWrite still unpublishes (CONTROL)', async () => {
        await withPosture({ canWrite: true }, async () => {
            const f = new forumMod.Forum();
            const barcode = seed(f);
            const out = await f.unpublish(barcode);
            assert(out && out.unpublished === true, 'a granted canWrite was refused: ' + JSON.stringify(out));
            assert(f.publications.get(barcode).content === undefined,
                'the answer said unpublished but the record was not tombstoned');
        });
    });

    await check('P2 the untouched default posture can unpublish', async () => {
        await withPosture(null, async () => {
            assert(sb._explicitlyConfigured !== true,
                'setup: the sandbox is already configured (' + JSON.stringify(sb._explicitlyConfigured) + '), so this is not the untouched posture');
            const f = new forumMod.Forum();
            const barcode = seed(f);
            const out = await f.unpublish(barcode);
            assert(out && out.unpublished === true,
                'a stock install could not unpublish - the static canWrite() verdict was read as enforcement: ' + JSON.stringify(out));
            assert(f.publications.get(barcode).content === undefined, 'the stock unpublish did not tombstone the record');
        });
    });

    await check('P3 a configured canWrite:false refuses with a named code and keeps the publication live', async () => {
        await withPosture({ canWrite: false }, async () => {
            const f = new forumMod.Forum();
            const barcode = seed(f);
            const out = await f.unpublish(barcode);
            assert(out && out.unpublished === false, 'the denied write answered success: ' + JSON.stringify(out));
            assert(out.code === 'CAPABILITY_NOT_ALLOWED',
                'the refusal carried no named code: ' + JSON.stringify(out));
            assert(f.publications.get(barcode) && f.publications.get(barcode).content === 'body that must survive a refusal',
                'a REFUSED unpublish still rewrote the publication');
        });
    });

    // ==================== BRAIN LOCK ====================
    const EVENT = 'brain-lock:writePermissionMissing';
    // Every acquire pin gets its OWN brain name: the lease file is per brain,
    // not per agent, so two pins on the default brain would contend with each
    // other (measured: a stale 30s lease from the previous pin answered
    // 'held' and turned a green pin red for the harness's reason).
    const RUN = Math.floor(Math.random() * 1e6).toString(36);
    const brainFor = (name) => 'r62l3' + RUN + name;

    /** Acquire a lease and record every write-permission event it raised. */
    async function acquireWatching(agentId, brain) {
        const seen = [];
        const handler = (data) => seen.push(data);
        event.on(EVENT, handler);
        let out = null;
        try {
            out = await brainLock.acquireBrainLockResult(agentId, 30000, { brain });
            return { seen, out };
        } finally {
            event.off(EVENT, handler);
            // Release with the token the acquire returned: a second acquire by
            // the same agent is a REFRESH only when the caller holds its token,
            // and otherwise spends the whole backoff window on a peer it owns.
            try {
                if (out && out.token) await brainLock.releaseBrainLock(agentId, out.token, { brain });
            } catch (e) { /* best-effort cleanup */ }
        }
    }

    await check('P4 the untouched default posture emits NO missing-write event', async () => {
        await withPosture(null, async () => {
            assert(sb._explicitlyConfigured !== true, 'setup: the sandbox is already configured');
            const { seen, out } = await acquireWatching('r62-l3-stock', brainFor('-stock'));
            assert(out && (out.state === 'acquired' || out.state === 'refreshed'),
                'setup: the lease was not acquired (' + JSON.stringify(out) + ')');
            assert(seen.length === 0,
                'a stock install announced a missing write permission ' + seen.length + ' time(s) - the static verdict was read as enforcement: ' + JSON.stringify(seen[0]));
        });
    });

    await check('P5 a configured canWrite:false emits the event WITH the gate code', async () => {
        await withPosture({ canWrite: false }, async () => {
            const { seen, out } = await acquireWatching('r62-l3-denied', brainFor('-denied'));
            assert(out && (out.state === 'acquired' || out.state === 'refreshed'),
                'setup: the lease was not acquired under denial (' + JSON.stringify(out) + ')');
            assert(seen.length === 1, 'the denied write raised ' + seen.length + ' event(s), expected 1');
            assert(seen[0].code === 'CAPABILITY_NOT_ALLOWED',
                'the warning carried no named code: ' + JSON.stringify(seen[0]));
        });
    });

    await check('P6 a denied write still lets the lease acquire run (CONTROL)', async () => {
        await withPosture({ canWrite: false }, async () => {
            const brain = brainFor('-readonly');
            let threw = null;
            let out = null;
            try {
                out = await brainLock.acquireBrainLockResult('r62-l3-readonly', 30000, { brain });
            } catch (e) {
                threw = e;
            }
            try {
                if (out && out.token) await brainLock.releaseBrainLock('r62-l3-readonly', out.token, { brain });
            } catch (e) { /* best-effort cleanup */ }
            assert(!threw, 'a denied write THREW out of the coordination path: ' + (threw && threw.message));
            assert(out && typeof out.state === 'string',
                'the acquire answered no state: ' + JSON.stringify(out));
        });
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
