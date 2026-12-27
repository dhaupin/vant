#!/usr/bin/env node
/**
 * Security pins for the LangChain adapter (T1175-VANT-PJAWY).
 *
 * L1  an API key passed in config or read from OPENAI_API_KEY is not retained
 *     on the adapter and never appears in JSON serialization or logs;
 * L2  hostile constructor config (null, non-string model/memoryType) cannot
 *     throw a raw TypeError and falls back to the documented defaults;
 * L3  hostile skill lists (non-array, primitives, null entries) are ignored
 *     while valid skills still convert to tools;
 * L4  hostile brain/agent inputs (null, wrong field types, null entries) are
 *     handled without raw throws, and execute() survives unprintable input.
 */

'use strict';

const assert = require('assert');
const { LangChainAdapter } = require('../lib/adapters/langchain');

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

(async () => {
    console.log('\nLangChain adapter security pins (T1175-VANT-PJAWY)\n');

    await test('L1 API keys are not retained or serialized', async () => {
        const secret = 'sk-test-langchain-secret-0123456789';
        const previous = process.env.OPENAI_API_KEY;
        const logs = [];
        const originalLog = console.log;
        console.log = (...args) => { logs.push(args.join(' ')); };
        try {
            process.env.OPENAI_API_KEY = 'sk-env-secret-9876543210';
            const fromConfig = new LangChainAdapter({ apiKey: secret });
            const fromEnv = new LangChainAdapter({});
            const blob = JSON.stringify(fromConfig) + JSON.stringify(fromEnv);
            assert(!blob.includes(secret), 'config API key leaked into adapter JSON');
            assert(!blob.includes('sk-env-secret-9876543210'), 'env API key leaked into adapter JSON');
            assert.strictEqual(fromConfig.config.apiKey, undefined, 'config.apiKey must not exist');
            assert.strictEqual(fromConfig.hasApiKey, true, 'hasApiKey marker missing');
            assert.strictEqual(fromEnv.hasApiKey, true, 'env hasApiKey marker missing');
            await fromConfig.connect();
            await fromConfig.ping();
            assert(!logs.join('\n').includes(secret), 'API key leaked into logs');
            assert(!logs.join('\n').includes('sk-env-secret-9876543210'), 'env key leaked into logs');
        } finally {
            console.log = originalLog;
            if (previous === undefined) delete process.env.OPENAI_API_KEY;
            else process.env.OPENAI_API_KEY = previous;
        }
    });

    await test('L2 hostile constructor config falls back safely', async () => {
        for (const config of [null, undefined, 'text', 42, [], { model: 7, memoryType: {} }, { model: 'unknown-model', memoryType: 'bogus' }]) {
            const adapter = new LangChainAdapter(config);
            assert.strictEqual(adapter.type, 'langchain');
            assert.strictEqual(adapter.config.model, 'gpt-4', 'model fallback failed for ' + JSON.stringify(config));
            assert.strictEqual(adapter.config.memoryType, 'buffer', 'memoryType fallback failed for ' + JSON.stringify(config));
        }
    });

    await test('L3 hostile skill lists do not throw and valid tools survive', async () => {
        const adapter = new LangChainAdapter();
        assert.deepStrictEqual(await adapter.skillsToTools(null), []);
        assert.deepStrictEqual(await adapter.skillsToTools('not-a-list'), []);
        assert.deepStrictEqual(await adapter.skillsToTools({}), []);
        const tools = await adapter.skillsToTools([
            null,
            'primitive',
            42,
            [],
            { name: 123, description: {} },
            { name: 'greet', description: 'Say hello' }
        ]);
        assert.strictEqual(tools.length, 2, 'expected only object skills, got ' + tools.length);
        assert.strictEqual(tools[0].name, 'skill', 'unnamed skill fallback missing');
        assert.strictEqual(tools[0].description, '');
        assert.strictEqual(tools[1].name, 'greet');
        assert.strictEqual(tools[1].description, 'Say hello');
        const out = await tools[1].handler({});
        assert.match(out.result, /Skill greet executed/);
    });

    await test('L4 hostile brain and agent inputs are handled without raw throws', async () => {
        const adapter = new LangChainAdapter();
        const emptyMemory = await adapter.brainToMemory(null);
        assert.strictEqual(typeof emptyMemory.systemMessage, 'string');
        assert.deepStrictEqual(emptyMemory.chatHistory, []);
        assert.deepStrictEqual(emptyMemory.tools, []);

        const memory = await adapter.brainToMemory({
            identity: 'not-an-object',
            memories: [null, 'plain text', { role: 'assistant', content: 'hello' }, []],
            skills: 'nope'
        });
        assert.match(memory.systemMessage, /You are Vant Agent\./);
        assert.strictEqual(memory.chatHistory.length, 4);
        assert.strictEqual(memory.chatHistory[0].role, 'user');
        assert.strictEqual(memory.chatHistory[1].content, 'plain text');
        assert.strictEqual(memory.chatHistory[2].content, 'hello');

        const brain = await adapter.agentToBrain(null);
        assert.strictEqual(brain.identity.name, 'LangChain Agent');
        assert.deepStrictEqual(brain.skills, []);
        assert.deepStrictEqual(brain.memories, []);

        const imported = await adapter.agentToBrain({
            name: 'agent',
            systemPrompt: 'be useful',
            tools: [null, 'x', { name: 'tool', description: 'desc' }],
            chatHistory: [null, 3, { role: 'user', content: 'hi' }]
        });
        assert.strictEqual(imported.identity.name, 'agent');
        assert.strictEqual(imported.skills.length, 1);
        assert.strictEqual(imported.memories.length, 1);

        const agent = await adapter.createAgent(null);
        assert.strictEqual(agent.name, 'VantAgent');
        const executed = await adapter.execute(null, { toString() { throw new Error('boom'); } });
        assert.match(executed.output, /Processed: /);
    });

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
