#!/usr/bin/env node
/**
 * Issue #709 pins - VectorStorage document indexing uses VAF's document gate
 * (`blobContent`) instead of the prompt-injection filter, and `addBulk` keeps
 * the rest of the batch moving when a single document is refused.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/vector-markdown-docs.test.js
 *
 *   M1  addBulk indexes a markdown table and a fenced code block without VAF refusal
 *   M2  a deliberately blocked document refuses by id while valid siblings still land
 *   M3  query embedding in searchAsync still runs the full caller-input VAF filter (CONTROL)
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage', 'vector'));

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

(async () => {
    await check('M1 addBulk indexes markdown table and code fence chunks', async () => {
        const store = new VectorStorage();
        const docs = [
            {
                id: 'md-table',
                text: '## Core Runtime\n| Module | Purpose |\n|--------|---------|\n| vector | Semantic index |',
                metadata: { kind: 'table' }
            },
            {
                id: 'md-fence',
                text: 'Example code:\n```js\nconst msg = `hello ${name}`;\n```\nPath: /tmp/example/../notes.md',
                metadata: { kind: 'code' }
            }
        ];

        const out = await store.addBulk(docs);
        assert(Array.isArray(out) && out.length === 2, 'expected 2 results, got ' + JSON.stringify(out));
        assert(out[0] === true && out[1] === true, 'expected both rows written, got ' + JSON.stringify(out));
        assert(store._data.size === 2, 'expected store size 2, got ' + store._data.size);
        assert(store._data.get('md-table').vector.length === 384,
            'table doc must embed at provider width (384), not 128-wide hash fallback; got ' + store._data.get('md-table').vector.length);
        assert(store._data.get('md-fence').vector.length === 384,
            'code-fence doc must embed at provider width (384), not 128-wide hash fallback; got ' + store._data.get('md-fence').vector.length);
    });

    await check('M2 one deliberately blocked document names its id and still writes valid siblings', async () => {
        const store = new VectorStorage();
        // Exceeds VAF's maximum string length (100000 chars) so blobContent length gate refuses it.
        const oversized = 'x'.repeat(150000);
        const docs = [
            { id: 'before-ok', text: 'First valid markdown | col | row |' },
            { id: 'blocked-doc-42', text: oversized },
            { id: 'after-ok', text: 'Third valid markdown `inline code`' }
        ];

        let err = null;
        try {
            await store.addBulk(docs);
        } catch (e) {
            err = e;
        }

        assert(err, 'expected addBulk to refuse when a document is blocked');
        assert(/blocked-doc-42/.test(err.message), 'refusal must name blocked doc id: ' + err.message);
        assert(err.written === 2, 'expected err.written === 2, got ' + err.written);
        assert(Array.isArray(err.results) && err.results.length === 3, 'expected 3 per-row answers');
        assert(err.results[0] === true, 'first row should be written');
        assert(err.results[1] && err.results[1].id === 'blocked-doc-42' && err.results[1].ok === false,
            'second row should carry id and ok:false');
        assert(err.results[2] === true, 'third row after blocked doc should still be written');
        assert(store._data.size === 2, 'expected 2 valid documents indexed, got ' + store._data.size);
    });

    await check('M3 searchAsync still applies full VAF filter to caller queries (CONTROL)', async () => {
        const store = new VectorStorage();
        await store.addAsync('d1', 'Clean document text');
        let err = null;
        try {
            await store.searchAsync('normal | injected');
        } catch (e) {
            err = e;
        }
        assert(err, 'expected searchAsync to still reject shell-pipe caller query');
    });

    await check('M4 non-row-scoped denial (E_CAPABILITY_DENIED) is never downgraded to hash and aborts addBulk', async () => {
        const embed = require(path.join(ROOT, 'lib', 'embed'));
        const errors = require(path.join(ROOT, 'lib', 'error'));
        const origGenerate = embed.generate;
        let calls = 0;
        embed.generate = async (text, opts) => {
            calls++;
            if (calls === 2) {
                throw new errors.VantError('capability denied', { code: 'E_CAPABILITY_DENIED', retryable: false });
            }
            return origGenerate(text, opts);
        };
        try {
            const store = new VectorStorage();
            let err = null;
            try {
                await store.addBulk([
                    { id: 'first-ok', text: 'First document' },
                    { id: 'denied-row', text: 'Second document' },
                    { id: 'never-reached', text: 'Third document' }
                ]);
            } catch (e) {
                err = e;
            }
            assert(err && err.code === 'E_CAPABILITY_DENIED',
                'expected E_CAPABILITY_DENIED refusal, got ' + (err && err.code));
            assert(err.written === 1, 'expected err.written === 1, got ' + err.written);
            assert(store._data.size === 1 && store._data.has('first-ok') && !store._data.has('never-reached'),
                'batch must abort immediately on non-row-scoped denial without writing later rows');
        } finally {
            embed.generate = origGenerate;
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) {
        for (const f of failures) console.error('FAIL:', f);
        process.exit(1);
    }
})();
