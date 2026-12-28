#!/usr/bin/env node
/**
 * Wave-v6 T1166-VANT-ZZ8VG / wave-v13 T1205-VANT-Z1KKV pins for the sandbox
 * standalone posture. Default is now strict; explicit 0/false is the legacy
 * allow-with-advisory opt-out.
 *
 *   S1  genuinely absent sandbox: unset default denies typed, no advisory
 *   S2  explicit VANT_GATE_STRICT=0 allows absent with ONE-TIME advisory;
 *       VANT_GATE_QUIET=1 suppresses it
 *   S3  untouched stub: VANT_GATE_STRICT=1/true denies with a typed verdict,
 *       getSandbox() returns a refusing stand-in, requireCapability throws
 *   S4  default unset denies untouched stub; explicit 0/false allows with the
 *       advisory and a real getSandbox(); malformed values deny typed (fail
 *       closed), even with an explicitly configured allow sandbox
 *   S5  configured sandbox under strict mode still enforces its own verdicts
 *   S6  absent sandbox: unset denies typed; explicit 0 restores the documented
 *       allow; 1/true denies
 *   S7  VANT_GATE_QUIET=1 suppresses the legacy untouched-stub advisory
 *
 * Every case runs in a child process with a fresh module registry.
 *
 * Run: node tests/known-gap-gate-strict.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');

const GATE = JSON.stringify(path.join(ROOT, 'lib', 'gate.js'));
const SANDBOX = JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'));

const scratch = path.resolve(__dirname, '..');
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

async function runScript(script, extraEnv = {}) {
    const out = await runNode(script, { cwd: scratch, env: cleanEnv(extraEnv), timeoutMs: 30000 });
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
    console.log('known-gap gate strict posture (T1166-VANT-ZZ8VG / T1205-VANT-Z1KKV)');

    await test('S1: absent sandbox denies typed by default and emits no advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            delete process.env.VANT_GATE_STRICT;
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const first = gate.checkCapability('canWrite', { scope: 'kg' });
            const second = gate.checkCapability('canNetwork', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({
                first, second, warnings,
                loadError: gate._sandboxLoadError(),
                sb: gate.getSandbox()
            }));
        `);
        assert.strictEqual(r.first.allowed, false);
        assert.strictEqual(r.first.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.second.allowed, false);
        assert.strictEqual(r.loadError, null, 'absence must not be recorded as a load failure');
        assert.strictEqual(r.sb && r.sb._sandboxUnavailable && r.sb._sandboxUnavailable.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.deepStrictEqual(r.warnings, [], 'default denial must not warn');
    });

    await test('S2: explicit 0 allows absent sandbox with one-time advisory (quiet suppresses)', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const first = gate.checkCapability('canWrite', { scope: 'kg' });
            const second = gate.checkCapability('canNetwork', { scope: 'kg' });
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                first, second, warnings, sandboxNull: sb === null,
                loadError: gate._sandboxLoadError()
            }));
        `, { VANT_GATE_STRICT: '0' });
        assert.strictEqual(r.first.allowed, true);
        assert.strictEqual(r.second.allowed, true);
        assert.strictEqual(r.sandboxNull, true, 'legacy absent getSandbox() stays null');
        assert.strictEqual(r.loadError, null);
        assert.strictEqual(r.warnings.length, 1, 'advisory must be one-time: ' + JSON.stringify(r.warnings));
        assert.match(r.warnings[0], /Sandbox not configured; allowing by default/);

        const quiet = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({ verdict, warnings }));
        `, { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' });
        assert.strictEqual(quiet.verdict.allowed, true);
        assert.deepStrictEqual(quiet.warnings, []);
    });

    await test('S3: strict=1/true denies untouched stub typed and returns a refusing getSandbox()', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            delete process.env.VANT_GATE_STRICT;
            const gate = require(${GATE});
            require(${SANDBOX}).defaultSandbox;
            warnings.length = 0; // setup may warn before strict mode is turned on
            const out = {};
            for (const value of ['1', 'true', ' TRUE ']) {
                process.env.VANT_GATE_STRICT = value;
                const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
                let requireCode = 'ALLOWED';
                try { gate.requireCapability('canWrite', { scope: 'kg', operation: 'kg:write' }); }
                catch (e) { requireCode = e.code || 'THREW'; }
                const sb = gate.getSandbox();
                out[value] = {
                    verdict, requireCode,
                    sbCode: sb && sb._sandboxUnavailable && sb._sandboxUnavailable.code,
                    sbCan: !!(sb && sb.can('canWrite'))
                };
            }
            console.log('RESULT ' + JSON.stringify({ out, warnings }));
        `);
        for (const value of ['1', 'true', ' TRUE ']) {
            const k = r.out[value];
            assert.strictEqual(k.verdict.allowed, false, value + ' must deny untouched stub');
            assert.strictEqual(k.verdict.refused, true);
            assert.strictEqual(k.verdict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
            assert.strictEqual(k.verdict.cause, 'VANT_GATE_STRICT');
            assert.match(k.verdict.error, /default deny requires an explicitly configured sandbox/);
            assert.strictEqual(k.requireCode, 'CAPABILITY_NOT_ALLOWED');
            assert.strictEqual(k.sbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
            assert.strictEqual(k.sbCan, false);
        }
        assert.deepStrictEqual(r.warnings, [], 'strict denial must not emit the allow advisory');
    });

    await test('S4: unset denies; explicit 0/false allow; malformed values fail closed typed', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            const gate = require(${GATE});
            const out = {};
            for (const value of [undefined, '0', 'false', ' FALSE ']) {
                if (value === undefined) delete process.env.VANT_GATE_STRICT;
                else process.env.VANT_GATE_STRICT = value;
                const verdict = gate.checkCapability('canRead', { scope: 'kg' });
                const sb = gate.getSandbox();
                out[String(value)] = {
                    verdict,
                    sbReal: !!(sb && typeof sb.can === 'function' && !sb._sandboxUnavailable)
                };
            }
            const malformed = {};
            for (const value of ['yes', '2', '', 'on']) {
                process.env.VANT_GATE_STRICT = value;
                const allowedVerdict = gate.checkCapability('canRead', { scope: 'kg' });
                const strictSb = gate.getSandbox();
                const configured = new (require(${SANDBOX}).Sandbox)();
                configured.setCapabilities({ canRead: true, canWrite: false });
                const explicitAllow = gate.checkCapability('canRead', { scope: 'kg', sandbox: configured });
                malformed[JSON.stringify(value)] = {
                    code: allowedVerdict.code,
                    cause: allowedVerdict.cause,
                    allowed: allowedVerdict.allowed,
                    explicitAllow: explicitAllow.allowed,
                    explicitCode: explicitAllow.code,
                    sbCode: strictSb && strictSb._sandboxUnavailable && strictSb._sandboxUnavailable.code
                };
            }
            console.log('RESULT ' + JSON.stringify({ out, malformed, warnings }));
        `);
        assert.strictEqual(r.out.undefined.verdict.allowed, false, 'unset must deny untouched stub');
        assert.strictEqual(r.out.undefined.verdict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        for (const key of ['0', 'false', ' FALSE ']) {
            assert.strictEqual(r.out[key].verdict.allowed, true, key + ' must allow under legacy opt-out');
            assert.strictEqual(r.out[key].sbReal, true, key + ' must expose the real sandbox');
        }
        assert.strictEqual(r.warnings.length, 1, 'legacy opt-out warns once: ' + JSON.stringify(r.warnings));
        for (const key of ['"yes"', '"2"', '""', '"on"']) {
            const m = r.malformed[key];
            assert.strictEqual(m.allowed, false, key + ' must fail closed');
            assert.strictEqual(m.code, 'GATE_STRICT_INVALID', key + ' code');
            assert.strictEqual(m.cause, 'VANT_GATE_STRICT');
            assert.strictEqual(m.explicitAllow, false, key + ' must deny even an explicit allow sandbox');
            assert.strictEqual(m.explicitCode, 'GATE_STRICT_INVALID');
            assert.strictEqual(m.sbCode, 'GATE_STRICT_INVALID');
        }
    });

    await test('S5: configured sandbox keeps its own verdicts under strict mode', async () => {
        const r = await runScript(`
            delete process.env.VANT_GATE_STRICT;
            const gate = require(${GATE});
            const sb = require(${SANDBOX}).defaultSandbox;
            sb.setCapabilities({ canRead: true, canWrite: false, canNetwork: false });
            process.env.VANT_GATE_STRICT = '1';
            const read = gate.checkCapability('canRead', { scope: 'kg' });
            const write = gate.checkCapability('canWrite', { scope: 'kg' });
            const net = gate.checkCapability('canNetwork', { scope: 'kg' });
            const got = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                read, write, net,
                real: !!(got && got._explicitlyConfigured === true && !got._sandboxUnavailable)
            }));
        `);
        assert.strictEqual(r.read.allowed, true);
        assert.strictEqual(r.write.allowed, false);
        assert.strictEqual(r.net.allowed, false);
        assert.strictEqual(r.write.code, undefined, 'configured denial is the sandbox verdict, not a strict refusal');
        assert.strictEqual(r.real, true);
    });

    await test('S6: absent sandbox denies by default and under strict; explicit 0 restores allow', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            delete process.env.VANT_GATE_STRICT;
            const normal = gate.checkCapability('canWrite', { scope: 'kg' });
            process.env.VANT_GATE_STRICT = '1';
            const strict = gate.checkCapability('canWrite', { scope: 'kg' });
            const strictSb = gate.getSandbox();
            process.env.VANT_GATE_STRICT = '0';
            const legacy = gate.checkCapability('canWrite', { scope: 'kg' });
            const legacySb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                normal, strict, legacy, warnings,
                strictSbCode: strictSb && strictSb._sandboxUnavailable && strictSb._sandboxUnavailable.code,
                legacyNull: legacySb === null
            }));
        `);
        assert.strictEqual(r.normal.allowed, false);
        assert.strictEqual(r.normal.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.strict.allowed, false);
        assert.strictEqual(r.strict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.strict.cause, 'VANT_GATE_STRICT');
        assert.strictEqual(r.strictSbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.legacy.allowed, true);
        assert.strictEqual(r.legacyNull, true);
        assert.strictEqual(r.warnings.length, 1, 'legacy posture warns once');
    });

    await test('S7: VANT_GATE_QUIET=1 suppresses the legacy untouched-stub advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({ verdict, warnings }));
        `, { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' });
        assert.strictEqual(r.verdict.allowed, true);
        assert.deepStrictEqual(r.warnings, []);
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
