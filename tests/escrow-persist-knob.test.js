#!/usr/bin/env node
/**
 * The knob census told two lies (round 186).
 *
 * THE GAP, measured on the tree before this file existed:
 *
 *   `node scripts/scan-config-readers.js` printed two GAPs about knobs that
 *   were each wrong in a different direction:
 *
 *   1. `escrow.persistBudgets` / VANT_ESCROW_PERSIST was a REAL lie. The knob
 *      was declared (ENV_REGISTRY + settings table), defaulted to true and
 *      documented, and the Escrow constructor never consulted it:
 *      `persistBudgets: options.persistBudgets !== false`. An operator running
 *      an ephemeral or read-only install still got a disk write on every
 *      spend - the same class as round 394's `escrow.defaultBudget`.
 *
 *   2. `msg.maxPublishDepth` was a FALSE GAP. The census said "no consumer
 *      names the depth" while `lib/msg.js _publishMaxDepth()` passes it as the
 *      guard override on every publish, and `tests/depth-limit-truth.test.js`
 *      already pins both directions. The scan could not see the read because
 *      it is a section read (`config.get('msg')`), not a key-name read.
 *
 * Pins 1-3 grade the escrow fix behaviourally (child processes, so config/env
 * resolution is fresh); pin 4 grades the census; pin 5 corroborates that the
 * GAP pin 4 removes was false. Verified discriminating: stashing the
 * constructor change fails pins 1 and 2.
 *
 * Run: node tests/escrow-persist-knob.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

const SCRATCH = path.join(os.tmpdir(), 'vant-escrow-knob-' + process.pid);
fs.mkdirSync(SCRATCH, { recursive: true });
process.once('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ } });

// A fresh process with its own brain, so the store path (and therefore the
// question "did anything reach disk?") is unambiguous.
function inChild(env, script) {
    return execFileSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: 'escrow-knob-' + process.pid, ...env }
    }).trim().split('\n').pop();
}

console.log('\n\ud83d\udd11  ESCROW PERSIST KNOB (round 186)\n');

test('VANT_ESCROW_PERSIST=false reaches the constructor and answers memory-only', () => {
    const out = inChild({ VANT_ESCROW_PERSIST: 'false' },
        "const {Escrow}=require('./lib/escrow');" +
        "const e=new Escrow();" +
        "const a=e.setBudget('knob-agent', 50);" +
        "console.log(JSON.stringify({persistBudgets:e.options.persistBudgets, memoryOnly:a.memoryOnly, persisted:a.persisted, limit:a.budget&&a.budget.limit}));");
    const got = JSON.parse(out);
    if (got.persistBudgets !== false) return { success: false, error: 'the declared knob did not reach the constructor: ' + out };
    if (got.memoryOnly !== true || got.persisted !== false) return { success: false, error: 'a memory-only posture still claimed a persist: ' + out };
    if (got.limit !== 50) return { success: false, error: 'the row lost its limit: ' + out };
    return { success: true };
});

test('an explicit caller value wins over the declared knob', () => {
    const out = inChild({ VANT_ESCROW_PERSIST: 'false' },
        "const {Escrow}=require('./lib/escrow');" +
        "const on=new Escrow({persistBudgets:true});" +
        "const off=new Escrow({persistBudgets:false});" +
        "console.log(JSON.stringify([on.options.persistBudgets, off.options.persistBudgets]));");
    const got = JSON.parse(out);
    if (got[0] !== true) return { success: false, error: 'explicit true was overridden by the env: ' + out };
    if (got[1] !== false) return { success: false, error: 'explicit false was not honoured: ' + out };
    return { success: true };
});

test('control: with the knob unset the default still persists', () => {
    const out = inChild({ VANT_ESCROW_PERSIST: '' },
        "const {Escrow}=require('./lib/escrow');" +
        "const e=new Escrow();" +
        "const a=e.setBudget('knob-control', 25);" +
        "console.log(JSON.stringify({persistBudgets:e.options.persistBudgets, memoryOnly:a.memoryOnly===true, limit:a.budget&&a.budget.limit}));");
    const got = JSON.parse(out);
    if (got.persistBudgets !== true) return { success: false, error: 'the untouched default moved: ' + out };
    if (got.memoryOnly !== false) return { success: false, error: 'the default posture went memory-only: ' + out };
    if (got.limit !== 25) return { success: false, error: 'the row lost its limit: ' + out };
    return { success: true };
});

test('the census: escrow.persistBudgets is READ, msg.maxPublishDepth is not a GAP', () => {
    const out = execFileSync(process.execPath, ['scripts/scan-config-readers.js'], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000
    });
    if (/VANT_ESCROW_PERSIST\s*\/\s*escrow\.persistBudgets/.test(out)) {
        return { success: false, error: 'the scan still reports escrow.persistBudgets as a gap' };
    }
    if (/VANT_MSG_MAX_PUBLISH_DEPTH\s*\/\s*msg\.maxPublishDepth/.test(out)) {
        return { success: false, error: 'the scan still calls msg.maxPublishDepth a gap' };
    }
    if (!/0 unread/.test(out)) return { success: false, error: 'the census stopped being total: ' + out.slice(-200) };
    return { success: true };
});

test('corroboration: the depth knob the census called unread does gate a publish loop', () => {
    const blocked = inChild({ VANT_MSG_MAX_PUBLISH_DEPTH: '1' },
        "const m=require('./lib/msg');const bus=new m.Msg();let nested=null;" +
        "bus.subscribe('knob-loop',()=>{if(nested===null)nested=bus.publish('knob-loop','again');});" +
        "bus.publish('knob-loop','first');console.log(String(nested));");
    if (blocked !== 'false') return { success: false, error: 'the depth knob did not block the nested publish: ' + blocked };
    const allowed = inChild({ VANT_MSG_MAX_PUBLISH_DEPTH: '' },
        "const m=require('./lib/msg');const bus=new m.Msg();let nested=null;" +
        "bus.subscribe('knob-loop2',()=>{if(nested===null)nested=bus.publish('knob-loop2','again');});" +
        "bus.publish('knob-loop2','first');console.log(String(nested));");
    if (allowed !== 'true') return { success: false, error: 'the declared default stopped allowing: ' + allowed };
    return { success: true };
});

console.log('\n  === escrow persist knob: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed ? 1 : 0);
