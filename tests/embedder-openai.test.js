#!/usr/bin/env node
/**
 * (#444) OpenAI embedder: the fail-closed question, without a live call.
 *
 * This module is network-facing, so the honest pins are the ones that hold
 * BEFORE the wire: "is it configured?" and "does it refuse without a key
 * instead of dialing?". Every fetch below is a stub installed for one pin and
 * restored in a finally; nothing leaves the process.
 *
 *   E1 isAvailable() is a pure key test: no key = false, options/env key = true
 *   E2 generate()/generateBatch() without a key throw CONFIG_MISSING and never
 *      touch fetch (the no-network pin)
 *   E3 generate() posts the documented shape and returns the vector
 *   E4 a non-ok response becomes a typed API_RESPONSE_ERROR carrying the status
 *   E5 generateBatch() sends the array and returns one vector per input
 *   E6 a custom baseUrl is honoured (no hardcoded host)
 *
 * Run: node tests/embedder-openai.test.js
 */

'use strict';

const assert = require('assert');
const { OpenAIEmbedder, create } = require('../lib/embedders/openai');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

/** Install a fetch stub for one pin; restore whatever was there before. */
async function withFetch(stub, fn) {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, opts) => {
        calls.push({ url, opts });
        return stub(url, opts);
    };
    try {
        await fn(calls);
    } finally {
        globalThis.fetch = original;
    }
}

const ok = (data) => async () => ({
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => ''
});

console.log('\n🧠 OPENAI EMBEDDER (#444)\n');

(async () => {
    const savedEnv = process.env.OPENAI_API_KEY;

    await test('E1 isAvailable() is a pure key test', async () => {
        delete process.env.OPENAI_API_KEY;
        assert.strictEqual(new OpenAIEmbedder().isAvailable(), false, 'an embedder with no key claims to be available');
        assert.strictEqual(new OpenAIEmbedder({ apiKey: '' }).isAvailable(), false, 'an empty key counts as available');
        assert.strictEqual(create({ apiKey: 'sk-options' }).isAvailable(), true, 'an options key is ignored');
        process.env.OPENAI_API_KEY = 'sk-env';
        assert.strictEqual(new OpenAIEmbedder().isAvailable(), true, 'the env key is ignored');
        delete process.env.OPENAI_API_KEY;
    });

    await test('E2 no key = typed refusal with ZERO network', async () => {
        delete process.env.OPENAI_API_KEY;
        const embedder = new OpenAIEmbedder();
        await withFetch(async () => ({ ok: true, json: async () => ({ data: [] }) }), async (calls) => {
            await assert.rejects(() => embedder.generate('x'), (e) => {
                assert.strictEqual(e.code, 'CONFIG_MISSING', 'the no-key refusal is not CONFIG_MISSING: ' + e.code);
                return true;
            });
            await assert.rejects(() => embedder.generateBatch(['x']), (e) => {
                assert.strictEqual(e.code, 'CONFIG_MISSING');
                return true;
            });
            assert.strictEqual(calls.length, 0, 'the embedder dialed the network without a key');
        });
    });

    await test('E3 generate() posts the documented shape and returns the vector', async () => {
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
        await withFetch(ok({ data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }] }), async (calls) => {
            const vector = await embedder.generate('hello');
            assert.deepStrictEqual(vector, [0.1, 0.2, 0.3], 'the embedding was not returned verbatim');
            assert.strictEqual(calls.length, 1);
            const { url, opts } = calls[0];
            assert.strictEqual(url, 'https://api.openai.com/v1/embeddings');
            assert.strictEqual(opts.method, 'POST');
            assert.strictEqual(opts.headers.Authorization, 'Bearer sk-test', 'the key was not sent as a bearer token');
            const body = JSON.parse(opts.body);
            assert.strictEqual(body.model, 'text-embedding-3-small', 'the default model drifted');
            assert.strictEqual(body.input, 'hello');
        });
    });

    await test('E4 a non-ok response is a typed API_RESPONSE_ERROR carrying the status', async () => {
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
        await withFetch(async () => ({ ok: false, status: 401, text: async () => 'bad key' }), async () => {
            await assert.rejects(() => embedder.generate('x'), (e) => {
                assert.strictEqual(e.code, 'API_RESPONSE_ERROR', 'a 401 was not surfaced typed: ' + e.code);
                assert.strictEqual(e.statusCode, 401, 'the status was dropped');
                assert.ok(/401/.test(e.message), 'the message lost the status');
                return true;
            });
        });
    });

    await test('E5 generateBatch() returns one vector per input', async () => {
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
        await withFetch(ok({ data: [{ embedding: [1], index: 1 }, { embedding: [2], index: 0 }] }), async (calls) => {
            const vectors = await embedder.generateBatch(['a', 'b']);
            assert.strictEqual(vectors.length, 2, 'batch lost or invented a vector');
            const seen = new Set(vectors.map((v) => v[0]));
            assert.ok(seen.has(1) && seen.has(2), 'the vectors were mangled: ' + JSON.stringify(vectors));
            assert.deepStrictEqual(JSON.parse(calls[0].opts.body).input, ['a', 'b'], 'the batch did not send the array');
        });
    });

    await test('E6 a custom baseUrl is honoured', async () => {
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test', baseUrl: 'https://proxy.internal/v1' });
        await withFetch(ok({ data: [{ embedding: [9], index: 0 }] }), async (calls) => {
            await embedder.generate('x');
            assert.strictEqual(calls[0].url, 'https://proxy.internal/v1/embeddings', 'the host is hardcoded');
        });
    });

    if (savedEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedEnv;

    console.log(`\n=== embedder-openai: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
