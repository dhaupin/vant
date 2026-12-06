#!/usr/bin/env node
/**
 * Round 55 pins - `vaf.check(obj)` validated a bare object as an empty string.
 *
 * Measured pre-fix:
 *   check({a:1}, {type:'object'})                    -> THREW VAF_REQUIRED_FIELD
 *       (the ctx extraction collapsed the object to `''`, so the present
 *       object read as a missing required field)
 *   check({a:1}, {required:false})                    -> true, validating NOTHING
 *       (the worst half: an object silently passed as an empty string)
 *   check({a:1})                                      -> THREW VAF_TOO_SHORT
 *       (a misleading "too short" for an object on the string lane)
 *
 * The law these pins grade: an object that is not a ctx wrapper is either the
 * object (when `type:'object'` is asked for) or a named type refusal - it is
 * never validated as `''`, and its depth/keys/arrays are still checked.
 *
 * Run: node tests/audit-round55-vafobject.test.js
 */

'use strict';

const vaf = require('../lib/vaf');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
/** Run and answer {ok, code}; never let a throw escape the harness. */
function verdict(fn) {
    try { fn(); return { ok: true, code: null }; }
    catch (e) { return { ok: false, code: e && e.code ? e.code : 'NO_CODE' }; }
}
const CODES = require('../lib/error').CODES;

console.log('\n=== round 55 vaf: an object is not an empty string ===\n');

check('V55-1 a bare object on the object lane is valid (was "ctx.input is required")', () => {
    const v = verdict(() => vaf.check({ a: 1 }, { type: 'object' }));
    assert(v.ok === true, 'a present object was refused: ' + v.code);
});

check('V55-2 an empty object is present, not a missing required field', () => {
    const v = verdict(() => vaf.check({}, { type: 'object' }));
    assert(v.ok === true, 'an empty object was refused: ' + v.code);
});

check('V55-3 a bare object no longer passes by validating an empty string', () => {
    // Pre-fix with required:false this answered true while checking nothing.
    const key = 'k'.repeat(201); // object KEYS are bounded at 200 by validateObject
    const v = verdict(() => vaf.check({ [key]: 1 }, { type: 'object', required: false }));
    assert(v.ok === false, 'an over-long object key was accepted (the object was never walked)');
    assert(v.code === CODES.VAF_TOO_LONG, 'wrong refusal for an over-long key: ' + v.code);
});

check('V55-4 an object payload carrying its own `name` field is still the object', () => {
    // Pre-fix this collapsed to the string 'payload-name' and passed.
    const key = 'k'.repeat(201);
    const v = verdict(() => vaf.check({ name: 'payload-name', [key]: 1 }, { type: 'object' }));
    assert(v.ok === false, 'the object was collapsed to its name field and never walked');
    assert(v.code === CODES.VAF_TOO_LONG, 'wrong refusal: ' + v.code);
});

check('V55-5 a bare object on the default (string) lane is a named type refusal', () => {
    // Pre-fix: VAF_TOO_SHORT ("too short") or, with required:false, true.
    const v = verdict(() => vaf.check({ a: 1 }));
    assert(v.ok === false, 'an object was accepted by the string lane');
    assert(v.code === CODES.VAF_TYPE_INVALID, 'expected VAF_TYPE_INVALID, got ' + v.code);
    const quiet = verdict(() => vaf.check({ a: 1 }, { required: false }));
    assert(quiet.ok === false && quiet.code === CODES.VAF_TYPE_INVALID,
        'required:false let an object pass the string lane: ' + quiet.code);
});

check('V55-6 an oversized array inside a bare object is still refused', () => {
    const v = verdict(() => vaf.check({ a: new Array(200000) }, { type: 'object' }));
    assert(v.ok === false && v.code === CODES.VAF_ARRAY_TOO_LARGE,
        'the object was not walked for array bounds: ' + v.code);
});

check('V55-7 CONTROL: the ctx form still extracts its payload (and still refuses)', () => {
    const okCtx = verdict(() => vaf.check({ input: { a: 1 } }, { type: 'object' }));
    assert(okCtx.ok === true, 'the ctx form stopped working: ' + okCtx.code);
    const badCtx = verdict(() => vaf.check({ input: { ['k'.repeat(201)]: 1 } }, { type: 'object' }));
    assert(badCtx.ok === false && badCtx.code === CODES.VAF_TOO_LONG,
        'the ctx form stopped walking its payload: ' + badCtx.code);
});

check('V55-8 CONTROL: a lone `name` on the string lane is still the input', () => {
    const v = verdict(() => vaf.check({ name: 'agent-1' }, { type: 'string' }));
    assert(v.ok === true, 'the name-as-input ctx form broke: ' + v.code);
});

console.log('\n=== round 55 vaf object: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
