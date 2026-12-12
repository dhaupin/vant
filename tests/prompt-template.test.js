#!/usr/bin/env node
/**
 * Prompt template integrity (vant#632).
 *
 * THE GAP. A system prompt is policy, and in this tree it is a markdown file
 * (`models/public/<brain>/agents/vant-agent-<id>/AGENT.md`). Measured before
 * the fix: nothing hashed the 26 shipped templates, nothing recorded which one
 * produced a decision, and `lib/agents/protos.js` searched `models/private/…`
 * FIRST - so a brain-local copy of an id silently replaced a shipped prompt.
 *
 * WHAT THIS SUITE GRADES:
 *   P1 the catalogue hashes every shipped template, and a changed template
 *      changes the recorded digest (BEHAVIOURAL: a local copy's digest moves
 *      when its bytes move)
 *   P2 a brain-local copy of a shipped id is REFUSED typed, naming both
 *      digests; `allowLocal(id, {by})` records the override and the audit row,
 *      and an override with no operator identity is refused
 *      (BEHAVIOURAL: the refusal is the seam; see the header of the module)
 *   P3 `record(id)` puts the template digest on the audit row for the decision
 *      (BEHAVIOURAL: no `template:used` row existed pre-fix)
 *   P4 a changed template is DRIFT against the versioned manifest, by id, with
 *      both digests, and an unrecorded one is UNTRACKED - and the shipped set
 *      on disk matches the manifest (GATE)
 *   P5 the export bundle carries the digests, and editing them fails verify
 *      (BEHAVIOURAL: pre-fix provenance.json has no `templates` key)
 *   P6 CONTROL: a shipped template resolves unchanged, an unknown id is a typed
 *      404, and an id that is a path is refused before it is one
 *
 * PRE-FIX: `lib/prompt-template.js` does not exist, so every pin fails with
 * MODULE_NOT_FOUND - that is ABSENCE, not discrimination. The discriminating
 * measurement for P2 is a seam removal: with the shadow check deleted,
 * `resolve()` answers the local template and P2 fails. Recorded in the commit.
 *
 * Run: node tests/prompt-template.test.js
 *      node tests/prompt-template.test.js --rebuild   (regenerate the manifest;
 *      add the `template: <id> <old-hash> -> <new-hash>` changelog note by hand)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('rb632tpl' + Date.now().toString(36));
process.env.VANT_BRAIN = SCRATCH;

const templates = require(path.join(ROOT, 'lib', 'prompt-template'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const eb = require(path.join(ROOT, 'lib', 'export-bundle'));
const hash = require(path.join(ROOT, 'lib', 'hash'));

const OUT = path.join('bundles', 'prompt-template-632');
const BRAIN_DIR = path.join(ROOT, 'models', 'private', SCRATCH);

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') throw new Error('async pin must be awaited');
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e).split('\n')[0]);
    }
}
async function pinAsync(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e).split('\n')[0]);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function localPath(id) {
    return path.join(BRAIN_DIR, 'agents', 'vant-agent-' + id, 'AGENT.md');
}
function writeLocal(id, text) {
    const p = localPath(id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
    return p;
}
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent is fine */ } }
function rows(action) {
    const ledger = audit.getLedger();
    const all = (ledger && ledger.entries) || [];
    return action ? all.filter((e) => e.action === action) : all;
}

