#!/usr/bin/env node
/**
 * (vant#814) A sidecar language is a PATH SEGMENT, not free text.
 *
 * `lib/sidecar.js buildSpec(lang)` joins the language into
 * `lib/connectors/<lang>-srv.jl` and `spawnAndWait` then hands that path to an
 * interpreter. Nothing validated it, so `compute.evaluate(code, { lang:
 * '../../../tmp/evil', mode: 'sidecar' })` built `<repo>/lib/connectors/
 * ../../../tmp/evil-srv.jl` - a script OUTSIDE the tree, chosen by whoever set
 * `lang`. The same call in subprocess mode was refused, because `_getConnector`
 * is a table lookup: one mode validated, the other did not.
 *
 * WHICH PINS DISCRIMINATE (measured against the pre-fix modules in a throwaway
 * copy: 4 of 7 fail there): S1 (a traversal became a path), S5 (an inherited
 * table key produced a raw TypeError), S6 (a spawn WAS attempted for an
 * attacker-named script - measured `/workspace/tmp/evil-srv.jl`) and S7 (the
 * asymmetry itself: sidecar mode answered a VALUE for a language with no
 * connector while subprocess mode threw). S2, S3 and S4 are CONTROLS that hold
 * on both trees: everything accepted stays inside lib/connectors, a real
 * language still resolves, and an explicit `srvPath` is still honoured (the
 * documented escape).
 *
 * Run: node tests/sidecar-lang-authority.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const sidecar = require(path.join(ROOT, 'lib', 'sidecar'));
const compute = require(path.join(ROOT, 'lib', 'compute'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

const codeOf = (fn) => {
    try { fn(); return null; } catch (e) { return e && e.code; }
};

(async () => {
    console.log('\n🔒 SIDECAR LANGUAGE AUTHORITY (vant#814)\n');

    await pin('S1 a traversal in `lang` is refused before any path exists', async () => {
        for (const bad of ['../../../tmp/evil', '/etc/passwd', 'a/b', '..', 'julia\u0000']) {
            assert.strictEqual(codeOf(() => sidecar.buildSpec(bad)), 'VAF_PATH_BLOCKED',
                'buildSpec accepted ' + JSON.stringify(bad));
        }
    });

    await pin('S2 (control) every accepted language resolves INSIDE lib/connectors', async () => {
        // The invariant, not a blacklist: a plain name that is not a real
        // language ('prototype', 'constructor', 'no-such-lang') is harmless -
        // its derived path is contained and the file does not exist. What must
        // never happen is an ACCEPTED spec pointing outside the tree.
        const dir = path.resolve(ROOT, 'lib', 'connectors') + path.sep;
        for (const name of ['julia', 'python', 'node', 'prototype', 'constructor', 'no-such-lang', 'a'.repeat(32), '']) {
            let spec = null;
            try { spec = sidecar.buildSpec(name); } catch (e) { assert.ok(e.code, 'a refusal without a code for ' + JSON.stringify(name)); }
            if (spec) assert.ok(spec.srvPath.startsWith(dir), 'accepted ' + JSON.stringify(name) + ' -> ' + spec.srvPath);
        }
    });

    await pin('S3 (control) a real language still resolves inside lib/connectors', async () => {
        const spec = sidecar.buildSpec('julia');
        const dir = path.resolve(ROOT, 'lib', 'connectors') + path.sep;
        assert.ok(spec.srvPath.startsWith(dir), 'julia srv resolved outside lib/connectors: ' + spec.srvPath);
        assert.ok(spec.srvPath.endsWith('julia-srv.jl'), 'julia srv name moved: ' + spec.srvPath);
        // An unknown-but-SAFE name still builds an in-tree path (spawn fails
        // later, which is the old behaviour for a language with no srv).
        const unknown = sidecar.buildSpec('no-such-lang-xyz');
        assert.ok(unknown.srvPath.startsWith(dir), 'an unknown safe name escaped the tree: ' + unknown.srvPath);
    });

    await pin('S4 (control) an explicit srvPath is still the caller\'s own path', async () => {
        const spec = sidecar.buildSpec('node', { srvPath: '/tmp/custom-srv.jl' });
        assert.strictEqual(spec.srvPath, '/tmp/custom-srv.jl', 'the explicit escape was rewritten');
    });

    await pin('S5 the compiled-language table is own-property only (no raw TypeError)', async () => {
        assert.strictEqual(sidecar.buildCompiledSpec('__proto__'), null, '__proto__ produced a compiled spec');
        assert.strictEqual(sidecar.buildCompiledSpec('constructor'), null, 'constructor produced a compiled spec');
        const rust = sidecar.buildCompiledSpec('rust');
        assert.ok(rust && rust.lang === 'rust', 'a real compiled language stopped resolving');
    });

    await pin('S6 compute.evaluate never attempts a spawn for an unsafe language', async () => {
        const realSpawn = sidecar.spawnAndWait;
        const attempted = [];
        sidecar.spawnAndWait = async (spec) => {
            attempted.push(spec && spec.srvPath);
            throw new Error('stub: no spawn in a pin');
        };
        let code = null;
        try {
            await compute.evaluate('1', { lang: '../../../tmp/evil', mode: 'auto' });
        } catch (e) {
            code = e && e.code;
        } finally {
            sidecar.spawnAndWait = realSpawn;
        }
        assert.deepStrictEqual(attempted, [], 'a spawn was attempted for an attacker-named path: ' + JSON.stringify(attempted));
        assert.strictEqual(code, 'VAF_PATH_BLOCKED', 'the refusal code was ' + code);
    });

    await pin('S7 (control) an unknown-but-safe language is refused by the connector table', async () => {
        let code = null;
        try {
            await compute.evaluate('1', { lang: 'no-such-lang', mode: 'sidecar' });
        } catch (e) {
            code = e && e.code;
        }
        assert.strictEqual(code, 'VAF_INPUT_INVALID', 'unknown language answered ' + code);
    });

    console.log(`\n=== sidecar lang authority: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
