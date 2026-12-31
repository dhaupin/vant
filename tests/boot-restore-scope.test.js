#!/usr/bin/env node
/**
 * An automatic boot restore never adopts a foreign tree - `node tests/boot-restore-scope.test.js`
 *
 * THE FINDING (round 438, measured on a `npm pack` install): two first-run
 * commands answered "does this install adopt the maintainer's dev brain?"
 * differently.
 *
 *   vant start     seeds a starter brain (bin/start.js) and never reaches the
 *                  restore: the seed makes _checkPrivateBrain() true and boot's
 *                  horcrux step is guarded on it (lib/boot.js).
 *   vant headless  boots with no private brain and restored the SHIPPED stone
 *                  whole: 1001 files across 19 brain directories, including two
 *                  plaintext config.json files carrying the dev relay gate key.
 *
 * The stones are full captures of the tree that minted them, so "restore the
 * stone" and "adopt someone else's 18 brains" were the same code path. The fix
 * is the scope rule below: an AUTOMATIC restore may land brains the install
 * already has, and a payload naming a brain outside the stack is a foreign
 * tree that only the explicit command (`vant horcrux restore <stone> <pw>`)
 * may land.
 *
 * DISCRIMINATION, stated honestly: `_restoreScopeVerdict` is new, so B1-B4
 * cannot fail against a pre-fix tree - there is nothing to call. What they pin
 * is the DECISION TABLE (every branch, both directions). B5 is the structural
 * half that makes the decision load-bearing: the automatic path must consult
 * the helper and must name the explicit command in its warning, so a revert to
 * "restore everything" fails even though the helper still exists. B6 pins the
 * divergence itself, so a later change that makes `vant start` restore (or
 * `headless` seed) has to come here and say so.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const boot = require('../lib/boot');

let pass = 0, fail = 0;
function report(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

function main() {
    // ---- B1-B4: the decision table ---------------------------------------
    const foreign = boot._restoreScopeVerdict(['vant', 'axolotl', 'pilot'], ['vant']);
    report('B1 a payload naming a brain outside the stack is refused, and the foreign ones are NAMED',
        foreign.allowed === false && foreign.foreign.length === 2 &&
        foreign.foreign.includes('axolotl') && foreign.foreign.includes('pilot'),
        JSON.stringify(foreign));

    const own = boot._restoreScopeVerdict(['vant'], ['vant']);
    report('B2 a payload naming only the install\'s own brain still restores (the guard is not a blanket refusal)',
        own.allowed === true && own.foreign.length === 0, JSON.stringify(own));

    const legacy = boot._restoreScopeVerdict([], ['vant']);
    report('B3 a pre-multibrain payload names no brain and is not refused (compatibility read stays)',
        legacy.allowed === true, JSON.stringify(legacy));

    const garbage = boot._restoreScopeVerdict(['vant', null, '', 42], ['vant']);
    report('B4 non-string brain keys are not brains (a hostile payload cannot smuggle a name past the filter)',
        garbage.allowed === true && garbage.foreign.length === 0, JSON.stringify(garbage));

    // ---- B5: the automatic path actually consults it ----------------------
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'boot.js'), 'utf8');
    const auto = src.slice(src.indexOf('async function _tryHorcruxRestore'), src.indexOf('function restoreFromHorcrux'));
    report('B5 the automatic restore consults the verdict and names the explicit command',
        /_restoreScopeVerdict\(/.test(auto) &&
        /vant horcrux restore <stone> <password>/.test(auto) &&
        /foreign-brains/.test(auto),
        'the automatic restore no longer scopes the payload');

    // ---- B6: the two first-run paths, as they stand ----------------------
    const startSrc = fs.readFileSync(path.join(ROOT, 'bin', 'start.js'), 'utf8');
    report('B6 `vant start` seeds and the guarded automatic restore lives in boot (the divergence is stated, not hidden)',
        /_seedStarterBrain\(/.test(startSrc) &&
        /_checkPrivateBrain\(\)/.test(src) &&
        /if \(!hasPrivateBrain && !options\.skipHorcrux\)/.test(src));

    console.log(`\n  Passed:  ${pass}`);
    console.log(`  Failed:  ${fail}`);
    process.exitCode = fail === 0 ? 0 : 1;
}

main();
