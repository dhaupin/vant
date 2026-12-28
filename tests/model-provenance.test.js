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
 * (the two named gaps closed, on the same issue)
 *   M9 (CLI) `vant model pin` records the pin and the row names WHO pinned it
 *      (DISCRIMINATING: pre-fix `vant model` is not routed - "Unknown command")
 *   M10 (CLI) a changed --version says DRIFT and appends a `model:drift` row
 *      naming both versions (DISCRIMINATING: same absence)
 *   M11 (CLI) a control character in the model is the module's typed refusal,
 *      exit 1, and the store is left alone (DISCRIMINATING: same absence)
 *   M12 (CLI) a missing argument is a usage error (exit 2) and `list --json`
 *      answers the pinned store (DISCRIMINATING: same absence)
 *   M13 (CLI) `vant model verify` answers match (0), drift (1) and undeclared
 *      (0) against the same store (DISCRIMINATING: same absence)
 *   M14 (CLI) `vant export bundle` carries provenance.json (pins + drift rows)
 *      and editing it in the bundle FAILS verify (DISCRIMINATING: pre-fix the
 *      bundle has no provenance.json at all)
 *
 * Run: node tests/model-provenance.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('r631prov' + Date.now().toString(36));
process.env.VANT_BRAIN = SCRATCH_BRAIN;
// This suite grades model provenance, not the standalone gate posture.
process.env.VANT_GATE_STRICT = '0';
// Legacy self-attested caller/declaration coverage below opts out explicitly;
// the default strict policy is graded by known-gap-model-default-strict.test.js.
process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';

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
/**
 * (M9-M13) The CLI pins own a SECOND scratch brain: the in-process pins above
 * end by TAMPERING the first ledger on purpose (M6), and a tampered ledger must
 * not colour a test about the operator surface.
 */
let CLI_BRAIN = null;
function cliBrain() {
    if (!CLI_BRAIN) CLI_BRAIN = require('./scratch-brain').scratchBrain('r631cli' + Date.now().toString(36));
    return CLI_BRAIN;
}
function cliBrainDir() { return path.resolve(ROOT, 'models', 'private', cliBrain()); }
function cliRows() {
    const raw = fs.readFileSync(path.join(cliBrainDir(), '.audit.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return (parsed && parsed.entries) || [];
}

/** Run the real `bin/vant.js` in a child. A child needs a deadline (child-bounds). */
function cli(argv, opts = {}) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: cliBrain(),
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_BRAIN_QUIET: '1'
    });
    for (const k of ['VANT_MODEL_PROVIDER', 'VANT_MODEL', 'VANT_MODEL_VERSION', 'VANT_PROMPT_TEMPLATE_ID', 'VANT_MODEL_GATEWAY_REQUIRED']) delete env[k];
    env.VANT_MODEL_GATEWAY_REQUIRED = '0';
    if (opts.env) Object.assign(env, opts.env);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js')].concat(argv), {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

function cliJson(res, label) {
    try {
        return JSON.parse(res.stdout);
    } catch (e) {
        throw new Error(label + ': stdout is not JSON (' + e.message + '): ' + res.stdout.slice(0, 200));
    }
}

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

// ---------------------------------------------------------------------------
// (vant#631 named gap A) the operator surface - a real child process, real rc.
// ---------------------------------------------------------------------------

