#!/usr/bin/env node
/**
 * The live embedder feeds the usage meter (vant#634).
 *
 * `lib/embeddings` had one live provider path (`lib/embedders/openai.js`), and
 * it dropped `data.usage` on the floor. The reconciliation API and the CLI
 * would have been real but inert: no production call ever recorded an actual
 * cost. This suite drives the embedder with a stubbed transport and asserts
 * the meter sees the provider's own number.
 *
 *   M1  a call with provider usage records estimate + actual for the agent
 *   M2  (control) a provider that reports no usage records NOTHING, not zero
 *
 * Run: node tests/embedder-metering.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-embed-meter-'));
process.chdir(TMP_ROOT);
process.env.VANT_BRAIN = 'embed-meter';
fs.mkdirSync(path.join(TMP_ROOT, 'models', 'private', 'embed-meter', 'orgchart'), { recursive: true });

const escrow = require(path.join(ROOT, 'lib', 'escrow.js'));
const audit = require(path.join(ROOT, 'lib', 'audit.js'));
const { OpenAIEmbedder } = require(path.join(ROOT, 'lib', 'embedders', 'openai.js'));

const results = { passed: 0, failed: 0 };
async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const realFetch = global.fetch;
function stubFetch(usage) {
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ data: [{ embedding: [0.1, 0.2], index: 0 }], usage })
    });
}

(async () => {
    console.log('\n=== embedder-metering ===\n');

    await pin('M1 provider usage reaches the meter with the local estimate', async () => {
        stubFetch({ total_tokens: 40 });
        const emb = new OpenAIEmbedder({ apiKey: 'test-key', agentId: 'meter-embed' });
        const vec = await emb.generate('12345678'); // 8 chars -> estimate 2
        assert.deepStrictEqual(vec, [0.1, 0.2]);
        const rows = ((audit.getLedger() || {}).entries || []).filter((r) => r.action === 'escrow:usage');
        assert.strictEqual(rows.length, 1, 'the embedder did not record a usage row');
        assert.strictEqual(rows[0].data.agent, 'meter-embed');
        assert.strictEqual(rows[0].data.estimate, 2);
        assert.strictEqual(rows[0].data.actual, 40);
        assert.strictEqual(rows[0].data.delta, 38);
        const report = escrow.reconcile({ since: '1h' });
        const row = report.agents.find((a) => a.agent === 'meter-embed');
        assert.ok(row, 'reconcile did not see the embedder call');
        assert.strictEqual(row.actual, 40);
    });

    await pin('M2 a provider with no usage report records nothing (not zero)', async () => {
        stubFetch(undefined);
        const before = ((audit.getLedger() || {}).entries || []).filter((r) => r.action === 'escrow:usage').length;
        const emb = new OpenAIEmbedder({ apiKey: 'test-key', agentId: 'meter-none' });
        await emb.generate('another call');
        const after = ((audit.getLedger() || {}).entries || []).filter((r) => r.action === 'escrow:usage').length;
        assert.strictEqual(after, before, 'an unreported cost was invented as a zero row');
    });

    global.fetch = realFetch;
    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    global.fetch = realFetch;
    console.error('embedder-metering crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
