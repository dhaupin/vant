#!/usr/bin/env node
/**
 * T1116-VANT-TK2PR — open-gap pins: branch provider delete + remote stack walk.
 *
 * P1  Base GitProvider.deleteBranch is a typed NOT_IMPLEMENTED refusal and
 *     refuses unsafe refs.
 * P2  GitHubProvider.deleteBranch sends DELETE /git/refs/heads/<branch>.
 * P3  GiteaProvider.deleteBranch sends DELETE /branches/<branch>.
 * P4  branch.deleteBranch(remote=true) with a configured provider calls the
 *     provider API and deletes the local branch with the CLI; it never runs
 *     `git push --delete` under a provider.
 * P5  A provider without branch-delete support answers the typed refusal and
 *     does not run local deletion after the refusal.
 * P6  CLI fallback keeps `git push origin --delete` + `git branch -d`.
 * P7  Local-only delete under a configured provider skips the remote API.
 * P8  Invalid agent ids still refuse before any provider/CLI call.
 * P9  remote.getStackRemoteConfigs reads each stack member in its own active
 *     context (the old pushBrain/removeBrain loop repeated the active brain).
 *
 * Run: node tests/open-gap-branch-provider-delete.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARKER = '__RESULT__';

let passed = 0;
let failed = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log('  ok   ' + name);
    } catch (e) {
        failed += 1;
        const msg = (e && e.stack ? e.stack : String(e)).split('\n').slice(0, 3).join(' | ');
        failures.push(name + ': ' + msg);
        console.log('  FAIL ' + name + ': ' + msg);
    }
}

function cleanEnv() {
    const env = Object.assign({}, process.env, {
        REPO: ROOT,
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    });
    for (const k of ['VANT_BRAIN', 'VANT_BRAIN_STRICT', 'VANT_PUBLIC_PIN', 'MODEL_PATH',
        'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH', 'VANT_SERVER_PORT', 'VANT_SERVER_BIND',
        'VANT_LOG_LEVEL', 'VANT_AUTH_KEY', 'VANT_API_KEY', 'VANT_MCP_API_KEY',
        'GITHUB_TOKEN', 'VANT_GITHUB_TOKEN', 'GITEA_TOKEN']) {
        delete env[k];
    }
    return env;
}

function mkTmp(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'open-gap-branch-' + tag + '-'));
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* tmp */ }
}

function runChild(cwd, lines) {
    const out = spawnSync(process.execPath, ['-e', lines.join('\n')], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: cleanEnv()
    });
    if (out.status !== 0) {
        throw new Error('child exit ' + out.status + ': ' + String(out.stderr || out.stdout).slice(0, 900));
    }
    const line = String(out.stdout).split('\n').find((l) => l.startsWith(MARKER));
    if (!line) throw new Error('child printed no marker: ' + String(out.stdout).slice(-300));
    return JSON.parse(line.slice(MARKER.length));
}

async function rejectsCode(promiseFn, code) {
    let err = null;
    try { await promiseFn(); } catch (e) { err = e; }
    assert.ok(err, 'expected a rejection with code ' + code);
    assert.strictEqual(err.code, code, 'expected code ' + code + ', got ' + (err.code || err.message));
    return err;
}

console.log('\nbranch provider delete + remote stack walk (T1116-VANT-TK2PR)\n');

