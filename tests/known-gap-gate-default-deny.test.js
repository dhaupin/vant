#!/usr/bin/env node
/**
 * T1205-VANT-Z1KKV — known-gap closure: an unconfigured sandbox is denied by
 * default.
 *
 * VANT_GATE_STRICT unset now means strict/default deny for the untouched
 * default stub and for an absent sandbox. Explicit 0/false is the legacy
 * allow-with-one-time-advisory opt-out; 1/true is strict; any other value
 * fails closed with GATE_STRICT_INVALID. Boot still configures an explicit
 * posture and works with the default unset.
 *
 *   D1 unset denies an untouched stub (checkCapability, requireCapability,
 *      getSandbox refuses; no advisory)
 *   D2 unset denies an absent sandbox (checkCapability, getSandbox refuses;
 *      absence is not recorded as a load failure)
 *   D3 explicit 0/false allows untouched and absent sandboxes with ONE
 *      one-time advisory and exposes the real/null sandbox accessor
 *   D4 explicit 1/true denies like unset
 *   D5 malformed values fail closed even with an explicitly allowing sandbox
 *   D6 a mid-load partial sandbox stays transient (allow quietly, null)
 *   D7 boot configures an explicit posture and enforces named limits under
 *      the default unset policy
 *   D8 library modules with config-backed defaults load under default deny
 *      (escrow/network/prune defer config reads and use their defaults)
 *
 * Every case runs in a child process with a fresh module registry.
 *
 * Run: node tests/known-gap-gate-default-deny.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');

const GATE = JSON.stringify(path.join(ROOT, 'lib', 'gate.js'));
const SANDBOX = JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'));
const BOOT = JSON.stringify(path.join(ROOT, 'lib', 'boot.js'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function cleanEnv(extra = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '0', ...extra };
    if (!Object.prototype.hasOwnProperty.call(extra, 'VANT_GATE_STRICT')) delete env.VANT_GATE_STRICT;
    return env;
}

async function runScript(script, extraEnv = {}, cwd = ROOT) {
    const out = await runNode(script, { cwd, env: cleanEnv(extraEnv), timeoutMs: 60000 });
    const m = /RESULT (\{.*\})/.exec(out);
    assert.ok(m, 'child printed no RESULT line: ' + out.slice(0, 400));
    return JSON.parse(m[1]);
}

const ABSENT_LOADER = `
    const Module = require('module');
    const orig = Module.prototype.require;
    Module.prototype.require = function (id) {
        if (id === './sandbox' && this && this.filename === ${GATE}) {
            const e = new Error("Cannot find module './sandbox'");
            e.code = 'MODULE_NOT_FOUND';
            throw e;
        }
        return orig.apply(this, arguments);
    };
`;

(async () => {
    console.log('known-gap gate default deny (T1205-VANT-Z1KKV)');

    await test('D1: unset denies an untouched stub with typed refusals and no advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            delete process.env.VANT_GATE_STRICT;
            const gate = require(${GATE});
            require(${SANDBOX}).defaultSandbox;
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            let requireCode = 'ALLOWED';
            try { gate.requireCapability('canWrite', { scope: 'kg', operation: 'kg:write' }); }
            catch (e) { requireCode = e.code || 'THREW'; }
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                verdict, requireCode, warnings,
                sbCode: sb && sb._sandboxUnavailable && sb._sandboxUnavailable.code,
                sbCan: !!(sb && sb.can('canWrite'))
            }));
        `);
        assert.strictEqual(r.verdict.allowed, false);
        assert.strictEqual(r.verdict.refused, true);
        assert.strictEqual(r.verdict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.verdict.cause, 'VANT_GATE_STRICT');
        assert.match(r.verdict.error, /default deny requires an explicitly configured sandbox/);
        assert.match(r.verdict.error, /VANT_GATE_STRICT=0/);
        assert.strictEqual(r.requireCode, 'CAPABILITY_NOT_ALLOWED');
        assert.strictEqual(r.sbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.sbCan, false);
        assert.deepStrictEqual(r.warnings, [], 'default denial must not emit the allow advisory');
    });

    await test('D2: unset denies an absent sandbox (not recorded as a load failure)', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            delete process.env.VANT_GATE_STRICT;
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canNetwork', { scope: 'kg' });
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                verdict, warnings,
                loadError: gate._sandboxLoadError(),
                sbCode: sb && sb._sandboxUnavailable && sb._sandboxUnavailable.code
            }));
        `);
        assert.strictEqual(r.verdict.allowed, false);
        assert.strictEqual(r.verdict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.verdict.cause, 'VANT_GATE_STRICT');
        assert.strictEqual(r.loadError, null);
        assert.strictEqual(r.sbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.deepStrictEqual(r.warnings, []);
    });

    await test('D3: explicit 0/false allows untouched and absent sandboxes with one advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            const gate = require(${GATE});
            const out = {};
            for (const value of ['0', 'false', ' FALSE ']) {
                process.env.VANT_GATE_STRICT = value;
                const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
                const second = gate.checkCapability('canRead', { scope: 'kg' });
                const sb = gate.getSandbox();
                out[value] = {
                    allowed: verdict.allowed,
                    second: second.allowed,
                    sbReal: !!(sb && typeof sb.can === 'function' && !sb._sandboxUnavailable)
                };
            }
            console.log('RESULT ' + JSON.stringify({ out, warnings }));
        `);
        for (const key of ['0', 'false', ' FALSE ']) {
            assert.strictEqual(r.out[key].allowed, true, key + ' must allow untouched stub');
            assert.strictEqual(r.out[key].second, true, key + ' must allow reads');
            assert.strictEqual(r.out[key].sbReal, true, key + ' must expose the real sandbox');
        }
        assert.strictEqual(r.warnings.length, 1, 'advisory must be one-time: ' + JSON.stringify(r.warnings));
        assert.match(r.warnings[0], /Sandbox not configured; allowing by default/);

        const absent = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            process.env.VANT_GATE_STRICT = '0';
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const allowed = gate.checkCapability('canWrite', { scope: 'kg' }).allowed;
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({ allowed, warnings, sandboxNull: sb === null }));
        `);
        assert.strictEqual(absent.allowed, true);
        assert.strictEqual(absent.sandboxNull, true);
        assert.strictEqual(absent.warnings.length, 1);
        assert.match(absent.warnings[0], /Sandbox not configured; allowing by default/);
    });

    await test('D4: explicit 1/true denies untouched and absent sandboxes like unset', async () => {
        const r = await runScript(`
            const gate = require(${GATE});
            const out = {};
            for (const value of ['1', 'true', ' TRUE ']) {
                process.env.VANT_GATE_STRICT = value;
                const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
                out[value] = { allowed: verdict.allowed, code: verdict.code };
            }
            console.log('RESULT ' + JSON.stringify(out));
        `);
        for (const key of ['1', 'true', ' TRUE ']) {
            assert.strictEqual(r[key].allowed, false, key + ' must deny');
            assert.strictEqual(r[key].code, 'GATE_SANDBOX_NOT_CONFIGURED');
        }
        const absent = await runScript(`
            process.env.VANT_GATE_STRICT = '1';
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({ allowed: verdict.allowed, code: verdict.code }));
        `);
        assert.strictEqual(absent.allowed, false);
        assert.strictEqual(absent.code, 'GATE_SANDBOX_NOT_CONFIGURED');
    });

    await test('D5: malformed values fail closed even with an explicitly allowing sandbox', async () => {
        const r = await runScript(`
            const gate = require(${GATE});
            const configured = new (require(${SANDBOX}).Sandbox)();
            configured.setCapabilities({ canRead: true, canWrite: true });
            const out = {};
            for (const value of ['yes', '2', '', 'on']) {
                process.env.VANT_GATE_STRICT = value;
                const verdict = gate.checkCapability('canRead', { scope: 'kg', sandbox: configured });
                const sb = gate.getSandbox();
                out[JSON.stringify(value)] = {
                    allowed: verdict.allowed,
                    code: verdict.code,
                    cause: verdict.cause,
                    sbCode: sb && sb._sandboxUnavailable && sb._sandboxUnavailable.code
                };
            }
            console.log('RESULT ' + JSON.stringify(out));
        `);
        for (const key of ['"yes"', '"2"', '""', '"on"']) {
            const m = r[key];
            assert.strictEqual(m.allowed, false, key + ' must fail closed');
            assert.strictEqual(m.code, 'GATE_STRICT_INVALID', key + ' code');
            assert.strictEqual(m.cause, 'VANT_GATE_STRICT');
            assert.strictEqual(m.sbCode, 'GATE_STRICT_INVALID');
        }
    });

    await test('D6: a mid-load partial sandbox stays transient (allow, null)', async () => {
        const r = await runScript(`
            delete process.env.VANT_GATE_STRICT;
            const path = require('path');
            const Module = require('module');
            const SANDBOX = ${SANDBOX};
            const seed = (exports, loaded) => {
                const key = require.resolve(SANDBOX);
                require.cache[key] = {
                    id: key, filename: key, loaded, exports,
                    children: [], paths: Module._nodeModulePaths(path.dirname(key))
                };
            };
            seed({ canRead: () => false, canWrite: () => false }, false);
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({ allowed: verdict.allowed, code: verdict.code || null, nullish: sb === null }));
        `);
        assert.strictEqual(r.allowed, true, 'the require-circle transient was denied: ' + r.code);
        assert.strictEqual(r.nullish, true);
    });

    await test('D7: boot configures an explicit posture and enforces limits under default unset', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kggd-'));
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'kgd'), { recursive: true });
        try {
            const r = await runScript(`
                (async () => {
                    delete process.env.VANT_GATE_STRICT;
                    const boot = require(${BOOT});
                    await boot.init({ taskId: 'kgd', scopes: ['read'], debug: false });
                    const gate = require(${GATE});
                    const sb = require(${SANDBOX}).defaultSandbox;
                    console.log('RESULT ' + JSON.stringify({
                        read: gate.checkCapability('canRead', { scope: 'kg' }).allowed,
                        write: gate.checkCapability('canWrite', { scope: 'kg' }).allowed,
                        network: gate.checkCapability('canNetwork', { scope: 'kg' }).allowed,
                        configured: sb._explicitlyConfigured === true,
                        got: gate.getSandbox() === sb
                    }));
                })().catch((e) => { console.error(e.stack || e); process.exit(1); });
            `, { VANT_BRAIN: 'kgd', VANT_GATE_QUIET: '1' }, cwd);
            assert.strictEqual(r.configured, true, 'boot must mark the sandbox explicitly configured');
            assert.strictEqual(r.read, true, 'read-only boot must permit reads');
            assert.strictEqual(r.write, false, 'read-only boot must deny writes');
            assert.strictEqual(r.network, false, 'read-only boot must deny network');
            assert.strictEqual(r.got, true, 'getSandbox must return the boot sandbox');
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    await test('D8 config-backed library modules load under default deny without eager config failures', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kggd-lib-'));
        try {
            const r = await runScript(`
                delete process.env.VANT_GATE_STRICT;
                const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow.js'))});
                const network = require(${JSON.stringify(path.join(ROOT, 'lib', 'network.js'))});
                const prune = require(${JSON.stringify(path.join(ROOT, 'lib', 'prune.js'))});
                console.log('RESULT ' + JSON.stringify({
                    escrow: typeof escrow.Escrow,
                    pool: network.CONFIG.POOL_SIZE,
                    maxBody: network.CONFIG.MAX_BODY_CHARS,
                    stale: prune.DEFAULT_STALE_DAYS
                }));
            `, {}, cwd);
            assert.strictEqual(r.escrow, 'function');
            assert.strictEqual(r.pool, 5);
            assert.strictEqual(r.maxBody, 32 * 1024 * 1024);
            assert.strictEqual(r.stale, 90);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
