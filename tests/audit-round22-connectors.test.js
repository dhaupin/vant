#!/usr/bin/env node
/**
 * Audit round 22 pins - a lookup failure is not an absence.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round22-connectors.test.js
 *
 *   R22-C1  getFileSha answers null for a 404 (the absent file) ......... CONTROL
 *   R22-C2  getFileSha RETHROWS a 500 (it used to answer null, so the caller
 *           read \"the file is new\" and wrote without a sha)
 *   R22-C3  getFileSha rejects a 403 whose message/path mentions 404 (the
 *           substring trap: `includes('404')` cannot decide not-found)
 *   R22-C4  setFile's SHA pre-fetch rethrows a 500 and NEVER issues the PUT
 *           (blind overwrite/create)
 *   R22-C5  setFile still creates when the pre-fetch says 404 (no sha in body) CONTROL
 *   R22-C6  setFile still updates when the pre-fetch returns a sha .......... CONTROL
 *   R22-C7  getFile keeps the round-21 contract: 404 -> null, 500 -> throw . CONTROL
 *
 * The transport is stubbed on the PROVIDER INSTANCE (`_request`), the narrowest
 * seam: no network, no patching of lib/network.js or lib/remote.js.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { GitHubProvider } = require(path.join(ROOT, 'lib', 'connectors', 'github'));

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

function httpError(status, message) {
    const e = new Error(message || ('HTTP ' + status));
    e.status = status;
    return e;
}

/** A provider whose transport answers from a queue and records every call. */
function provider(queue) {
    const p = new GitHubProvider({ repo: 'owner/repo', token: 'tok' });
    p.calls = [];
    p._request = async (endpoint, options = {}) => {
        p.calls.push({ endpoint, options });
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (typeof next === 'function') return next(endpoint, options);
        if (next instanceof Error) throw next;
        return next;
    };
    return p;
}

(async () => {
    await check('R22-C1 getFileSha: a 404 is an absent file (CONTROL)', async () => {
        const p = provider([httpError(404)]);
        assert.strictEqual(await p.getFileSha('notes/readme.md'), null);
    });

    await check('R22-C2 getFileSha: a 500 is rethrown, never null', async () => {
        const p = provider([httpError(500, 'HTTP 500 internal')]);
        await assert.rejects(() => p.getFileSha('notes/readme.md'),
            (e) => Number(e.status) === 500, 'a server error was answered as an absent sha');
    });

    await check('R22-C3 getFileSha: a 403 mentioning 404 is not not-found', async () => {
        const p = provider([httpError(403, 'HTTP 403 forbidden: notes/file-404.md')]);
        await assert.rejects(() => p.getFileSha('notes/file-404.md'),
            (e) => Number(e.status) === 403, 'a 403 whose path mentions 404 was read as absent');
    });

    await check('R22-C4 setFile: a failed SHA pre-fetch rethrows and sends no PUT', async () => {
        const p = provider([httpError(500, 'HTTP 500 boom')]);
        await assert.rejects(() => p.setFile('notes/readme.md', 'body'),
            (e) => Number(e.status) === 500, 'setFile swallowed the lookup failure');
        assert.strictEqual(p.calls.length, 1,
            'setFile issued ' + p.calls.length + ' requests (the PUT went out blind)');
        assert.ok(!p.calls.some(c => c.options && c.options.method === 'PUT'),
            'a PUT was sent without a sha after the lookup failed');
    });

    await check('R22-C5 setFile: a 404 pre-fetch still creates, with no sha (CONTROL)', async () => {
        const p = provider([httpError(404), { content: { sha: 'new' } }]);
        await p.setFile('notes/new.md', 'fresh');
        assert.strictEqual(p.calls.length, 2, 'expected the lookup + the PUT, got ' + p.calls.length);
        const put = p.calls[1];
        assert.strictEqual(put.options.method, 'PUT', 'the second request was not the PUT');
        assert.ok(!JSON.parse(put.options.body).sha, 'a sha was sent for a file that does not exist');
    });

    await check('R22-C6 setFile: an existing sha still rides the PUT (CONTROL)', async () => {
        const p = provider([{ sha: 'abc123' }, { content: { sha: 'abc123' } }]);
        await p.setFile('notes/readme.md', 'body');
        const put = p.calls[1];
        assert.strictEqual(put.options.method, 'PUT', 'the second request was not the PUT');
        assert.strictEqual(JSON.parse(put.options.body).sha, 'abc123',
            'the sha-guarded update path lost its sha');
    });

    await check('R22-C7 getFile keeps 404 -> null and 500 -> throw (CONTROL)', async () => {
        const absent = provider([httpError(404)]);
        assert.strictEqual(await absent.getFile('notes/readme.md'), null);
        const broken = provider([httpError(500, 'HTTP 500 internal')]);
        await assert.rejects(() => broken.getFile('notes/readme.md'),
            (e) => Number(e.status) === 500, 'getFile answered null for a server error');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
