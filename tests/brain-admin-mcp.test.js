#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('rb-brain-admin');

/**
 * Round 165: C3 Brain admin/files MCP surface (18 prefixed tools).
 *
 * Pins the real door (mcp.execute) shapes and round trips for:
 *   reads: backups, my_stuff, your_stuff, handlers, my_get, my_list,
 *          get_file, list_files
 *   writes: backup, restore, stash, clear, clear_handlers, my_drop,
 *           drop_file, delete_file, clear_dropbox, update_my_stuff
 *
 * models/tmp-space is shared workspace state, so this suite snapshots and
 * restores every file it touches and removes its temporary backup image.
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
    'vant_brain_my_stuff',
    'vant_brain_update_my_stuff',
    'vant_brain_your_stuff',
    'vant_brain_stash',
    'vant_brain_clear',
    'vant_brain_handlers',
    'vant_brain_clear_handlers',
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
const BRAIN_DIR = path.join(ROOT, 'models', 'private', SCRATCH);
const TMP_SPACE = path.join(ROOT, 'models', 'tmp-space');
const MY_DIR = path.join(TMP_SPACE, 'myStuff');
const DROP_DIR = path.join(TMP_SPACE, 'dropbox');
const YOUR_STUFF_PATH = path.join(TMP_SPACE, 'yourStuff.json');
const HANDLERS_PATH = path.join(TMP_SPACE, 'handlers.json');
const BACKUP_REL = `.agent_tmp/rb-brain-admin-${SUFFIX}.png`;
const BACKUP_ABS = path.join(ROOT, BACKUP_REL);
const MY_DROP_NAME = `rb-admin-my-${SUFFIX}.txt`;
const DROP_NAME = `rb-admin-drop-${SUFFIX}.txt`;
const DROP_NAME_2 = `rb-admin-drop-${SUFFIX}-b.txt`;
const UPDATE_KEY = 'identity';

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
function snapDir(dir) {
    const out = {};
    try {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            if (fs.statSync(full).isFile()) out[name] = fs.readFileSync(full);
        }
    } catch (e) { /* missing dir is an empty snapshot */ }
    return out;
}
function restoreDir(dir, snap) {
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        for (const name of fs.readdirSync(dir)) {
            if (!(name in snap)) fs.rmSync(path.join(dir, name), { force: true, recursive: true });
        }
        for (const [name, content] of Object.entries(snap)) {
            fs.writeFileSync(path.join(dir, name), content);
        }
    } catch (e) { /* best effort cleanup */ }
}

const YOUR_STUFF_SNAP = snapFile(YOUR_STUFF_PATH);
const HANDLERS_SNAP = snapFile(HANDLERS_PATH);
const DROP_SNAP = snapDir(DROP_DIR);

