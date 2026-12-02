#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-brain-evolution-memory');

/**
 * BRAIN EVOLUTION → MEMORY SUITE (issue #410 finding 2).
 *
 * `endEvolutionSession()` claimed to persist the session to semantic memory
 * through `_getMemory()`, but that helper lives in lib/context.js and was
 * never defined or imported in lib/brain.js. Every call threw
 * `ReferenceError: _getMemory is not defined` inside a catch that downgraded
 * it to one console line, so the persistence half was dead code that reported
 * itself as a warning on a passing run.
 *
 * These pins exercise the REAL path (a throwaway brain tree, the real memory
 * module): the integration must stay silent AND the session must actually land
 * where memory.query reads it back. Stashing the getMemory fix fails both.
 *
 * Isolation: lib/brain pins its models root at require time, so the suite
 * chdirs into a temp tree BEFORE requiring it (the crashtest sandbox pattern);
 * VANT_BRAIN alone would still write the root state file.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-evo-mem-'));
fs.mkdirSync(path.join(SANDBOX, 'models', 'private', 'vant'), { recursive: true });
fs.writeFileSync(path.join(SANDBOX, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));

process.chdir(SANDBOX);
const brain = require(path.join(ROOT, 'lib', 'brain'));
const memory = require(path.join(ROOT, 'lib', 'memory'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

(async () => {
    console.log('\n\u2728 BRAIN EVOLUTION -> MEMORY SUITE\n');

    const sessionId = 'pin-evolution-memory-' + Date.now().toString(36);
    // Start BEFORE the module's deferred auto-start fires, then let it run:
    // auto-start means "ensure one exists", so it must not replace ours.
    brain.startEvolutionSession(sessionId);
    await new Promise((r) => setImmediate(r));
    ok('the deferred auto-start does not replace an explicit session',
        brain.getEvolutionSession() && brain.getEvolutionSession().id === sessionId,
        brain.getEvolutionSession() && brain.getEvolutionSession().id);

    const warnings = [];
    const origWarn = console.warn;
    let summary = null;
    let thrown = null;
    try {
        console.warn = (...a) => { warnings.push(a.map(String).join(' ')); };
        brain.recordChange('pin', { note: 'evolution memory integration' });
        summary = await brain.endEvolutionSession();
    } catch (e) {
        thrown = e;
    } finally {
        console.warn = origWarn;
    }

    ok('endEvolutionSession resolves the session summary', !thrown && summary && summary.id === sessionId,
        thrown ? `${thrown.name}: ${thrown.message}` : 'no summary');
    ok('the memory integration does not fail (no swallowed ReferenceError)',
        !warnings.some((w) => /Memory integration failed/.test(w)), warnings.join(' | '));

    const record = await memory.query('evolution/session-' + sessionId);
    ok('the session reached semantic memory (learn wrote a readable row)',
        typeof record === 'string' && record.includes(sessionId), String(record).slice(0, 120));
    ok('the session state is cleared after the end', brain.getEvolutionSession() === null);

    console.log(`\n${pass} passed, ${fail} failed\n`);
    try { process.chdir(ROOT); } catch (e) { /* exiting */ }
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (e) { /* throwaway */ }
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.error(`suite fault: ${e.name}: ${e.message}`);
    process.exit(1);
});
