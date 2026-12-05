#!/usr/bin/env node
/**
 * Audit round 37 pins - habitat boundary rules.
 *
 * The boundary matcher treated an EMPTY rule list as allow-all, and canSync()
 * handed it `policy.readableBy || []` / `policy.writableBy || []`. So a
 * persisted boundary row that had lost its arrays - {container:'default'} -
 * allowed anonymous WRITES past the default writableBy ['role:admin'], and []
 * could not express "nobody". Separately a null/corrupt row reached
 * `policy.container` and threw a raw TypeError out of canSync() ->
 * rls.assertSync: an access check that crashed instead of denying.
 *
 *   R37-H1  an explicit [] denies read and write for everyone
 *   R37-H2  a present non-array rule list denies (never allow)
 *   R37-H3  a null/corrupt boundary row denies TYPED, never throws
 *   R37-H4  CONTROL: an ABSENT field inherits the default policy
 *   R37-H5  CONTROL: the default policy itself and setPolicy's merge are
 *           unchanged, and container isolation still applies
 */

'use strict';

const assert = require('assert');

const Habitat = require('../lib/habitat');

const ANON = {};
const ADMIN = { roles: ['admin'], workspace: 'default' };
const OPS = { roles: ['ops'], workspace: 'default' };

function mk(boundaries) {
    return new Habitat({ boundaries, skipRestore: true, skipPersist: true });
}

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

async function checkAsync(name, fn) {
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

(async () => {
    check('R37-H1 an explicit [] denies read and write for everyone', () => {
        const h = mk({
            'b-empty': { readableBy: [], writableBy: [], container: 'default' }
        });
        for (const ctx of [ANON, ADMIN, OPS]) {
            assert.strictEqual(h.canSync(ctx, 'b-empty', 'read'), false,
                '[] readableBy allowed a read for ' + JSON.stringify(ctx));
            assert.strictEqual(h.canSync(ctx, 'b-empty', 'write'), false,
                '[] writableBy allowed a write for ' + JSON.stringify(ctx));
        }
    });

    check('R37-H2 a present non-array rule list denies (never allow)', () => {
        const h = mk({
            'b-odd': { readableBy: 'public', writableBy: null, container: 'default' },
            'b-numeric': { readableBy: 42, writableBy: { role: 'admin' }, container: 'default' }
        });
        assert.strictEqual(h.canSync(ANON, 'b-odd', 'read'), false,
            'a string rule list was treated as a readable list');
        assert.strictEqual(h.canSync(ANON, 'b-odd', 'write'), false,
            'a null rule list allowed an anonymous write');
        assert.strictEqual(h.canSync(ADMIN, 'b-numeric', 'write'), false,
            'an object rule list was treated as a writable list');
    });

    await checkAsync('R37-H3 a null/corrupt boundary row denies TYPED, never throws', async () => {
        const h = mk({
            broken: null,
            shrunk: 'nope',
            listed: ['role:admin']
        });
        for (const res of ['broken', 'shrunk', 'listed']) {
            assert.strictEqual(h.canSync(ANON, res, 'read'), false,
                res + ': a corrupt row allowed a read');
            assert.strictEqual(h.canSync(ADMIN, res, 'write'), false,
                res + ': a corrupt row allowed a write');
            assert.strictEqual(h.containerAdmits(ANON, res), false,
                res + ': containerAdmits admitted a corrupt row');
        }
        await assert.rejects(
            () => h.check(ANON, 'broken', 'read'),
            (e) => e && e.code === 'RLS_DENIED',
            'check() on a corrupt row did not answer the typed RLS_DENIED'
        );
    });

    check('R37-H4 CONTROL: an ABSENT field inherits the default policy', () => {
        const h = mk({
            'b-partial': { container: 'default' },
            'b-readonly': { readableBy: ['public'], container: 'default' }
        });
        // readableBy absent -> default ['public'] -> public read allowed
        assert.strictEqual(h.canSync(ANON, 'b-partial', 'read'), true,
            'a missing readableBy no longer inherits the default public read');
        // writableBy absent -> default ['role:admin'] -> anonymous DENIED
        assert.strictEqual(h.canSync(ANON, 'b-partial', 'write'), false,
            'a missing writableBy allowed an anonymous write (the round-37 bug)');
        assert.strictEqual(h.canSync(ADMIN, 'b-partial', 'write'), true,
            'the default writableBy no longer admits admin');
        // explicit readableBy + absent writableBy: same split
        assert.strictEqual(h.canSync(ANON, 'b-readonly', 'read'), true,
            'an explicit public readableBy was denied');
        assert.strictEqual(h.canSync(ANON, 'b-readonly', 'write'), false,
            'an absent writableBy allowed an anonymous write');
    });

    check('R37-H5 CONTROL: default policy, setPolicy merge and container isolation', () => {
        const h = mk({});
        assert.strictEqual(h.canSync(ANON, 'any-resource', 'read'), true,
            'the default public read was denied');
        assert.strictEqual(h.canSync(ANON, 'any-resource', 'write'), false,
            'the default denied write was allowed');
        assert.strictEqual(h.canSync(ADMIN, 'any-resource', 'write'), true,
            'the default admin write was denied');

        h.setPolicy('b-set', { readableBy: ['role:ops'] });
        assert.strictEqual(h.canSync(OPS, 'b-set', 'read'), true,
            'setPolicy lost the explicit ops read');
        assert.strictEqual(h.canSync(ANON, 'b-set', 'read'), false,
            'setPolicy left the default public read in place');
        assert.strictEqual(h.canSync(ADMIN, 'b-set', 'write'), true,
            'setPolicy no longer inherits the default admin write');

        const scoped = mk({
            'b-tenant': { readableBy: ['public'], writableBy: ['role:admin'], container: 'tenantB' }
        });
        assert.strictEqual(scoped.canSync({ workspace: 'tenantA' }, 'b-tenant', 'read'), false,
            'container isolation admitted a tenantA context to a tenantB resource');
        assert.strictEqual(scoped.canSync({ workspace: 'tenantB' }, 'b-tenant', 'read'), true,
            'container isolation denied the owning tenant');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
