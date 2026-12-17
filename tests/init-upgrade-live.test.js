#!/usr/bin/env node
/**
 * Live existing-install upgrade pin (Round 177 follow-up).
 *
 * Creates a throwaway install directory with a legacy brain config whose
 * orgchart.operatorCapabilities lacks canDelete, runs the REAL
 * `bin/vant.js init --yes` rerun there, then boots the actual libs in a child
 * process (cwd = the temp install) and drives the shared tmp MCP tools
 * (put/list/delete/clear). The child boot scopes grant only read+write, so
 * canDelete can only come from the persisted/upgraded operator grant.
 *
 * Boundary: init is a real CLI process; tmp work is an isolated child using
 * the real libs and MCP registry, not a TCP door or the repo's active brain.
 * Cleanup always removes the temp install.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function childEnv(extra = {}) {
    const env = { ...process.env, ...extra };
    for (const k of ['VANT_TMP_ROOT', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH', 'VANT_CONFIG', 'VANT_BRAIN_STRICT', 'VANT_BRAIN_SOURCE']) {
        delete env[k];
    }
    env.VANT_GATE_QUIET = '1';
    return env;
}

function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-init-upgrade-live-'));
    try {
        const brain = 'vant';
        const brainDir = path.join(tmp, 'models', 'private', brain);
        fs.mkdirSync(brainDir, { recursive: true });
        const configPath = path.join(brainDir, 'config.json');
        const legacy = {
            orgchart: {
                operatorScopes: ['read', 'write', 'spawn', 'execute'],
                operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true }
            },
            keepMe: { untouched: true }
        };
        fs.writeFileSync(configPath, JSON.stringify(legacy, null, 2), { mode: 0o600 });

        const env = childEnv({
            VANT_BRAIN: brain,
            VANT_TOKEN_SECRET: 'live-upgrade-test-secret-32-bytes!!'
        });

        const init = spawnSync('node', [path.join(ROOT, 'bin', 'vant.js'), 'init', '--yes'], {
            cwd: tmp,
            encoding: 'utf8',
            timeout: 90000,
            env
        });
        assert.strictEqual(init.status, 0, 'init --yes exit ' + init.status + ': ' + (init.stderr || init.stdout).slice(-300));
        assert.ok(/operator capabilities upgraded \(added canDelete/.test(init.stdout || ''),
            'init did not report the canDelete upgrade: ' + (init.stdout || '').slice(-400));

        const upgraded = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const org = upgraded.orgchart || {};
        const caps = org.operatorCapabilities || {};
        assert.deepStrictEqual(org.operatorScopes, legacy.orgchart.operatorScopes,
            'init rerun changed operatorScopes: ' + JSON.stringify(org.operatorScopes));
        assert.strictEqual(caps.canRead, true, 'canRead changed');
        assert.strictEqual(caps.canWrite, true, 'canWrite changed');
        assert.strictEqual(caps.canSpawn, true, 'canSpawn changed');
        assert.strictEqual(caps.canDelete, true, 'legacy grant was not upgraded with canDelete');
        assert.strictEqual(caps.canTrade, true, 'legacy grant was not upgraded with canTrade');
        assert.deepStrictEqual(upgraded.keepMe, legacy.keepMe, 'unrelated config field was changed');
        assert.ok(fs.existsSync(path.join(tmp, 'config.ini')), 'init did not write config.ini');

        const script = `
            (async () => {
                const boot = require(${JSON.stringify(path.join(ROOT, 'lib', 'boot.js'))});
                const sandbox = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'))});
                const mcp = require(${JSON.stringify(path.join(ROOT, 'lib', 'mcp.js'))});
                await boot.init({ taskId: 'live-upgrade', scopes: ['read', 'write'], debug: false });
                const put = await mcp.execute('vant_tmp_put', { space: 'shared', name: 'legacy-live.txt', content: 'handoff' });
                const listed = await mcp.execute('vant_tmp_list', { space: 'shared' });
                const del = await mcp.execute('vant_tmp_delete', { space: 'shared', name: 'legacy-live.txt' });
                await mcp.execute('vant_tmp_put', { space: 'shared', name: 'clear-a.txt', content: 'a' });
                await mcp.execute('vant_tmp_put', { space: 'shared', name: 'clear-b.txt', content: 'b' });
                const cleared = await mcp.execute('vant_tmp_clear', { space: 'shared' });
                const after = await mcp.execute('vant_tmp_list', { space: 'shared' });
                console.log('LIVE=' + JSON.stringify({
                    canDelete: sandbox.can('canDelete'),
                    canTrade: sandbox.can('canTrade'),
                    put, listed, del, cleared,
                    left: after && after.files ? after.files.length : -1
                }));
            })().catch((e) => {
                console.log('LIVE-ERR=' + (e && (e.code || e.name)) + ':' + (e && e.message));
                process.exitCode = 1;
            });
        `;
        const live = spawnSync('node', ['-e', script], {
            cwd: tmp,
            encoding: 'utf8',
            timeout: 60000,
            env
        });
        assert.strictEqual(live.status, 0, 'live child exit ' + live.status + ': ' + (live.stderr || live.stdout).slice(0, 500));
        const m = (live.stdout || '').match(/LIVE=(\{.*\})/);
        assert.ok(m, 'live child did not report LIVE line: ' + (live.stdout || '').slice(0, 500));
        const got = JSON.parse(m[1]);
        assert.strictEqual(got.canDelete, true, 'boot did not hydrate canDelete: ' + JSON.stringify(got));
        assert.strictEqual(got.canTrade, true, 'boot did not hydrate canTrade: ' + JSON.stringify(got));
        assert.strictEqual(got.put && got.put.saved, 'legacy-live.txt', 'tmp put failed: ' + JSON.stringify(got.put));
        assert.ok(got.listed && Array.isArray(got.listed.files) && got.listed.files.some((f) => f.name === 'legacy-live.txt'),
            'tmp list missed the shared file: ' + JSON.stringify(got.listed));
        assert.strictEqual(got.del && got.del.deleted, 'legacy-live.txt', 'tmp delete failed: ' + JSON.stringify(got.del));
        assert.strictEqual(got.cleared && got.cleared.removed, 2, 'tmp clear did not remove both files: ' + JSON.stringify(got.cleared));
        assert.strictEqual(got.left, 0, 'shared space not empty after clear: ' + JSON.stringify(got.left));

        console.log('  ✓ init --yes upgrades a legacy install and preserves config');
        console.log('  ✓ shared tmp put/list/delete/clear work after the upgrade');
        console.log('\n=== init upgrade live: 2 passed, 0 failed ===');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

try {
    main();
} catch (e) {
    console.error('  ✗ init upgrade live: ' + (e && e.message ? e.message : e));
    process.exit(1);
}
