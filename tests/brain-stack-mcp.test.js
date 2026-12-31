#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('rb-brain-stack');

/**
 * Round 165: C3 Brain stack / evolution / geometry / link MCP surface (21 tools).
 *
 * Pins the real door (mcp.execute) shapes and round trips. The link and share
 * tools write shared models/public JSON files, so this suite snapshots and
 * restores them; the stack is restored by removing the temporary scratch
 * brain; the scratch brain itself is reaped by tests/scratch-brain.js.
 */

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

const STACK_TOOLS = [
    'brain_stack',
    'brain_state',
    'brain_current',
    'brain_migration_status',
    'brain_switch',
    'brain_push',
    'brain_attend',
    'brain_geo_brains',
    'brain_geo_list',
    'brain_geo_load',
    'brain_geo_store',
    'brain_evolution_start',
    'brain_evolution_status',
    'brain_evolution_history',
    'brain_evolution_insight',
    'brain_evolution_end',
    'brain_discover',
    'brain_link',
    'brain_share',
    'brain_synapses',
    'brain_connections'
];

const SUFFIX = Date.now().toString(36);
const LINKS_REL = path.join('models', 'public', 'knowledge-links.json');
const INSIGHTS_REL = path.join('models', 'public', 'insights.json');

function snapFile(rel) {
    try { return { exists: true, content: fs.readFileSync(path.join(ROOT, rel)) }; }
    catch (e) { return { exists: false }; }
}
function restoreFile(rel, snap) {
    const file = path.join(ROOT, rel);
    try {
        if (snap.exists) fs.writeFileSync(file, snap.content);
        else if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    } catch (e) { /* best effort cleanup */ }
}

const LINKS_SNAP = snapFile(LINKS_REL);
const INSIGHTS_SNAP = snapFile(INSIGHTS_REL);

function cleanup() {
    restoreFile(LINKS_REL, LINKS_SNAP);
    restoreFile(INSIGHTS_REL, INSIGHTS_SNAP);
    try {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        if (brain.getStack().includes(SCRATCH)) brain.removeBrain(SCRATCH);
    } catch (e) { /* best effort stack cleanup */ }
}
process.on('exit', cleanup);

function codeOf(result, thrown) {
    return (result && result.code) || (thrown && thrown.code) || (thrown && thrown.error && thrown.error.code) || null;
}

