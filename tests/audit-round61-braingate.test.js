#!/usr/bin/env node
/**
 * Round 61 pins - an unloadable sandbox module must not turn a brain read into
 * a policy-free read.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round61-braingate.test.js
 *
 * THE DEFECT: lib/brain.js's `_checkRead()` began `if (!sandbox) return;`, and
 * its private accessor answers null when `require('./sandbox')` THROWS. So the
 * one state in which no policy can be read - the sandbox module is present and
 * broken - was the one state that skipped BOTH the capability check and the
 * RLS assert. Measured pre-fix inside a child: `brain.get(..., {userCtx})`
 * went on to read and answered `null`, exactly as a healthy install does.
 * Round 60 made lib/gate.js fail closed for a resolved-but-unusable module,
 * but brain returned before ever asking the gate.
 *
 *   P1  module throws (from brain) -> the read REFUSES and names the cause
 *   P2  module throws everywhere   -> the read REFUSES as well
 *   P3  module genuinely absent    -> standalone posture: read returns null (CONTROL)
 *   P4  healthy sandbox            -> read returns null, no refusal (CONTROL)
 *   P5  a configured denying sandbox -> refused by the shared gate (CONTROL)
 *   P6  instance rls.assertSync denies -> RLS_DENIED reaches the caller (DISCRIMINATING:
 *       the old code read the MODULE's rls only, so an RLS module attached to the
 *       instance - the shape sandbox.js uses after initRLS - was never consulted)
 *   P7  module resolves to a bare {} -> refused, never a policy-free read (CONTROL)
 *
 * Every scenario runs in a CHILD process: brain.js caches the sandbox module on
 * first use, so a poisoned require.cache in the parent would leak between pins.
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const PRELUDE = `
const Module = require('module');
const ROOT = ${JSON.stringify(ROOT)};
const orig = Module._load;
Module._load = function (request, parent) {
    if (request === './sandbox' && (BREAK_FN)(parent)) {
        const err = new Error(BREAK_MESSAGE);
        err.code = BREAK_CODE;
        throw err;
    }
    return orig.apply(this, arguments);
};
`;

/** Run one scenario in a fresh node process and return its PARSE marker. */
async function scenario(body) {
    const script = PRELUDE.replace('BREAK_FN', body.breakFn || '() => false')
        .replace('BREAK_MESSAGE', JSON.stringify(body.message || 'sandbox failed to initialise'))
        .replace('BREAK_CODE', JSON.stringify(body.code || 'ERR_SANDBOX_BROKEN'))
        + body.run;
    const out = await runNode(script, { cwd: ROOT, timeoutMs: 30000, label: 'brain-gate pin' });
    const line = String(out).split('\n').filter((l) => l.startsWith('PIN ')).pop();
    if (!line) throw new Error('the child printed no PIN marker: ' + String(out).slice(0, 200));
    return JSON.parse(line.slice(4));
}

const READ = `
try {
    const brain = require(ROOT + '/lib/brain');
    const value = brain.get('identity', 'round61-missing-key', { userCtx: { user: 'pin' } });
    console.log('PIN ' + JSON.stringify({ refused: false, value: value === undefined ? 'undefined' : value }));
} catch (e) {
    console.log('PIN ' + JSON.stringify({ refused: true, code: e.code || null, message: String(e.message).slice(0, 300) }));
}
`;

(async () => {
    await check('P1 a sandbox module that throws from brain refuses the read', async () => {
        const r = await scenario({
            breakFn: "(parent) => /lib[\\\\/]brain\\.js$/.test(parent && parent.filename)",
            run: READ,
        });
        assert(r.refused === true, 'the read went through with no capability or RLS verdict (value=' + r.value + ')');
        assert(r.code === 'CAPABILITY_NOT_ALLOWED', 'the refusal is not named CAPABILITY_NOT_ALLOWED: ' + r.code);
        assert(/present but could not be loaded/.test(r.message || ''),
            'the refusal does not say the module was present but unloadable: ' + r.message);
    });

    await check('P2 a sandbox module that throws everywhere refuses the read too', async () => {
        const r = await scenario({ breakFn: '() => true', run: READ });
        assert(r.refused === true, 'the read went through with no policy at all (value=' + r.value + ')');
    });

    await check('P3 a genuinely absent module keeps the standalone posture (CONTROL)', async () => {
        const r = await scenario({
            breakFn: '() => true',
            message: "Cannot find module './sandbox'",
            code: 'MODULE_NOT_FOUND',
            run: READ,
        });
        assert(r.refused === false, 'an absent sandbox module refused a read: ' + r.code + ' ' + r.message);
        assert(r.value === null, 'the standalone read did not answer null: ' + r.value);
    });

    await check('P4 a healthy sandbox reads normally (CONTROL)', async () => {
        const r = await scenario({ run: READ });
        assert(r.refused === false, 'a healthy install refused a brain read: ' + r.code + ' ' + r.message);
        assert(r.value === null, 'the read did not answer null for a missing key: ' + r.value);
    });

    await check('P5 a configured denying sandbox still refuses (CONTROL)', async () => {
        const r = await scenario({
            run: `
const sandboxPath = require.resolve(ROOT + '/lib/sandbox');
require.cache[sandboxPath] = {
    id: sandboxPath, filename: sandboxPath, loaded: true,
    exports: { defaultSandbox: { _explicitlyConfigured: true, can: () => false, canRead: () => false } }
};
${READ}`,
        });
        assert(r.refused === true, 'a denying sandbox allowed the read (value=' + r.value + ')');
        assert(/CAPABILITY_NOT_ALLOWED|denied/i.test(String(r.code) + ' ' + String(r.message)),
            'the refusal is not named: ' + r.code + ' ' + r.message);
    });

    await check('P6 an instance RLS denial still reaches the caller (CONTROL)', async () => {
        const r = await scenario({
            run: `
const sandboxPath = require.resolve(ROOT + '/lib/sandbox');
require.cache[sandboxPath] = {
    id: sandboxPath, filename: sandboxPath, loaded: true,
    exports: {
        defaultSandbox: {
            can: () => true,
            rls: { assertSync: () => { const e = new Error('rls says no'); e.code = 'RLS_DENIED'; throw e; } }
        }
    }
};
${READ}`,
        });
        assert(r.refused === true, 'an RLS denial was skipped (value=' + r.value + ')');
        assert(r.code === 'RLS_DENIED', 'the RLS refusal is not named: ' + r.code);
    });

    await check('P7 a resolved-but-empty sandbox export never reads policy-free (CONTROL)', async () => {
        const r = await scenario({
            run: `
const sandboxPath = require.resolve(ROOT + '/lib/sandbox');
require.cache[sandboxPath] = { id: sandboxPath, filename: sandboxPath, loaded: true, exports: {} };
${READ}`,
        });
        assert(r.refused === true, 'a bare {} sandbox export allowed the read (value=' + r.value + ')');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