function cleanup() {
    try { fs.rmSync(path.join(MY_DIR, MY_DROP_NAME), { force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(BACKUP_ABS, { force: true }); } catch (e) { /* ignore */ }
    restoreFile(YOUR_STUFF_PATH, YOUR_STUFF_SNAP);
    restoreFile(HANDLERS_PATH, HANDLERS_SNAP);
    restoreDir(DROP_DIR, DROP_SNAP);
}
process.on('exit', cleanup);

function codeOf(result, thrown) {
    return (result && result.code) || (thrown && thrown.code) || (thrown && thrown.error && thrown.error.code) || null;
}

async function main() {
    console.log('\n🛠  BRAIN ADMIN/FILES MCP TESTS (Round 165)\n');

    await test('all 18 brain admin/files tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const tool of ADMIN_TOOLS) assert(names.has(tool), 'missing tool: ' + tool);
    });

    await test('read tools return their real shapes', async () => {
        assert(fs.existsSync(BRAIN_DIR), 'scratch brain dir missing: ' + BRAIN_DIR);
        const backups = await mcp.execute('vant_brain_backups', {});
        assert(backups && Array.isArray(backups.backups), 'backups not an array: ' + JSON.stringify(backups));
        const mine = await mcp.execute('vant_brain_my_stuff', {});
        assert(mine && typeof mine === 'object' && Array.isArray(mine.loaded) && typeof mine.count === 'number',
            'my_stuff shape wrong: ' + JSON.stringify(mine));
        const stash = await mcp.execute('vant_brain_your_stuff', {});
        assert(stash && typeof stash === 'object', 'your_stuff shape wrong: ' + JSON.stringify(stash));
        const handlers = await mcp.execute('vant_brain_handlers', {});
        assert(handlers && typeof handlers === 'object', 'handlers shape wrong: ' + JSON.stringify(handlers));
        const myList = await mcp.execute('vant_brain_my_list', {});
        assert(myList && Array.isArray(myList.files) && myList.type === 'myStuff',
            'my_list shape wrong: ' + JSON.stringify(myList));
        const files = await mcp.execute('vant_brain_list_files', {});
        assert(files && Array.isArray(files.files), 'list_files shape wrong: ' + JSON.stringify(files));
    });

    await test('stash writes your_stuff and clear removes it', async () => {
        const stash = await mcp.execute('vant_brain_stash', { data: { probe: 123, name: 'c3' } });
        assert(stash && stash.stashed === true, 'stash failed: ' + JSON.stringify(stash));
        const read = await mcp.execute('vant_brain_your_stuff', {});
        assert(read && read.probe === 123 && read.name === 'c3' && typeof read.stashed === 'number',
            'your_stuff did not return the stash: ' + JSON.stringify(read));
        const cleared = await mcp.execute('vant_brain_clear', {});
        assert(cleared && cleared.cleared === true, 'clear failed: ' + JSON.stringify(cleared));
        const after = await mcp.execute('vant_brain_your_stuff', {});
        assert(after && after.stash === null && after.empty === true,
            'stash remained after clear: ' + JSON.stringify(after));
    });

    await test('update_my_stuff saves a personal brain file and my_stuff reads it', async () => {
        const updated = await mcp.execute('vant_brain_update_my_stuff', {
            key: UPDATE_KEY,
            content: '# Round 165 identity\n'
        });
        assert(updated && updated.updated === UPDATE_KEY && updated.success === true,
            'update_my_stuff failed: ' + JSON.stringify(updated));
        const filePath = path.join(BRAIN_DIR, UPDATE_KEY + '.md');
        assert(fs.existsSync(filePath), 'updated personal file missing: ' + filePath);
        const mine = await mcp.execute('vant_brain_my_stuff', {});
        assert(mine && Array.isArray(mine.loaded) && mine.loaded.includes(UPDATE_KEY),
            'my_stuff did not include updated key: ' + JSON.stringify(mine));
        assert(mine[UPDATE_KEY] === '# Round 165 identity\n',
            'my_stuff content wrong: ' + JSON.stringify(mine[UPDATE_KEY]));

        let thrown = null;
        let refused = null;
        try {
            refused = await mcp.execute('vant_brain_update_my_stuff', { key: '../escape', content: 'nope' });
        } catch (e) { thrown = e; }
        assert(codeOf(refused, thrown) === 'VAF_PATH_BLOCKED',
            'unsafe my_stuff key not refused typed: result=' + JSON.stringify(refused)
            + ' thrown=' + JSON.stringify(thrown && (thrown.code || thrown.message)));
    });

    await test('my_drop, my_get, and my_list round-trip a private file', async () => {
        const drop = await mcp.execute('vant_brain_my_drop', { name: MY_DROP_NAME, content: 'private drop body' });
        assert(drop && drop.saved === MY_DROP_NAME && drop.type === 'myStuff',
            'my_drop failed: ' + JSON.stringify(drop));
        const got = await mcp.execute('vant_brain_my_get', { name: MY_DROP_NAME });
        assert(got && got.name === MY_DROP_NAME && got.content === 'private drop body' && got.type === 'myStuff',
            'my_get wrong: ' + JSON.stringify(got));
        const list = await mcp.execute('vant_brain_my_list', {});
        assert(list && list.files.some(f => f && f.name === MY_DROP_NAME),
            'my_list missed dropped file: ' + JSON.stringify(list));
        const missing = await mcp.execute('vant_brain_my_get', { name: `missing-${SUFFIX}` });
        assert(missing && missing.code === 'NOT_FOUND' && missing.isError === true,
            'my_get missing not typed NOT_FOUND: ' + JSON.stringify(missing));
        const unsafe = await mcp.execute('vant_brain_my_drop', { name: '../escape', content: 'nope' });
        assert(unsafe && unsafe.code === 'VAF_PATH_BLOCKED',
            'my_drop unsafe name not refused typed: ' + JSON.stringify(unsafe));
    });

    await test('dropbox drop, get, list, delete, and clear work', async () => {
        const drop = await mcp.execute('vant_brain_drop_file', {
            name: DROP_NAME,
            content: 'shared drop body'
        });
        assert(drop && drop.saved === DROP_NAME && typeof drop.path === 'string',
            'drop_file failed: ' + JSON.stringify(drop));
        const got = await mcp.execute('vant_brain_get_file', { name: DROP_NAME });
        assert(got && got.name === DROP_NAME && got.content === 'shared drop body',
            'get_file wrong: ' + JSON.stringify(got));
        const list = await mcp.execute('vant_brain_list_files', {});
        const row = list && Array.isArray(list.files) && list.files.find(f => f && f.name === DROP_NAME);
        assert(row && typeof row.size === 'number' && row.mtime,
            'list_files missed dropped file: ' + JSON.stringify(list));

        const del = await mcp.execute('vant_brain_delete_file', { name: DROP_NAME });
        assert(del && del.deleted === DROP_NAME, 'delete_file failed: ' + JSON.stringify(del));
        const gone = await mcp.execute('vant_brain_get_file', { name: DROP_NAME });
        assert(gone && gone.code === 'NOT_FOUND', 'deleted file still readable: ' + JSON.stringify(gone));

        await mcp.execute('vant_brain_drop_file', { name: DROP_NAME_2, content: 'second shared body' });
        const clear = await mcp.execute('vant_brain_clear_dropbox', {});
        assert(clear && clear.cleared === true, 'clear_dropbox failed: ' + JSON.stringify(clear));
        const after = await mcp.execute('vant_brain_list_files', {});
        assert(after && !after.files.some(f => f && (f.name === DROP_NAME || f.name === DROP_NAME_2)),
            'dropbox files remained after clear: ' + JSON.stringify(after));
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
        assert(!fs.existsSync(path.join(MY_DIR, MY_DROP_NAME)), 'my_drop file residue');
        assert(!fs.existsSync(BACKUP_ABS), 'backup image residue');
        const files = await mcp.execute('vant_brain_list_files', {});
        assert(files && !files.files.some(f => f && (f.name === DROP_NAME || f.name === DROP_NAME_2)),
            'dropbox file residue: ' + JSON.stringify(files));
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
