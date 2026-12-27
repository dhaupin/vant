#!/usr/bin/env node
/**
 * Security pins for the Telegram bot wrapper (T1175-VANT-PJAWY).
 *
 * G1  the token is read at call time, malformed tokens (path/query/control
 *     characters) are refused before any request, and network failures redact
 *     the token from the error text;
 * G2  send() validates chat id, text and options before calling the API;
 * G3  command/message registration validates input, inherited names such as
 *     constructor are never treated as handlers, and message handler failures
 *     do not stop later handlers;
 * G4  startPolling() rejects bad timeouts and stopPolling() ends the loop.
 */

'use strict';

const assert = require('assert');

const network = require('../lib/network');
const telegram = require('../lib/telegram');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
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

function withEnv(token, fn) {
    return async () => {
        const previous = process.env.TELEGRAM_BOT_TOKEN;
        if (token === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = token;
        try { await fn(); }
        finally {
            if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
            else process.env.TELEGRAM_BOT_TOKEN = previous;
        }
    };
}

(async () => {
    console.log('\nTelegram wrapper security pins (T1175-VANT-PJAWY)\n');

    const originalFetchJson = network.fetchJson;

    await test('G1 token is read per call, validated, and redacted from errors', withEnv('111:firstToken', async () => {
        const calls = [];
        network.fetchJson = async (url, opts) => {
            calls.push({ url, opts });
            return { ok: true, result: { message_id: 7 } };
        };
        try {
            await telegram.api('getMe');
            assert.match(calls[0].url, /^https:\/\/api\.telegram\.org\/bot111:firstToken\/getMe$/);

            process.env.TELEGRAM_BOT_TOKEN = '222:secondToken';
            await telegram.api('getMe');
            assert.match(calls[1].url, /^https:\/\/api\.telegram\.org\/bot222:secondToken\/getMe$/);
            assert(!calls[1].url.includes('firstToken'));

            process.env.TELEGRAM_BOT_TOKEN = 'bad/../token?x=1';
            let err = null;
            try { await telegram.api('getMe'); } catch (e) { err = e; }
            assert(err && err.code === 'VAF_INPUT_INVALID', 'malformed token not refused typed: ' + (err && err.code));
            assert.strictEqual(calls.length, 2, 'malformed token reached the network');

            delete process.env.TELEGRAM_BOT_TOKEN;
            let missing = null;
            try { await telegram.api('getMe'); } catch (e) { missing = e; }
            assert(missing, 'missing token was accepted');

            process.env.TELEGRAM_BOT_TOKEN = '333:leakCheckToken';
            network.fetchJson = async (url) => {
                throw new Error('request failed for ' + url);
            };
            let failedCall = null;
            try { await telegram.api('getMe'); } catch (e) { failedCall = e; }
            assert(failedCall, 'network failure did not throw');
            assert(!failedCall.message.includes('333:leakCheckToken'), 'token leaked in error: ' + failedCall.message);
            assert(failedCall.message.includes('[redacted]'), 'redaction marker missing: ' + failedCall.message);
        } finally {
            network.fetchJson = originalFetchJson;
        }
    }));

    await test('G2 send validates inputs before touching the API', withEnv('444:sendToken', async () => {
        const calls = [];
        network.fetchJson = async (url, opts) => {
            calls.push({ url, opts });
            return { ok: true, result: { message_id: 9 } };
        };
        try {
            const out = await telegram.send(123, 'hello', null);
            assert.strictEqual(out.message_id, 9);
            assert.strictEqual(calls.length, 1);
            const body = JSON.parse(calls[0].opts.body);
            assert.strictEqual(body.chat_id, 123);
            assert.strictEqual(body.text, 'hello');
            assert.strictEqual(body.parse_mode, 'Markdown');

            for (const args of [[null, 'x'], ['', 'x'], [NaN, 'x'], [1, 42]]) {
                let err = null;
                try { await telegram.send(args[0], args[1]); } catch (e) { err = e; }
                assert(err && err.code === 'VAF_INPUT_INVALID', 'send accepted ' + JSON.stringify(args));
            }
            assert.strictEqual(calls.length, 1, 'invalid send reached the API');
        } finally {
            network.fetchJson = originalFetchJson;
        }
    }));

    await test('G3 handler registration and dispatch cannot use inherited names', withEnv('555:handlerToken', async () => {
        let seen = null;
        let protoHits = 0;
        const fallthrough = [];
        telegram.onMessage((msg) => fallthrough.push(msg.text));
        assert.doesNotThrow(() => telegram.processUpdate(null));
        assert.doesNotThrow(() => telegram.processUpdate({}));
        // toString/constructor are inherited on a plain object, not registered
        // commands: they must fall through to message handlers, not execute as
        // truthy handler lookups.
        telegram.processUpdate({ message: { chat: { id: 1 }, text: '/toString', from: { id: 3 } } });
        telegram.processUpdate({ message: { chat: { id: 1 }, text: '/constructor', from: { id: 3 } } });
        assert.deepStrictEqual(fallthrough, ['/toString', '/constructor']);

        telegram.onCommand('__proto__', (msg) => { protoHits++; seen = msg; });
        const hits = [];
        telegram.onCommand('ping', (msg) => hits.push(msg.args));
        telegram.processUpdate({ message: { chat: { id: 2 }, text: '/ping one two', from: { id: 3 } } });
        assert.deepStrictEqual(hits, [['one', 'two']]);

        telegram.processUpdate({ message: { chat: { id: 2 }, text: '/__proto__', from: { id: 3 } } });
        assert.strictEqual(protoHits, 1);
        assert.strictEqual(seen.chat, 2);
        assert.strictEqual({}.polluted, undefined);

        for (const bad of ['', 'bad command', 'x'.repeat(40), 42, null]) {
            assert.throws(() => telegram.onCommand(bad, () => {}), (e) => e && e.code === 'VAF_INPUT_INVALID');
        }
        assert.throws(() => telegram.onCommand('ok', 'nope'), (e) => e && e.code === 'VAF_INPUT_INVALID');
        assert.throws(() => telegram.onMessage('nope'), (e) => e && e.code === 'VAF_INPUT_INVALID');

        const messageHits = [];
        telegram.onMessage(() => { throw new Error('handler boom'); });
        telegram.onMessage((msg) => messageHits.push(msg.text));
        assert.doesNotThrow(() => telegram.processUpdate({ message: { chat: { id: 2 }, text: 'plain', from: { id: 3 } } }));
        assert.deepStrictEqual(messageHits, ['plain']);
    }));

    await test('G4 polling validates timeout and stopPolling ends the loop', withEnv('666:pollToken', async () => {
        for (const bad of [-1, 301, NaN, Infinity, '10']) {
            let err = null;
            try { await telegram.startPolling(bad); } catch (e) { err = e; }
            assert(err && err.code === 'VAF_INPUT_INVALID', 'bad timeout accepted: ' + String(bad));
        }
        network.fetchJson = async () => {
            await new Promise((r) => setTimeout(r, 10));
            return { ok: true, result: [] };
        };
        try {
            const loop = telegram.startPolling(1);
            await new Promise((r) => setTimeout(r, 40));
            telegram.stopPolling();
            await Promise.race([
                loop,
                new Promise((_, reject) => setTimeout(() => reject(new Error('stopPolling did not end the loop')), 500))
            ]);
        } finally {
            network.fetchJson = originalFetchJson;
        }
    }));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.log('\n\u2717 suite crashed :: ' + (e && e.stack || e));
    process.exit(1);
});
