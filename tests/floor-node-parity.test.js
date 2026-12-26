#!/usr/bin/env node
/**
 * The wall runs on more than the node the dev box has.
 *
 * `floor` (the declared minimum, currently 20.19) and `ceiling-wall` (the
 * newest) run the FULL suite wall. Node's own type stripping arrived in 22.18,
 * so a suite that leans on it — by importing a `.ts` file directly or by
 * spawning a child with `--experimental-strip-types` — is green on the dev box
 * and red on the floor. That is exactly what happened: main's floor lane stayed
 * red for a week while every PR and staging lane stayed green, because the
 * floor only runs on a push to main.
 *
 * Pins:
 *   F1 a staged mirror importing a sibling `.ts` (with or without the
 *      extension) and a `.cjs` resolves (the loader's specifier rewrite,
 *      measured on the node running this suite)
 *   F2 no suite spawns a child with `--experimental-strip-types`
 *   F3 no suite imports a `.ts` path directly; `tests/import-ts.js` is the door
 *
 * Run: node tests/floor-node-parity.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stageTypeScript } = require('./import-ts');

const ROOT = path.resolve(__dirname, '..');
const TESTS = path.join(ROOT, 'tests');

let passed = 0, failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function suiteFiles() {
    return fs.readdirSync(TESTS)
        .filter((f) => f.endsWith('.js'))
        .filter((f) => f !== 'import-ts.js')
        .filter((f) => f !== 'floor-node-parity.test.js')
        .map((f) => path.join(TESTS, f));
}

(async () => {
    console.log('\n=== floor node parity (the wall must run on the oldest node) ===\n');

    await test('F1: a staged mirror resolves a sibling .ts and a .cjs import', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-parity-pin-'));
        try {
            fs.writeFileSync(path.join(dir, 'helper.cjs'),
                'exports.tag = (s) => "cjs:" + s;\n');
            fs.writeFileSync(path.join(dir, 'inner.ts'),
                'export interface Tag { value: string }\nexport function wrap(t: Tag): string { return "<" + t.value + ">"; }\n');
            fs.writeFileSync(path.join(dir, 'bare.ts'),
                'export function bare(v: string): string { return "[" + v + "]"; }\n');
            fs.writeFileSync(path.join(dir, 'outer.ts'),
                'import { wrap } from "./inner.ts";\n' +
                'import { bare } from "./bare";\n' +
                'import { tag } from "./helper.cjs";\n' +
                'export function shout(v: string): string { return tag(wrap({ value: bare(v) })); }\n');

            const staged = stageTypeScript(path.join(dir, 'outer.ts'));
            try {
                const mod = await import(staged.url);
                assert.strictEqual(mod.shout('x'), 'cjs:<[x]>');
            } finally {
                staged.cleanup();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('F2: no suite spawns a child with --experimental-strip-types', () => {
        const flag = /['"]--experimental-strip-types['"]/;
        const offenders = suiteFiles().filter((f) => flag.test(fs.readFileSync(f, 'utf8')));
        assert.deepStrictEqual(offenders.map((f) => path.basename(f)), [],
            'the floor node has no type stripping; stage the file through tests/import-ts.js instead');
    });

    await test('F3: no suite imports a .ts path directly', () => {
        const direct = /(?:pathToFileURL\s*\([^)]*\.ts['"`])|(?:import\s*\(\s*['"`][^'"`]*\.ts['"`])/;
        const offenders = suiteFiles().filter((f) => direct.test(fs.readFileSync(f, 'utf8')));
        assert.deepStrictEqual(offenders.map((f) => path.basename(f)), [],
            'load TypeScript through tests/import-ts.js so the floor node can run the suite');
    });

    console.log(`\n=== floor node parity: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