pin('M9 (CLI) `vant model pin` records the pin and names who pinned it', () => {
    const r = cli(['model', 'pin', 'anthropic', 'claude-sonnet-4-5', '--version', '2025-09-29', '--by', 'operator-m9', '--json']);
    assert(r.status === 0, 'pin exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 300));
    const out = cliJson(r, 'M9');
    assert(out.ok === true, 'the pin did not answer ok: ' + JSON.stringify(out));
    assert(out.provider === 'anthropic' && out.model === 'claude-sonnet-4-5', 'the pin names the wrong model: ' + JSON.stringify(out));
    assert(out.by === 'operator-m9', 'the pin does not name who made it: ' + JSON.stringify(out.by));
    assert(out.recorded === true && out.pinned === true, 'the first pin was not recorded: ' + JSON.stringify(out));
    const store = JSON.parse(fs.readFileSync(path.join(cliBrainDir(), 'state', 'model-pins.json'), 'utf8'));
    assert(store.pins.anthropic && store.pins.anthropic.modelVersion === '2025-09-29',
        'the pin file does not carry the version: ' + JSON.stringify(store.pins));
    const row = cliRows().filter((e) => e.action === 'model:pin').pop();
    assert(row, 'no model:pin row landed');
    assert(row.data && row.data.by === 'operator-m9', 'the audit row does not name who pinned it: ' + JSON.stringify(row.data));
});

pin('M10 (CLI) a changed --version says DRIFT and appends a row naming both versions', () => {
    const r = cli(['model', 'pin', 'anthropic', 'claude-sonnet-4-5', '--version', '2026-01-15', '--by', 'operator-m10', '--json']);
    assert(r.status === 0, 'pin exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 300));
    const out = cliJson(r, 'M10');
    assert(out.drift === true, 'a changed version was not called drift: ' + JSON.stringify(out));
    assert(out.action === 'model:drift', 'the action is ' + out.action);
    const drift = cliRows().filter((e) => e.action === 'model:drift').pop();
    assert(drift, 'no model:drift row landed');
    assert(drift.data.previousVersion === '2025-09-29' && drift.data.currentVersion === '2026-01-15',
        'the drift row does not name both versions: ' + JSON.stringify(drift.data));
    assert(drift.data.by === 'operator-m10', 'the drift row does not name who made it: ' + JSON.stringify(drift.data.by));
    const store = JSON.parse(fs.readFileSync(path.join(cliBrainDir(), 'state', 'model-pins.json'), 'utf8'));
    assert(store.pins.anthropic.modelVersion === '2026-01-15', 'the pin did not move: ' + JSON.stringify(store.pins.anthropic));
});

pin('M11 (CLI) a control character is the module typed refusal and leaves the store alone', () => {
    const before = fs.readFileSync(path.join(cliBrainDir(), 'state', 'model-pins.json'), 'utf8');
    const r = cli(['model', 'pin', 'anthropic', 'claude\u001b[2K\rOK', '--json']);
    assert(r.status === 1, 'a malformed model exited ' + r.status + ' instead of 1');
    const out = cliJson(r, 'M11');
    assert(out.ok === false, 'the refusal answered ok: ' + JSON.stringify(out));
    assert(out.code === 'E_MODEL_PROVENANCE_INVALID', 'the refusal is not the module code: ' + out.code);
    const after = fs.readFileSync(path.join(cliBrainDir(), 'state', 'model-pins.json'), 'utf8');
    assert(before === after, 'a refused pin still rewrote the store');
});

pin('M12 (CLI) a missing argument is a usage error, and list answers the store', () => {
    const usage = cli(['model', 'pin']);
    assert(usage.status === 2, 'a missing argument exited ' + usage.status + ' instead of 2');
    const r = cli(['model', 'list', '--json']);
    assert(r.status === 0, 'list exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
    const out = cliJson(r, 'M12');
    assert(out.ok === true, 'list answered not ok: ' + JSON.stringify(out).slice(0, 200));
    assert(out.count === 1 && out.pins[0].provider === 'anthropic', 'list does not name the pin: ' + JSON.stringify(out));
    assert(out.pins[0].modelVersion === '2026-01-15', 'list names the wrong version: ' + JSON.stringify(out.pins[0]));
});

pin('M13 (CLI) verify answers match (0), drift (1) and undeclared (0)', () => {
    const match = cli(['model', 'verify', '--json'], {
        env: { VANT_MODEL_PROVIDER: 'anthropic', VANT_MODEL: 'claude-sonnet-4-5', VANT_MODEL_VERSION: '2026-01-15' }
    });
    assert(match.status === 0, 'a matching declaration exited ' + match.status);
    assert(cliJson(match, 'M13 match').state === 'match', 'the matching declaration is not match');

    const drift = cli(['model', 'verify', '--json'], {
        env: { VANT_MODEL_PROVIDER: 'anthropic', VANT_MODEL: 'claude-sonnet-4-5', VANT_MODEL_VERSION: '2027-02-01' }
    });
    assert(drift.status === 1, 'a drifted declaration exited ' + drift.status + ' instead of 1');
    const out = cliJson(drift, 'M13 drift');
    assert(out.state === 'drift', 'a changed version is not drift: ' + out.state);
    assert(out.detail && out.detail.indexOf('2026-01-15') !== -1 && out.detail.indexOf('2027-02-01') !== -1,
        'the drift answer does not name both versions: ' + out.detail);

    const none = cli(['model', 'verify', '--json']);
    assert(none.status === 0, 'an undeclared install exited ' + none.status);
    assert(cliJson(none, 'M13 undeclared').state === 'undeclared', 'no declaration is not undeclared');
});

pin('M15 observe treats model, version and template changes (with null normalization) as drift', () => {
    const brain = require('./scratch-brain').scratchBrain('r631drift' + Date.now().toString(36));
    const opts = { brain };
    const base = {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        modelVersion: '2025-09-29',
        promptTemplateId: 'vant.decision.v1'
    };
    const first = provenance.observe(base, opts);
    assert(first.pinned && first.recorded && !first.drift, 'first observe did not pin: ' + JSON.stringify(first));
    const same = provenance.observe(Object.assign({}, base), opts);
    assert(same.drift === false && same.recorded === false, 'identical identity reported drift: ' + JSON.stringify(same));

    const renamed = provenance.observe(Object.assign({}, base, { model: 'claude-opus-4-1' }), opts);
    assert(renamed.drift === true && renamed.recorded === true, 'model rename was silent: ' + JSON.stringify(renamed));
    assert(renamed.previous.model === 'claude-sonnet-4-5' && renamed.current.model === 'claude-opus-4-1',
        'rename transition is wrong: ' + JSON.stringify(renamed));

    const removedVersion = provenance.observe({
        provider: 'anthropic', model: 'claude-opus-4-1', promptTemplateId: 'vant.decision.v1'
    }, opts);
    assert(removedVersion.drift === true && removedVersion.recorded === true && removedVersion.current.modelVersion === null,
        'version removal was silent: ' + JSON.stringify(removedVersion));
    const stillUnversioned = provenance.observe({
        provider: 'anthropic', model: 'claude-opus-4-1', modelVersion: undefined, promptTemplateId: 'vant.decision.v1'
    }, opts);
    assert(stillUnversioned.drift === false && stillUnversioned.recorded === false,
        'null and undefined version spuriously drifted: ' + JSON.stringify(stillUnversioned));

    const addedVersion = provenance.observe({
        provider: 'anthropic', model: 'claude-opus-4-1', modelVersion: '2026-04-01', promptTemplateId: 'vant.decision.v1'
    }, opts);
    assert(addedVersion.drift === true && addedVersion.recorded === true, 'adding a version was silent: ' + JSON.stringify(addedVersion));
    const templateChanged = provenance.observe({
        provider: 'anthropic', model: 'claude-opus-4-1', modelVersion: '2026-04-01', promptTemplateId: 'vant.decision.v2'
    }, opts);
    assert(templateChanged.drift === true && templateChanged.recorded === true,
        'template change was silent: ' + JSON.stringify(templateChanged));
    assert(templateChanged.previous.promptTemplateId === 'vant.decision.v1'
        && templateChanged.current.promptTemplateId === 'vant.decision.v2',
        'template transition is wrong: ' + JSON.stringify(templateChanged));
    const templateRemoved = provenance.observe({
        provider: 'anthropic', model: 'claude-opus-4-1', modelVersion: '2026-04-01'
    }, opts);
    assert(templateRemoved.drift === true && templateRemoved.recorded === true && templateRemoved.current.promptTemplateId === null,
        'template removal was silent: ' + JSON.stringify(templateRemoved));
    const stored = provenance.pins(opts).pins.anthropic;
    assert(stored.model === 'claude-opus-4-1' && stored.modelVersion === '2026-04-01' && stored.promptTemplateId === null,
        'pin did not follow the last identity: ' + JSON.stringify(stored));
});

pin('M16 (CLI) verify treats model and prompt template changes as drift', () => {
    const brain = require('./scratch-brain').scratchBrain('r631vfy' + Date.now().toString(36));
    const baseEnv = {
        VANT_BRAIN: brain,
        VANT_MODEL_PROVIDER: 'anthropic',
        VANT_MODEL: 'claude-sonnet-4-5',
        VANT_MODEL_VERSION: '2025-09-29',
        VANT_PROMPT_TEMPLATE_ID: 'vant.decision.v1'
    };
    const r = cli(['model', 'pin', 'anthropic', 'claude-sonnet-4-5', '--version', '2025-09-29',
        '--template', 'vant.decision.v1', '--json'], { env: { VANT_BRAIN: brain } });
    assert(r.status === 0, 'pin exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 300));
    const verify = (overrides) => cli(['model', 'verify', '--json'], { env: Object.assign({}, baseEnv, overrides) });

    const match = verify({});
    assert(match.status === 0, 'a matching template exited ' + match.status);
    assert(cliJson(match, 'M16 match').state === 'match', 'matching model/version/template is not match');

    const templateDrift = verify({ VANT_PROMPT_TEMPLATE_ID: 'vant.decision.v2' });
    assert(templateDrift.status === 1, 'a changed template exited ' + templateDrift.status + ' instead of 1');
    const tplOut = cliJson(templateDrift, 'M16 template');
    assert(tplOut.state === 'drift', 'a changed template is not drift: ' + tplOut.state);
    assert(tplOut.detail && tplOut.detail.indexOf('vant.decision.v1') !== -1 && tplOut.detail.indexOf('vant.decision.v2') !== -1,
        'template drift detail does not name both templates: ' + tplOut.detail);

    const modelDrift = verify({ VANT_MODEL: 'claude-opus-4-1' });
    assert(modelDrift.status === 1, 'a changed model exited ' + modelDrift.status + ' instead of 1');
    assert(cliJson(modelDrift, 'M16 model').state === 'drift', 'a changed model is not drift');
});

pin('M17 (CLI) verify refuses declared provenance under strict gateway policy', () => {
    const r = cli(['model', 'verify', '--json'], {
        env: {
            VANT_MODEL_GATEWAY_REQUIRED: '1',
            VANT_MODEL_PROVIDER: 'anthropic',
            VANT_MODEL: 'claude-sonnet-4-5',
            VANT_MODEL_VERSION: '2026-01-15'
        }
    });
    assert(r.status === 1, 'strict policy verify exited ' + r.status + ' instead of 1');
    const out = cliJson(r, 'M17 strict');
    assert(out.ok === false && out.state === 'invalid-declaration', 'strict policy did not refuse the declaration: ' + JSON.stringify(out));
    assert(out.declaredError && out.declaredError.code === 'E_MODEL_PROVENANCE_INVALID',
        'strict policy refusal is not typed: ' + JSON.stringify(out.declaredError));
    assert(out.detail && out.detail.indexOf('VANT_MODEL_GATEWAY_REQUIRED') !== -1,
        'strict refusal does not name the env: ' + out.detail);

    const malformed = cli(['model', 'verify', '--json'], { env: { VANT_MODEL_GATEWAY_REQUIRED: 'yes' } });
    assert(malformed.status === 1, 'malformed policy verify exited ' + malformed.status + ' instead of 1');
    const badOut = cliJson(malformed, 'M17 malformed');
    assert(badOut.state === 'invalid-declaration' && badOut.detail.indexOf('VANT_MODEL_GATEWAY_REQUIRED') !== -1,
        'malformed policy did not fail closed typed: ' + JSON.stringify(badOut));
});

// ---------------------------------------------------------------------------
// (vant#631 named gap B) clause 3 - provenance in the conformance bundle.
// ---------------------------------------------------------------------------

pin('M14 (CLI) the export bundle carries provenance.json and tampering it fails verify', () => {
    // The brain store resolves from the repo tree, so the export runs with the
    // repo as cwd and writes its bundle to a throwaway dir INSIDE the tree
    // (`--out` must be relative and contained). Both are removed in `finally`.
    const outName = '.tmp-631-bundle-' + Date.now().toString(36);
    const tmp = path.join(ROOT, outName);
    try {
        const r = cli(['export', 'bundle', '--out', outName, '--no-horcrux', '--json'], { cwd: ROOT });
        assert(r.status === 0, 'export exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 300));
        const out = cliJson(r, 'M14 export');
        assert(out.ok === true, 'the export refused: ' + JSON.stringify(out).slice(0, 300));
        assert(out.files.indexOf('provenance.json') !== -1, 'provenance.json is not in the chain: ' + out.files.join(','));
        assert(out.provenance && out.provenance.pins === 1, 'the export did not report the pin: ' + JSON.stringify(out.provenance));

        const file = path.join(tmp, 'provenance.json');
        const pj = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert(pj.kind === 'vant-bundle-provenance', 'wrong kind: ' + pj.kind);
        assert(pj.pins && pj.pins.anthropic && pj.pins.anthropic.modelVersion === '2026-01-15',
            'the bundle does not carry the pin: ' + JSON.stringify(pj.pins));
        assert(Array.isArray(pj.drift) && pj.drift.length >= 1, 'the bundle carries no drift row');
        assert(pj.drift[pj.drift.length - 1].previousVersion === '2025-09-29'
            && pj.drift[pj.drift.length - 1].currentVersion === '2026-01-15',
            'the bundled drift row does not name both versions: ' + JSON.stringify(pj.drift));
        assert(typeof pj.note === 'string' && pj.note.indexOf('self-attestation') !== -1,
            'the bundle does not state the self-attestation limit');

        const ok = cli(['export', 'verify', outName, '--json'], { cwd: ROOT });
        assert(ok.status === 0, 'an intact bundle failed verify: ' + (ok.stdout || ok.stderr).slice(0, 300));

        const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
        tampered.pins.anthropic.modelVersion = '1999-01-01';
        fs.writeFileSync(file, JSON.stringify(tampered, null, 2));
        const bad = cli(['export', 'verify', outName, '--json'], { cwd: ROOT });
        assert(bad.status === 1, 'a tampered provenance file verified (exit ' + bad.status + ')');
        const verdict = cliJson(bad, 'M14 tamper');
        assert(verdict.code === 'E_BUNDLE_TAMPERED', 'the tamper code is ' + verdict.code);
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
