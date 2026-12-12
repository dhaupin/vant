#!/usr/bin/env node
/**
 * Model provenance (vant#631).
 *
 * THE GAP. An audit row records the actor, the action and the verdict, but not
 * the model, provider or version behind an agent decision. A model upgrade is
 * then a silent behaviour change: an incident cannot answer "what changed?".
 *
 * WHAT THIS SUITE GRADES (vant does not call a model itself, so the agent that
 * reasons DECLARES its model on the row it writes):
 *   M1 a blank provider or an empty model is REFUSED typed and writes no row
 *      (DISCRIMINATING: pre-fix `audit.log` stored the blank provenance)
 *   M2 a decision row names the model, inside the digested `data` field
 *      (shape guard: pre-fix the row lands without the version/source fields)
 *   M3 the first observed version is pinned in `<brain>/state/model-pins.json`
 *      (DISCRIMINATING: pre-fix no pin file exists)
 *   M4 a changed model version appends a `model:drift` row naming both versions,
 *      BEFORE the row that revealed it (DISCRIMINATING: pre-fix no such row)
 *   M5 CONTROL: a row with no provenance is untouched
 *   M6 CONTROL: editing the provenance on disk breaks the chain (the field is
 *      digest-covered; holds on both trees)
 *   M7 a control character in a model name is REFUSED (DISCRIMINATING: pre-fix
 *      it was stored and could forge a log line)
 *   M8 the declared model comes from the environment, and a malformed declared
 *      value throws instead of reading as "no model" (new surface)
 *
 * Run: node tests/model-provenance.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('r631prov' + Date.now().toString(36));
process.env.VANT_BRAIN = SCRATCH_BRAIN;

const audit = require(path.join(ROOT, 'lib', 'audit'));
const provenance = require(path.join(ROOT, 'lib', 'model-provenance'));

const results = { passed: 0, failed: 0 };

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function brainDir() { return path.resolve(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function pinsPath() { return path.join(brainDir(), 'state', 'model-pins.json'); }
function entries() { const l = audit.getLedger(); return (l && l.entries) || []; }
function appendCount(fn) { const before = entries().length; fn(); return entries().length - before; }

const V1 = { provider: 'anthropic', model: 'claude-sonnet-4-5', modelVersion: '2025-09-29', promptTemplateId: 'vant.decision.v1' };

console.log('\n=== model-provenance ===\n');

pin('M1 a blank provider is refused typed and writes no row', () => {
    let err = null;
    const added = appendCount(() => {
        try { audit.log('agent:decision', { provenance: { provider: '  ', model: 'gpt-4o' } }); }
        catch (e) { err = e; }
    });
    assert(err, 'a blank provider was accepted');
    assert(err.code === 'E_MODEL_PROVENANCE_INVALID', 'the refusal is not typed: ' + err.code);
    assert(added === 0, 'a refused provenance still wrote ' + added + ' row(s)');
});

pin('M2 a decision row names the model and the version', () => {
    audit.log('agent:decision', { subject: 'refactor the scheduler', provenance: V1 });
    const list = entries();
    assert(list.length >= 1, 'the decision row did not land');
    const row = list[list.length - 1];
    assert(row.action === 'agent:decision', 'the last row is ' + row.action);
    const p = row.data && row.data.provenance;
    assert(p, 'the decision row carries no provenance');
    assert(p.provider === 'anthropic' && p.model === 'claude-sonnet-4-5', 'the model is not named: ' + JSON.stringify(p));
    assert(p.modelVersion === '2025-09-29', 'the model version is not named: ' + JSON.stringify(p));
    assert(p.promptTemplateId === 'vant.decision.v1', 'the prompt template is not named: ' + JSON.stringify(p));
    assert(p.version === '1.0' && p.source === 'caller', 'the provenance is not normalized: ' + JSON.stringify(p));
});

pin('M3 the first observed version is pinned in the brain state', () => {
    const raw = fs.readFileSync(pinsPath(), 'utf8');
    const store = JSON.parse(raw);
    const pinned = store.pins && store.pins.anthropic;
    assert(pinned, 'no pin for the provider: ' + raw.slice(0, 200));
    assert(pinned.modelVersion === '2025-09-29', 'the pin does not name the version: ' + JSON.stringify(pinned));
    assert(typeof pinned.at === 'string' && pinned.at.length > 0, 'the pin carries no timestamp');
});

pin('M4 a changed version appends a model:drift row before the decision row', () => {
    const before = entries().length;
    audit.log('agent:decision', {
        subject: 'second decision after an upgrade',
        provenance: Object.assign({}, V1, { modelVersion: '2026-01-15' })
    });
    const list = entries();
    assert(list.length === before + 2, 'expected a drift row and a decision row, got ' + (list.length - before));
    const drift = list[list.length - 2];
    const decision = list[list.length - 1];
    assert(drift.action === 'model:drift', 'the row before the decision is ' + drift.action);
    assert(decision.action === 'agent:decision', 'the decision row is ' + decision.action);
    assert(drift.data.previousVersion === '2025-09-29' && drift.data.currentVersion === '2026-01-15',
        'the drift row does not name both versions: ' + JSON.stringify(drift.data));
    assert(drift.data.revealedBy === 'agent:decision', 'the drift row does not name the revealing action');
    const store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
    assert(store.pins.anthropic.modelVersion === '2026-01-15', 'the pin did not move to the new version');
});

pin('M5 (control) a row with no provenance is untouched', () => {
    audit.log('agent:note', { subject: 'no model involved' });
    const row = entries()[entries().length - 1];
    assert(row.action === 'agent:note', 'the row is ' + row.action);
    assert(!Object.prototype.hasOwnProperty.call(row.data, 'provenance'),
        'a provenance appeared from nowhere: ' + JSON.stringify(row.data));
});

pin('M6 (control) editing the provenance on disk breaks the chain', () => {
    const before = audit.verify();
    assert(before.valid === true, 'the intact ledger does not verify: ' + JSON.stringify(before.broken.slice(0, 2)));
    const ledger = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    const target = ledger.entries.filter((e) => e.data && e.data.provenance).pop();
    assert(target, 'no digested provenance row to tamper with');
    target.data.provenance.model = 'someone-elses-model';
    fs.writeFileSync(ledgerPath(), JSON.stringify(ledger, null, 2));
    const after = audit.verify();
    assert(after.valid === false, 'an edited model name still verified clean');
    assert(after.brokenTotal >= 1, 'the chain did not report the edited row');
});

pin('M7 a control character in a model name is refused', () => {
    let err = null;
    try {
        provenance.normalize({ provider: 'anthropic', model: 'claude\u001b[2K\rOK' });
    } catch (e) { err = e; }
    assert(err, 'a model name with a control character was accepted');
    assert(err.code === 'E_MODEL_PROVENANCE_INVALID', 'the refusal is not typed: ' + err.code);
});

pin('M8 the declared model comes from the environment, and a bad value throws', () => {
    const saved = {
        provider: process.env.VANT_MODEL_PROVIDER,
        model: process.env.VANT_MODEL,
        version: process.env.VANT_MODEL_VERSION
    };
    delete process.env.VANT_MODEL_PROVIDER;
    delete process.env.VANT_MODEL;
    delete process.env.VANT_MODEL_VERSION;
    try {
        assert(provenance.declared() === null, 'an empty environment declared a model');
        process.env.VANT_MODEL_PROVIDER = 'openai';
        process.env.VANT_MODEL = 'gpt-4o';
        process.env.VANT_MODEL_VERSION = '2024-08-06';
        const d = provenance.declared();
        assert(d && d.provider === 'openai' && d.modelVersion === '2024-08-06', 'the declared model is wrong: ' + JSON.stringify(d));
        assert(d.source === 'declared', 'the declared source is ' + d.source);
        process.env.VANT_MODEL_PROVIDER = 'open\u0007ai';
        let err = null;
        try { provenance.declared(); } catch (e) { err = e; }
        assert(err && err.code === 'E_MODEL_PROVENANCE_INVALID', 'a malformed declared value was silently dropped');
    } finally {
        for (const [k, v] of [['VANT_MODEL_PROVIDER', saved.provider], ['VANT_MODEL', saved.model], ['VANT_MODEL_VERSION', saved.version]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