async function main() {
    console.log('\n🛠  BRAIN STACK/EVOLUTION/GEOMETRY MCP TESTS (Round 165)\n');

    await test('all 21 brain stack/evolution/geometry tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const tool of STACK_TOOLS) assert(names.has(tool), 'missing tool: ' + tool);
    });

    await test('stack state, current, and migration reads return real shapes', async () => {
        const current = await mcp.execute('brain_current', {});
        assert(current && typeof current.current === 'string' && current.current.length > 0,
            'brain_current shape wrong: ' + JSON.stringify(current));
        const stack = await mcp.execute('brain_stack', {});
        assert(stack && Array.isArray(stack.stack), 'brain_stack shape wrong: ' + JSON.stringify(stack));
        const waited = await mcp.execute('brain_stack', { wait: true });
        assert(waited && Array.isArray(waited.stack), 'brain_stack wait shape wrong: ' + JSON.stringify(waited));
        const state = await mcp.execute('brain_state', {});
        assert(state && typeof state === 'object' && typeof state.mode === 'string'
            && state.synapses && typeof state.synapses === 'object',
            'brain_state shape wrong: ' + JSON.stringify(state));
        const migration = await mcp.execute('brain_migration_status', {});
        assert(migration && typeof migration.markerVersion === 'number'
            && typeof migration.targetVersion === 'number'
            && typeof migration.upToDate === 'boolean'
            && Array.isArray(migration.pending),
            'brain_migration_status shape wrong: ' + JSON.stringify(migration));
    });

    await test('geometry reads return arrays and missing geometry load is typed as an error object', async () => {
        const brains = await mcp.execute('brain_geo_brains', {});
        assert(brains && Array.isArray(brains.brains), 'geo_brains shape wrong: ' + JSON.stringify(brains));
        const dirs = await mcp.execute('brain_geo_list', { brain: SCRATCH });
        assert(dirs && Array.isArray(dirs.dirs), 'geo_list shape wrong: ' + JSON.stringify(dirs));
        const missing = await mcp.execute('brain_geo_load', { barcode: '9-00000-00000-0', brain: SCRATCH });
        assert(missing && typeof missing === 'object',
            'geo_load missing returned no object: ' + JSON.stringify(missing));
        assert(typeof missing.error === 'string' || missing.data !== undefined,
            'geo_load missing had neither error nor data: ' + JSON.stringify(missing));
    });

    await test('evolution status and history reads return summaries', async () => {
        const status = await mcp.execute('brain_evolution_status', {});
        assert(status && status.success === true && typeof status.changesCount === 'number'
            && typeof status.insightsCount === 'number',
            'evolution_status shape wrong: ' + JSON.stringify(status));
        const history = await mcp.execute('brain_evolution_history', {});
        assert(history && history.success === true && history.history
            && typeof history.history === 'object'
            && Array.isArray(history.history.recentInsights),
            'evolution_history shape wrong: ' + JSON.stringify(history));
    });

    await test('brain_discover returns agents, skills, and insights arrays', async () => {
        const found = await mcp.execute('brain_discover', { query: 'notes and tests', type: 'all' });
        assert(found && Array.isArray(found.agents) && Array.isArray(found.skills)
            && Array.isArray(found.insights) && found.query === 'notes and tests',
            'brain_discover shape wrong: ' + JSON.stringify(found));
    });

    await test('brain_synapses and brain_connections return graph shapes', async () => {
        const synapses = await mcp.execute('brain_synapses', {});
        assert(synapses && synapses.synapses && typeof synapses.synapses === 'object'
            && !Array.isArray(synapses.synapses),
            'brain_synapses shape wrong: ' + JSON.stringify(synapses));
        const connections = await mcp.execute('brain_connections', { brain: SCRATCH, depth: 2 });
        assert(connections && connections.brain === SCRATCH && connections.depth === 2
            && Array.isArray(connections.connections)
            && connections.count === connections.connections.length,
            'brain_connections shape wrong: ' + JSON.stringify(connections));
    });

    await test('brain_geo_store writes a barcode and brain_geo_load/list/brains read it back', async () => {
        const stored = await mcp.execute('brain_geo_store', {
            key: 'rb-probe-key-' + SUFFIX,
            data: { alpha: 1, beta: 'two' }
        });
        assert(stored && stored.stored === true && stored.brain === SCRATCH,
            'geo_store failed: ' + JSON.stringify(stored));
        assert(/^9-\d{5}-\d{5}-\d$/.test(String(stored.barcode || '')),
            'geo_store barcode wrong: ' + JSON.stringify(stored));
        assert(typeof stored.key === 'string' && stored.key.includes('rb-probe-key'),
            'geo_store key wrong: ' + JSON.stringify(stored));

        const loaded = await mcp.execute('brain_geo_load', { barcode: stored.barcode });
        assert(loaded && loaded.barcode === stored.barcode && loaded.source === 'geometry'
            && loaded.brain === SCRATCH,
            'geo_load metadata wrong: ' + JSON.stringify(loaded));
        assert(loaded.data && typeof loaded.data === 'object',
            'geo_load data missing: ' + JSON.stringify(loaded));
        const payload = loaded.data.data && typeof loaded.data.data === 'object' ? loaded.data.data : loaded.data;
        assert(payload.alpha === 1 && payload.beta === 'two',
            'geo_load payload wrong: ' + JSON.stringify(loaded.data));

        const afterList = await mcp.execute('brain_geo_list', { brain: SCRATCH });
        assert(afterList && Array.isArray(afterList.dirs) && afterList.dirs.length > 0,
            'geo_list did not show stored facility: ' + JSON.stringify(afterList));
        const afterBrains = await mcp.execute('brain_geo_brains', {});
        assert(afterBrains && afterBrains.brains.some(b => b && b.name === SCRATCH && b.geometry === true),
            'geo_brains missed scratch brain geometry: ' + JSON.stringify(afterBrains));
    });

    await test('evolution start, insight, status, end, and cleanup round-trip', async () => {
        const sessionId = 'rb-stack-' + SUFFIX;
        const started = await mcp.execute('brain_evolution_start', { sessionId });
        assert(started && started.success === true && started.session && started.session.id === sessionId,
            'evolution_start failed: ' + JSON.stringify(started));
        const insight = await mcp.execute('brain_evolution_insight', { insight: 'Round 165 probe insight' });
        assert(insight && insight.success === true, 'evolution_insight failed: ' + JSON.stringify(insight));
        const during = await mcp.execute('brain_evolution_status', {});
        assert(during && during.success === true && during.session && during.session.id === sessionId
            && during.insightsCount >= 1,
            'evolution_status during session wrong: ' + JSON.stringify(during));
        const ended = await mcp.execute('brain_evolution_end', {});
        assert(ended && ended.success === true && ended.summary && ended.summary.id === sessionId,
            'evolution_end failed: ' + JSON.stringify(ended));
        assert(Array.isArray(ended.summary.insights) && ended.summary.insights.length >= 1,
            'evolution_end summary missed insight: ' + JSON.stringify(ended.summary));
        const after = await mcp.execute('brain_evolution_status', {});
        assert(after && after.success === true && after.session === null,
            'evolution_status after end did not clear session: ' + JSON.stringify(after));
        const history = await mcp.execute('brain_evolution_history', {});
        assert(history && history.success === true && history.history
            && history.history.lastSession && history.history.lastSession.id === sessionId,
            'evolution_history missed ended session: ' + JSON.stringify(history));
    });

    await test('brain_attend updates the stored attention score', async () => {
        const first = await mcp.execute('brain_attend', { name: SCRATCH, score: 0.6 });
        assert(first && first.name === SCRATCH && first.score === 0.6,
            'brain_attend first score wrong: ' + JSON.stringify(first));
        const second = await mcp.execute('brain_attend', { name: SCRATCH, score: 0.25 });
        assert(second && second.name === SCRATCH && second.score === 0.25,
            'brain_attend updated score wrong: ' + JSON.stringify(second));
    });

    await test('brain_link creates a relationship that connections and synapses expose', async () => {
        const target = 'rb-target-' + SUFFIX;
        const linked = await mcp.execute('brain_link', { from: SCRATCH, to: target, type: 'relates' });
        assert(linked && linked.linked === true && linked.from === SCRATCH && linked.to === target
            && linked.type === 'relates' && typeof linked.totalLinks === 'number',
            'brain_link shape wrong: ' + JSON.stringify(linked));
        const connections = await mcp.execute('brain_connections', { brain: SCRATCH, depth: 2 });
        assert(connections && Array.isArray(connections.connections)
            && connections.connections.includes(target),
            'brain_connections missed linked target: ' + JSON.stringify(connections));
        const synapses = await mcp.execute('brain_synapses', {});
        assert(synapses && synapses.synapses && typeof synapses.synapses === 'object',
            'brain_synapses after link shape wrong: ' + JSON.stringify(synapses));
    });

    await test('brain_share records an insight and returns typed share metadata', async () => {
        const shared = await mcp.execute('brain_share', {
            insight: 'Round 165 share probe for MCP coverage',
            source: 'rb-stack',
            tags: ['tests', 'c3']
        });
        assert(shared && shared.shared === true && typeof shared.insight === 'string'
            && shared.insight.startsWith('insight_'),
            'brain_share shape wrong: ' + JSON.stringify(shared));
        assert(shared.source === 'rb-stack'
            && Array.isArray(shared.tags) && shared.tags.includes('tests')
            && Array.isArray(shared.recipients) && typeof shared.totalInsights === 'number',
            'brain_share metadata wrong: ' + JSON.stringify(shared));
    });

    await test('brain_push, stack, switch, current, and cleanup restore the stack', async () => {
        const baseline = await mcp.execute('brain_stack', {});
        const before = Array.isArray(baseline && baseline.stack) ? baseline.stack.slice() : [];
        const pushed = await mcp.execute('brain_push', { name: SCRATCH });
        assert(pushed && Array.isArray(pushed.stack) && pushed.stack.includes(SCRATCH),
            'brain_push failed: ' + JSON.stringify(pushed));
        const stack = await mcp.execute('brain_stack', {});
        assert(stack && Array.isArray(stack.stack) && stack.stack.includes(SCRATCH),
            'brain_stack missed pushed scratch brain: ' + JSON.stringify(stack));

        const switched = await mcp.execute('brain_switch', { name: SCRATCH });
        assert(switched && switched.current && switched.current.brain === SCRATCH
            && Array.isArray(switched.current.stack) && switched.current.stack.includes(SCRATCH),
            'brain_switch shape wrong: ' + JSON.stringify(switched));
        const current = await mcp.execute('brain_current', {});
        assert(current && current.current === SCRATCH,
            'brain_current did not report scratch brain: ' + JSON.stringify(current));

        let thrown = null;
        let refused = null;
        try {
            refused = await mcp.execute('brain_switch', { name: 'definitely-missing-' + SUFFIX });
        } catch (e) { thrown = e; }
        assert(codeOf(refused, thrown) === 'BRAIN_LOAD_FAIL',
            'missing brain switch not typed BRAIN_LOAD_FAIL: result=' + JSON.stringify(refused)
            + ' thrown=' + JSON.stringify(thrown && (thrown.code || thrown.message)));

        const removed = await mcp.execute('brain_remove', { name: SCRATCH });
        assert(removed && Array.isArray(removed.stack) && !removed.stack.includes(SCRATCH),
            'brain_remove failed: ' + JSON.stringify(removed));
        const after = await mcp.execute('brain_stack', {});
        assert(after && Array.isArray(after.stack)
            && after.stack.filter(n => n !== SCRATCH).join('|') === before.filter(n => n !== SCRATCH).join('|'),
            'stack not restored to baseline: before=' + JSON.stringify(before)
            + ' after=' + JSON.stringify(after && after.stack));
    });

    await test('invalid switch name refuses typed VAF_PATH_BLOCKED', async () => {
        let thrown = null;
        let refused = null;
        try {
            refused = await mcp.execute('brain_switch', { name: '../escape' });
        } catch (e) { thrown = e; }
        assert(codeOf(refused, thrown) === 'VAF_PATH_BLOCKED',
            'unsafe switch name not typed VAF_PATH_BLOCKED: result=' + JSON.stringify(refused)
            + ' thrown=' + JSON.stringify(thrown && (thrown.code || thrown.message)));
    });

    cleanup();
    await test('shared link and insight files are restored and scratch brain is off the stack', async () => {
        const linksNow = snapFile(LINKS_REL);
        const insightsNow = snapFile(INSIGHTS_REL);
        assert(linksNow.exists === LINKS_SNAP.exists
            && (!linksNow.exists || linksNow.content.equals(LINKS_SNAP.content)),
            'knowledge-links.json not restored');
        assert(insightsNow.exists === INSIGHTS_SNAP.exists
            && (!insightsNow.exists || insightsNow.content.equals(INSIGHTS_SNAP.content)),
            'insights.json not restored');
        const stack = await mcp.execute('brain_stack', {});
        assert(stack && Array.isArray(stack.stack) && !stack.stack.includes(SCRATCH),
            'scratch brain remained on stack: ' + JSON.stringify(stack));
    });

    // (round 185) Popping the ACTIVE brain used to leave the pointer dangling:
    // removeBrain spliced the stack and persisted it, but never retargeted
    // `currentBrain`, so state.json named a brain the stack no longer held and
    // every "the stack contains its active brain" probe failed on the next
    // read. The pop must move the pointer to the new head.
    await test('popping the active brain retargets the pointer (no dangling currentBrain)', async () => {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        const before = brain.getCurrentBrain();
        // A COLD tree can carry `{stack: [], currentBrain: 'vant'}`, so the active
        // brain is not on the stack to begin with and the pop would leave the
        // pointer outside it for a reason this pin does not grade (T1276-VANT-J8RSD).
        // Normalise the fixture first: the property under test is that popping the
        // ACTIVE brain retargets the pointer.
        if (!brain.getStack().includes(before)) brain.pushBrain(before);
        brain.pushBrain(SCRATCH);
        brain.switchBrain(SCRATCH);
        assert(brain.getCurrentBrain() === SCRATCH, 'setup: scratch brain did not become active');
        brain.removeBrain(SCRATCH);
        const after = brain.getCurrentBrain();
        assert(after !== SCRATCH, 'the pointer still names the popped brain: ' + after);
        assert(brain.getStack().includes(after),
            'the stack does not contain its active brain: ' + JSON.stringify(brain.getStack()) + ' active=' + after);
        assert(after === before || brain.getStack().includes(after), 'pointer did not land on a real stack entry');
        brain.switchBrain(before);
    });

    // (round 183) A fresh brain (or one another lane wrote) carries no
    // `neurons.mode`, and brain_state used to answer whatever was on disk - so
    // the shape depended on who wrote last and a clean CI brain failed the
    // assertion above. The answer is a shape now, not a file dump.
    await test('brain_state answers a full shape on a brain that never wrote neuron state', async () => {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        fs.rmSync(path.join(brain.getBrainPath(), 'state.json'), { force: true });
        const state = await mcp.execute('brain_state', {});
        assert(state && typeof state.mode === 'string' && state.mode.length > 0,
            'a brain with no neuron state must still answer a mode: ' + JSON.stringify(state));
        assert(state.synapses && typeof state.synapses === 'object',
            'synapses must be an object: ' + JSON.stringify(state));
        assert(state.attention && typeof state.attention === 'object',
            'attention must be an object: ' + JSON.stringify(state));
    });

    await test('migration_status answers the null-marker shape when the marker is absent on purpose', async () => {
        // The property the door pin cannot see on a machine that HAS a marker:
        // a tree with no `models/private/.layout-version.json` must answer
        // markerVersion null WITH pendingKnown true - never version 0, never a
        // crash. Owned fixture, restored in the finally.
        const os = require('os');
        const migrations = require(path.join(ROOT, 'lib', 'migrations'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-nomarker-'));
        try {
            migrations.setProjectRoot(tmp);
            const direct = migrations.status();
            assert(direct.markerVersion === null,
                'an absent marker answered version ' + JSON.stringify(direct.markerVersion));
            assert(direct.pendingKnown === true,
                'an absent marker did not run the content walk: ' + JSON.stringify(direct));
            assert(typeof direct.targetVersion === 'number', 'targetVersion is not a number');
            assert(Array.isArray(direct.pending), 'pending is not an array');
            const viaDoor = await mcp.execute('brain_migration_status', {});
            assert(viaDoor.markerVersion === null,
                'the door answered version ' + JSON.stringify(viaDoor.markerVersion) + ' for an absent marker');
            assert(viaDoor.pendingKnown === true,
                'the door did not explain the null version: ' + JSON.stringify(viaDoor));
            assert(Array.isArray(viaDoor.pending), 'the door answered no pending array');
            assert(typeof viaDoor.guidance === 'string', 'the door answered no guidance line');
        } finally {
            migrations.setProjectRoot(ROOT);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    cleanup();
    console.error(e);
    process.exit(1);
});
