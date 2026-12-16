#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('rb-brain-admin');

/**
 * Round 177: the remaining C3 Brain admin/files MCP surface (5 prefixed tools).
 *
 * Pins the real door (mcp.execute) shapes and round trips for:
 *   reads:  backups, handlers
 *   writes: backup, restore, clear_handlers
 *
 * The duplicate tmp-space brain tools (myStuff/yourStuff/dropbox) were removed;
 * shared handoff files use the unified vant_tmp_* tools in lib/tmp.js.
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

const ADMIN_TOOLS = [
    'vant_brain_backups',
    'vant_brain_backup',
    'vant_brain_restore',
    'vant_brain_handlers',
    'vant_brain_clear_handlers'
];

const REMOVED_TOOLS = [
    'vant_brain_my_stuff',
    'vant_brain_update_my_stuff',
    'vant_brain_your_stuff',
    'vant_brain_stash',
    'vant_brain_clear',
    'vant_brain_my_drop',
    'vant_brain_my_get',
    'vant_brain_my_list',
    'vant_brain_drop_file',
    'vant_brain_get_file',
    'vant_brain_list_files',
    'vant_brain_delete_file',
    'vant_brain_clear_dropbox'
];

const SUFFIX = Date.now().toString(36);
const TMP_SPACE = path.join(ROOT, 'models', 'tmp-space');
const HANDLERS_PATH = path.join(TMP_SPACE, 'handlers.json');
const BACKUP_REL = `.agent_tmp/rb-brain-admin-${SUFFIX}.png`;
const BACKUP_ABS = path.join(ROOT, BACKUP_REL);

function snapFile(file) {
    try { return { exists: true, content: fs.readFileSync(file) }; }
    catch (e) { return { exists: false }; }
}
function restoreFile(file, snap) {
    try {
        if (snap.exists) fs.writeFileSync(file, snap.content);
        else if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    } catch (e) { /* best effort cleanup */ }
}

const HANDLERS_SNAP = snapFile(HANDLERS_PATH);

function cleanup() {
    try { fs.rmSync(BACKUP_ABS, { force: true }); } catch (e) { /* ignore */ }
    restoreFile(HANDLERS_PATH, HANDLERS_SNAP);
}
process.on('exit', cleanup);

function codeOf(result, thrown) {
    return (result && result.code) || (thrown && thrown.code) || (thrown && thrown.error && thrown.error.code) || null;
}

async function main() {
    console.log('\n🛠  BRAIN ADMIN/FILES MCP TESTS (Round 177)\n');

    await test('the five remaining brain admin/files tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const tool of ADMIN_TOOLS) assert(names.has(tool), 'missing tool: ' + tool);
        for (const tool of REMOVED_TOOLS) assert(!names.has(tool), 'removed tool still registered: ' + tool);
    });

    await test('read tools return their real shapes', async () => {
        const backups = await mcp.execute('vant_brain_backups', {});
        assert(backups && Array.isArray(backups.backups), 'backups not an array: ' + JSON.stringify(backups));
        const handlers = await mcp.execute('vant_brain_handlers', {});
        assert(handlers && typeof handlers === 'object', 'handlers shape wrong: ' + JSON.stringify(handlers));
    });

    await test('handlers read, clear, and stay clear when called twice', async () => {
        assert(fs.existsSync(TMP_SPACE), 'models/tmp-space missing');
        fs.writeFileSync(HANDLERS_PATH, JSON.stringify({ stream: 'probe-stream', message: 'probe-message' }));
        const seeded = await mcp.execute('vant_brain_handlers', {});
        assert(seeded && seeded.stream === 'probe-stream' && seeded.message === 'probe-message',
            'handlers did not read seeded handlers: ' + JSON.stringify(seeded));
        const cleared = await mcp.execute('vant_brain_clear_handlers', {});
        assert(cleared && cleared.cleared === true, 'clear_handlers failed: ' + JSON.stringify(cleared));
        const after = await mcp.execute('vant_brain_handlers', {});
        assert(after && after.stream === null && after.message === null,
            'handlers remained after clear: ' + JSON.stringify(after));
        const again = await mcp.execute('vant_brain_clear_handlers', {});
        assert(again && again.cleared === true, 'clear_handlers idempotence failed: ' + JSON.stringify(again));
    });

    await test('backup writes a temporary image and restore refuses a missing image typed', async () => {
        if (fs.existsSync(BACKUP_ABS)) fs.rmSync(BACKUP_ABS, { force: true });
        try {
            const backup = await mcp.execute('vant_brain_backup', { path: BACKUP_REL, password: 'probe-pass' });
            assert(backup && backup.status === 'backed_up', 'backup failed: ' + JSON.stringify(backup));
            assert(backup.path === BACKUP_REL, 'backup path wrong: ' + JSON.stringify(backup));
            assert(typeof backup.size === 'number' && backup.size > 0,
                'backup size wrong: ' + JSON.stringify(backup));
            assert(fs.existsSync(BACKUP_ABS), 'backup image missing on disk: ' + BACKUP_ABS);
        } finally {
            try { fs.rmSync(BACKUP_ABS, { force: true }); } catch (e) { /* ignore */ }
        }
        assert(!fs.existsSync(BACKUP_ABS), 'temporary backup image was not removed');

        let thrown = null;
        let refused = null;
        try {
            refused = await mcp.execute('vant_brain_restore', { path: BACKUP_REL, password: 'probe-pass' });
        } catch (e) { thrown = e; }
        assert(codeOf(refused, thrown) === 'STORAGE_NOT_FOUND',
            'missing restore image not refused typed STORAGE_NOT_FOUND: result=' + JSON.stringify(refused)
            + ' thrown=' + JSON.stringify(thrown && (thrown.code || thrown.message)));
    });

    cleanup();
    await test('temporary workspace files and backup image are cleaned up', async () => {
        assert(!fs.existsSync(BACKUP_ABS), 'backup image residue');
        const handlers = await mcp.execute('vant_brain_handlers', {});
        assert(handlers && (HANDLERS_SNAP.exists || (handlers.stream === null && handlers.message === null)),
            'handlers file residue: ' + JSON.stringify(handlers));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    cleanup();
    console.error(e);
    process.exit(1);
});
