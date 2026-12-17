#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-memory-mcp');

/**
 * Round 164: C3 Memory MCP surface.
 *
 * Pins all 8 vant_memory_* tools through the real door (mcp.execute):
 *   1. registration
 *   2. stats shape
 *   3. address/locate geometric round-trip
 *   4. learn -> query/recall round-trip
 *   5. state with workspace + ttl -> scoped recall, and namespace isolation
 *   6. missing recall returns a null value
 *   7. clear empties memory state
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  ✓ ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
        });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const MEMORY_TOOLS = [
    'vant_memory_learn',
    'vant_memory_recall',
    'vant_memory_query',
    'vant_memory_address',
    'vant_memory_state',
    'vant_memory_stats',
    'vant_memory_clear',
    'vant_memory_locate'
];

async function main() {
    console.log('\n🛠  MEMORY MCP TESTS (Round 164)\n');

    await test('all 8 memory tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const t of MEMORY_TOOLS) assert(names.has(t), 'missing tool: ' + t);
    });

    await test('vant_memory_stats returns the stats shape', async () => {
        const stats = await mcp.execute('vant_memory_stats', {});
        assert(stats && typeof stats === 'object', 'stats not an object: ' + JSON.stringify(stats));
        assert(stats.semantic && typeof stats.semantic === 'object', 'semantic stats missing: ' + JSON.stringify(stats));
        assert(typeof stats.semantic.total === 'number', 'semantic.total not a number');
        assert(typeof stats.state === 'number', 'state count not a number');
        assert(typeof stats.learn === 'number', 'learn count not a number');
        assert(stats.loadError === null || typeof stats.loadError === 'string', 'loadError shape wrong');
    });

    await test('vant_memory_address returns a barcode and locate retrieves the data', async () => {
        const payload = { note: 'geometric-memory-probe', count: 3 };
        const addressed = await mcp.execute('vant_memory_address', { data: JSON.stringify(payload) });
        assert(addressed && typeof addressed.barcode === 'string' && addressed.barcode.length > 0,
            'address did not return a barcode: ' + JSON.stringify(addressed));
        const located = await mcp.execute('vant_memory_locate', { barcode: addressed.barcode });
        assert(located && located.barcode === addressed.barcode,
            'locate barcode mismatch: ' + JSON.stringify(located));
        assert(located.data !== undefined && JSON.stringify(located.data).includes('geometric-memory-probe'),
            'locate did not return the stored data: ' + JSON.stringify(located));
    });

    await test('vant_memory_learn stores a document that query and recall can read', async () => {
        const key = 'rb-mem/note-one';
        const learned = await mcp.execute('vant_memory_learn', {
            key,
            content: '# Memory test\n\nThe cobalt document.'
        });
        assert(learned && learned.learned === true, 'learn did not report learned:true: ' + JSON.stringify(learned));
        assert(learned.success === true, 'learn did not report success:true: ' + JSON.stringify(learned));

        const queried = await mcp.execute('vant_memory_query', { key });
        assert(queried && queried.key === key, 'query key wrong: ' + JSON.stringify(queried));
        assert(typeof queried.content === 'string' && queried.content.includes('cobalt document'),
            'query did not return learned content: ' + JSON.stringify(queried));

        const recalled = await mcp.execute('vant_memory_recall', { key });
        assert(recalled && recalled.key === key, 'recall key wrong: ' + JSON.stringify(recalled));
        assert(typeof recalled.value === 'string' && recalled.value.includes('cobalt document'),
            'recall did not read the learn-layout fallback: ' + JSON.stringify(recalled));
    });

    await test('vant_memory_state stores scoped state with workspace and ttl', async () => {
        const stored = await mcp.execute('vant_memory_state', {
            key: 'state-key',
            value: 'state-value',
            ttl: 60000,
            workspace: 'team-a'
        });
        assert(stored && stored.stored === true, 'state did not report stored:true: ' + JSON.stringify(stored));
        assert(stored.key === 'state-key', 'state echo key wrong: ' + JSON.stringify(stored));
        assert(typeof stored.storeKey === 'string' && stored.storeKey.includes('team-a'),
            'state storeKey was not workspace-scoped: ' + JSON.stringify(stored));
        assert(stored.workspace === 'team-a', 'state workspace echo wrong: ' + JSON.stringify(stored));

        const recalled = await mcp.execute('vant_memory_recall', { key: 'state-key', workspace: 'team-a' });
        assert(recalled && recalled.workspace === 'team-a', 'recall workspace wrong: ' + JSON.stringify(recalled));
        assert(recalled.value === 'state-value', 'scoped recall value wrong: ' + JSON.stringify(recalled));

        const otherWorkspace = await mcp.execute('vant_memory_recall', { key: 'state-key', workspace: 'team-b' });
        assert(otherWorkspace && otherWorkspace.value === null,
            'workspace namespace leaked into another workspace: ' + JSON.stringify(otherWorkspace));

        const flat = await mcp.execute('vant_memory_recall', { key: 'state-key' });
        assert(flat && flat.value === null,
            'workspace row fell back to a flat/unscoped key: ' + JSON.stringify(flat));
    });

    await test('missing recall answers a null value instead of inventing one', async () => {
        const missing = await mcp.execute('vant_memory_recall', { key: 'rb-mem/does-not-exist' });
        assert(missing && missing.key === 'rb-mem/does-not-exist',
            'missing recall key wrong: ' + JSON.stringify(missing));
        assert(missing.value === null, 'missing recall did not return null: ' + JSON.stringify(missing));
        const missingDoc = await mcp.execute('vant_memory_query', { key: 'rb-mem/does-not-exist' });
        assert(missingDoc && missingDoc.content === null,
            'missing query did not return null: ' + JSON.stringify(missingDoc));
    });

    await test('vant_memory_clear clears memory and reports the cleared result', async () => {
        const cleared = await mcp.execute('vant_memory_clear', {});
        assert(cleared && cleared.cleared === true, 'clear did not report cleared:true: ' + JSON.stringify(cleared));
        assert(typeof cleared.persisted === 'boolean', 'clear persisted flag missing: ' + JSON.stringify(cleared));
        const after = await mcp.execute('vant_memory_stats', {});
        assert(after && after.state === 0, 'state cache not empty after clear: ' + JSON.stringify(after));
    });

    await test('typed schema refusals stay typed through the door', async () => {
        const noKey = await mcp.execute('vant_memory_recall', {});
        assert(noKey && noKey.isError === true && noKey.error === 'MCP_INPUT_INVALID',
            'missing key not MCP_INPUT_INVALID: ' + JSON.stringify(noKey));
        const noValue = await mcp.execute('vant_memory_state', { key: 'x' });
        assert(noValue && noValue.isError === true && noValue.error === 'MCP_INPUT_INVALID',
            'missing value not MCP_INPUT_INVALID: ' + JSON.stringify(noValue));
        const noData = await mcp.execute('vant_memory_address', {});
        assert(noData && noData.isError === true && noData.error === 'MCP_INPUT_INVALID',
            'missing data not MCP_INPUT_INVALID: ' + JSON.stringify(noData));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