(async () => {
    // ------------------------------------------------------------------ P1 ---
    await pin('P1 base GitProvider.deleteBranch refuses typed and validates the ref', async () => {
        const remote = require(path.join(ROOT, 'lib', 'remote'));
        const provider = new remote.GitProvider({ type: 'probe' });
        const refused = await rejectsCode(() => provider.deleteBranch('agents/agent1'), 'NOT_IMPLEMENTED');
        assert.strictEqual(refused.retryable, false);
        await rejectsCode(() => provider.deleteBranch('agents/../main'), 'VAF_PATH_BLOCKED');
    });

    // ------------------------------------------------------------------ P2 ---
    await pin('P2 GitHubProvider.deleteBranch sends DELETE /git/refs/heads/<branch>', async () => {
        const remote = require(path.join(ROOT, 'lib', 'remote'));
        const provider = new remote.GitHubProvider({ token: 't', repo: 'owner/repo' });
        const calls = [];
        provider._request = async (endpoint, options = {}) => { calls.push({ endpoint, options }); return null; };
        const answer = await provider.deleteBranch('agents/agent1');
        assert.strictEqual(answer, 'agents/agent1');
        assert.deepStrictEqual(calls, [{
            endpoint: '/repos/owner/repo/git/refs/heads/agents/agent1',
            options: { method: 'DELETE' }
        }]);
        await rejectsCode(() => provider.deleteBranch('agents/../main'), 'VAF_PATH_BLOCKED');
    });

    // ------------------------------------------------------------------ P3 ---
    await pin('P3 GiteaProvider.deleteBranch sends DELETE /branches/<branch>', async () => {
        const remote = require(path.join(ROOT, 'lib', 'remote'));
        const provider = new remote.GiteaProvider({ token: 't', repo: 'owner/repo', url: 'https://gitea.example' });
        const calls = [];
        provider._request = async (endpoint, options = {}) => { calls.push({ endpoint, options }); return null; };
        const answer = await provider.deleteBranch('agents/agent1');
        assert.strictEqual(answer, 'agents/agent1');
        assert.deepStrictEqual(calls, [{
            endpoint: '/repos/owner/repo/branches/agents/agent1',
            options: { method: 'DELETE' }
        }]);
        await rejectsCode(() => provider.deleteBranch('agents//agent1'), 'VAF_PATH_BLOCKED');
    });

    // ------------------------------------------------------------------ P4 ---
    await pin('P4 configured provider owns remote delete; local branch uses CLI', async () => {
        const dir = mkTmp('provider');
        try {
            const out = runChild(dir, [
                'const ROOT = ' + JSON.stringify(ROOT) + ';',
                'const remote = require(ROOT + "/lib/remote");',
                'const calls = { provider: [], git: [] };',
                'const fake = {',
                '  isConfigured: () => true,',
                '  getType: () => "fake",',
                '  deleteBranch: async (b) => { calls.provider.push(b); return b; }',
                '};',
                'remote.getProvider = () => fake;',
                'const cp = require("child_process");',
                'cp.execFileSync = (cmd, args) => { calls.git.push([cmd].concat(args)); return ""; };',
                'const branch = require(ROOT + "/lib/branch");',
                '(async () => {',
                '  await branch.deleteBranch("agent1", true);',
                '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(calls));',
                '})().catch((e) => { console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ error: e.code || String(e), calls })); process.exitCode = 1; });'
            ]);
            assert.deepStrictEqual(out.provider, ['agents/agent1'], 'provider.deleteBranch not called once');
            assert.deepStrictEqual(out.git, [['git', 'branch', '-d', 'agents/agent1']],
                'expected only local CLI delete, got ' + JSON.stringify(out.git));
            assert.ok(!out.git.some((args) => args.includes('push')), 'provider mode still ran git push');
        } finally { cleanup(dir); }
    });

    // ------------------------------------------------------------------ P5 ---
    await pin('P5 provider without delete support refuses typed and skips local delete', async () => {
        const dir = mkTmp('unsupported');
        try {
            const out = runChild(dir, [
                'const ROOT = ' + JSON.stringify(ROOT) + ';',
                'const remote = require(ROOT + "/lib/remote");',
                'const calls = { provider: [], git: [] };',
                'const fake = Object.create(remote.GitProvider.prototype);',
                'fake.type = "no-delete";',
                'fake.isConfigured = () => true;',
                'fake.getType = () => "no-delete";',
                'fake.deleteBranch = remote.GitProvider.prototype.deleteBranch;',
                'remote.getProvider = () => fake;',
                'const cp = require("child_process");',
                'cp.execFileSync = (cmd, args) => { calls.git.push([cmd].concat(args)); return ""; };',
                'const branch = require(ROOT + "/lib/branch");',
                '(async () => {',
                '  let code = null;',
                '  try { await branch.deleteBranch("agent1", true); } catch (e) { code = e.code; }',
                '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ code, calls }));',
                '})().catch((e) => { console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ code: "THREW:" + e.message, calls })); });'
            ]);
            assert.strictEqual(out.code, 'NOT_IMPLEMENTED');
            assert.deepStrictEqual(out.calls.git, [], 'local branch delete ran after unsupported remote refusal');
        } finally { cleanup(dir); }
    });

    // ------------------------------------------------------------------ P6 ---
    await pin('P6 CLI fallback still runs push --delete then local branch delete', async () => {
        const dir = mkTmp('cli');
        try {
            const out = runChild(dir, [
                'const ROOT = ' + JSON.stringify(ROOT) + ';',
                'const remote = require(ROOT + "/lib/remote");',
                'const calls = { provider: [], git: [] };',
                'const fake = { isConfigured: () => false, getType: () => "cli-fake" };',
                'remote.getProvider = () => fake;',
                'const cp = require("child_process");',
                'cp.execFileSync = (cmd, args) => { calls.git.push([cmd].concat(args)); return ""; };',
                'const branch = require(ROOT + "/lib/branch");',
                '(async () => {',
                '  await branch.deleteBranch("agent1", true);',
                '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(calls));',
                '})().catch((e) => { console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ error: e.code || String(e), calls })); process.exitCode = 1; });'
            ]);
            assert.deepStrictEqual(out.provider, []);
            assert.deepStrictEqual(out.git, [
                ['git', 'push', 'origin', '--delete', 'agents/agent1'],
                ['git', 'branch', '-d', 'agents/agent1']
            ]);
        } finally { cleanup(dir); }
    });

    // ------------------------------------------------------------------ P7 ---
    await pin('P7 local-only delete under a configured provider skips the remote API', async () => {
        const dir = mkTmp('local');
        try {
            const out = runChild(dir, [
                'const ROOT = ' + JSON.stringify(ROOT) + ';',
                'const remote = require(ROOT + "/lib/remote");',
                'const calls = { provider: [], git: [] };',
                'const fake = {',
                '  isConfigured: () => true,',
                '  getType: () => "fake",',
                '  deleteBranch: async (b) => { calls.provider.push(b); return b; }',
                '};',
                'remote.getProvider = () => fake;',
                'const cp = require("child_process");',
                'cp.execFileSync = (cmd, args) => { calls.git.push([cmd].concat(args)); return ""; };',
                'const branch = require(ROOT + "/lib/branch");',
                '(async () => {',
                '  await branch.deleteBranch("agent1", false);',
                '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(calls));',
                '})().catch((e) => { console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ error: e.code || String(e), calls })); process.exitCode = 1; });'
            ]);
            assert.deepStrictEqual(out.provider, [], 'provider was called for a local-only delete');
            assert.deepStrictEqual(out.git, [['git', 'branch', '-d', 'agents/agent1']]);
        } finally { cleanup(dir); }
    });

    // ------------------------------------------------------------------ P8 ---
    await pin('P8 invalid agent id refuses before provider or CLI work', async () => {
        const branch = require(path.join(ROOT, 'lib', 'branch'));
        let err = null;
        try { await branch.deleteBranch('../escape', true); } catch (e) { err = e; }
        assert.ok(err, 'invalid agent id was accepted');
        assert.ok(/^VAF_/.test(String(err.code || '')), 'expected VAF refusal, got ' + (err.code || err.message));
    });

    // ------------------------------------------------------------------ P9 ---
    await pin('P9 remote.getStackRemoteConfigs reads each stack member via withActiveBrain', async () => {
        const dir = mkTmp('remote-stack');
        try {
            fs.mkdirSync(path.join(dir, 'models', 'private', 'alpha'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'models', 'private', 'beta'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'models', 'state.json'),
                JSON.stringify({ stack: ['alpha', 'beta'], currentBrain: 'alpha', currentBrainType: 'private' }));
            const out = runChild(dir, [
                'const ROOT = ' + JSON.stringify(ROOT) + ';',
                'const brain = require(ROOT + "/lib/brain");',
                'const remote = require(ROOT + "/lib/remote");',
                'brain.withActiveBrain("alpha", () => remote.setBrainRemoteConfig({ provider: "alpha" }));',
                'brain.withActiveBrain("beta", () => remote.setBrainRemoteConfig({ provider: "beta" }));',
                'const result = remote.getStackRemoteConfigs();',
                'console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({',
                '  brains: result.brains, source: result.source, byBrain: result.byBrain',
                '}));'
            ]);
            assert.strictEqual(out.source, 'stack');
            assert.deepStrictEqual(out.brains, ['alpha', 'beta']);
            assert.deepStrictEqual(out.byBrain, {
                alpha: { provider: 'alpha' },
                beta: { provider: 'beta' }
            }, 'stack walk repeated one brain config: ' + JSON.stringify(out.byBrain));
        } finally { cleanup(dir); }
    });

    console.log('\nresults: ' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    console.log('  FAIL suite crashed: ' + ((e && e.stack) || e));
    process.exit(1);
});
