#!/usr/bin/env node
/**
 * Round 61 pins - the RLS chain in lib/islands.js and lib/lineage.js, and the
 * trust/market capability floor that round 60's refusing stand-in feeds.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round61-rls-callers.test.js
 *
 * THE DEFECT: both carriers guarded the per-record check with
 * `if (userCtx && sandbox && sandbox.rls)`, and when the attached rls object
 * offered only the ASYNC `checkRead`/`checkWrite` they fired it and swallowed
 * the promise (`...checkRead(...).catch(() => {})`). A denial became an
 * orphaned rejection AFTER the operation had already run - a refusal read as
 * success. `lineage.record()`/`trace()` additionally hard-coded a null ctx, so
 * their RLS half could never run at all even when the caller held one.
 *
 *   R1  an async-only denying rls makes an islands read REFUSE
 *   R2  an assertSync denying rls makes it refuse (CONTROL)
 *   R3  no userCtx = internal actuator op: rls is not consulted (CONTROL)
 *   R4  lineage.record with a userCtx refuses under an async-only denying rls
 *   R5  lineage.record with no ctx still writes (CONTROL, documented convention)
 *   R6  lineage.record with a ctx refuses under an assertSync deny
 *   R7  trust routes the round-60 refusing stand-in into checkCapability (CONTROL)
 *   R8  market routes the same stand-in (CONTROL)
 *   R9  an explicit canRead:false refuses the islands read (CONTROL)
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const gate = require(path.join(ROOT, 'lib', 'gate'));
const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const islands = require(path.join(ROOT, 'lib', 'islands'));
const lineage = require(path.join(ROOT, 'lib', 'lineage'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const market = require(path.join(ROOT, 'lib', 'market'));
const errors = require(path.join(ROOT, 'lib', 'error'));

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

const CTX = { userId: 'tenant-a', roles: ['user'], workspace: 'acme' };

/** Run fn with a temporary value installed, restoring after it SETTLES
 *  (a promise answer must not outlive its own fixture). */
function withTemp(install, restore, fn) {
    install();
    let out;
    try {
        out = fn();
    } catch (e) {
        restore();
        throw e;
    }
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
}

/** Install a fake rls on the shared default sandbox for one pin. */
function withRls(rls, fn) {
    const sb = sandboxMod.defaultSandbox;
    const had = Object.prototype.hasOwnProperty.call(sb, 'rls');
    const was = sb.rls;
    return withTemp(() => { sb.rls = rls; }, () => {
        if (had) sb.rls = was; else delete sb.rls;
    }, fn);
}

/** Install a stand-in sandbox accessor on the gate for one pin. */
function withGateSandbox(standIn, fn) {
    const was = gate.getSandbox;
    return withTemp(() => { gate.getSandbox = () => standIn; }, () => { gate.getSandbox = was; }, fn);
}

function throwsCoded(fn, matcher) {
    try { fn(); } catch (e) {
        return matcher.test(String((e && e.code) || '')) || matcher.test(String(e && e.message));
    }
    return false;
}

const ASYNC_DENY = {
    checkRead: () => Promise.reject(new Error('RLS: read denied')),
    checkWrite: () => Promise.reject(new Error('RLS: write denied'))
};
const SYNC_DENY = {
    assertSync: () => { throw new errors.VantError('RLS: denied by policy', { code: errors.CODES.RLS_DENIED }); }
};
const STAND_IN = Object.freeze({
    _sandboxUnavailable: { code: 'GATE_SANDBOX_UNAVAILABLE', message: 'sandbox module unusable' },
    _explicitlyConfigured: true,
    can: () => false,
    canRead: () => false,
    canWrite: () => false,
    scopes: []
});

(async () => {

await check('R1 an async-only denying rls makes an islands read REFUSE', () => {
    withRls(ASYNC_DENY, () => {
        let out = null, err = null;
        try { out = islands.getAvailable(CTX); } catch (e) { err = e; }
        assert(err,
            'the read answered ' + JSON.stringify(out && out.length) + ' island(s) while the only rls it had could not be enforced - a denial was swallowed');
        assert(/RLS_DENIED|RLS|synchronous/i.test(String(err.code || '') + ' ' + err.message),
            'the refusal is not named: ' + (err.code || err.message));
    });
});

await check('R2 an assertSync denying rls makes the islands read refuse (CONTROL)', () => {
    withRls(SYNC_DENY, () => {
        assert(throwsCoded(() => islands.getAvailable(CTX), /RLS_DENIED|denied by policy/),
            'an assertSync denial did not reach the caller');
    });
});

await check('R3 no userCtx = internal actuator op, rls not consulted (CONTROL)', () => {
    withRls(ASYNC_DENY, () => {
        const list = islands.getAvailable();
        assert(Array.isArray(list), 'an unctxed read did not answer its list');
    });
});

await check('R4 lineage.record with a userCtx refuses under an async-only denying rls', () => {
    withRls(ASYNC_DENY, () => {
        let err = null, entry = null;
        try { entry = lineage.record('r61-a', { source: 'test', type: 'note', userCtx: CTX }); } catch (e) { err = e; }
        assert(err, 'the write answered success (entry ' + JSON.stringify(entry && entry.id) + ') while the ctx it was handed was never checked');
        assert(/RLS_DENIED|RLS|synchronous/i.test(String(err.code || '') + ' ' + err.message),
            'the refusal is not named: ' + (err.code || err.message));
    });
});

await check('R5 lineage.record with no ctx still writes (CONTROL)', () => {
    withRls(SYNC_DENY, () => {
        const entry = lineage.record('r61-b', { source: 'test', type: 'note' });
        assert(entry && entry.id === 'r61-b', 'the documented no-ctx convention no longer writes');
    });
});

await await check('R6 lineage.record with a ctx refuses under an assertSync deny', () => {
    withRls(SYNC_DENY, () => {
        assert(throwsCoded(() => lineage.record('r61-c', { source: 'test', type: 'note', userCtx: CTX }), /RLS_DENIED|denied by policy/),
            'an assertSync denial did not reach the caller');
    });
});

await check('R7 trust routes the round-60 refusing stand-in into checkCapability (CONTROL)', () => {
    withGateSandbox(STAND_IN, () => {
        const out = trust.record('agent-r61', 'positive', {}, { agentId: 'agent-r61' });
        assert(out && /Capability denied/.test(String(out.error || '')),
            'trust answered ' + JSON.stringify(out) + ' under an unusable sandbox');
    });
});

await check('R8 market routes the round-60 refusing stand-in (CONTROL)', async () => {
    return withGateSandbox(STAND_IN, async () => {
        const out = await market.list('knowledge', { title: 'r61' }, { agentId: 'agent-r61' });
        assert(out && /Capability denied/.test(String(out.error || '')),
            'market answered ' + JSON.stringify(out) + ' under an unusable sandbox');
    });
});

await check('R9 an explicit canRead:false refuses the islands read (CONTROL)', () => {
    const sb = sandboxMod.defaultSandbox;
    const wasFlag = sb._explicitlyConfigured;
    const wasCaps = { ...sb.capabilities };
    sb.setCapabilities({ canRead: false });
    try {
        assert(throwsCoded(() => islands.getAvailable(CTX), /CAPABILITY_NOT_ALLOWED|ECAP/),
            'an explicit read deny did not refuse');
    } finally {
        sb.capabilities = wasCaps;
        sb._explicitlyConfigured = wasFlag;
    }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);

})();