function main() {
    console.log('\n=== prompt-template ===\n');

    if (process.argv.includes('--rebuild')) {
        const r = templates.rebuildManifest();
        console.log('manifest rewritten: ' + r.file + ' (' + r.templates + ' templates, digest ' + r.digest.slice(0, 12) + '…)\n');
    }

    // ---------------------------------------------------------------- P1
    pin('P1 the catalogue hashes every shipped template, and a changed template changes the digest', () => {
        const cat = templates.catalogue();
        assert(cat.shipped.length >= 20, 'the shipped set is suspiciously small: ' + cat.shipped.length);
        assert(!cat.unreadable.length, 'an agents dir could not be read: ' + cat.unreadable.join('; '));
        const id = cat.shipped[0];
        const entry = cat.templates[id];
        const direct = hash.sha256(fs.readFileSync(path.join(ROOT, entry.rel)));
        assert(entry.sha256 === direct, 'the catalogue digest is not the file digest for ' + id);
        assert(entry.bytes === fs.statSync(path.join(ROOT, entry.rel)).size, 'byte count is not the file size');

        // A LOCAL template (no shipped twin) whose bytes move takes a new digest.
        writeLocal('p1-probe', 'you are a probe\n');
        const a = templates.catalogue().templates['p1-probe'];
        assert(a && a.source === 'local', 'the local template is not in the catalogue');
        assert(a.sha256 === hash.sha256('you are a probe\n'), 'the local digest is not sha256 of its bytes');
        writeLocal('p1-probe', 'you are a probe\nthe policy changed\n');
        const b = templates.catalogue().templates['p1-probe'];
        assert(b.sha256 !== a.sha256, 'a changed template kept its digest: ' + b.sha256);
        return { a: a.sha256, b: b.sha256, shipped: cat.shipped.length };
    });

    // ---------------------------------------------------------------- P2
    pin('P2 a brain-local copy may not silently shadow a shipped template', () => {
        const id = 'general';
        const shipped = templates.resolve(id);
        assert(shipped.source === 'shipped', 'the shipped template does not resolve as shipped');
        const before = rows('template:override').length;

        writeLocal(id, 'you are general, but someone rewrote the policy\n');
        let refusal = null;
        try { templates.resolve(id); }
        catch (e) { refusal = e; }
        assert(refusal, 'a shadowing local copy resolved with no word');
        assert(refusal.code === 'E_PROMPT_TEMPLATE_SHADOWED',
            'the refusal is not typed: ' + refusal.code);
        assert(refusal.details && refusal.details.shippedHash === shipped.sha256,
            'the refusal does not name the shipped digest it would replace');
        assert(typeof refusal.details.localHash === 'string' && refusal.details.localHash !== shipped.sha256,
            'the refusal does not name the local digest');

        // No operator identity = no override.
        let anon = null;
        try { templates.allowLocal(id, {}); }
        catch (e) { anon = e; }
        assert(anon && anon.code === 'E_PROMPT_TEMPLATE_SHADOWED',
            'an anonymous override was accepted (code ' + (anon && anon.code) + ')');
        assert(templates.overrides().allow[id] === undefined, 'an anonymous override reached the store');

        const approved = templates.allowLocal(id, { by: 'operator@test' });
        assert(approved.audited === true, 'the override was not audited');
        const after = rows('template:override');
        assert(after.length === before + 1, 'no template:override row landed');
        const row = after[after.length - 1];
        assert(row.data && row.data.id === id && row.data.shippedHash === shipped.sha256
            && row.data.by === 'operator@test', 'the override row does not carry both digests and the operator');

        const local = templates.resolve(id);
        assert(local.source === 'local', 'the approved local copy does not resolve');
        assert(local.shadowed === true, 'the resolved local copy is not flagged as a shadow');
        assert(local.override && local.override.by === 'operator@test', 'the override is not reported on the answer');
        return { shipped: shipped.sha256, local: local.sha256 };
    });

    // ---------------------------------------------------------------- P3
    pin('P3 record() puts the template digest on the audit row', () => {
        const before = rows('template:used').length;
        const r = templates.record('api', { by: 'operator@test' });
        assert(r.audited === true, 'the row was not written: ' + r.error);
        const after = rows('template:used');
        assert(after.length === before + 1, 'no template:used row landed');
        const row = after[after.length - 1];
        assert(row.data && row.data.id === 'api', 'the row does not name the template');
        assert(row.data.sha256 === r.sha256, 'the row digest is not the template digest');
        assert(row.data.source === 'shipped', 'the row does not say where the template came from');
        assert(row.data.by === 'operator@test', 'the row does not name who recorded it');
    });

    // ---------------------------------------------------------------- P4
    pin('P4 a changed or unrecorded template is reported, and the shipped set matches the manifest', () => {
        // A template the manifest does not name is UNTRACKED, and one whose
        // bytes moved is DRIFT: both shapes are a change the gate must see,
        // and neither may pass as "no change".
        const v = templates.verify();
        assert(v.ok === false, 'a tree with an unrecorded, edited template verified clean');
        const driftIds = v.drift.map((d) => d.id);
        assert(driftIds.includes('general'), 'the shadowed template is not reported as drift');
        assert(v.untracked.includes('p1-probe'), 'an unrecorded template is not reported');
        for (const d of v.drift) {
            assert(typeof d.from === 'string' && typeof d.to === 'string' && d.from !== d.to,
                'a drift row does not carry both digests: ' + JSON.stringify(d));
        }
        assert(v.manifestUnreadable === null, 'the manifest cannot be read: ' + v.manifestUnreadable);

        // The manifest must be CURRENT for the shipped set: an edit that skips
        // the manifest is caught here, not in review.
        const body = templates.manifestBody();
        const onDisk = templates.manifest();
        for (const id of Object.keys(onDisk.templates)) {
            const recorded = onDisk.templates[id];
            const was = typeof recorded === 'string' ? recorded : recorded.sha256;
            const now = body.templates[id] && body.templates[id].sha256;
            if (id === 'general' || id === 'p1-probe') continue;
            assert(was === now, 'the manifest is stale for ' + id + ': ' + String(was).slice(0, 12) + '… vs ' + String(now).slice(0, 12) + '…');
        }
    });

    // ---------------------------------------------------------------- P5
    rmrf(path.join(ROOT, OUT));
    let bundleDir = null;
    const bundlePin = pinAsync('P5 the export bundle carries the digests, and editing them fails verify', async () => {
        const r = await eb.exportBundle({ out: OUT, includeHorcrux: false, label: 'p632' });
        assert(r.ok === true, 'assemble refused: ' + JSON.stringify(r).slice(0, 160));
        bundleDir = path.join(ROOT, OUT);
        const prov = JSON.parse(fs.readFileSync(path.join(bundleDir, 'provenance.json'), 'utf8'));
        assert(prov.templates && typeof prov.templates === 'object', 'provenance.json carries no templates section');
        assert(prov.templates.count === Object.keys(prov.templates.hashes).length,
            'template count does not match the hash map');
        assert(prov.templates.count >= 20, 'the bundle hashed too few prompts: ' + prov.templates.count);
        assert(prov.templates.hashes.api === templates.manifest().templates.api.sha256,
            'the bundled digest is not the template digest');
        assert(Array.isArray(prov.templates.shadowed) && prov.templates.shadowed.includes('general'),
            'the bundle does not disclose the shadowed template');
        assert(prov.templates.overrides.general && prov.templates.overrides.general.by === 'operator@test',
            'the bundle does not carry the approved override');

        // Editing a digest in the bundle must fail verify (the file is in the chain).
        const p = path.join(bundleDir, 'provenance.json');
        const text = fs.readFileSync(p, 'utf8');
        fs.writeFileSync(p, text.replace(/"api": "[0-9a-f]{64}"/, '"api": "' + 'f'.repeat(64) + '"'), 'utf8');
        const v = eb.verifyBundle({ dir: OUT });
        assert(v.ok === false, 'a bundle with an edited template digest verified');
        assert(v.code === 'E_BUNDLE_TAMPERED', 'the verify refusal is not typed: ' + v.code);
    });

    // ---------------------------------------------------------------- P6
    pin('P6 CONTROL: a shipped template resolves, an unknown id is a typed 404, a path id is refused', () => {
        const t = templates.resolve('api');
        assert(t.source === 'shipped', 'the shipped template did not resolve as shipped');
        assert(t.override === null && t.shadowed === false, 'a clean shipped template is reported as a shadow');
        for (const bad of ['nope-not-a-template', '../etc', 'a/b', 'CON']) {
            let err = null;
            try { templates.resolve(bad); } catch (e) { err = e; }
            assert(err && err.code === 'E_PROMPT_TEMPLATE_UNKNOWN',
                'the id ' + JSON.stringify(bad) + ' answered ' + (err && err.code));
        }
    });

    const done = () => {
        rmrf(path.join(ROOT, OUT));
        console.log('\n' + (results.failed === 0 ? '\u2713' : '\u2717') + ' prompt-template: '
            + results.passed + ' passed, ' + results.failed + ' failed\n');
        process.exit(results.failed === 0 ? 0 : 1);
    };
    bundlePin.then(done, done);
}

main();
