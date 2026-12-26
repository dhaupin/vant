#!/usr/bin/env node
/**
 * VAF path/file truth.
 *
 * The path and file validation branches used to skip missing, empty and
 * non-string values (only truthy input reached the checks), so:
 *   - check(undefined, { type: 'path', required: true }) returned true
 *   - check(123, { type: 'path' }) returned true
 *   - check(123, { type: 'file' }) threw a raw TypeError
 *   - validateSafePath(123) threw a raw ERR_INVALID_ARG_TYPE
 *   - checkPathTraversal(123) answered { blocked: false }
 *
 * Path/file values must now be strings; required blanks refuse typed
 * VAF_REQUIRED_FIELD, wrong types refuse VAF_TYPE_INVALID, and the direct
 * path helpers fail closed instead of passing or crashing.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const vaf = require(path.join(ROOT, 'lib', 'vaf'));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function verdict(fn) {
    try {
        return { ok: true, value: fn() };
    } catch (e) {
        return { ok: false, code: e && e.code, message: e && e.message, name: e && e.constructor && e.constructor.name };
    }
}

test('V1 required missing/blank path and file values refuse VAF_REQUIRED_FIELD', () => {
    for (const input of [undefined, null, '', '   ']) {
        for (const type of ['path', 'file']) {
            const v = verdict(() => vaf.check(input, { type, required: true, name: 'probe' }));
            assert.strictEqual(v.ok, false, type + ' ' + JSON.stringify(input) + ' was accepted');
            assert.strictEqual(v.code, 'VAF_REQUIRED_FIELD', type + ' wrong code: ' + v.code);
        }
    }
});

test('V2 optional missing path and file values still pass', () => {
    for (const input of [undefined, null, '']) {
        for (const type of ['path', 'file']) {
            assert.strictEqual(vaf.check(input, { type, required: false }), true,
                type + ' optional ' + JSON.stringify(input) + ' was refused');
        }
    }
});

test('V3 non-string path and file values refuse typed VAF_TYPE_INVALID without raw TypeError', () => {
    for (const input of [123, 0, true, false, {}, []]) {
        for (const type of ['path', 'file']) {
            const v = verdict(() => vaf.check(input, { type }));
            assert.strictEqual(v.ok, false, type + ' accepted ' + JSON.stringify(input));
            assert.strictEqual(v.code, 'VAF_TYPE_INVALID', type + ' wrong code: ' + v.code + ' (' + v.message + ')');
            assert.notStrictEqual(v.name, 'TypeError', type + ' threw a raw TypeError: ' + v.message);
        }
    }
});

test('V4 valid path and file values still pass', () => {
    assert.strictEqual(vaf.check('notes/file.md', { type: 'path' }), true);
    assert.strictEqual(vaf.check('notes/file.md', { type: 'file' }), true);
    assert.strictEqual(vaf.check('safe.txt', { type: 'file', required: false }), true);
});

test('V5 blocked extension and traversal still refuse with their own codes', () => {
    const ext = verdict(() => vaf.check('run.exe', { type: 'file' }));
    assert.strictEqual(ext.ok, false, 'blocked extension was accepted');
    assert.strictEqual(ext.code, 'VAF_FILE_TYPE');
    const trav = verdict(() => vaf.check('../etc/passwd', { type: 'path' }));
    assert.strictEqual(trav.ok, false, 'traversal path was accepted');
    assert.strictEqual(trav.code, 'SECURITY_PATH_TRAVERSAL');
});

test('V6 checkPathTraversal fails closed for non-strings', () => {
    for (const input of [123, 0, false, NaN, 0n, true, {}, [], null, undefined]) {
        const r = vaf.checkPathTraversal(input);
        assert.strictEqual(r.blocked, true, 'non-string ' + String(input) + ' was not blocked');
    }
    assert.strictEqual(vaf.checkPathTraversal('notes/file.md').blocked, false);
});

test('V7 validateSafePath refuses non-strings typed instead of raw ERR_INVALID_ARG_TYPE', () => {
    for (const input of [123, 0, false, NaN, 0n, true, {}, []]) {
        const v = verdict(() => vaf.validateSafePath(input, process.cwd()));
        assert.strictEqual(v.ok, false, 'non-string ' + String(input) + ' was accepted');
        assert.strictEqual(v.code, 'VAF_TYPE_INVALID', 'wrong code: ' + v.code + ' (' + v.message + ')');
        assert.notStrictEqual(v.name, 'TypeError');
    }
    assert.strictEqual(vaf.validateSafePath('notes/file.md', process.cwd()), true);
    assert.strictEqual(vaf.validateSafePath(undefined, process.cwd()), true);
});

test('V8 checkFileExtension fails closed for non-strings without a raw TypeError', () => {
    for (const bad of [123, 0, false, NaN, 0n, {}, []]) {
        const r = vaf.checkFileExtension(bad);
        assert.strictEqual(r.blocked, true, 'non-string ' + String(bad) + ' was not blocked');
    }
    assert.strictEqual(vaf.checkFileExtension('safe.txt').blocked, false);
    assert.strictEqual(vaf.checkFileExtension('').blocked, false);
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
process.exit(failed > 0 ? 1 : 0);
