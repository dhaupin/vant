#!/usr/bin/env node
/**
 * Foreign-pack acceptance pins (T1008-VANT-7XM88).
 *
 * Another repo hands you a pack: mycelium ships `packs/public/mycelium-content`
 * (pack.json + index.mjs, `implements: packstruct@1`). Our gate refused the
 * obvious invocation - `packstruct lint <pack-dir>` answers "pass the packs
 * ROOT" - and its `--deep` mode IMPORTS the entry module, so pointing it at a
 * pack we did not write runs that pack's top-level code here.
 *
 * `scripts/accept-foreign-pack.js` normalizes the shape and refuses to probe
 * without consent. These pins grade both halves.
 *
 *   P1  a single pack directory (the shape a foreign repo hands you) is accepted
 *   P2  a packs root is accepted (control)
 *   P3  a manifest naming another spec is refused E_PACK_SPEC
 *   P4  --deep without --allow-code is refused, and the entry module is NOT run
 *   P5  a directory that is neither shape is refused E_PACK_SHAPE
 *   P6  this repo's own packs pass through the same path (cross-check)
 *   P7  a manifest with no name is refused E_PACK_MANIFEST
 *
 * Run: node tests/foreign-pack.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'accept-foreign-pack.js');
const accept = require(SCRIPT);

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; failures.push(name); console.log('  \u2717 ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-foreign-pack-'));

function run(args) {
    try {
        return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 120000 }) };
    } catch (e) {
        return { code: e.status === undefined ? -1 : e.status, out: String(e.stdout || ''), err: String(e.stderr || '') };
    }
}

/** A synthetic pack in the packstruct@1 shape. The entry leaves a marker. */
function makePack(dir, { name = 'foreign-check', implementsSpec = 'packstruct@1', marker = null, manifestName = true } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { schemaVersion: 1, name, description: 'a foreign pack', version: '1.0.0', entry: 'index.mjs' };
    if (!manifestName) delete manifest.name;
    if (implementsSpec !== null) manifest.implements = implementsSpec;
    fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify(manifest, null, 2));
    const body = marker
        ? `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran')\n`
        : '';
    fs.writeFileSync(path.join(dir, 'index.mjs'),
        `${body}export default { checks: [{ id: 'noop', description: 'nothing', run: () => [] }] }\n`);
    return dir;
}

console.log('\n\ud83d\udce6 FOREIGN PACKS (T1008)\n');

{
    const single = makePack(path.join(TMP, 'public', 'foreign-check'));
    const r = run([single]);
    ok('P1 a single pack directory is accepted (the shape a foreign repo hands you)',
        r.code === 0 && /ACCEPTED/.test(r.out), r.out + r.err);

    const rootRun = run([path.join(TMP)]);
    ok('P2 a packs root is accepted (control)', rootRun.code === 0 && /ACCEPTED/.test(rootRun.out), rootRun.out + rootRun.err);

    const otherSpec = makePack(path.join(TMP, 'spec', 'public', 'other-spec'), { implementsSpec: 'packstruct@9' });
    const specRun = run([otherSpec]);
    ok('P3 a manifest naming another spec is refused E_PACK_SPEC',
        specRun.code === 1 && /E_PACK_SPEC/.test(specRun.err), specRun.out + specRun.err);

    // P4: the probe must not run a foreign pack's code without consent.
    const marker = path.join(TMP, 'probe-ran.txt');
    const probing = makePack(path.join(TMP, 'probe', 'public', 'probe-check'), { marker });
    const deepRun = run([probing, '--deep']);
    ok('P4 --deep without --allow-code is refused E_PACK_PROBE_NEEDS_CONSENT',
        deepRun.code === 1 && /E_PACK_PROBE_NEEDS_CONSENT/.test(deepRun.err), deepRun.out + deepRun.err);
    ok('P4b the foreign entry module was NOT executed',
        fs.existsSync(marker) === false, 'marker exists: ' + marker);

    const neither = path.join(TMP, 'not-a-pack');
    fs.mkdirSync(neither, { recursive: true });
    const shapeRun = run([neither]);
    ok('P5 a directory that is neither shape is refused E_PACK_SHAPE',
        shapeRun.code === 1 && /E_PACK_SHAPE/.test(shapeRun.err), shapeRun.out + shapeRun.err);

    const own = run([path.join(ROOT, 'packs')]);
    ok('P6 this repo\'s own packs pass through the same path (cross-check)',
        own.code === 0 && /ACCEPTED/.test(own.out), own.out + own.err);

    const nameless = makePack(path.join(TMP, 'nameless', 'public', 'nameless'), { manifestName: false });
    const nameRun = run([nameless]);
    ok('P7 a manifest with no name is refused E_PACK_MANIFEST',
        nameRun.code === 1 && /E_PACK_MANIFEST/.test(nameRun.err), nameRun.out + nameRun.err);

    // The pure halves, so the shapes are pinned and not only the CLI text.
    ok('P8 shapeOf reads both shapes and neither',
        accept.shapeOf(single) === 'pack' &&
        accept.shapeOf(path.join(TMP)) === 'root' &&
        accept.shapeOf(neither) === null);
    const normalized = accept.normalize(single);
    ok('P9 normalize wraps a single pack into a packs root and cleans up after itself',
        normalized.shape === 'pack' && fs.existsSync(path.join(normalized.root, 'public')) && normalized.temp,
        JSON.stringify(normalized));
    if (normalized.temp) fs.rmSync(normalized.temp, { recursive: true, force: true });

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* temp */ }
    console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        console.error('failed: ' + failures.join(', '));
        process.exit(1);
    }
}
