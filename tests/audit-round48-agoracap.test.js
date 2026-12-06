#!/usr/bin/env node
/**
 * Round 48 — the forum's live-stream lane, and the cap that killed it.
 *
 * Measured defect: `forum.publish()` fired `stream.enqueue('forum:pub', …)`
 * inside a SYNCHRONOUS try/catch. `enqueue` is async: it persists the WHOLE
 * append-only queue through brain.write -> vaf, whose document cap is
 * MAX_STRING_LENGTH (100000 chars). A real brain sits one publication below
 * that (models/private/vant/stream/forumpub.md measured 99 791 bytes), so the
 * next publish's enqueue rejected — and the rejection was never caught,
 * because a sync catch cannot catch an async refusal. Process died:
 * `tests/agora-tenancy`'s CLI round-trip failed with
 * "Unhandled Rejection: VantError: content too long: max 100000".
 *
 * Pins:
 *   R48-1 a refused stream enqueue is OBSERVED (health reports it) and never
 *         becomes an unhandled rejection, and the publish still succeeds  [discriminating]
 *   R48-2 an over-cap body refuses TYPED before any mutation, and never
 *         reaches the stream lane                                          [discriminating]
 *   R48-3 a normal publish accepts the stream enqueue (stream:'queued')   [control]
 *   R48-4 an empty/whitespace body still refuses invalid_content          [control]
 *
 * ISOLATION: scratch brain; no child processes.
 */

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('r48forum-' + Date.now().toString(36));

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const lib = (name) => path.join(ROOT, 'lib', name);

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const ok = await fn();
        if (ok === false) throw new Error('assertion failed');
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

async function main() {
    console.log('\nForum stream-cap pins (round 48)  (scratch brain: ' + SCRATCH_BRAIN + ')');

    const sandbox = require(lib('sandbox'));
    sandbox.setScopes(['read', 'write']);
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });

    const forumMod = require(lib('forum'));
    const forum = forumMod.forum;
    const stream = require(lib('stream'));
    const realEnqueue = stream.enqueue;

    await test('R48-1: a refused stream enqueue is observed, not an unhandled rejection', async () => {
        const rejections = [];
        const onRejection = (e) => rejections.push(e);
        process.on('unhandledRejection', onRejection);
        stream.enqueue = () => Promise.reject(new Error('content too long: max 100000'));
        try {
            const r = await forum.publish('r48-cap', 'body small enough for the board');
            // Let the rejected promise settle and any unhandled rejection fire.
            // Checked BEFORE any shape assertion so the failure this suite
            // exists for (the escaped rejection) is the one it reports.
            await new Promise((res) => setTimeout(res, 50));
            assert(!rejections.some((e) => /too long/.test(String(e && e.message))),
                'the stream refusal escaped as an unhandled rejection');
            assert(r && r.published === true, 'publish must still succeed: ' + JSON.stringify(r));
            assert(r.stream === 'queued', 'stream accepted synchronously should report queued, got ' + r.stream);
            const health = forumMod.streamHealth();
            assert(health.state === 'refused', 'stream health must report the refusal: ' + JSON.stringify(health));
            assert(/too long/.test(health.lastError || ''), 'health must carry the reason: ' + JSON.stringify(health));
        } finally {
            stream.enqueue = realEnqueue;
            process.removeListener('unhandledRejection', onRejection);
        }
        return true;
    });

    await test('R48-2: an over-cap body refuses typed BEFORE mutation or streaming', async () => {
        const before = forum.publications.size;
        let streamCalls = 0;
        stream.enqueue = () => { streamCalls++; return Promise.resolve({ id: 'x' }); };
        try {
            const big = 'x'.repeat(65537); // MAX_PUB_CONTENT is 65536
            const r = await forum.publish('r48-huge', big);
            assert(r && r.published === false, 'an over-cap body must refuse: ' + JSON.stringify({ published: r.published }));
            assert(r.code === 'E_FORUM_CONTENT', 'typed code expected E_FORUM_CONTENT, got ' + r.code);
            assert(/oversize/.test(r.reason || ''), 'reason should be oversize_content, got ' + r.reason);
            assert(forum.publications.size === before, 'a refused publish mutated the board');
            assert(streamCalls === 0, 'a refused publish must never reach the stream lane (calls=' + streamCalls + ')');
        } finally {
            stream.enqueue = realEnqueue;
        }
        return true;
    });

    await test('R48-3: a normal publish accepts the stream enqueue', async () => {
        let calls = 0;
        stream.enqueue = (name, payload) => {
            calls++;
            assert(name === 'forum:pub', 'stream name must be forum:pub, got ' + name);
            assert(payload && payload.id, 'the publication payload must ride the stream');
            return Promise.resolve({ id: 'w_test', stream: name });
        };
        try {
            const r = await forum.publish('r48-ok', 'normal body');
            assert(r.published === true, 'normal publish must succeed');
            assert(r.stream === 'queued', 'normal publish should report queued, got ' + r.stream);
            assert(calls === 1, 'exactly one enqueue expected, got ' + calls);
        } finally {
            stream.enqueue = realEnqueue;
        }
        return true;
    });

    await test('R48-4: an empty body still refuses invalid_content', async () => {
        const r = await forum.publish('r48-empty', '   ');
        assert(r && r.published === false, 'empty body must refuse');
        assert(r.code === 'E_FORUM_CONTENT', 'typed code expected E_FORUM_CONTENT, got ' + r.code);
        assert(r.reason === 'invalid_content', 'reason should be invalid_content, got ' + r.reason);
        return true;
    });

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e.stack || e.message);
    process.exit(1);
});
