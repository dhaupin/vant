#!/usr/bin/env node
/**
 * Islands manifest prototype-safety pins (T1123-VANT-0J55P).
 *
 * The manifest is brain data. Island definitions are looked up by name in
 * `m.islands`, and a plain object lookup walks Object.prototype: `__proto__`
 * returned Object.prototype, `constructor` returned Object, and
 * updateTriggers('__proto__', ...) mutated Object.prototype process-wide.
 *
 * Pins:
 *   P1 inherited names are absent from getIsland()
 *   P2 invalid/inherited mutators answer E_ISLAND_NOT_FOUND and never mutate
 *      Object.prototype
 *   P3 a manifest file carrying an own "__proto__" row cannot pollute the
 *      runtime prototype or leak into reads/triggers
 *   P4 load() refuses an unsafe name with a typed code, status() answers absent
 *   P5 controls: legitimate create/get/update/enable/disable/delete still work
 *
 * Run: node tests/open-gap-islands-proto.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-islands-proto-'));
const PRIVATE = path.join(SANDBOX, 'models', 'private');
fs.mkdirSync(PRIVATE, { recursive: true });
process.chdir(SANDBOX);
process.env.VANT_BRAIN = 'islproto-' + process.pid.toString(36);

// The hostile manifest is written as raw text so JSON.parse creates an OWN
// "__proto__" data property rather than a prototype link.
fs.writeFileSync(path.join(PRIVATE, 'islands.json'), [
    '{',
    '  "version": "1.0",',
    '  "islands": {',
    '    "__proto__": {',
    '      "name": "Pwn",',
    '      "type": "static",',
    '      "source": "corpus",',
    '      "triggers": ["pwned"],',
    '      "enabled": true',
    '    }',
    '  },',
    '  "loaded": [],',
    '  "hydrated": []',
    '}',
    ''
].join('\n'));

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
if (sandbox.defaultSandbox && typeof sandbox.defaultSandbox.setCapabilities === 'function') {
    sandbox.defaultSandbox.setCapabilities({
        canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
    });
}

const islands = require(path.join(ROOT, 'lib', 'islands'));

// Snapshot Object.prototype before any island call: no pin may add or change a
// property on it.
const PROTO_BEFORE = Object.getOwnPropertyNames(Object.prototype).slice().sort();
const RUN = process.pid.toString(36) + Date.now().toString(36).slice(-4);
const GOOD = 'gap-island-' + RUN;

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        console.log('  \u2717 ' + name + (detail ? ': ' + detail : ''));
    }
}
function protoClean() {
    return JSON.stringify(Object.getOwnPropertyNames(Object.prototype).slice().sort()) === JSON.stringify(PROTO_BEFORE)
        && ({}).triggers === undefined
        && ({}).name === undefined;
}

(async () => {
    console.log('\n\ud83c\udfdd\ufe0f  ISLANDS PROTOTYPE SAFETY (T1123-VANT-0J55P)\n');

    // ---- P1: inherited names are not islands --------------------------------
    ok('P1a getIsland("__proto__") is null', islands.getIsland('__proto__') === null, String(islands.getIsland('__proto__')));
    ok('P1b getIsland("constructor") is null', islands.getIsland('constructor') === null, String(islands.getIsland('constructor')));
    ok('P1c getIsland("toString") is null', islands.getIsland('toString') === null, String(islands.getIsland('toString')));

    // ---- P2: mutators refuse without prototype pollution -------------------
    const invalidNames = ['__proto__', 'constructor', 'toString'];
    for (const method of ['updateTriggers', 'deleteIsland', 'enableIsland', 'disableIsland']) {
        for (const name of invalidNames) {
            const result = method === 'updateTriggers'
                ? islands[method](name, ['PWNED'])
                : islands[method](name);
            ok('P2 ' + method + '(' + name + ') answers E_ISLAND_NOT_FOUND',
                result && result.code === 'E_ISLAND_NOT_FOUND'
                && result.error === 'Island not found: ' + name,
                JSON.stringify(result));
        }
    }
    ok('P2b Object.prototype is unchanged after invalid mutators', protoClean(),
        JSON.stringify(Object.getOwnPropertyNames(Object.prototype).slice().sort()));

    // ---- P3: hostile manifest data cannot pollute or leak ------------------
    const available = islands.getAvailable();
    ok('P3a getAvailable omits the hostile __proto__ row',
        Array.isArray(available) && !available.some((row) => row.key === '__proto__'),
        JSON.stringify(available.map((r) => r.key)));
    ok('P3b findTriggers omits the hostile __proto__ row',
        !islands.findTriggers('pwned').includes('__proto__'),
        JSON.stringify(islands.findTriggers('pwned')));
    const manifest = await islands.getManifest();
    ok('P3c getManifest islands has no own __proto__ row',
        !Object.prototype.hasOwnProperty.call(manifest.islands, '__proto__')
        && manifest.islands['__proto__'] === undefined,
        JSON.stringify(Object.keys(manifest.islands)));
    const exported = islands.exportAll();
    ok('P3d exportAll omits the hostile __proto__ row',
        !Object.prototype.hasOwnProperty.call(exported.islands, '__proto__'),
        JSON.stringify(Object.keys(exported.islands)));
    ok('P3e Object.prototype is still unchanged after manifest reads', protoClean(),
        JSON.stringify(Object.getOwnPropertyNames(Object.prototype).slice().sort()));

    // ---- P4: unsafe name validation on load/status/create ------------------
    let threw = null;
    try { await islands.load('__proto__'); } catch (e) { threw = e; }
    ok('P4a load("__proto__") throws a typed refusal',
        !!threw && typeof threw.code === 'string' && threw.code.length > 0,
        threw ? (threw.code || threw.message) : 'no throw');
    const st = await islands.status('__proto__');
    ok('P4b status("__proto__") answers absent', st && st.exists === false && st.populated === false, JSON.stringify(st));
    let createThrew = null;
    try { islands.createIsland('__proto__', { type: 'static' }); } catch (e) { createThrew = e; }
    ok('P4c createIsland("__proto__") refuses typed',
        !!createThrew && createThrew.code === 'VAF_INPUT_INVALID',
        createThrew ? (createThrew.code || createThrew.message) : 'no throw');

    // ---- P5: controls for legitimate islands -------------------------------
    const made = islands.createIsland(GOOD, { type: 'static', triggers: ['Alpha'] });
    ok('P5a legitimate createIsland still works', made && !made.error && made.name === GOOD, JSON.stringify(made));
    const got = islands.getIsland(GOOD);
    ok('P5b legitimate getIsland still reads the definition',
        !!got && got.type === 'static' && got.source === 'corpus', JSON.stringify(got));
    const upd = islands.updateTriggers(GOOD, ['Beta']);
    const gotAfter = islands.getIsland(GOOD);
    ok('P5c legitimate updateTriggers still updates the row',
        upd && !upd.error && gotAfter && JSON.stringify(gotAfter.triggers) === JSON.stringify(['beta']),
        JSON.stringify({ upd, triggers: gotAfter && gotAfter.triggers }));
    const dis = islands.disableIsland(GOOD);
    ok('P5d legitimate disableIsland works', dis && dis.enabled === false && islands.getIsland(GOOD).enabled === false, JSON.stringify(dis));
    const en = islands.enableIsland(GOOD);
    ok('P5e legitimate enableIsland works', en && en.enabled === true && islands.getIsland(GOOD).enabled === true, JSON.stringify(en));
    const del = islands.deleteIsland(GOOD);
    ok('P5f legitimate deleteIsland removes the row', del && del.deleted === true && islands.getIsland(GOOD) === null, JSON.stringify(del));
    ok('P5g Object.prototype is unchanged after legitimate operations', protoClean(),
        JSON.stringify(Object.getOwnPropertyNames(Object.prototype).slice().sort()));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
})().catch((e) => {
    console.error('  \u2717 suite crashed: ' + (e && e.stack || e));
    process.exitCode = 1;
}).finally(() => {
    try { process.chdir(ROOT); } catch (e) { /* best effort */ }
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});
