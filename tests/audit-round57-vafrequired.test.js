#!/usr/bin/env node
/**
 * Round 57 pins - `vaf.check` silently coerced an ARRAY `required` to `true`.
 *
 * Measured pre-fix:
 *   check({b:1}, {type:'object', required:['a']})  -> true   (no `a`, still valid)
 *   check({},    {type:'object', required:['a']})  -> true   (nothing to check)
 *   check('hi',  {required:['a']})                 -> true   (array ignored)
 *
 * `required` is documented as a boolean, so a caller writing the JSON-schema
 * spelling expected per-field requirements and got a silent pass: the array is
 * truthy, so the only check (`required && !input`) never fired and no field was
 * ever looked at.
 *
 * The law these pins grade: a non-empty array on the object lane is a real
 * per-field contract (each named field present and non-empty, all missing ones
 * named in the refusal), the boolean forms keep their blanket meaning exactly,
 * and the array form on any other lane is a typed refusal rather than a
 * coercion. An empty array states "no field is required".
 *
 * Run: node tests/audit-round57-vafrequired.test.js
 */

'use strict';

const vaf = require('../lib/vaf');
const CODES = require('../lib/error').CODES;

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
/** Run and answer {ok, code, message}; never let a throw escape the harness. */
function verdict(fn) {
    try { fn(); return { ok: true, code: null, message: '' }; }
    catch (e) { return { ok: false, code: e && e.code ? e.code : 'NO_CODE', message: (e && e.message) || '' }; }
}

console.log('\n=== round 57 vaf: an array `required` means fields ===\n');

check('V57-1 a missing required FIELD is refused by name (was a silent pass)', () => {
    const v = verdict(() => vaf.check({ b: 1 }, { type: 'object', required: ['a'] }));
    assert(v.ok === false, 'a payload without the required field was accepted');
    assert(v.code === CODES.VAF_REQUIRED_FIELD, 'wrong code: ' + v.code);
    assert(/\ba\b/.test(v.message), 'the refusal did not name the missing field: ' + v.message);
});

check('V57-2 a present required field is valid (control)', () => {
    const v = verdict(() => vaf.check({ a: 1, b: 2 }, { type: 'object', required: ['a'] }));
    assert(v.ok === true, 'a satisfying payload was refused: ' + v.code);
});

check('V57-3 a blank / whitespace required field is missing, not present', () => {
    const blank = verdict(() => vaf.check({ a: '' }, { type: 'object', required: ['a'] }));
    assert(blank.ok === false && blank.code === CODES.VAF_REQUIRED_FIELD, 'an empty string satisfied a required field');
    const spaces = verdict(() => vaf.check({ a: '   ' }, { type: 'object', required: ['a'] }));
    assert(spaces.ok === false && spaces.code === CODES.VAF_REQUIRED_FIELD, 'a whitespace string satisfied a required field');
    const nulled = verdict(() => vaf.check({ a: null }, { type: 'object', required: ['a'] }));
    assert(nulled.ok === false && nulled.code === CODES.VAF_REQUIRED_FIELD, 'null satisfied a required field');
});

check('V57-4 every missing field is named at once', () => {
    const v = verdict(() => vaf.check({ b: 1 }, { type: 'object', required: ['a', 'c'] }));
    assert(v.ok === false && v.code === CODES.VAF_REQUIRED_FIELD, 'wrong verdict: ' + v.code);
    assert(/\ba\b/.test(v.message) && /\bc\b/.test(v.message), 'not all missing fields were named: ' + v.message);
});

check('V57-5 absent input names its required fields (was `{}` -> true)', () => {
    const empty = verdict(() => vaf.check({}, { type: 'object', required: ['a'] }));
    assert(empty.ok === false && empty.code === CODES.VAF_REQUIRED_FIELD, 'an empty object satisfied a field contract');
    const none = verdict(() => vaf.check(null, { type: 'object', required: ['a'] }));
    assert(none.ok === false && none.code === CODES.VAF_REQUIRED_FIELD, 'a null payload satisfied a field contract');
    assert(/\ba\b/.test(none.message), 'the refusal did not name the field: ' + none.message);
});

check('V57-6 an empty array states no requirement (not a blanket require)', () => {
    const v = verdict(() => vaf.check({ b: 1 }, { type: 'object', required: [] }));
    assert(v.ok === true, 'an empty required array refused a valid object: ' + v.code);
});

check('V57-7 CONTROL: required:true keeps its blanket meaning', () => {
    const missing = verdict(() => vaf.check(null, { type: 'object', required: true }));
    assert(missing.ok === false && missing.code === CODES.VAF_REQUIRED_FIELD, 'required:true stopped refusing an absent object');
    const present = verdict(() => vaf.check({ b: 1 }, { type: 'object', required: true }));
    assert(present.ok === true, 'required:true refused a present object: ' + present.code);
});

check('V57-8 CONTROL: required:false still allows an absent object', () => {
    const v = verdict(() => vaf.check(null, { type: 'object', required: false }));
    assert(v.ok === true, 'required:false refused an absent object: ' + v.code);
});

check('V57-9 the array form on a non-object lane is a typed refusal, never a silent pass', () => {
    const v = verdict(() => vaf.check('hello', { required: ['a'] }));
    assert(v.ok === false, 'the string lane silently accepted a per-field requirement');
    assert(v.code === CODES.VAF_INPUT_INVALID, 'wrong code: ' + v.code);
    assert(/object/.test(v.message), 'the refusal did not point at the object lane: ' + v.message);
});

check('V57-10 the ctx form honours per-field requirements too', () => {
    const bad = verdict(() => vaf.check({ input: { b: 1 }, operation: 'ctx' }, { type: 'object', required: ['a'] }));
    assert(bad.ok === false && bad.code === CODES.VAF_REQUIRED_FIELD, 'the ctx payload skipped its field contract');
    assert(/\ba\b/.test(bad.message), 'the ctx refusal did not name the field: ' + bad.message);
    const good = verdict(() => vaf.check({ input: { a: 1 }, operation: 'ctx' }, { type: 'object', required: ['a'] }));
    assert(good.ok === true, 'the ctx form refused a satisfying payload: ' + good.code);
});

console.log('\n=== round 57 vaf required: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
