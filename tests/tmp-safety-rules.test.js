#!/usr/bin/env node
/**
 * Tmp shared handoff rules, retention sweep, audit trail, and path/symlink
 * safety. Also covers the legacy tmp-space report/cleanup script.
 *
 * Hermetic: every case runs against a throwaway cwd + VANT_TMP_ROOT.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPORT_SCRIPT = path.join(ROOT, 'scripts', 'legacy-tmp-report.js');

const sandboxes = [];
function sandbox(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-tmp-' + label + '-'));
    sandboxes.push(dir);
    return dir;
}

const results = { passed: 0, failed: 0, failures: [] };
async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        results.failures.push(name + ': ' + (e && e.message ? e.message : String(e)));
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : String(e)));
        throw e;
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function assertThrowsCode(fn, code, label) {
    let err = null;
    try { await fn(); } catch (e) { err = e; }
    assert(err, label + ' did not throw');
    assert(!code || err.code === code, label + ' code=' + err.code + ' expected ' + code + ' (' + err.message + ')');
    return err;
}

function makeTree() {
    const dir = sandbox('safety');
    const models = path.join(dir, 'models');
    fs.mkdirSync(path.join(models, 'tmp-space', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(models, 'tmp-space', 'workspace'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
    return { dir, models };
}

function removeTree(p) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

(async () => {
    // Isolate cwd before lib/tmp (and brain-lock) resolve any paths.
    const main = makeTree();
    process.chdir(main.dir);
    process.env.VANT_TMP_ROOT = main.models;
    process.env.VANT_BRAIN = '';
    process.env.VANT_GATE_QUIET = '1';

    const tmp = require(path.join(ROOT, 'lib', 'tmp'));
    const audit = require(path.join(ROOT, 'lib', 'audit'));
    const events = require(path.join(ROOT, 'lib', 'event'));

    console.log('\n📁 TMP SHARED RULES / SAFETY TESTS\n');

    await test('rules expose shared limits, overwrite rule, and retention window', async () => {
        const r = tmp.rules('shared');
        assert(r.space === 'shared', 'space wrong');
        assert(r.maxFileSize === 1024 * 1024, 'maxFileSize rule missing');
        assert(r.maxFiles === 100, 'maxFiles rule missing');
        assert(r.overwrite === 'replace', 'overwrite rule missing');
        assert(r.retention && r.retention.days === 7 && r.retention.milliseconds === 7 * 86400000, 'default retention wrong: ' + JSON.stringify(r.retention));
        assert(tmp.rules('workspace').retention === null, 'workspace must not inherit shared retention');
        await assertThrowsCode(() => new tmp.TmpSpace({ name: 'shared', secured: false }).sweep({ days: 0 }), 'VAF_INPUT_INVALID', 'invalid retention window');
    });

    await test('shared put/get/list/delete/clear emit metadata-only events and audit rows', async () => {
        const seenEvents = [];
        const seenAudit = [];
        const onWritten = (d) => seenEvents.push({ type: 'tmp:written', d });
        const onDeleted = (d) => seenEvents.push({ type: 'tmp:deleted', d });
        const onCleared = (d) => seenEvents.push({ type: 'tmp:cleared', d });
        events.on('tmp:written', onWritten);
        events.on('tmp:deleted', onDeleted);
        events.on('tmp:cleared', onCleared);
        const realLog = audit.log;
        audit.log = (action, data) => { seenAudit.push({ action, data }); };

        try {
            const space = new tmp.TmpSpace({ name: 'shared', secured: false });
            const first = await space.put('handoff.txt', 'secret-body');
            assert(first.saved === 'handoff.txt' && first.space === 'shared', 'put failed: ' + JSON.stringify(first));
            const second = await space.put('handoff.txt', 'new-body');
            assert(second.saved === 'handoff.txt', 'overwrite put failed');
            const got = await space.get('handoff.txt');
            assert(got.content === 'new-body', 'overwrite did not replace content');
            const listed = await space.list();
            assert(listed.files.some((f) => f.name === 'handoff.txt'), 'list missing file');

            const del = await space.delete('handoff.txt');
            assert(del.deleted === 'handoff.txt', 'delete shape wrong: ' + JSON.stringify(del));
            const gone = await space.get('handoff.txt');
            assert(gone && gone.code === 'NOT_FOUND', 'deleted file still readable: ' + JSON.stringify(gone));

            await space.put('a.txt', 'alpha');
            await space.put('b.txt', 'beta');
            const cleared = await space.clear();
            assert(cleared.removed === 2 && cleared.refused === 0, 'clear counts wrong: ' + JSON.stringify(cleared));
            const after = await space.list();
            assert(after.files.length === 0, 'clear left files: ' + JSON.stringify(after));

            const written = seenEvents.filter((e) => e.type === 'tmp:written');
            const deleted = seenEvents.filter((e) => e.type === 'tmp:deleted');
            const clearedEv = seenEvents.filter((e) => e.type === 'tmp:cleared');
            assert(written.length === 4, 'expected 4 tmp:written events, got ' + written.length);
            assert(written[0].d.overwritten === false && written[1].d.overwritten === true, 'put overwrite flag wrong: ' + JSON.stringify(written.map((e) => e.d)));
            assert(written.every((e) => typeof e.d.size === 'number' && !('content' in e.d)), 'put event leaked content or lost size');
            assert(deleted.length === 1 && deleted[0].d.file === 'handoff.txt' && deleted[0].d.removed === true, 'delete event wrong: ' + JSON.stringify(deleted));
            assert(clearedEv.length === 1 && clearedEv[0].d.removed === 2 && clearedEv[0].d.refused === 0, 'clear event wrong');

            const putAudit = seenAudit.filter((a) => a.action === 'tmp:put');
            const delAudit = seenAudit.filter((a) => a.action === 'tmp:delete');
            const clearAudit = seenAudit.filter((a) => a.action === 'tmp:clear');
            assert(putAudit.length === 4, 'expected 4 tmp:put audit rows, got ' + putAudit.length);
            assert(putAudit[0].data.name === 'handoff.txt' && putAudit[0].data.overwritten === false && putAudit[1].data.overwritten === true, 'audit overwrite metadata wrong');
            assert(delAudit.length === 1 && delAudit[0].data.name === 'handoff.txt' && delAudit[0].data.removed === true, 'delete audit wrong');
            assert(clearAudit.length === 1 && clearAudit[0].data.removed === 2 && clearAudit[0].data.refused === 0, 'clear audit wrong');
            const serialized = JSON.stringify({ seenEvents, seenAudit });
            assert(!serialized.includes('secret-body') && !serialized.includes('new-body') && !serialized.includes('alpha'), 'events/audit leaked file content');
        } finally {
            events.off('tmp:written', onWritten);
            events.off('tmp:deleted', onDeleted);
            events.off('tmp:cleared', onCleared);
            audit.log = realLog;
        }
    });

    await test('per-space size and file-count limits are enforced', async () => {
        const small = new tmp.TmpSpace({ name: 'workspace', maxFileSize: 4, maxFiles: 1, secured: false });
        await assertThrowsCode(() => small.put('big.txt', '12345'), 'STORAGE_LIMIT_EXCEEDED', 'size limit');
        await small.put('one.txt', 'ok');
        await assertThrowsCode(() => small.put('two.txt', 'ok'), 'STORAGE_LIMIT_EXCEEDED', 'file-count limit');
        await small.clear();
    });

    await test('path-escape names and unknown spaces refuse for both spaces', async () => {
        const outsideFile = path.join(main.dir, 'outside', 'escape.txt');
        fs.writeFileSync(outsideFile, 'outside-original');
        for (const spaceName of ['shared', 'workspace']) {
            const space = new tmp.TmpSpace({ name: spaceName, secured: false });
            for (const bad of ['../escape.txt', '..\\\\escape.txt', 'sub/file.txt', '/etc/passwd', '.']) {
                await assertThrowsCode(() => space.put(bad, 'x'), null, spaceName + ' put ' + bad);
                await assertThrowsCode(() => space.get(bad), null, spaceName + ' get ' + bad);
                await assertThrowsCode(() => space.delete(bad), null, spaceName + ' delete ' + bad);
            }
        }
        await assertThrowsCode(() => tmp.list('../outside'), 'VAF_INPUT_INVALID', 'unknown space list');
        await assertThrowsCode(() => tmp.put('../outside', 'x.txt', 'x'), 'VAF_INPUT_INVALID', 'unknown space put');
        await assertThrowsCode(() => tmp.clear('../outside'), 'VAF_INPUT_INVALID', 'unknown space clear');
        assert(fs.readFileSync(outsideFile, 'utf8') === 'outside-original', 'outside file was modified');
    });

    await test('symlinked space dirs refuse put/get/list/delete/clear for both spaces', async () => {
        for (const spaceName of ['shared', 'workspace']) {
            const spacePath = path.join(main.models, 'tmp-space', spaceName);
            removeTree(spacePath);
            const outsideDir = path.join(main.dir, 'outside', 'linked-' + spaceName);
            fs.mkdirSync(outsideDir, { recursive: true });
            fs.writeFileSync(path.join(outsideDir, 'victim.txt'), 'do-not-touch');
            fs.symlinkSync(outsideDir, spacePath, 'dir');
            const space = new tmp.TmpSpace({ name: spaceName, secured: false });
            await assertThrowsCode(() => space.put('x.txt', 'x'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' put via symlink dir');
            await assertThrowsCode(() => space.get('victim.txt'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' get via symlink dir');
            await assertThrowsCode(() => space.delete('victim.txt'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' delete via symlink dir');
            await assertThrowsCode(() => space.list(), 'SECURITY_SYMLINK_ATTACK', spaceName + ' list via symlink dir');
            await assertThrowsCode(() => space.clear(), 'SECURITY_SYMLINK_ATTACK', spaceName + ' clear via symlink dir');
            await assertThrowsCode(() => space.sweep({ dryRun: false }), 'SECURITY_SYMLINK_ATTACK', spaceName + ' sweep via symlink dir');
            assert(fs.readFileSync(path.join(outsideDir, 'victim.txt'), 'utf8') === 'do-not-touch', spaceName + ' symlink dir touched target');
            removeTree(spacePath);
            fs.mkdirSync(spacePath, { recursive: true });
        }
    });

    await test('symlink file entries refuse put/get/list/delete and clear leaves them untouched', async () => {
        for (const spaceName of ['shared', 'workspace']) {
            const spaceDir = path.join(main.models, 'tmp-space', spaceName);
            removeTree(spaceDir);
            fs.mkdirSync(spaceDir, { recursive: true });
            const outsideFile = path.join(main.dir, 'outside', 'victim-' + spaceName + '.txt');
            fs.writeFileSync(outsideFile, 'outside-safe');
            const linkPath = path.join(spaceDir, 'link.txt');
            fs.symlinkSync(outsideFile, linkPath, 'file');
            const space = new tmp.TmpSpace({ name: spaceName, secured: false });
            await assertThrowsCode(() => space.put('link.txt', 'overwrite'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' put over symlink');
            await assertThrowsCode(() => space.get('link.txt'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' get symlink');
            await assertThrowsCode(() => space.delete('link.txt'), 'SECURITY_SYMLINK_ATTACK', spaceName + ' delete symlink');
            await assertThrowsCode(() => space.list(), 'SECURITY_SYMLINK_ATTACK', spaceName + ' list symlink');
            await space.put('normal.txt', 'ok');
            const cleared = await space.clear();
            assert(cleared.refused >= 1 && cleared.removed === 1, spaceName + ' clear should remove regular file and refuse symlink: ' + JSON.stringify(cleared));
            assert(fs.lstatSync(linkPath).isSymbolicLink(), spaceName + ' clear should leave symlink entry in place');
            assert(fs.readFileSync(outsideFile, 'utf8') === 'outside-safe', spaceName + ' symlink operation touched outside target');
            fs.unlinkSync(linkPath);
        }
    });

    await test('retention sweep is dry-run by default and removes only old regular files when applied', async () => {
        const spaceDir = path.join(main.models, 'tmp-space', 'shared');
        removeTree(spaceDir);
        fs.mkdirSync(spaceDir, { recursive: true });
        const space = new tmp.TmpSpace({ name: 'shared', secured: false });
        await space.put('old.txt', 'older');
        await space.put('new.txt', 'newer');
        const tenDaysAgo = (Date.now() - 10 * 86400000) / 1000;
        fs.utimesSync(path.join(spaceDir, 'old.txt'), tenDaysAgo, tenDaysAgo);
        const preview = await space.sweep({ days: 7 });
        assert(preview.dryRun === true, 'sweep should default to dry-run');
        assert(preview.candidates.length === 1 && preview.candidates[0].name === 'old.txt', 'sweep candidate wrong: ' + JSON.stringify(preview));
        assert(fs.existsSync(path.join(spaceDir, 'old.txt')), 'dry-run sweep deleted a file');
        const applied = await space.sweep({ days: 7, dryRun: false });
        assert(applied.dryRun === false && applied.removed.includes('old.txt'), 'applied sweep did not remove old file: ' + JSON.stringify(applied));
        assert(!fs.existsSync(path.join(spaceDir, 'old.txt')), 'old file still on disk');
        assert(fs.existsSync(path.join(spaceDir, 'new.txt')), 'sweep removed a fresh file');
    });

    await test('legacy report is dry-run by default, lists stale dirs, and clean moves without clobbering', async () => {
        const dir = sandbox('legacy');
        const models = path.join(dir, 'models');
        const tmpSpace = path.join(models, 'tmp-space');
        fs.mkdirSync(path.join(tmpSpace, 'myStuff'), { recursive: true });
        fs.mkdirSync(path.join(tmpSpace, 'dropbox'), { recursive: true });
        fs.mkdirSync(path.join(tmpSpace, 'yourStuff', 'subdir'), { recursive: true });
        fs.mkdirSync(path.join(tmpSpace, 'tmp'), { recursive: true });
        fs.mkdirSync(path.join(tmpSpace, 'workspace'), { recursive: true });
        fs.mkdirSync(path.join(tmpSpace, 'shared'), { recursive: true });
        fs.writeFileSync(path.join(tmpSpace, 'myStuff', 'old.txt'), 'old-data');
        fs.writeFileSync(path.join(tmpSpace, 'dropbox', 'conflict.txt'), 'legacy-data');
        fs.writeFileSync(path.join(tmpSpace, 'shared', 'conflict.txt'), 'existing-data');
        fs.writeFileSync(path.join(tmpSpace, 'yourStuff', 'keep.txt'), 'keep-data');
        fs.writeFileSync(path.join(tmpSpace, 'yourStuff', 'subdir', 'nested.txt'), 'nested-data');
        fs.writeFileSync(path.join(tmpSpace, 'tmp', 'only.txt'), 'only-data');
        fs.writeFileSync(path.join(tmpSpace, 'workspace', 'normal.txt'), 'normal-data');

        const run = (args) => spawnSync(process.execPath, [REPORT_SCRIPT, '--root', models, ...args], {
            cwd: dir, encoding: 'utf8', env: { ...process.env, VANT_GATE_QUIET: '1' }, timeout: 30000
        });

        const dry = run(['--json']);
        assert(dry.status === 0, 'dry-run exited ' + dry.status + ': ' + dry.stderr);
        const dryReport = JSON.parse(dry.stdout);
        assert(dryReport.dryRun === true, 'default report was not dry-run');
        const names = dryReport.legacyDirs.map((d) => d.name).sort();
        assert(JSON.stringify(names) === JSON.stringify(['dropbox', 'myStuff', 'tmp', 'yourStuff']), 'legacy dir names wrong: ' + JSON.stringify(names));
        const myStuff = dryReport.legacyDirs.find((d) => d.name === 'myStuff');
        assert(myStuff.files.some((f) => f.name === 'old.txt' && f.bytes === 8), 'myStuff file listing wrong');
        const yourStuff = dryReport.legacyDirs.find((d) => d.name === 'yourStuff');
        assert(yourStuff.skipped.some((s) => s.name === 'subdir' && s.reason === 'directory'), 'nested dir not reported skipped');
        assert(dryReport.moved.length === 0, 'dry-run reported moves');
        assert(fs.existsSync(path.join(tmpSpace, 'myStuff', 'old.txt')), 'dry-run changed disk');

        const clean = run(['--clean', '--json']);
        assert(clean.status === 0, 'clean exited ' + clean.status + ': ' + clean.stderr);
        const cleanReport = JSON.parse(clean.stdout);
        assert(cleanReport.dryRun === false, 'clean report still says dry-run');
        const movedFrom = cleanReport.moved.map((m) => m.from).sort();
        assert(JSON.stringify(movedFrom) === JSON.stringify(['tmp-space/myStuff/old.txt', 'tmp-space/tmp/only.txt', 'tmp-space/yourStuff/keep.txt']), 'moves wrong: ' + JSON.stringify(movedFrom));
        assert(cleanReport.conflicts.length === 1 && cleanReport.conflicts[0].from === 'tmp-space/dropbox/conflict.txt', 'conflict not reported: ' + JSON.stringify(cleanReport.conflicts));
        assert(fs.readFileSync(path.join(tmpSpace, 'shared', 'old.txt'), 'utf8') === 'old-data', 'old file content wrong after move');
        assert(fs.readFileSync(path.join(tmpSpace, 'shared', 'conflict.txt'), 'utf8') === 'existing-data', 'existing shared file was clobbered');
        assert(fs.readFileSync(path.join(tmpSpace, 'dropbox', 'conflict.txt'), 'utf8') === 'legacy-data', 'conflicting legacy file should stay in place');
        assert(fs.existsSync(path.join(tmpSpace, 'yourStuff', 'subdir', 'nested.txt')), 'nested legacy file should stay in place');
        assert(fs.existsSync(path.join(tmpSpace, 'workspace', 'normal.txt')), 'workspace must not be touched');
        assert(!fs.existsSync(path.join(tmpSpace, 'myStuff')), 'empty legacy dir should be removed');
        assert(!fs.existsSync(path.join(tmpSpace, 'tmp')), 'empty tmp legacy dir should be removed');
        assert(fs.existsSync(path.join(tmpSpace, 'yourStuff')), 'non-empty legacy dir should stay');
    });

    console.log('\n=== tmp rules/safety: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
    for (const d of sandboxes) removeTree(d);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    for (const d of sandboxes) removeTree(d);
    process.exit(1);
});
