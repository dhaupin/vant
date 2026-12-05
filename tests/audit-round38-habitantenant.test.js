#!/usr/bin/env node
/**
 * Audit round 38 pins - a token signed for one workspace must not become
 * another workspace's principal when the process switches.
 *
 * Before this round, habitat.context()'s CACHE-HIT branch forced
 * `ctx.workspace = this.currentWorkspace` unconditionally (and merged the
 * token's payload roles), so after any setWorkspace() a tenant-A token
 * resolved to tenant B and its `role:admin` boundary answered read+write
 * true. The signed workspace claim is authoritative now; only a token with
 * NO workspace claim follows the session (documented single-tenant switching).
 *
 *   H1  a tenantA token, cached before the switch, still resolves tenantA and
 *       CANNOT read or write tenantB's role:admin boundary  (discriminating)
 *   H2  the same token still reads/writes its OWN tenantA boundary (control)
 *   H3  a token with NO workspace keeps the documented session-switch
 *       behaviour (control - pinned, not silently changed)
 *   H4  a tenantB token still works in tenantB after a switch to tenantA (no
 *       over-correction in the other direction)
 */

'use strict';

require('./scratch-brain').scratchBrain('r38ht-' + Date.now().toString(36));

const SECRET = 'r38-habitat-secret';
process.env.VANT_TOKEN_SECRET = SECRET;

const Habitat = require('../lib/habitat');
const encryptMod = require('../lib/encrypt');
const Encrypt = (encryptMod && encryptMod.default) || encryptMod;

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

function sign(payload) {
    const signer = Encrypt && Encrypt.signToken;
    assert(typeof signer === 'function', 'encrypt.signToken is not available');
    return signer.call(Encrypt, payload, SECRET);
}

function makeHabitat() {
    return new Habitat({
        workspaces: { tenantA: { name: 'A' }, tenantB: { name: 'B' } },
        boundaries: {
            'payroll-a': { container: 'tenantA', readableBy: ['role:admin'], writableBy: ['role:admin'] },
            'payroll-b': { container: 'tenantB', readableBy: ['role:admin'], writableBy: ['role:admin'] }
        },
        roles: {
            tenantA: { admin: ['u-a'] },
            tenantB: { admin: ['u-b'] }
        }
    });
}

(async () => {
    const h = makeHabitat();
    assert(h.setWorkspace('tenantA') === true, 'could not enter tenantA');

    const tokenA = sign({ userId: 'u-a', roles: ['admin'], workspace: 'tenantA' });
    const tokenNoWs = sign({ userId: 'u-b', roles: ['admin'] });
    const tokenB = sign({ userId: 'u-b', roles: ['admin'], workspace: 'tenantB' });

    // Prime the cache while tenantA is current (this is the shape the recon
    // measured: C1 token ctx, C2 after switch, C3 the escalation).
    const first = await h.context(tokenA);
    assert(first.workspace === 'tenantA', 'the token did not start in its own workspace: ' + first.workspace);

    await check('H1 a cached tenantA token cannot enter tenantB after the switch', async () => {
        assert(h.setWorkspace('tenantB') === true, 'could not switch to tenantB');
        const ctx = await h.context(tokenA);
        assert(ctx.workspace === 'tenantA',
            'the cached context re-pointed to the process workspace: ' + ctx.workspace);
        assert(h.canSync(ctx, 'payroll-b', 'read') === false,
            'a tenantA token read tenantB\'s role:admin boundary');
        assert(h.canSync(ctx, 'payroll-b', 'write') === false,
            'a tenantA token wrote tenantB\'s role:admin boundary');
    });

    await check('H2 the same token still reaches its OWN tenantA boundary', async () => {
        const ctx = await h.context(tokenA);
        assert(h.canSync(ctx, 'payroll-a', 'read') === true,
            'the token lost read access to its own workspace boundary');
        assert(h.canSync(ctx, 'payroll-a', 'write') === true,
            'the token lost write access to its own workspace boundary');
    });

    await check('H3 CONTROL: a workspace-less token keeps the session-switch behaviour', async () => {
        const n1 = await h.context(tokenNoWs);
        assert(n1.workspace === 'tenantB',
            'a workspace-less token did not take the session workspace: ' + n1.workspace);
        assert(h.setWorkspace('tenantA') === true, 'could not switch back to tenantA');
        const n2 = await h.context(tokenNoWs);
        assert(n2.workspace === 'tenantA',
            'the documented session-switch behaviour changed for a workspace-less token: ' + n2.workspace);
    });

    await check('H4 a tenantB token still works in tenantB after a switch to tenantA', async () => {
        const ctxB = await h.context(tokenB);
        assert(ctxB.workspace === 'tenantB',
            'the tenantB token resolved ' + ctxB.workspace);
        assert(h.canSync(ctxB, 'payroll-b', 'read') === true,
            'the tenantB token was denied its own boundary (over-correction)');
        assert(h.canSync(ctxB, 'payroll-a', 'write') === false,
            'the tenantB token wrote tenantA\'s boundary');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('R38 FAIL:', e && e.message);
    process.exit(1);
});
