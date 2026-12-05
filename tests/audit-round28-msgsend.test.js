#!/usr/bin/env node
/**
 * Audit round 28 pins - msg's write capability floor on the CHANNEL API.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round28-msgsend.test.js
 *
 * Round 27 migrated post()/the read gate onto lib/gate.js and made a refused
 * persist answer E_MSG_PERSIST, but send() and clear() consulted NO capability
 * at all. This pins the floor on both:
 *
 *   R28-S1  an explicit canWrite:false refuses send() typed, and nothing is
 *           delivered, published, stored or even bucketed.   [discriminating]
 *   R28-S2  an explicit canWrite:false refuses clear() typed, and the channel
 *           (its messages, handlers and owner) survives.    [discriminating]
 *   R28-S3  CONTROL: a permitted sandbox still round-trips send/clear with the
 *           unchanged shapes, and round 27's E_MSG_PERSIST still reports a
 *           refused persist instead of success.
 */

'use strict';

require('./scratch-brain').scratchBrain('r28msg' + Date.now().toString(36));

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

    await check('R28-S1 a denied send is refused typed and delivers nothing', async () => {
        const channel = 'r28denied-chan';
        const seen = [];
        msg.subscribe(channel, (m) => seen.push(m));

        sb.setCapabilities({ canRead: true, canWrite: false });
        let refused;
        try {
            refused = msg.send(channel, { content: 'must not be delivered' });
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }

        assert(refused && refused.error,
            'an explicitly denied sandbox still sent a channel message: ' + JSON.stringify(refused));
        assert(refused.code === 'CAPABILITY_NOT_ALLOWED',
            'the send refusal code drifted: ' + refused.code + ' (' + refused.error + ')');
        assert(seen.length === 0,
            'the refused send still published to ' + seen.length + ' handler(s)');
        assert(msg.channelMessages(channel).length === 0,
            'the refused send left ' + msg.channelMessages(channel).length + ' message(s) in the channel');

        // The channel bucket must not have been created by the refused write.
        sb.setCapabilities({ canRead: true, canWrite: false });
        try {
            // A second refused send must also answer typed, not "true" because a
            // bucket now exists from the first attempt.
            const again = msg.send(channel, { content: 'still refused' });
            assert(again && again.code === 'CAPABILITY_NOT_ALLOWED',
                'a second denied send answered ' + JSON.stringify(again));
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }
        assert(msg.channelMessages(channel).length === 0, 'the channel gained a message while denied');
    });

    await check('R28-S2 a denied clear is refused typed and the channel survives', async () => {
        const channel = 'r28keep-chan';
        const seen = [];
        msg.subscribe(channel, (m) => seen.push(m));

        sb.setCapabilities({ canRead: true, canWrite: true });
        const sentOk = msg.send(channel, { content: 'the row that must survive' });
        assert(sentOk === true, 'permitted send stopped answering true: ' + JSON.stringify(sentOk));
        assert(msg.channelMessages(channel).length === 1, 'the channel did not take its message');
        const owned = msg.setChannelOwner(channel, 'agent:r28keeper');
        assert(owned && owned.ok === true, 'channel owner setup changed shape: ' + JSON.stringify(owned));

        sb.setCapabilities({ canRead: true, canWrite: false });
        let refused;
        try {
            refused = msg.clear(channel);
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }

        assert(refused && refused.error,
            'an explicitly denied sandbox cleared the channel (clear answered ' + JSON.stringify(refused) + ')');
        assert(refused.code === 'CAPABILITY_NOT_ALLOWED',
            'the clear refusal code drifted: ' + refused.code + ' (' + refused.error + ')');

        const survivors = msg.channelMessages(channel);
        assert(survivors.length === 1,
            'the refused clear dropped the channel message(s): ' + survivors.length + ' left');

        msg.publish(channel, { content: 'handler still attached' });
        assert(seen.length === 2,
            'the refused clear unsubscribed the handlers (' + seen.length + ' seen, expected 2)');

        // The owner stamp is claim-once, so a DIFFERENT ref must still be
        // refused: if the refused clear had dropped it, this would succeed.
        const reclaim = msg.setChannelOwner(channel, 'agent:r28intruder');
        assert(reclaim && reclaim.ok === false && reclaim.code === 'E_CHANNEL_OWNED',
            'the refused clear dropped the channel owner (a new claim succeeded): ' + JSON.stringify(reclaim));
        assert(reclaim.ownerRef === 'agent:r28keeper',
            'the surviving owner stamp drifted: ' + JSON.stringify(reclaim.ownerRef));
    });

    await check('R28-S3 CONTROL: permitted send/clear and the persist verdict are unchanged', async () => {
        sb.setCapabilities({ canRead: true, canWrite: true });
        try {
            const channel = 'r28control-chan';
            const seen = [];
            msg.subscribe(channel, (m) => seen.push(m));

            const sent = msg.send(channel, { content: 'ipc' });
            assert(sent === true, 'send no longer answers true on success: ' + JSON.stringify(sent));
            assert(msg.channelMessages(channel).length === 1, 'the permitted send did not land');
            assert(seen.length === 1, 'the permitted send did not publish');

            const cleared = msg.clear(channel);
            assert(cleared === undefined,
                'clear\'s success return shape drifted: ' + JSON.stringify(cleared));
            assert(msg.channelMessages(channel).length === 0, 'the permitted clear did not empty the channel');

            // Round 27's contract, re-pinned here because send() gained a gate.
            const origPersist = stateStore.persist;
            stateStore.persist = () => false;
            let failedSend;
            try {
                failedSend = msg.send('r28nopersist-chan', { content: 'in memory only' });
            } finally {
                stateStore.persist = origPersist;
            }
            assert(failedSend && failedSend.ok === false && failedSend.code === 'E_MSG_PERSIST',
                'a send whose persist failed answered success: ' + JSON.stringify(failedSend));
            assert(failedSend.delivered === true,
                'the failed send did not say the in-process delivery still happened');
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
