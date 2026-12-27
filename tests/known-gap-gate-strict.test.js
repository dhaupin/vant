#!/usr/bin/env node
/**
 * Wave-v6 T1166-VANT-ZZ8VG pins for the sandbox standalone advisory and
 * VANT_GATE_STRICT opt-in.
 *
 *   S1  genuinely absent sandbox: allows with ONE-TIME advisory (quiet unset)
 *   S2  genuinely absent sandbox: VANT_GATE_QUIET=1 suppresses the advisory
 *   S3  untouched stub: VANT_GATE_STRICT=1/true denies with a typed verdict,
 *       getSandbox() returns a refusing stand-in, requireCapability throws
 *   S4  default (unset/0/false) still allows with the advisory and a real
 *       getSandbox(); malformed values deny typed (fail closed), even with an
 *       explicitly configured allow sandbox
 *   S5  configured sandbox under strict mode still enforces its own verdicts
 *   S6  absent sandbox under strict mode denies typed; toggling strict off
 *       restores the documented allow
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
    console.log('known-gap gate strict posture (T1166-VANT-ZZ8VG)');

    await test('S1: absent sandbox allows with one-time advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const first = gate.checkCapability('canWrite', { scope: 'kg' });
            const second = gate.checkCapability('canNetwork', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({
                first, second, warnings,
                loadError: gate._sandboxLoadError(),
                sandbox: gate.getSandbox()
            }));
        `);
        assert.strictEqual(r.first.allowed, true);
        assert.strictEqual(r.second.allowed, true);
        assert.strictEqual(r.loadError, null, 'absence must not be recorded as a load failure');
        assert.strictEqual(r.sandbox, null, 'default absent getSandbox() stays null');
        assert.strictEqual(r.warnings.length, 1, 'advisory must be one-time: ' + JSON.stringify(r.warnings));
        assert.match(r.warnings[0], /Sandbox not configured; allowing by default/);
    });

    await test('S2: VANT_GATE_QUIET=1 suppresses the absent-sandbox advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({ verdict, warnings }));
        `, { VANT_GATE_QUIET: '1' });
        assert.strictEqual(r.verdict.allowed, true);
        assert.deepStrictEqual(r.warnings, []);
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
            assert.match(k.verdict.error, /VANT_GATE_STRICT requires an explicitly configured sandbox/);
            assert.strictEqual(k.requireCode, 'CAPABILITY_NOT_ALLOWED');
            assert.strictEqual(k.sbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
            assert.strictEqual(k.sbCan, false);
        }
        assert.deepStrictEqual(r.warnings, [], 'strict denial must not emit the allow advisory');
    });

    await test('S4: default/0/false allow and malformed values fail closed typed', async () => {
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
        for (const key of ['undefined', '0', 'false', ' FALSE ']) {
            assert.strictEqual(r.out[key].verdict.allowed, true, key + ' must leave default allow');
            assert.strictEqual(r.out[key].sbReal, true, key + ' must expose the real sandbox');
        }
        assert.strictEqual(r.warnings.length, 1, 'disabled/default posture warns once: ' + JSON.stringify(r.warnings));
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

    await test('S6: absent sandbox denies typed under strict and allows when strict is off', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            ${ABSENT_LOADER}
            const gate = require(${GATE});
            delete process.env.VANT_GATE_STRICT;
            const normal = gate.checkCapability('canWrite', { scope: 'kg' });
            process.env.VANT_GATE_STRICT = '1';
            const strict = gate.checkCapability('canWrite', { scope: 'kg' });
            const sb = gate.getSandbox();
            console.log('RESULT ' + JSON.stringify({
                normal, strict, warnings,
                sbCode: sb && sb._sandboxUnavailable && sb._sandboxUnavailable.code,
                sbCan: !!(sb && sb.can('canWrite'))
            }));
        `);
        assert.strictEqual(r.normal.allowed, true);
        assert.strictEqual(r.strict.allowed, false);
        assert.strictEqual(r.strict.code, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.strict.cause, 'VANT_GATE_STRICT');
        assert.strictEqual(r.sbCode, 'GATE_SANDBOX_NOT_CONFIGURED');
        assert.strictEqual(r.sbCan, false);
        assert.strictEqual(r.warnings.length, 1, 'normal posture still warns once');
    });

    await test('S7: VANT_GATE_QUIET=1 suppresses the untouched-stub advisory', async () => {
        const r = await runScript(`
            const warnings = [];
            console.warn = (...a) => warnings.push(a.join(' '));
            const gate = require(${GATE});
            const verdict = gate.checkCapability('canWrite', { scope: 'kg' });
            console.log('RESULT ' + JSON.stringify({ verdict, warnings }));
        `, { VANT_GATE_QUIET: '1' });
        assert.strictEqual(r.verdict.allowed, true);
        assert.deepStrictEqual(r.warnings, []);
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
