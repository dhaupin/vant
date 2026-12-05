#!/usr/bin/env node
/**
 * Audit round 28 pins - brain's write doors: one policy, one enforcement
 * point, and no resurrected dead gate.
 *
 * Round 27 deleted `_checkWrite` (zero callers - a gate that read like a floor
 * without being in any write path) and fixed `append()`'s arity: the export was
 * documented as (key, content) over a store whose signature is
 * (category, key, content), so the advertised two-arg call put the payload in
 * the key slot and wrote the body "undefined". These pins hold that shape.
 *
 *   R28-B1  a two-arg append refuses typed and writes nothing
 *   R28-B2  a three-arg append round-trips through brain.get
 *   R28-B3  an explicit canWrite:false refuses append typed, with no file
 *   R28-B4  the class scan: no `function _checkWrite` may return to brain.js,
 *           while `_checkRead` (which get()/load() DO call) stays
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');

scratchBrain('r28brain-' + Date.now().toString(36));

const brain = require('../lib/brain');
const sandbox = require('../lib/sandbox');

const sb = sandbox.defaultSandbox;
const USER = { userId: 'r28-pin' };
const MARK = 'r28-append-body ' + Date.now().toString(36);

function _codeOf(fn) {
    try {
        fn();
        return { ok: true };
    } catch (e) {
        return { ok: false, code: e && e.code, message: e && e.message };
    }
}

async function _codeOfAsync(fn) {
    try {
        await fn();
        return { ok: true };
    } catch (e) {
        return { ok: false, code: e && e.code, message: e && e.message };
    }
}

async function main() {
    const results = [];

    // ---- R28-B1: the ambiguous two-arg form is refused, not guessed --------
    assert.strictEqual(sb._explicitlyConfigured, false,
        'R28-B1 setup: the default sandbox must be untouched for the stock arm');
    const twoArg = _codeOf(() => brain.append('r28cat', 'r28key-only'));
    assert.strictEqual(twoArg.ok, false, 'R28-B1: a two-arg append did not refuse');
    assert.strictEqual(twoArg.code, 'VAF_INPUT_INVALID',
        'R28-B1: refused with ' + twoArg.code + ', expected VAF_INPUT_INVALID');
    results.push('R28-B1 ok (two-arg append refuses typed, never writes a "undefined" body)');

    // ---- R28-B2: three args round-trip ------------------------------------
    const wrote = await _codeOfAsync(() => brain.append('r28cat', 'r28key', MARK));
    assert.strictEqual(wrote.ok, true,
        'R28-B2: append(category, key, content) failed: ' + (wrote.message || ''));
    const back = await brain.get('r28cat', 'r28key', { userCtx: USER });
    assert.ok(JSON.stringify(back || null).includes(MARK),
        'R28-B2: the appended row did not read back: ' + JSON.stringify(back).slice(0, 200));
    results.push('R28-B2 ok (append -> get round-trip)');

    // ---- R28-B3: an explicit deny closes the door -------------------------
    sb.setCapabilities({ canWrite: false });
    const denied = await _codeOfAsync(() => brain.append('r28cat', 'r28denied', 'should-not-land'));
    assert.strictEqual(denied.ok, false, 'R28-B3: explicit canWrite:false allowed append');
    assert.strictEqual(denied.code, 'CAPABILITY_NOT_ALLOWED',
        'R28-B3: appended refused with ' + denied.code + ', expected CAPABILITY_NOT_ALLOWED');
    sb.setCapabilities({ canRead: true, canWrite: true });
    const afterDeny = await brain.get('r28cat', 'r28denied', { userCtx: USER });
    assert.strictEqual(afterDeny, null,
        'R28-B3: a denied append wrote a row anyway: ' + JSON.stringify(afterDeny).slice(0, 160));
    results.push('R28-B3 ok (denied append is typed, no side effect)');

    // ---- R28-B4: the dead gate must not come back ------------------------
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'brain.js'), 'utf8');
    assert.ok(!/function\s+_checkWrite\s*\(/.test(src),
        'R28-B4: a dead _checkWrite gate is back in lib/brain.js');
    assert.ok(/function\s+_checkRead\s*\(/.test(src),
        'R28-B4: _checkRead was removed, but get()/load() call it');
    assert.ok(/round 28/.test(src) && /_checkWrite/.test(src),
        'R28-B4: the deletion is undocumented - the next audit will re-file it');
    results.push('R28-B4 ok (no dead write gate; the deletion is documented)');

    for (const line of results) console.log(line);
    console.log(`\n${results.length}/4 round-28 brain pins passed`);
}

main().catch((e) => {
    console.error('R28-BRAIN FAIL:', e && e.message);
    process.exitCode = 1;
});
