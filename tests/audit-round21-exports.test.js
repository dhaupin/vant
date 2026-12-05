#!/usr/bin/env node
/**
 * Audit round 21 pins — duplicate export keys and message-string error grading.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-exports.test.js
 *
 *   R21-E1  lib/search.js exported `search:` and `indexDocument:` twice in one
 *           object literal; the later definition silently won, so the earlier
 *           pair was dead code (the duplicate-registration class round 20
 *           fixed for `brain_load`). No top-level export key may repeat.
 *   R21-E2  the survivors still map to the same implementations (CONTROL: the
 *           dedupe must not change semantics).
 *   R21-E3  GitHubProvider.getFile graded a failure by searching the message
 *           for '404', so a typed 404 with no '404' in the text threw instead
 *           of answering null.
 *   R21-E4  the same substring test answered null for a 500 whose text merely
 *           mentioned 404 - a real error reported as "file does not exist".
 */

'use strict';

const path = require('path');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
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

/** A GitHubProvider instance with no network: only getFile's grading is used. */
function githubWithRequest(throwing) {
    const { GitHubProvider } = require('../lib/connectors/github');
    const p = Object.create(GitHubProvider.prototype);
    p.owner = 'o';
    p.repoName = 'r';
    p._request = async () => { throw throwing; };
    return p;
}

function err(status, message) {
    const e = new Error(message || 'Provider API error: HTTP ' + status);
    e.status = status;
    return e;
}

(async () => {
    await check('R21-E1 no top-level export key repeats in lib/search.js', async () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'search.js'), 'utf8');
        const start = src.indexOf('module.exports = {');
        assert(start !== -1, 'lib/search.js has no module.exports object literal');
        const block = src.slice(start);
        // Top-level keys: `name:` or the shorthand `name,` (queryBrain is
        // exported shorthand, which a colon-only scan misses). A method
        // definition is followed by `(`, so it cannot match.
        const keys = [...block.matchAll(/^ {4}([A-Za-z_$][\w$]*)\s*(?=[:,])/gm)].map((m) => m[1]);
        assert(keys.length > 20, 'the export scan read too little: ' + keys.length + ' keys');
        const dupes = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
        assert(dupes.length === 0, 'duplicate export keys (later silently wins): ' + dupes.join(', '));
        for (const k of ['search', 'indexDocument', 'queryBrain']) {
            assert(keys.includes(k), 'export scan missed ' + k);
        }
    });

    await check('R21-E2 the surviving search/indexDocument aliases are unchanged (CONTROL)', async () => {
        const s = require('../lib/search');
        assert(s.search === s.queryBrain, 'search no longer maps to queryBrain');
        assert(s.query === s.queryBrain, 'query no longer maps to queryBrain');
        assert.deepStrictEqual(s.indexDocument({ a: 1 }), { indexed: { a: 1 } },
            'indexDocument changed shape');
        assert(typeof s.semantic === 'function' && typeof s.hybrid === 'function',
            'a sibling export went missing');
    });

    await check('R21-E3 a typed 404 with no "404" in the message answers null', async () => {
        const p = githubWithRequest(err(404, 'Provider API error: nothing here'));
        assert.strictEqual(await p.getFile('a/b.md'), null,
            'a typed 404 did not answer null');
    });

    await check('R21-E4 a 500 that mentions 404 is NOT "file does not exist"', async () => {
        const p = githubWithRequest(err(500, 'Provider API error: HTTP 500 (path 404 not found)'));
        await assert.rejects(() => p.getFile('a/b.md'),
            (e) => Number(e.status) === 500, 'a 500 was swallowed as a missing file');
    });

    await check('R21-E5 other statuses still throw, the transport shape still maps to null (CONTROL)', async () => {
        const forbidden = githubWithRequest(err(403, 'Provider API error: HTTP 403 (rate limit)'));
        await assert.rejects(() => forbidden.getFile('a/b.md'),
            (e) => Number(e.status) === 403, 'a 403 was swallowed');

        const bare = new Error('HTTP 404');
        const noTypedStatus = githubWithRequest(bare);
        assert.strictEqual(await noTypedStatus.getFile('a/b.md'), null,
            'the anchored transport message no longer maps to null');

        const incidental = new Error('NETWORK_BLOCKED: internal IP for /x/404');
        const misleading = githubWithRequest(incidental);
        await assert.rejects(() => misleading.getFile('a/b.md'),
            'an unanchored 404 mention decided a failure');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
