#!/usr/bin/env node
/**
 * Round 67 pins - the RLS session workspace and a silently dropped role grant.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round67-habitatrls.test.js
 *
 * THE DEFECTS (measured on HEAD):
 *   1. `lib/rls.js` `setWorkspace()`/`getWorkspace()`/`context()` only worked
 *      after `initRLS()` had run. Every CHECK path auto-claims the shared
 *      habitat (`_ensureHabitat()`), these three did not - so in a fresh CLI
 *      or an MCP probe before boot:
 *        - `getWorkspace()` answered 'default' while the shared habitat was in
 *          another workspace;
 *        - `setWorkspace('ten-b')` silently did nothing, and `bin/rls.js`
 *          still printed "Workspace set: ten-b";
 *        - a VALID signed token resolved to `anonymous` (identity lost);
 *        - `forWorkspace()` captures `getWorkspace()` as the scope to
 *          RESTORE, so a scoped call handed the process back to 'default'
 *          instead of the tenant it came from - a later anonymous read ran in
 *          the wrong tenant.
 *   2. `lib/habitat.js` `addRole()` only pushed into a role row that already
 *      existed (the built-in admin/editor/viewer trio). `addRole(ws,
 *      'auditor', u)` dropped the grant, returned a table without the member,
 *      and `hasRole()` said false - a refusal read as success.
 *
 * Pin split (the header of each pin says it too):
 *   T1 getWorkspace asks the shared habitat                (DISCRIMINATING)
 *   T2 setWorkspace switches before any check path runs    (DISCRIMINATING)
 *   T3 a scoped call restores the tenant it came from      (DISCRIMINATING)
 *   T4 a valid token resolves its identity before init     (DISCRIMINATING)
 *   T5 addRole registers a role outside the built-in trio  (DISCRIMINATING)
 *   T6 duplicate addRole stays idempotent + removeRole works      (CONTROL)
 *   T7 an unknown workspace refuses and does not switch          (CONTROL)
 *   T8 an explicit rls.init(habitat) still works                 (CONTROL)
 *
 * Measured: on the pre-fix tree T1-T5 fail and T6-T8 hold; post-fix 8/8.
 *
 * The habitat is a fresh instance with `persistence: null`, installed as the
 * shared one, so this suite writes no state files at all.
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

process.env.VANT_TOKEN_SECRET = process.env.VANT_TOKEN_SECRET || 'round67-pin-secret';
process.env.VANT_GATE_QUIET = '1';

const Habitat = require(path.join(ROOT, 'lib', 'habitat'));
const encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const h = new Habitat({ persistence: null });
global.__vant_habitat = h;
h.createWorkspace('ten-a');
h.createWorkspace('ten-b');
h.setWorkspace('ten-a');

const rls = require(path.join(ROOT, 'lib', 'rls'));

let passed = 0, failed = 0;
function check(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            throw new Error('a pin must be synchronous here; await it explicitly');
        }
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const token = encrypt.default.signToken({ userId: 'alice', roles: ['editor'] }, process.env.VANT_TOKEN_SECRET);

(async () => {
    console.log('\n\ud83d\udd10 THE RLS SESSION WORKSPACE ASKS THE SHARED HABITAT\n');

    // T4 first: it must run BEFORE any check path claims the habitat, or the
    // pre-fix tree would already have _habitat set and look healthy.
    {
        const ctx = await rls.context(token);
        check('R67-L2-T4 a valid signed token resolves its identity before initRLS (DISCRIMINATING)', () => {
            assert(ctx.userId === 'alice', 'token resolved to ' + JSON.stringify(ctx.userId) + ' instead of alice');
            assert(Array.isArray(ctx.roles) && ctx.roles.includes('editor'), 'roles lost: ' + JSON.stringify(ctx.roles));
        });
    }

    check('R67-L2-T1 getWorkspace asks the shared habitat (DISCRIMINATING)', () => {
        assert(h.getCurrentWorkspace() === 'ten-a', 'fixture: habitat is in ' + h.getCurrentWorkspace());
        assert(rls.getWorkspace() === 'ten-a', 'getWorkspace answered ' + JSON.stringify(rls.getWorkspace()) + ' while the habitat is in ten-a');
    });

    check('R67-L2-T2 setWorkspace switches before any check path runs (DISCRIMINATING)', () => {
        const verdict = rls.setWorkspace('ten-b');
        assert(verdict === true, 'setWorkspace answered ' + JSON.stringify(verdict) + ' for a real workspace');
        assert(h.getCurrentWorkspace() === 'ten-b', 'the shared habitat stayed in ' + h.getCurrentWorkspace());
        h.setWorkspace('ten-a');
    });

    await (async () => {
        let inside = null;
        h.setWorkspace('ten-a');
        await rls.forWorkspace('ten-b', async () => { inside = h.getCurrentWorkspace(); });
        check('R67-L2-T3 a scoped call restores the tenant it came from (DISCRIMINATING)', () => {
            assert(inside === 'ten-b', 'the body ran in ' + inside + ' instead of ten-b');
            assert(h.getCurrentWorkspace() === 'ten-a', 'the scope restored ' + h.getCurrentWorkspace() + ' instead of the previous tenant ten-a');
        });
    })();

    check('R67-L2-T5 addRole registers a role outside the built-in trio (DISCRIMINATING)', () => {
        const row = h.addRole('ten-a', 'auditor', 'u-audit');
        assert(Array.isArray(row.auditor), 'the roles table has no auditor row: ' + JSON.stringify(Object.keys(row)));
        assert(row.auditor.includes('u-audit'), 'the grant was dropped from the returned table');
        assert(h.hasRole('ten-a', 'u-audit', 'auditor') === true, 'hasRole says the grant is not there');
        assert(h.getUserRoles('ten-a', 'u-audit').includes('auditor'), 'getUserRoles omits it');
    });

    check('R67-L2-T6 duplicate addRole stays idempotent and removeRole works (CONTROL)', () => {
        // Built-in role, so this pin is independent of T5's custom-role fix and
        // must hold on BOTH trees.
        h.addRole('ten-a', 'editor', 'u-dup');
        h.addRole('ten-a', 'editor', 'u-dup');
        assert(h.getUserRoles('ten-a', 'u-dup').filter(r => r === 'editor').length === 1, 'duplicate grant');
        h.removeRole('ten-a', 'editor', 'u-dup');
        assert(h.hasRole('ten-a', 'u-dup', 'editor') === false, 'removeRole did not remove the grant');
    });

    check('R67-L2-T7 an unknown workspace refuses and does not switch (CONTROL)', () => {
        // Property that must hold on BOTH trees: the process must not move. The
        // typed `false` verdict is T2's new contract, not this control.
        const before = h.getCurrentWorkspace();
        rls.setWorkspace('never-created');
        assert(h.getCurrentWorkspace() === before, 'a refused switch still moved the process to ' + h.getCurrentWorkspace());
        let threw = null;
        try { rls.forWorkspace('never-created', () => {}); } catch (e) { threw = e; }
        assert(threw && threw.code === 'RLS_WORKSPACE_UNKNOWN', 'forWorkspace did not refuse typed: ' + (threw && threw.code));
    });

    check('R67-L2-T8 an explicit rls.init(habitat) still works (CONTROL)', () => {
        const other = new Habitat({ persistence: null });
        other.createWorkspace('solo');
        other.createWorkspace('ten-c');
        other.setWorkspace('solo');
        rls.init(other);
        try {
            assert(rls.getWorkspace() === 'solo', 'init() habitat ignored: ' + rls.getWorkspace());
            rls.setWorkspace('ten-c');
            assert(other.getCurrentWorkspace() === 'ten-c', 'an init() habitat did not switch');
        } finally {
            rls.init(h);
        }
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE FAILURE', e && e.stack);
    process.exit(1);
});
