#!/usr/bin/env node
/**
 * T1236-VANT-212SN: wave v19 misc-surface hunt pins.
 *
 * H1  lib/vant.js remember() awaits its brain write: after await remember()
 *     the memory/<key>.md file is already the real stored copy readable by a
 *     later process (the old unawaited write raced process exit).
 * H2  lib/onboard.js lists, searches and reads non-markdown brain files using
 *     their real extension (.json/.txt...), and does not invent .md names.
 * H3  vant doctor --security ignores the structural plaintext layout marker
 *     (.layout-version.json and its corrupt backups) under encryption-on, so a
 *     fresh encrypted install does not fail brain-at-rest; a real plaintext
 *     brain file still fails.
 * H4  vant memory subcommands refuse unknown flags, missing flag values and
 *     extra positionals with exit 2 before reading or writing, while valid
 *     recall/state flows still work.
 * H5  migration snapshot manifests and rollback receipts are sealed under
 *     at-rest encryption, stay listable/restorable, and doctor passes the
 *     encrypted snapshot tree.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v19-hunt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const SCRATCH_NAME = require('./scratch-brain').scratchBrain('w19-hunt-' + process.pid);
const SCRATCH_BRAIN = path.join(ROOT, 'models', 'private', SCRATCH_NAME);
const TEMP_DIR = fs.mkdtempSync(path.join(TMP_ROOT, 'wave-v19-hunt-'));
process.once('exit', () => {
    try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function run(args, env) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH_NAME, VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }, env || {}),
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function memory(args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), ...args], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH_NAME, VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }),
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

async function main() {
    console.log('\nT1236-VANT-212SN wave v19 hunt pins\n');

    await check('H1 remember() awaits the persistent brain write before resolving', async () => {
        const key = 'hunt-remember-' + process.pid;
        const value = 'persisted before resolve';
        const vant = require('../lib/vant');
        const res = await vant.remember(key, value);
        assert.strictEqual(res.success, true, 'remember answered ' + JSON.stringify(res));
        const file = path.join(SCRATCH_BRAIN, 'memory', key + '.md');
        assert.strictEqual(fs.existsSync(file), true, 'memory file was not written before remember() resolved');
        const brain = require('../lib/brain');
        const row = await brain.load('memory/' + key, { fresh: true });
        assert.ok(row && row.content === value, 'stored brain copy is missing or wrong: ' + JSON.stringify(row));
        assert.strictEqual(await vant.remember(key), value, 'same-process recall lost the value');
    });

    await check('H2 onboard lists, searches and reads non-markdown brain files by real name', async () => {
        fs.writeFileSync(path.join(SCRATCH_BRAIN, 'notes.json'), JSON.stringify({ hello: 'json-body' }));
        fs.writeFileSync(path.join(SCRATCH_BRAIN, 'extra.txt'), 'hello txt-body\n');
        fs.writeFileSync(path.join(SCRATCH_BRAIN, 'identity.md'), '# Identity\n\nhello md-body\n');
        const onboard = require('../lib/onboard');
        const files = await onboard.getBrainFiles();
        assert.ok(files.includes('notes.json'), 'json brain file missing from list: ' + JSON.stringify(files));
        assert.ok(files.includes('extra.txt'), 'txt brain file missing from list: ' + JSON.stringify(files));
        assert.ok(!files.includes('notes.md') && !files.includes('extra.md'), 'non-markdown file was mislabeled .md: ' + JSON.stringify(files));
        const json = await onboard.getFile('notes.json');
        assert.ok(json && json.content.includes('json-body'), 'onboard read notes.json failed: ' + JSON.stringify(json));
        const txt = await onboard.getFile('extra.txt');
        assert.ok(txt && txt.content.includes('txt-body'), 'onboard read extra.txt failed: ' + JSON.stringify(txt));
        const hits = (await onboard.search('hello')).map((x) => x.filename);
        assert.ok(hits.includes('notes.json') && hits.includes('extra.txt') && hits.includes('identity.md'),
            'onboard search missed real files: ' + JSON.stringify(hits));
        const cli = run(['onboard', 'read', 'notes.json']);
        assert.strictEqual(cli.status, 0, 'onboard read notes.json exited ' + cli.status + ': ' + cli.out.slice(-200));
        assert.ok(cli.stdout.includes('json-body'), 'onboard read notes.json printed no content: ' + cli.stdout.slice(0, 200));
    });

    await check('H3 doctor brain-at-rest skips the layout marker but still fails a plaintext brain file', () => {
        const doctor = require('../lib/doctor-security');
        const shared = require('../lib/storage/shared');
        const KEY = 'wave-v19-hunt-doctor-key';
        const oldEnc = process.env.VANT_STORAGE_ENCRYPT;
        const oldKey = process.env.VANT_STORAGE_KEY;
        try {
            process.env.VANT_STORAGE_ENCRYPT = 'required';
            process.env.VANT_STORAGE_KEY = KEY;
            const tree = path.join(TEMP_DIR, 'models');
            const brainDir = path.join(tree, 'private', 'vant');
            fs.mkdirSync(brainDir, { recursive: true });
            fs.writeFileSync(path.join(tree, 'private', '.layout-version.json'), JSON.stringify({ version: 3 }));
            fs.writeFileSync(path.join(brainDir, 'identity.md'), shared.sealBrainContent('# identity\n', KEY));
            const clean = doctor.collect({ cwd: TEMP_DIR });
            assert.strictEqual(clean.brainEncryption.sealed, true,
                'layout marker made a sealed tree read as plaintext: ' + JSON.stringify(clean.brainEncryption));
            fs.writeFileSync(path.join(brainDir, 'leak.txt'), 'plaintext brain body\n');
            const dirty = doctor.collect({ cwd: TEMP_DIR });
            assert.strictEqual(dirty.brainEncryption.sealed, false,
                'a real plaintext brain file was not graded: ' + JSON.stringify(dirty.brainEncryption));
            assert.ok(/leak\.txt/.test(dirty.brainEncryption.plaintext || ''),
                'plaintext finding did not name leak.txt: ' + JSON.stringify(dirty.brainEncryption));
        } finally {
            if (oldEnc === undefined) delete process.env.VANT_STORAGE_ENCRYPT;
            else process.env.VANT_STORAGE_ENCRYPT = oldEnc;
            if (oldKey === undefined) delete process.env.VANT_STORAGE_KEY;
            else process.env.VANT_STORAGE_KEY = oldKey;
        }
    });

    await check('H4 memory subcommands refuse unknown flags, missing values and extra arguments (exit 2)', () => {
        const seed = memory(['state', 'hunt-key', 'hunt-value']);
        assert.strictEqual(seed.status, 0, 'memory state control failed: ' + seed.out.slice(-200));
        const refused = [
            [['recall', 'hunt-key', '--bogus'], /Unknown option: --bogus/],
            [['recall', 'hunt-key', 'extra'], /Unexpected argument: extra/],
            [['query', 'hunt-key', '--bogus'], /Unknown option: --bogus/],
            [['locate', 'I-12345-67890-1', '--bogus'], /Unknown option: --bogus/],
            [['provenance', 'hunt-key', '--bogus'], /Unknown option: --bogus/],
            [['distrust', 'web:*', '--bogus'], /Unknown option: --bogus/],
            [['distrust', 'web:*', '--by'], /Option --by needs a value/],
            [['distrust', 'web:*', 'extra'], /Unexpected argument: extra/],
            [['resolve', 'hunt-key', '--bogus'], /Unknown option: --bogus/],
            [['resolve', 'hunt-key', '--expect-rev'], /Option --expect-rev needs a value/],
            [['resolve', 'hunt-key', 'junk'], /Unexpected argument: junk/]
        ];
        for (const [argv, pattern] of refused) {
            const r = memory(argv);
            assert.strictEqual(r.status, 2, 'vant memory ' + argv.join(' ') + ' exited ' + r.status + ': ' + r.out.slice(-200));
            assert.ok(pattern.test(r.out), 'vant memory ' + argv.join(' ') + ' missing ' + pattern + ': ' + r.out.slice(-200));
            assert.ok(/Usage: vant memory/.test(r.out), 'vant memory ' + argv.join(' ') + ' printed no usage: ' + r.out.slice(-200));
            assert.ok(!/Distrusted:|Stored:|Resolved:|hunt-value/.test(r.stdout),
                'vant memory ' + argv.join(' ') + ' acted despite refusal: ' + r.stdout.slice(0, 120));
        }
        const recall = memory(['recall', 'hunt-key']);
        assert.strictEqual(recall.status, 0, 'valid recall failed: ' + recall.out.slice(-200));
        assert.strictEqual(recall.stdout.trim(), 'hunt-value', 'valid recall returned ' + JSON.stringify(recall.stdout));
    });

    await check('H5 encrypted migration snapshots seal manifest and rollback receipt and doctor passes', () => {
        const snapRoot = fs.mkdtempSync(path.join(TEMP_DIR, 'mig-snap-'));
        const models = path.join(snapRoot, 'models');
        const brainDir = path.join(models, 'public', 'vant');
        const KEY = 'wave-v19-hunt-mig-snap-key';
        fs.mkdirSync(brainDir, { recursive: true });
        const shared = require('../lib/storage/shared');
        const sealed = shared.sealBrainContent('# identity\nsealed snapshot body\n', KEY);
        fs.writeFileSync(path.join(brainDir, 'identity.md'), sealed);
        const script = `
            const path = require('path');
            const fs = require('fs');
            const shared = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'shared'))});
            const migrations = require(${JSON.stringify(path.join(ROOT, 'lib', 'migrations'))});
            migrations.setProjectRoot(process.cwd());
            const snap = migrations.takeSnapshot();
            const manifestPath = path.join(process.cwd(), migrations.SNAPSHOT_ROOT_REL, snap.id, 'manifest.json');
            const raw = fs.readFileSync(manifestPath, 'utf8');
            if (!raw.startsWith(shared.BRAIN_SEAL_PREFIX)) throw new Error('snapshot manifest stayed plaintext');
            const listed = migrations.listSnapshots();
            if (!listed.some((s) => s.id === snap.id)) throw new Error('sealed snapshot is not listable');
            const rolled = migrations.rollback({ id: snap.id });
            if (!rolled.verified) throw new Error('sealed snapshot rollback did not verify');
            const receiptPath = path.join(process.cwd(), migrations.SNAPSHOT_ROOT_REL, snap.id, 'ROLLBACK.json');
            const receipt = fs.readFileSync(receiptPath, 'utf8');
            if (!receipt.startsWith(shared.BRAIN_SEAL_PREFIX)) throw new Error('rollback receipt stayed plaintext');
            const doctor = require(${JSON.stringify(path.join(ROOT, 'lib', 'doctor-security'))});
            const facts = doctor.collect({ cwd: process.cwd() });
            if (facts.brainEncryption.sealed !== true) throw new Error('doctor failed sealed snapshot tree: ' + JSON.stringify(facts.brainEncryption));
        `;
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: snapRoot,
            env: Object.assign({}, process.env, {
                VANT_STORAGE_ENCRYPT: '1',
                VANT_STORAGE_KEY: KEY,
                VANT_GATE_STRICT: '0',
                VANT_GATE_QUIET: '1'
            }),
            encoding: 'utf8',
            timeout: 60000,
            killSignal: 'SIGKILL'
        });
        assert.strictEqual(r.status, 0, 'encrypted snapshot pin failed: ' + String(r.stderr || r.stdout).slice(-500));
        const manifestFiles = fs.readdirSync(path.join(snapRoot, 'models', '.snapshots', 'migrations'))
            .map((id) => path.join(snapRoot, 'models', '.snapshots', 'migrations', id, 'manifest.json'))
            .filter((p) => fs.existsSync(p));
        assert.ok(manifestFiles.length > 0, 'no snapshot manifest was written');
        for (const p of manifestFiles) {
            assert.ok(fs.readFileSync(p, 'utf8').startsWith('vant-enc:v1:'), 'manifest left plaintext on disk: ' + p);
        }
    });

    console.log('\n=== T1236-VANT-212SN wave v19 hunt pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
