#!/usr/bin/env node
/**
 * Audit round 27 pins - msg's capability gate + its persist verdict.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round27-msggate.test.js
 *
 *   R27-M1  a STOCK (untouched) sandbox posts into a conversation and reads it
 *           back through the read gate, with at most one advisory — the static
 *           verdict refused both on a fresh install.       [discriminating]
 *   R27-M2  an EXPLICITLY configured deny still refuses: post answers the typed
 *           shape and stores nothing; a gated read throws ECAP.
 *                                                          [discriminating]
 *   R27-M3  a refused persist is REPORTED, not answered as success: post says
 *           E_MSG_PERSIST (keeping the id) and send says ok:false though it
 *           delivered in-process.                          [discriminating]
 *   R27-M4  CONTROL: a permitted sandbox round-trips an unchanged shape.
 */

'use strict';

require('./scratch-brain').scratchBrain('r27msg' + Date.now().toString(36));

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

(async () => {
    const msg = require('../lib/msg');
    const sandbox = require('../lib/sandbox');
    const stateStore = require('../lib/state-store');
    const sb = sandbox.defaultSandbox;
    assert(sb, 'no default sandbox in this process');

    await check('R27-M1 a stock sandbox posts and reads through the gate, one advisory', async () => {
        assert(sb._explicitlyConfigured !== true,
            'the sandbox was already explicitly configured before this pin; the stock posture cannot be graded');

        const warns = [];
        const origWarn = console.warn;
        console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
        let posted, read;
        try {
            msg.create({ id: 'r27stock' });
            posted = msg.post('r27stock', 'hello from a stock install');
            read = msg.messages('r27stock', { userCtx: { sub: 'agent:r27stock', roles: ['agent'] } });
        } finally {
            console.warn = origWarn;
        }

        assert(posted && !posted.error, 'a stock sandbox refused a post: ' + JSON.stringify(posted));
        assert(Array.isArray(read) && read.length === 1,
            'a stock sandbox refused a gated read (got ' + (read && read.length) + ' messages)');

        const advisories = warns.filter(w => /Sandbox not configured/i.test(w));
        assert(advisories.length <= 1,
            'the unconfigured-sandbox advisory printed ' + advisories.length + ' times (expected at most one)');
    });

    await check('R27-M2 an explicit deny still refuses, typed, and stores nothing', async () => {
        const conv = msg.create({ id: 'r27denied' });
        sb.setCapabilities({ canRead: true, canWrite: false });
        try {
            const refused = msg.post('r27denied', 'must not land');
            assert(refused && refused.error,
                'an explicitly denied sandbox posted a message: ' + JSON.stringify(refused));
            assert(refused.code === 'CAPABILITY_NOT_ALLOWED',
                'the post refusal code drifted: ' + refused.code + ' (' + refused.error + ')');
            assert(msg.messages('r27denied').length === 0,
                'the refused message landed in the conversation');
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }

        sb.setCapabilities({ canRead: false, canWrite: true });
        try {
            let threw = null;
            try { msg.messages('r27denied', { userCtx: { sub: 'agent:r27denied' } }); }
            catch (e) { threw = e; }
            assert(threw, 'an explicitly denied canRead was not refused');
            assert(threw.code === 'CAPABILITY_NOT_ALLOWED',
                'the read refusal code drifted: ' + threw.code + ' (' + threw.message + ')');
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }
        assert(conv && conv.id === 'r27denied', 'conversation setup changed shape');
    });

    await check('R27-M3 a refused persist is reported, not answered as success', async () => {
        msg.create({ id: 'r27nopersist' });
        const origPersist = stateStore.persist;
        stateStore.persist = () => false;
        let posted, sent;
        try {
            posted = msg.post('r27nopersist', 'in memory only');
            sent = msg.send('r27nopersist-chan', { content: 'in memory only' });
        } finally {
            stateStore.persist = origPersist;
        }

        assert(posted && posted.code === 'E_MSG_PERSIST',
            'a message whose write failed answered the success shape: ' + JSON.stringify(posted));
        assert(posted.persisted === false, 'the failed post did not say persisted:false');
        assert(typeof posted.id === 'string' && posted.id.length > 0,
            'the failed post dropped the message id a caller can still use');

        assert(sent && sent.ok === false && sent.code === 'E_MSG_PERSIST',
            'a channel send whose write failed answered success: ' + JSON.stringify(sent));
        assert(sent.delivered === true,
            'the failed send did not say the in-process delivery still happened');

        // The stub is gone: the next write must be honest again.
        const after = msg.post('r27nopersist', 'persisted again');
        assert(after && !after.error, 'post stayed broken after the persist stub was removed: ' + JSON.stringify(after));
    });

    await check('R27-M4 CONTROL: a permitted sandbox round-trips an unchanged shape', async () => {
        sb.setCapabilities({ canRead: true, canWrite: true });
        try {
            msg.create({ id: 'r27control' });
            const posted = msg.post('r27control', 'control message');
            assert(posted && typeof posted.id === 'string' && posted.conversation === 'r27control',
                'post shape drifted: ' + JSON.stringify(posted));
            assert(posted.encryption === 'plain', 'post encryption layer drifted: ' + posted.encryption);
            assert(msg.messages('r27control').length === 1, 'the control message did not land');

            const sent = msg.send('r27control-chan', { content: 'ipc' });
            assert(sent === true, 'send no longer answers true on success: ' + JSON.stringify(sent));
            assert(msg.channelMessages('r27control-chan').length === 1, 'the channel message did not land');
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
