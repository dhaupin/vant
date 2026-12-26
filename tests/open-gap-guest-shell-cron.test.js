#!/usr/bin/env node
/**
 * Open-gap wave (T1113-VANT-HS0HP): guest-callable shell and cron verbs.
 *
 * The guest classifier only required canExec for shell/cron run verbs, so an
 * agent guest (canExec) could arm timers, run/cancel them, or execute host
 * shell commands. cron_schedule had a cron-authority refusal at the timer
 * layer, but the remaining cron verbs and all shell verbs had no admin gate.
 *
 * These pins:
 * - classify all shell and cron verbs admin and refuse every guest role at
 *   the guest door with an operator-seat reason;
 * - drive the real mcp.execute path inside a guest ALS context and prove each
 *   refusal happens before any cron/shell/sudo dependency runs;
 * - keep the cron-authority refusal code for cron_schedule (pinned by
 *   tests/cron-authority.test.js F2) and PERMISSION_DENIED for the rest;
 * - prove the operator lane still reaches each dependency.
 *
 * Run: node tests/open-gap-guest-shell-cron.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
scratch.scratchBrain('open-gap-guest-shell-cron-' + process.pid + '-' + Date.now().toString(36));

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const cron = require(path.join(ROOT, 'lib', 'cron'));
const shell = require(path.join(ROOT, 'lib', 'shell'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const rules = require(path.join(ROOT, 'lib', 'rules'));

let passed = 0;
let failed = 0;

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

const GUEST = {
    guest: {
        id: 'open-gap-guest',
        name: 'open gap guest',
        role: 'agent',
        trustLevel: 'high',
        tools: null
    }
};

const ADMIN_TOOLS = [
    'cron_schedule', 'cron_list', 'cron_cancel', 'cron_run',
    'vant_shell_exec', 'vant_shell_capture', 'vant_shell_spawn'
];

const CRON_CASES = [
    ['cron_schedule', { id: 'guest-timer', interval: 60000 }, 'schedule'],
    ['cron_list', {}, 'list'],
    ['cron_cancel', { id: 'guest-timer' }, 'cancel'],
    ['cron_run', { id: 'guest-timer' }, 'run']
];

const SHELL_CASES = [
    ['vant_shell_exec', { cmd: 'echo guest-exec' }, 'exec'],
    ['vant_shell_capture', { cmd: 'echo guest-capture' }, 'capture'],
    ['vant_shell_spawn', { cmd: 'echo guest-spawn' }, 'spawn']
];

// The generic rules gate default-denies these names for every caller
// (dangerous 'run'/'shell'/'exec' substrings). The test patches rules.check
// for just these verbs so mcp.execute reaches the handler guards.
const RULE_GATED_TOOLS = new Set(['cron_run', ...SHELL_CASES.map(([tool]) => tool)]);

(async () => {
    console.log('\nOPEN GAP - GUEST SHELL/CRON PINS (T1113-VANT-HS0HP)\n');

    const calls = {};
    const bump = (key) => (..._args) => {
        calls[key] = (calls[key] || 0) + 1;
        return { stub: key };
    };
    const originals = {
        schedule: cron.schedule,
        list: cron.list,
        cancel: cron.cancel,
        run: cron.run,
        exec: shell.exec,
        capture: shell.capture,
        spawn: shell.spawn,
        sudoCan: sudo.can,
        rulesCheck: rules.check
    };

    try {
        cron.schedule = bump('cron.schedule');
        cron.list = bump('cron.list');
        cron.cancel = bump('cron.cancel');
        cron.run = bump('cron.run');
        shell.exec = bump('shell.exec');
        shell.capture = bump('shell.capture');
        shell.spawn = bump('shell.spawn');
        sudo.can = async () => {
            calls['sudo.can'] = (calls['sudo.can'] || 0) + 1;
            return true;
        };

        await pin('all shell and cron verbs classify admin and refuse every guest role at the door', () => {
            for (const tool of ADMIN_TOOLS) {
                assert.strictEqual(guests.classifyTool(tool), 'admin', tool + ' did not classify admin');
                for (const role of ['observer', 'human', 'agent']) {
                    const verdict = guests.authorize(tool, {
                        isGuest: true,
                        guest: { role, trustLevel: 'high', tools: null },
                        caps: guests.ROLE_CAPS[role]
                    });
                    assert.strictEqual(verdict.allowed, false, tool + ' allowed for guest role ' + role);
                    assert.strictEqual(verdict.reasonCode, 'E_GUEST_ADMIN', tool + ' wrong verdict for ' + role + ': ' + JSON.stringify(verdict));
                    assert.ok(/operator seat/i.test(String(verdict.reason)), tool + ' has no operator-seat reason: ' + verdict.reason);
                    assert.ok(!/guest management is admin-only/i.test(String(verdict.reason)), tool + ' fell back to the generic guest-management text');
                }
            }
            assert.strictEqual(guests.authorize('brain_read', {
                isGuest: true,
                guest: { role: 'observer', trustLevel: 'high', tools: null },
                caps: guests.ROLE_CAPS.observer
            }).allowed, true, 'control read verb was denied');
            assert.strictEqual(guests.authorize('msg_send', {
                isGuest: true,
                guest: { role: 'human', trustLevel: 'high', tools: null },
                caps: guests.ROLE_CAPS.human
            }).allowed, true, 'control write verb was denied');
        });

        await pin('guest shell and cron handlers refuse before any dependency runs', async () => {
            const expectGuestRefusal = async (tool, args, expectedCode, messageRe) => {
                let thrown = null;
                try {
                    await mcp._requestAls.run(GUEST, () => mcp.execute(tool, args));
                } catch (e) {
                    thrown = e;
                }
                assert.ok(thrown, tool + ' was not refused for a guest');
                assert.strictEqual(thrown.code, expectedCode, tool + ' refusal code was ' + thrown.code + ': ' + thrown.message);
                assert.ok(String(thrown.message).includes(tool), tool + ' refusal did not name the tool: ' + thrown.message);
                assert.ok(messageRe.test(String(thrown.message)), tool + ' refusal message was ' + thrown.message);
            };

            await expectGuestRefusal('cron_schedule', { id: 'guest-timer', interval: 60000 },
                'E_CRON_AUTHORITY_DENIED', /guest:open-gap-guest/);
            await expectGuestRefusal('cron_schedule', { id: 'guest-timer', interval: 60000 },
                'E_CRON_AUTHORITY_DENIED', /operator seat/i);
            await expectGuestRefusal('cron_list', {}, 'PERMISSION_DENIED', /operator seat/i);
            await expectGuestRefusal('cron_cancel', { id: 'guest-timer' }, 'PERMISSION_DENIED', /operator seat/i);
            // cron_run and the shell verbs are default-denied by the generic
            // rules gate for every caller (rules.js dangerous 'run'/'shell'/'exec'
            // substrings). Let those verbs through for this pin so the real
            // mcp.execute path reaches each handler guard.
            const originalRulesCheck = rules.check;
            rules.check = (op, params) => (RULE_GATED_TOOLS.has(op) ? { allowed: true } : originalRulesCheck(op, params));
            try {
                await expectGuestRefusal('cron_run', { id: 'guest-timer' }, 'PERMISSION_DENIED', /operator seat/i);
            } finally {
                rules.check = originalRulesCheck;
            }
            // Shell verbs are refused by the pipeline VAF for every caller
            // before the handler (dangerous shell_exec name). Assert the real
            // mcp.execute path still refuses a guest with no dependency call,
            // then call the handler in the guest ALS to grade the handler guard
            // the door/stdio bypasses would reach.
            for (const [tool, args] of SHELL_CASES) {
                let thrown = null;
                let returned = null;
                try {
                    returned = await mcp._requestAls.run(GUEST, () => mcp.execute(tool, args));
                } catch (e) {
                    thrown = e;
                }
                if (thrown) {
                    assert.ok(['PERMISSION_DENIED', 'VAF_INPUT_INVALID'].includes(thrown.code), tool + ' unexpected refusal code: ' + thrown.code + ' ' + thrown.message);
                } else {
                    assert.ok(returned && returned.isError === true && returned.error, tool + ' was not refused for a guest: ' + JSON.stringify(returned));
                }
                let handlerErr = null;
                try {
                    await mcp._requestAls.run(GUEST, () => mcp.methods.get(tool).handler(args));
                } catch (e) {
                    handlerErr = e;
                }
                assert.ok(handlerErr, tool + ' handler did not refuse a guest');
                assert.strictEqual(handlerErr.code, 'PERMISSION_DENIED', tool + ' handler refusal code was ' + handlerErr.code + ': ' + handlerErr.message);
                assert.ok(String(handlerErr.message).includes(tool) && /operator seat/i.test(String(handlerErr.message)), tool + ' handler refusal message was ' + handlerErr.message);
            }
            const touched = Object.keys(calls).filter((k) => calls[k] > 0);
            assert.deepStrictEqual(touched, [], 'a guest call reached a dependency: ' + touched.map((k) => k + '=' + calls[k]).join(', '));
        });

        await pin('guest vant_call pivots to cron_run and shell verbs are refused before dependencies', async () => {
            const pivots = [
                ['cron_run', { id: 'guest-timer' }],
                ['vant_shell_exec', { cmd: 'echo pivot' }]
            ];
            for (const [target, targetArgs] of pivots) {
                let thrown = null;
                try {
                    await mcp._requestAls.run(GUEST, () => mcp.execute('vant_call', {
                        name: target,
                        args: targetArgs
                    }));
                } catch (e) {
                    thrown = e;
                }
                assert.ok(thrown, 'guest vant_call pivot to ' + target + ' was not refused');
                assert.strictEqual(thrown.code, 'PERMISSION_DENIED', target + ' pivot refusal code was ' + thrown.code);
                assert.ok(String(thrown.message).includes(target), 'pivot refusal did not name ' + target + ': ' + thrown.message);
            }
            assert.strictEqual(calls['cron.run'] || 0, 0, 'guest vant_call reached cron.run');
            assert.strictEqual(calls['shell.exec'] || 0, 0, 'guest vant_call reached shell.exec');
        });

        await pin('operator lane still reaches cron and shell dependencies', async () => {
            const originalRulesCheck = rules.check;
            rules.check = (op, params) => (RULE_GATED_TOOLS.has(op) ? { allowed: true } : originalRulesCheck(op, params));
            try {
                for (const [tool, args, method] of CRON_CASES) {
                    const result = await mcp.execute(tool, args);
                    const got = tool === 'cron_list' ? result && result.jobs : result;
                    assert.deepStrictEqual(got, { stub: 'cron.' + method }, tool + ' operator call did not reach cron.' + method + ': ' + JSON.stringify(result));
                    assert.strictEqual(calls['cron.' + method], 1, tool + ' did not call cron.' + method + ' exactly once');
                }
                // Shell verbs cannot pass the pipeline VAF for any caller; grade
                // the operator lane at the handler seam so the guard is proven
                // not to block the non-guest path.
                for (const [tool, args, method] of SHELL_CASES) {
                    const result = await mcp.methods.get(tool).handler(args);
                    assert.deepStrictEqual(result, { stub: 'shell.' + method }, tool + ' operator handler did not reach shell.' + method + ': ' + JSON.stringify(result));
                    assert.strictEqual(calls['shell.' + method], 1, tool + ' did not call shell.' + method + ' exactly once');
                }
            } finally {
                rules.check = originalRulesCheck;
            }
            assert.strictEqual(calls['sudo.can'], SHELL_CASES.length, 'operator shell controls did not pass the sudo gate');
        });
    } finally {
        cron.schedule = originals.schedule;
        cron.list = originals.list;
        cron.cancel = originals.cancel;
        cron.run = originals.run;
        shell.exec = originals.exec;
        shell.capture = originals.capture;
        shell.spawn = originals.spawn;
        sudo.can = originals.sudoCan;
        rules.check = originals.rulesCheck;
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + (failed + 1));
    process.exit(1);
});
