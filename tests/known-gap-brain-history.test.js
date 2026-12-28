#!/usr/bin/env node
/**
 * Signed brain-history gate pins (T1198-VANT-1FZZ5).
 *
 * The known-gaps row "repository permissions are brain permissions" is closed
 * at the runtime boundary by verifying git history: commits touching `models/`
 * must be signed by a signer pinned in an SSH allowed_signers file.
 *
 * Pins:
 *   B1  signed commit touching models/ by an allowed signer passes
 *   B2  unsigned commit touching models/ fails
 *   B3  commit signed by an untrusted key fails
 *   B4  commits touching only other paths are ignored
 *   B5  missing or symlinked allowed_signers file fails closed
 *   B6  refs starting with '-' and malformed env values fail closed
 *   B7  VANT_BRAIN_HISTORY_BASE narrows the verified range
 *   B8  strict boot doors refuse unsigned history with CONFIG_INVALID and
 *       boot clean history
 *   B9  doctor row reports ok / fail / warn / fail for malformed env
 *
 * Run: node tests/known-gap-brain-history.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const history = require(path.join(ROOT, 'lib', 'brain-history.js'));
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const GIT_TIMEOUT = 30000;

function gitEnv(extra) {
    const env = Object.assign({}, process.env, {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0'
    });
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.VANT_BRAIN_HISTORY_REQUIRED;
    delete env.VANT_BRAIN_TRUSTED_SIGNERS;
    delete env.VANT_BRAIN_HISTORY_BASE;
    return Object.assign(env, extra || {});
}

function git(cwd, args, opts = {}) {
    const res = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT,
        env: gitEnv(opts.env),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    if (res.error) throw res.error;
    if (!opts.allowFail && res.status !== 0) {
        throw new Error('git ' + args.join(' ') + ' failed (' + res.status + '): ' + (res.stderr || res.stdout));
    }
    return res;
}

function keygen(dir, name) {
    const key = path.join(dir, name);
    const res = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error('ssh-keygen failed: ' + (res.stderr || res.stdout));
    return { key, pub: fs.readFileSync(key + '.pub', 'utf8').trim() };
}

function allowedSigners(file, principal, pubLine) {
    fs.writeFileSync(file, principal + ' ' + pubLine + '\n', { mode: 0o600 });
    return file;
}

function commit(cwd, message, opts = {}) {
    const globalArgs = opts.signKey
        ? ['-c', 'gpg.format=ssh', '-c', 'user.signingkey=' + opts.signKey]
        : ['-c', 'commit.gpgsign=false'];
    const args = ['commit', '-q', '-m', message];
    if (opts.signKey) args.splice(1, 0, '-S');
    git(cwd, globalArgs.concat(args), { env: opts.env });
    return git(cwd, ['rev-parse', 'HEAD'], { env: opts.env }).stdout.trim();
}

function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-bh-'));
    tempDirs.push(dir);
    git(dir, ['init', '-q']);
    git(dir, ['config', 'user.name', 'Test Signer']);
    git(dir, ['config', 'user.email', 'signer@example.com']);
    git(dir, ['config', 'gpg.format', 'ssh']);
    const good = keygen(dir, 'key-good');
    const bad = keygen(dir, 'key-bad');
    const allowed = allowedSigners(path.join(dir, 'allowed_signers'), 'signer@example.com', good.pub);
    return { dir, good, bad, allowed };
}

function writeAndStage(dir, rel, content) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git(dir, ['add', '--', rel]);
}

function envWith(overrides) {
    const env = Object.assign({}, process.env);
    delete env.VANT_TOKEN_SECRET;
    delete env.VANT_STORAGE_KEY;
    delete env.VANT_BRAIN_HISTORY_REQUIRED;
    delete env.VANT_BRAIN_TRUSTED_SIGNERS;
    delete env.VANT_BRAIN_HISTORY_BASE;
    delete env.VANT_BRAIN;
    return Object.assign(env, overrides || {});
}

const RUNTIME_CHILD = [
    'const vant = require(' + JSON.stringify(path.join(ROOT, 'lib', 'vant')) + ');',
    'vant.init({ debug: false })',
    '  .then((s) => console.log("BOOTED " + s.status))',
    '  .catch((e) => console.log("REFUSED " + e.code + " " + e.message));'
].join('\n');

const LAYER_CHILD = [
    'const boot = require(' + JSON.stringify(path.join(ROOT, 'lib', 'boot')) + ');',
    'boot.init({ taskId: "t1198", scopes: ["read"], debug: false })',
    '  .then((r) => console.log("BOOTED success=" + r.success))',
    '  .catch((e) => console.log("REFUSED " + e.code + " " + e.message));'
].join('\n');

const DOCTOR_CHILD = [
    'const d = require(' + JSON.stringify(path.join(ROOT, 'lib', 'doctor-security')) + ');',
    'const report = d.run({ cwd: process.cwd(), repo: process.cwd() });',
    'const row = report.rows.find((r) => r.id === "brain-history");',
    'console.log("ROW " + JSON.stringify(row || null));'
].join('\n');

const tempDirs = [];

(async () => {
    console.log('\n=== signed brain history gate (T1198-VANT-1FZZ5) ===\n');
    try {
        await pin('B1 a signed commit touching models/ by an allowed signer passes', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'brain v1\n');
            const sha = commit(r.dir, 'signed brain edit', { signKey: r.good.key });
            const report = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed });
            assert.strictEqual(report.ok, true, JSON.stringify(report));
            assert.strictEqual(report.configured, true);
            assert.strictEqual(report.verified, true);
            assert.strictEqual(report.checked, 1);
            assert.strictEqual(report.signed.length, 1);
            assert.strictEqual(report.signed[0].sha, sha);
            assert.match(report.signed[0].signer, /signer@example\.com/);
            assert.deepStrictEqual(report.failures, []);
        });

        await pin('B2 an unsigned commit touching models/ fails', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'plain hitchhiker\n');
            const sha = commit(r.dir, 'unsigned brain edit');
            const report = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed });
            assert.strictEqual(report.ok, false, JSON.stringify(report));
            assert.strictEqual(report.checked, 1);
            assert.strictEqual(report.failures.length, 1);
            assert.strictEqual(report.failures[0].sha, sha);
            assert.match(report.failures[0].reason, /unsigned|signature/i);
        });

        await pin('B3 a commit signed by an untrusted key fails', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'wrong key\n');
            commit(r.dir, 'untrusted brain edit', { signKey: r.bad.key });
            const report = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed });
            assert.strictEqual(report.ok, false, JSON.stringify(report));
            assert.strictEqual(report.failures.length, 1);
            assert.match(report.failures[0].reason, /untrusted|principal|signature/i);
        });

        await pin('B4 commits touching only other paths are ignored', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'signed\n');
            commit(r.dir, 'signed brain edit', { signKey: r.good.key });
            writeAndStage(r.dir, 'docs/notes.md', 'unsigned but outside brain\n');
            commit(r.dir, 'unsigned docs edit');
            writeAndStage(r.dir, 'src/code.js', 'console.log(1);\n');
            commit(r.dir, 'unsigned code edit');
            const report = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed });
            assert.strictEqual(report.ok, true, JSON.stringify(report));
            assert.strictEqual(report.checked, 1);
        });

        await pin('B5 a missing or symlinked allowed_signers file fails closed', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'signed\n');
            commit(r.dir, 'signed brain edit', { signKey: r.good.key });
            const missing = history.verifyBrainHistory({ repo: r.dir, signers: path.join(r.dir, 'missing-signers') });
            assert.strictEqual(missing.ok, false);
            assert.match(missing.error || '', /not readable/i);
            const link = path.join(r.dir, 'linked_signers');
            fs.symlinkSync(r.allowed, link);
            const linked = history.verifyBrainHistory({ repo: r.dir, signers: link });
            assert.strictEqual(linked.ok, false);
            assert.match(linked.error || '', /regular non-symlink/i);
        });

        await pin('B6 refs starting with "-" and malformed env values fail closed', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'signed\n');
            commit(r.dir, 'signed brain edit', { signKey: r.good.key });
            const dash = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed, base: '-n' });
            assert.strictEqual(dash.ok, false);
            assert.match(dash.error || '', /valid git revision/i);
            const malformed = history.verifyBrainHistory({
                repo: r.dir,
                env: { VANT_BRAIN_HISTORY_REQUIRED: 'maybe' }
            });
            assert.strictEqual(malformed.ok, false);
            assert.match(malformed.error || '', /VANT_BRAIN_HISTORY_REQUIRED/);
            const emptySigners = history.verifyBrainHistory({
                repo: r.dir,
                env: { VANT_BRAIN_TRUSTED_SIGNERS: '   ' }
            });
            assert.strictEqual(emptySigners.ok, false);
            assert.match(emptySigners.error || '', /VANT_BRAIN_TRUSTED_SIGNERS/);
        });

        await pin('B7 VANT_BRAIN_HISTORY_BASE narrows the verified range', async () => {
            const r = makeRepo();
            writeAndStage(r.dir, 'models/identity.md', 'v1\n');
            const first = commit(r.dir, 'signed brain edit', { signKey: r.good.key });
            writeAndStage(r.dir, 'models/identity.md', 'v2 unsigned\n');
            commit(r.dir, 'unsigned later edit');
            const all = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed });
            assert.strictEqual(all.ok, false, 'full history should see the unsigned commit');
            const scoped = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed, base: first });
            assert.strictEqual(scoped.ok, false, 'range first..HEAD still contains the unsigned commit');
            assert.strictEqual(scoped.checked, 1);
            const tip = git(r.dir, ['rev-parse', 'HEAD']).stdout.trim();
            const empty = history.verifyBrainHistory({ repo: r.dir, signers: r.allowed, base: tip });
            assert.strictEqual(empty.ok, true, JSON.stringify(empty));
            assert.strictEqual(empty.checked, 0);
        });

        await pin('B8 strict boot doors refuse unsigned history and boot signed history', async () => {
            const signedRepo = makeRepo();
            writeAndStage(signedRepo.dir, 'models/identity.md', 'signed brain\n');
            commit(signedRepo.dir, 'signed brain edit', { signKey: signedRepo.good.key });
            const unsignedRepo = makeRepo();
            writeAndStage(unsignedRepo.dir, 'models/identity.md', 'unsigned brain\n');
            commit(unsignedRepo.dir, 'unsigned brain edit');

            const strictEnv = (repo) => envWith({
                VANT_BRAIN_HISTORY_REQUIRED: '1',
                VANT_BRAIN_TRUSTED_SIGNERS: repo.allowed
            });

            const runtimeGood = await runNode(RUNTIME_CHILD, { cwd: signedRepo.dir, env: strictEnv(signedRepo) });
            assert.match(runtimeGood, /^BOOTED running/m, 'runtime refused signed history: ' + runtimeGood.trim());
            const layerGood = await runNode(LAYER_CHILD, { cwd: signedRepo.dir, env: strictEnv(signedRepo) });
            assert.match(layerGood, /^BOOTED success=true/m, 'layer boot refused signed history: ' + layerGood.trim());

            const runtimeBad = await runNode(RUNTIME_CHILD, { cwd: unsignedRepo.dir, env: strictEnv(unsignedRepo) });
            assert.match(runtimeBad, /^REFUSED CONFIG_INVALID /m, 'runtime accepted unsigned history: ' + runtimeBad.trim());
            assert.match(runtimeBad, /brain history/i);
            assert.strictEqual(runtimeBad.indexOf('BOOTED'), -1);
            const layerBad = await runNode(LAYER_CHILD, { cwd: unsignedRepo.dir, env: strictEnv(unsignedRepo) });
            assert.match(layerBad, /^REFUSED CONFIG_INVALID /m, 'layer boot accepted unsigned history: ' + layerBad.trim());
            assert.strictEqual(layerBad.indexOf('BOOTED'), -1);

            const noSigners = await runNode(RUNTIME_CHILD, {
                cwd: signedRepo.dir,
                env: envWith({ VANT_BRAIN_HISTORY_REQUIRED: '1' })
            });
            assert.match(noSigners, /^REFUSED CONFIG_INVALID /m, 'strict boot without signers was not refused: ' + noSigners.trim());
            assert.match(noSigners, /VANT_BRAIN_TRUSTED_SIGNERS/);

            const off = history.assertBrainHistoryRequired({
                repo: signedRepo.dir,
                env: { VANT_BRAIN_HISTORY_REQUIRED: '0' }
            });
            assert.strictEqual(off.skipped, true);
            assert.strictEqual(off.required, false);
        });

        await pin('B9 doctor row reports ok, fail and warn, and malformed env fails', async () => {
            const signedRepo = makeRepo();
            writeAndStage(signedRepo.dir, 'models/identity.md', 'signed\n');
            commit(signedRepo.dir, 'signed brain edit', { signKey: signedRepo.good.key });
            const unsignedRepo = makeRepo();
            writeAndStage(unsignedRepo.dir, 'models/identity.md', 'unsigned\n');
            commit(unsignedRepo.dir, 'unsigned brain edit');

            const readRow = async (cwd, env) => {
                const out = await runNode(DOCTOR_CHILD, { cwd, env });
                const m = out.match(/^ROW (.+)$/m);
                assert.ok(m, 'doctor printed no row: ' + out.trim());
                return JSON.parse(m[1]);
            };

            const healthy = await readRow(signedRepo.dir, envWith({
                VANT_BRAIN_HISTORY_REQUIRED: '1',
                VANT_BRAIN_TRUSTED_SIGNERS: signedRepo.allowed
            }));
            assert.strictEqual(healthy.status, 'ok', JSON.stringify(healthy));

            const failed = await readRow(unsignedRepo.dir, envWith({
                VANT_BRAIN_HISTORY_REQUIRED: '1',
                VANT_BRAIN_TRUSTED_SIGNERS: unsignedRepo.allowed
            }));
            assert.strictEqual(failed.status, 'fail', JSON.stringify(failed));

            const warned = await readRow(signedRepo.dir, envWith({}));
            assert.strictEqual(warned.status, 'warn', JSON.stringify(warned));

            const malformed = await readRow(signedRepo.dir, envWith({ VANT_BRAIN_HISTORY_REQUIRED: 'sometimes' }));
            assert.strictEqual(malformed.status, 'fail', JSON.stringify(malformed));

            const pureWarn = doctor.evaluate({ brainHistory: { configured: false, ok: false } })
                .find((r) => r.id === 'brain-history');
            assert.strictEqual(pureWarn.status, 'warn');
            const pureUnknown = doctor.evaluate({}).find((r) => r.id === 'brain-history');
            assert.strictEqual(pureUnknown.status, 'unknown');
        });
    } finally {
        for (const dir of tempDirs) {
            try { fs.rmSync(dir, { recursive: true, force: true }); }
            catch (e) { /* best-effort temp cleanup; the OS tmpdir reaps leftovers */ }
        }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);
    process.exit(results.failed ? 1 : 0);
})();
