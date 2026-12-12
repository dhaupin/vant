#!/usr/bin/env node
/**
 * Key separation is ENFORCED at boot (vant#597, the named gap).
 *
 * THE MEASUREMENT, on the pre-fix tree (HEAD `164bbeff`): `lib/keys` carried
 * `assertSeparated()` and a test, and NO boot path called it. With
 * `VANT_TOKEN_SECRET === VANT_STORAGE_KEY` the runtime started healthy:
 *
 *   node -e "require('./lib/vant').init()"  ->  STARTED running (exit 0)
 *
 * One leaked string was then a token forgery AND a storage-key compromise, and
 * the tree called the install healthy.
 *
 * WHAT THIS SUITE PINS. The refusal lives in `lib/config.js`
 * `assertKeySeparation()`, called by BOTH boot doors before any state moves:
 * `lib/vant.js` init and `lib/boot.js` init. The typed code is the one
 * `lib/keys` already throws (`ENCRYPT_KEY_INVALID`; this tree has no
 * `E_KEYS_NOT_SEPARATED` code), and the message names the purposes, never the
 * material. `vant health` answers the same verdict as a `keys` row.
 *
 * DISCRIMINATION, stated honestly. Measured against a worktree of the pre-fix
 * tree (`164bbeff`): B1, B2, B6 and B7 fail, and B3/B4/B5 pass. B1/B2 are
 * behavioural (the runtime and the layer boot started on the shared key).
 * B6/B7 are SHAPE GUARDS: the health report had no `keys` row, so neither the
 * failure nor its ok twin was expressible - B7 is a control for the FIXED tree
 * only, not a two-way control. B3/B4/B5 are the real controls and hold on both
 * trees: one key, no key, and two distinct keys must still start.
 *
 * Run: node tests/key-separation-boot.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const S = 'shared-secret-material-used-for-two-jobs-0123456789';

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** A throwaway cwd: boot resolves `models/` under it, never the repo's tree. */
function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-p597-'));
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    return dir;
}

/** The child environment: the parent's, minus any purpose key it may carry. */
function envWith(overrides) {
    const env = Object.assign({}, process.env);
    delete env.VANT_TOKEN_SECRET;
    delete env.VANT_STORAGE_KEY;
    return Object.assign(env, overrides);
}

const RUNTIME_CHILD = [
    'const vant = require(' + JSON.stringify(path.join(ROOT, 'lib', 'vant')) + ');',
    'vant.init({ debug: false })',
    '  .then((s) => console.log("BOOTED " + s.status))',
    '  .catch((e) => console.log("REFUSED " + e.code + " " + e.message));'
].join('\n');

const LAYER_CHILD = [
    'const boot = require(' + JSON.stringify(path.join(ROOT, 'lib', 'boot')) + ');',
    'boot.init({ taskId: "p597", scopes: ["read"], debug: false })',
    '  .then((r) => console.log("BOOTED success=" + r.success))',
    '  .catch((e) => console.log("REFUSED " + e.code + " " + e.message));'
].join('\n');

const HEALTH_CHILD = [
    'const report = require(' + JSON.stringify(path.join(ROOT, 'lib', 'health-report')) + ').collect();',
    'const row = report.checks.find((c) => c.id === "keys");',
    'console.log("ROW " + JSON.stringify(row || null));'
].join('\n');

console.log('\n=== key separation at boot (#597) ===\n');

(async () => {
    await pin('B1 the runtime door REFUSES a token secret reused as the storage key', async () => {
        const out = await runNode(RUNTIME_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: S })
        });
        assert.match(out, /^REFUSED ENCRYPT_KEY_INVALID /m, 'the runtime did not refuse the shared key: ' + out.trim());
        assert.match(out, /token/, 'the refusal did not name the token purpose');
        assert.match(out, /storage/, 'the refusal did not name the storage purpose');
        assert.strictEqual(out.indexOf(S), -1, 'the refusal printed the secret material');
    });

    await pin('B2 the layer boot door REFUSES the same shared key (API/MCP entry)', async () => {
        const out = await runNode(LAYER_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: S })
        });
        assert.match(out, /^REFUSED ENCRYPT_KEY_INVALID /m, 'boot.init did not refuse the shared key: ' + out.trim());
        assert.strictEqual(out.indexOf('BOOTED'), -1, 'boot.init reported a boot it should have refused');
    });

    await pin('B3 control: two DISTINCT purpose keys still start', async () => {
        const out = await runNode(RUNTIME_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: 'other-' + 'd'.repeat(20) })
        });
        assert.match(out, /^BOOTED running/m, 'distinct keys were refused: ' + out.trim());
    });

    await pin('B4 control: ONE purpose key (token only) still starts', async () => {
        const out = await runNode(RUNTIME_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S })
        });
        assert.match(out, /^BOOTED running/m, 'a single purpose key was refused: ' + out.trim());
    });

    await pin('B5 control: a stock install (neither key) still starts', async () => {
        const out = await runNode(RUNTIME_CHILD, { cwd: sandbox(), env: envWith({}) });
        assert.match(out, /^BOOTED running/m, 'a stock install was refused: ' + out.trim());
    });

    await pin('B6 health reports the collision as a FAIL and carries no material', async () => {
        const out = await runNode(HEALTH_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: S })
        });
        const m = out.match(/^ROW (.+)$/m);
        assert.ok(m, 'the health child printed no keys row: ' + out.trim());
        const row = JSON.parse(m[1]);
        assert.ok(row, 'the health report has no `keys` row');
        assert.strictEqual(row.status, 'fail', 'a shared key read healthy: ' + JSON.stringify(row));
        assert.match(row.detail, /token = storage/, 'the row did not name the colliding purposes: ' + row.detail);
        assert.strictEqual(m[1].indexOf(S), -1, 'the health row carries the secret material');
    });

    await pin('B7 control: distinct env keys read ok with both purposes accounted', async () => {
        const out = await runNode(HEALTH_CHILD, {
            cwd: sandbox(),
            env: envWith({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: 'other-' + 'd'.repeat(20) })
        });
        const m = out.match(/^ROW (.+)$/m);
        assert.ok(m, 'the health child printed no keys row: ' + out.trim());
        const row = JSON.parse(m[1]);
        assert.ok(row, 'the health report has no `keys` row');
        assert.strictEqual(row.status, 'ok', 'distinct keys read ' + row.status + ': ' + row.detail);
        assert.strictEqual(row.data.checked, 2, 'the row did not account for both purpose keys');
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
})();
