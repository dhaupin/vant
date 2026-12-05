#!/usr/bin/env node
'use strict';
/**
 * Edge-input pins — the hostile-but-legal inputs a door or CLI can actually
 * hand these modules. One law, from AGENTS.md: a public function either
 * answers correctly or throws a TYPED VantError; a VERIFIER answers false,
 * a VALIDATOR answers {valid:false}, and a FORMATTER renders a line — none of
 * them throws a raw TypeError because the caller's value had the wrong shape.
 *
 * The probe that found these lives in tmp/edge-probe/ (gitignored); this file
 * is the standing receipt. Every finding pin is DISCRIMINATING: revert the
 * matching lib file and it fails.
 *
 * Run: node tests/edge-inputs.test.js
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('edge-inputs-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});

const brain = require(path.join(ROOT, 'lib', 'brain'));
const citations = require(path.join(ROOT, 'lib', 'citations'));
const schema = require(path.join(ROOT, 'lib', 'schema'));
const tempo = require(path.join(ROOT, 'lib', 'tempo'));
const theme = require(path.join(ROOT, 'lib', 'theme'));

const STORE = path.join(brain.getBrainPath(), '.citations.json');
const writeStore = (v) => fs.writeFileSync(STORE, JSON.stringify(v));
const rowCount = () => JSON.parse(fs.readFileSync(STORE, 'utf8')).sources.length;
const isVantRefusal = (e) => !!(e && typeof e.code === 'string' && !/^ERR_/.test(e.code));

let passed = 0, failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

function refusal(fn) {
    try { fn(); } catch (e) {
        assert.ok(isVantRefusal(e), 'expected a typed Vant refusal, got raw ' + (e.code || e.name) + ': ' + e.message);
        return e;
    }
    throw new Error('expected a refusal, the call returned');
}

(async () => {
    // ================= citations: the store on disk is untrusted =================
    await pin('C1: a store of another shape reads as an empty ledger, not a TypeError', async () => {
        for (const foreign of [{ version: '0.1' }, { sources: 'nope' }, [], 'a string', 42, null]) {
            writeStore(foreign);
            assert.ok(Array.isArray(citations.getAll()), 'getAll() on ' + JSON.stringify(foreign) + ' returned ' + typeof citations.getAll());
            assert.strictEqual(typeof citations.getCommitFooter(), 'string');
            assert.strictEqual(citations.verify('abcdef1'), false);
        }
    });

    await pin('C2: a row that is not an object is dropped; a commit-less row renders as unknown', async () => {
        writeStore({ version: '1.0', sources: [null, 7, {}, { commit: 'abcdef1234', context: 'why' }] });
        const all = citations.getAll();
        assert.deepStrictEqual(all, [{}, { commit: 'abcdef1234', context: 'why' }], 'non-object rows must not reach a formatter');
        const footer = citations.getCommitFooter();
        assert.ok(footer.includes('[Source: unknown]'), 'a commit-less row must render, not crash: ' + JSON.stringify(footer));
        assert.ok(footer.includes('[Source: abcdef1] (why)'), 'the real row must keep its exact format');
    });

    await pin('C3: verify is total over the ref and still answers true for a real one', async () => {
        writeStore({ version: '1.0', sources: [{ id: 1, commit: 'abcdef1234', context: '' }] });
        for (const ref of [123, null, undefined, ['abcdef1'], {}, true]) {
            assert.strictEqual(citations.verify(ref), false, 'verify(' + JSON.stringify(ref) + ') must answer false');
        }
        assert.strictEqual(citations.verify('abcdef1'), true, 'control: a cited prefix still verifies');
        assert.strictEqual(citations.verify('fffffff'), false, 'control: an uncited ref still fails');
    });

    await pin('C4: the formatters are total and keep the canon format for a real row', async () => {
        assert.strictEqual(citations.formatCitation({}), '[Source: unknown]');
        assert.strictEqual(citations.formatCitation(null), '[Source: unknown]');
        assert.strictEqual(citations.formatCitation({ commit: 42 }), '[Source: 42]');
        assert.strictEqual(citations.formatCitation({ commit: 'abcdef1234', context: 'why' }), '[Source: abcdef1] (why)');
        assert.strictEqual(citations.formatCitations(null), '');
        assert.strictEqual(citations.formatCitations([{}]), '[Source: unknown]');
        assert.strictEqual(citations.generateReceipts({}), '\n\n_No sources_');
        assert.ok(citations.generateReceipts([{ commit: 'abcdef1', path: 'lib/x.js' }]).includes('abcdef1: lib/x.js'));
    });

    await pin('C5: a refused add writes NO row; a legit add still appends', async () => {
        writeStore({ version: '1.0', sources: [] });
        refusal(() => citations.addSource(undefined));
        assert.strictEqual(rowCount(), 0, 'a refused add must not leave a row behind');
        refusal(() => citations.addSource(42));
        assert.strictEqual(rowCount(), 0, 'a refused add must not leave a row behind');
        const added = citations.addSource('deadbeef99', 42);
        assert.ok(added && added.commit === 'deadbeef99', 'control: a real commit still records');
        assert.strictEqual(added.context, '42', 'a non-string context is recorded as text, not thrown on');
        assert.strictEqual(rowCount(), 1);
        assert.ok(citations.verify('deadbee'), 'the appended row is verifiable');
    });

    // ================= schema: a validator answers a verdict =================
    await pin('S1: validateState answers {valid:false} for a non-object state', async () => {
        for (const state of [null, undefined, 42, 'x', [], true]) {
            const r = schema.validateState(state, { a: 'string' });
            assert.strictEqual(r.valid, false, 'validateState(' + JSON.stringify(state) + ') must refuse');
            assert.ok(Array.isArray(r.errors) && r.errors.length > 0, 'a refusal names why');
        }
    });

    await pin('S2: validateState answers {valid:false} for a missing schema', async () => {
        for (const s of [null, undefined, 'nope']) {
            assert.strictEqual(schema.validateState({ a: 1 }, s).valid, false);
        }
    });

    await pin('S3: control - the valid and invalid verdicts are unchanged', async () => {
        assert.strictEqual(schema.validateState({ a: 'x' }, { a: 'string' }).valid, true);
        const missing = schema.validateState({}, { a: 'string' });
        assert.deepStrictEqual(missing.errors, ['Missing key: a']);
        assert.strictEqual(schema.validateState({ a: 1 }, { a: 'string' }).valid, false);
    });

    await pin('S4: validateFile refuses a non-string name instead of throwing from the read', async () => {
        for (const name of [null, undefined, {}, []]) {
            const r = schema.validateFile(name);
            assert.strictEqual(r.valid, false, 'validateFile(' + JSON.stringify(name) + ') must refuse');
        }
        const control = schema.validateFile('brain.json');
        assert.strictEqual(control.valid, false);
        assert.ok(/not found|parse/i.test(control.error), 'control: a real name still reads: ' + control.error);
    });

    // ================= tempo: owner intent is never silently inverted =================
    await pin('T1: a signed duration refuses instead of flipping the sign', async () => {
        for (const spec of ['-5 minutes', '+30m', '-30', '-1h']) {
            const e = refusal(() => tempo.parseDuration(spec));
            assert.ok(/unsigned/.test(e.message), 'the refusal says why: ' + e.message);
        }
    });

    await pin('T2: control - the positive grammar is byte-identical', async () => {
        assert.strictEqual(tempo.parseDuration('30m'), 1800000);
        assert.strictEqual(tempo.parseDuration('30 minutes'), 1800000);
        assert.strictEqual(tempo.parseDuration('1h 30m'), 5400000);
        assert.strictEqual(tempo.parseDuration('1.5 hours'), 5400000);
        assert.strictEqual(tempo.parseDuration('90s'), 90000);
    });

    await pin('T3: a refusal echoes what was refused, never the whole paste', async () => {
        for (const spec of ['a'.repeat(100000), '9'.repeat(100000) + ' hours']) {
            const e = refusal(() => tempo.parseDuration(spec));
            assert.ok(e.message.length < 300, 'the refusal message was ' + e.message.length + ' chars for a 100k input');
        }
    });

    // ================= theme: the output layer renders, never throws =================
    await pin('M1: sanitize is total - a hostile value renders as nothing', async () => {
        assert.strictEqual(theme.sanitize({ toString() { throw new Error('hostile'); } }), '');
        assert.strictEqual(theme.sanitize('a\u001b[31mred'), 'a[31mred', 'control: control chars are still stripped');
    });

    await pin('M2: the 10k cap never splits a surrogate pair', async () => {
        // The leading ASCII char puts the cap at an ODD offset, i.e. between
        // the two halves of an astral codepoint (the split the pin is for).
        const out = theme.sanitize('a' + '\u{1F600}'.repeat(6000));
        assert.ok(out.length <= 10000, 'cap held: ' + out.length);
        assert.ok(out.startsWith('a'), 'the head survives');
        const last = out.charCodeAt(out.length - 1);
        assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'output ends on a lone high surrogate');
        assert.strictEqual(out.slice(1), '\u{1F600}'.repeat((out.length - 1) / 2), 'every kept codepoint is whole');
    });

    await pin('M3: applyToMCP survives a null options bag and keeps its shape', async () => {
        const bare = theme.applyToMCP(undefined, null);
        assert.strictEqual(bare._theme.status, 'info');
        assert.strictEqual(bare._theme.icon, '\u2139');
        const kept = theme.applyToMCP({ ok: 1 }, null);
        assert.strictEqual(kept.ok, 1, 'control: the result payload survives');
        assert.strictEqual(theme.mcp.success({ ok: 1 })._theme.icon, '\u2713', 'control: the helper icon is unchanged');
    });

    console.log('\n=== edge-inputs: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
})();
