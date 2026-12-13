#!/usr/bin/env node
/**
 * Traveler bounds are per-version PROFILES, not module constants (vant#562).
 *
 * THE DEFECT, measured on the pre-fix tree:
 *
 *   T.profile                          -> undefined (no way to read a bound)
 *   mint({tr:'tr/9'}).tr               -> 'tr/1'   (the caller's version was DROPPED)
 *   shapeRefusalFor({profile:'tr/0', tr:'tr/1'}) -> null (label ignored)
 *
 * So a packet could declare a version whose bounds this module had never
 * agreed to, and the tree silently re-versioned it instead of refusing.
 *
 * THE FIX: PROFILES is a frozen table keyed by `tr`; `profile(version)`
 * resolves a row or refuses typed (E_TRAVELER_PROFILE); `mint` honours a named
 * `tr` or refuses; a carried policy is graded against ITS version's ceiling;
 * a carried `profile` label may only restate its `tr`.
 *
 * DISCRIMINATION, stated honestly. P3 and P6 are behavioural: both fail on the
 * pre-fix tree (a dropped version and an ignored label). P1/P2/P7/P8 are
 * controls or shape guards that hold on both trees - they are here to prove the
 * table did not move a default. P4/P5 pin the compat row; they cannot
 * discriminate on their own because the two rows hold the same numbers today
 * (no separate tr/0 bound was ever recorded - the docs say so).
 *
 * Run: node tests/traveler-policy-bounds.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const T = require(path.join(ROOT, 'lib', 'traveler'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}
const FIXED = 1765000000000;

console.log('\n\u23f1  TRAVELER POLICY PROFILES (#562)\n');

// ---------------------------------------------------------------- P1 ---
// CONTROL: the tr/1 row IS the value the module shipped as constants.
{
    const p = T.profile('tr/1');
    ok('P1 control: profile(tr/1) carries the shipped bounds (512 steps, 524288 bytes, refuse)',
        p.maxSteps === 512 && p.maxBytes === 524288 && p.onExpire === 'refuse'
        && T.TRAVEL_STEP_MAX === p.maxSteps && T.TRAVEL_MAX_CTEXT === p.maxBytes,
        JSON.stringify(p));
    ok('P1b the row is frozen, and so is the table',
        Object.isFrozen(p) && Object.isFrozen(T.PROFILES));
    let refused = false;
    try { T.PROFILES['tr/1'].maxSteps = 1; } catch (e) { refused = true; }   // strict mode throws on a frozen object
    ok('P1c a write to the row cannot lower the bound (it refuses or is a no-op)',
        T.profile('tr/1').maxSteps === 512, JSON.stringify({ refused, after: T.profile('tr/1').maxSteps }));
}

// ---------------------------------------------------------------- P2 ---
// The tr/0 row exists (compat), and the docs' honest statement holds: the two
// rows are the same numbers today.
{
    const a = T.profile('tr/0');
    ok('P2 profile(tr/0) resolves (a packet in flight under the old version still has bounds)',
        a && a.maxSteps === 512 && a.maxBytes === 524288 && a.onExpire === 'refuse',
        JSON.stringify(a));
    ok('P2b tr/0 and tr/1 hold the same bounds today (recorded fact, not an invented history)',
        JSON.stringify(a) === JSON.stringify(T.profile('tr/1')));
}

// ---------------------------------------------------------------- P3 ---
// An unknown version refuses typed instead of being re-versioned.
{
    const lookup = codeOf(() => T.profile('tr/9'));
    const minted = codeOf(() => T.mint({ from: 'qa-a', slots: { title: 'x' }, tr: 'tr/9' }));
    ok('P3 profile() of an unknown version refuses E_TRAVELER_PROFILE',
        lookup === 'E_TRAVELER_PROFILE', String(lookup));
    ok('P3b mint({tr:"tr/9"}) refuses instead of silently minting tr/1',
        minted === 'E_TRAVELER_PROFILE', String(minted));
    const modern = T.mint({ from: 'qa-a', slots: { title: 'x' }, now: FIXED });
    ok('P3c control: a default mint is still tr/1 and verifies',
        modern.tr === 'tr/1' && T.verify(modern).ok === true);
}

// ---------------------------------------------------------------- P4 ---
// Compat: a tr/0 packet is mintable and still verifies.
{
    const old = T.mint({ from: 'qa-a', slots: { title: 'old' }, now: FIXED, tr: 'tr/0' });
    const v = T.verify(old);
    ok('P4 a tr/0 packet is minted as tr/0 and still verifies (compat path intact)',
        old.tr === 'tr/0' && v.ok === true && old.policy === undefined,
        JSON.stringify({ tr: old.tr, verify: v }));
}

// ---------------------------------------------------------------- P5 ---
// The ceiling is the packet's OWN row.
{
    const legal = T.mint({ from: 'qa-a', slots: { title: 'cap' }, now: FIXED, tr: 'tr/0', policy: { maxSteps: 512 } });
    const wide = codeOf(() => T.mint({ from: 'qa-a', slots: { title: 'cap' }, tr: 'tr/0', policy: { maxSteps: 513 } }));
    ok('P5 a tr/0 packet is graded by the tr/0 ceiling: 512 lands, 513 refuses E_TRAVELER_POLICY',
        legal.policy.maxSteps === 512 && wide === 'E_TRAVELER_POLICY', String(wide));
    const wideBytes = codeOf(() => T.mint({ from: 'qa-a', slots: { title: 'cap' }, policy: { maxBytes: 524289 } }));
    ok('P5b the byte ceiling refuses one byte over', wideBytes === 'E_TRAVELER_POLICY', String(wideBytes));
}

// ---------------------------------------------------------------- P6 ---
// A profile LABEL may only restate its version.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'label' }, now: FIXED });
    const forged = JSON.parse(JSON.stringify(t));
    forged.profile = 'tr/0';
    const shape = T.shapeRefusalFor(forged);
    ok('P6 a record carrying profile:tr/0 under tr:tr/1 refuses E_TRAVELER_PROFILE',
        shape && shape.code === 'E_TRAVELER_PROFILE', JSON.stringify(shape && { code: shape.code, message: shape.message }));
    const agreeing = JSON.parse(JSON.stringify(t));
    agreeing.profile = 'tr/1';
    ok('P6b control: a label that AGREES with tr is accepted',
        T.shapeRefusalFor(agreeing) === null);
}

// ---------------------------------------------------------------- P7 ---
// CONTROL: the carried-packet law still works through the table.
{
    const tight = T.mint({ from: 'qa-a', slots: { title: 'tight' }, now: FIXED, policy: { maxSteps: 1 } });
    const second = codeOf(() => T.advance(tight, { op: 'hop', by: 'qa-b' }));
    ok('P7 control: a tightened maxSteps is still enforced at the next hop (E_TRAVELER_STEP)',
        second === 'E_TRAVELER_STEP', String(second));
    const noPolicy = T.mint({ from: 'qa-a', slots: { title: 'plain' }, now: FIXED });
    const p = T.policyFor(noPolicy);
    ok('P7b control: a packet with no policy reports the tr/1 row as defaults',
        p.defaults === true && p.maxSteps === 512 && p.maxBytes === 524288 && p.deadline === null,
        JSON.stringify(p));
}

// ---------------------------------------------------------------- P8 ---
// normalizePolicy says which row it filled in.
{
    const n = T.normalizePolicy({ deadline: null }, 'tr/0');
    ok('P8 normalizePolicy fills a named version row', n.maxSteps === 512 && n.onExpire === 'refuse', JSON.stringify(n));
    const bad = codeOf(() => T.normalizePolicy({}, 'tr/9'));
    ok('P8b normalizePolicy refuses an unknown version typed', bad === 'E_TRAVELER_PROFILE', String(bad));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
