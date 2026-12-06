#!/usr/bin/env node
/**
 * Audit round 44 pins - a verify can only compare what the provider can read.
 *
 * Round 43 taught sync.verifyProvider() to digest-verify a provider that exposes
 * getRemoteCorpus()/getSnapshot(), and to answer basis:'reachability' (NOT
 * verified-by-digest) when it cannot. The real connectors had no such method, so
 * a real GitHub/Gitea remote could never be caught as empty or unrelated.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round44-connectorcorpus.test.js
 *
 *   R44-C1  GitHub getRemoteCorpus reads the brain's markdown back, keyed like
 *           the local corpus (private wins) ........................ DISCRIMINATING
 *   R44-C2  a 403/rate-limited read REJECTS typed, never an empty corpus
 *           (an empty answer would read as "remote is empty / drift") . DISCRIMINATING
 *   R44-C3  the file cap is enforced and REFUSED by name, never a partial
 *           corpus compared byte-for-byte .............................. DISCRIMINATING
 *   R44-C4  a truncated tree is refused, not silently partial ........... DISCRIMINATING
 *   R44-C5  Gitea getRemoteCorpus reads through tree + blob .............. DISCRIMINATING
 *   R44-C6  Gitea a rate-limited read rejects typed ...................... DISCRIMINATING
 *   R44-C7  GitHub getFile / getFileSha / isConfigured unchanged ........ CONTROL
 *   R44-C8  sync.verifyProvider over a REAL connector answers basis:'digest'
 *           (pre-fix the same connector answered 'reachability') ..... DISCRIMINATING
 *
 * The transport is stubbed on the PROVIDER INSTANCE (`_request`), the narrowest
 * seam used by tests/audit-round22-connectors.test.js: no network.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// LOAD ORDER MATTERS (pre-existing landmine, reported to the parent):
// lib/remote.js destructures every connector at load time (`const { GitHubProvider }
// = require('./connectors/github')`). Requiring a connector FIRST means remote.js
// loads while that connector is still initialising, so it captures `undefined` and
// every later `getAllProviders()` / `verifyProvider()` throws "GitHubProvider is not
// a constructor". Requiring remote first is the safe order; the fix belongs to
// lib/remote.js (make the connector requires lazy), not to this pin.
require(path.join(ROOT, 'lib', 'remote'));
const { GitHubProvider } = require(path.join(ROOT, 'lib', 'connectors', 'github'));
const { GiteaProvider } = require(path.join(ROOT, 'lib', 'connectors', 'gitea'));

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

function b64(text) {
    return Buffer.from(String(text), 'utf8').toString('base64');
}

/** A provider whose transport answers from a handler and records every call. */
function stub(Provider, handler, config = {}) {
    const p = new Provider(Object.assign({ repo: 'owner/repo', token: 'tok' }, config));
    p.calls = [];
    p._request = async (endpoint, options = {}) => {
        p.calls.push({ endpoint, options });
        return handler(endpoint, options);
    };
    return p;
}

function isTypedConfigRefusal(e) {
    return !!(e && e.code === 'CONFIG_INVALID' && e.retryable === false);
}

(async () => {
    await check('R44-C1 GitHub: the brain corpus comes back keyed like the local corpus (private wins)', async () => {
        const blobs = {
            s1: 'NAME: vant\n',
            s2: '- a private lesson\n',
            s3: '- a public note\n',
            s4: 'stale public identity'
        };
        const p = stub(GitHubProvider, (endpoint) => {
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return {
                    tree: [
                        { path: 'models/private/vant/identity.md', type: 'blob', sha: 's1' },
                        { path: 'models/private/vant/lessons/private.md', type: 'blob', sha: 's2' },
                        { path: 'models/private/vant/.providers.json', type: 'blob', sha: 's3' },
                        { path: 'models/public/vant/notes.md', type: 'blob', sha: 's3' },
                        { path: 'models/public/vant/identity.md', type: 'blob', sha: 's4' },
                        { path: 'models/private/vant/lessons', type: 'tree', sha: 'tree1' },
                        { path: 'models/private/other/identity.md', type: 'blob', sha: 's4' }
                    ]
                };
            }
            const shark = endpoint.split('/git/blobs/')[1];
            return { encoding: 'base64', content: b64(blobs[shark]) };
        });

        const corpus = await p.getRemoteCorpus({ brain: 'vant' });
        const byId = new Map(corpus.map(f => [f.id, f]));

        assert.deepStrictEqual(corpus.map(f => f.id), ['identity.md', 'lessons/private.md', 'notes.md'],
            'corpus ids were not stripped to the brain-relative key: ' + corpus.map(f => f.id).join(','));
        assert.strictEqual(byId.get('identity.md').content, 'NAME: vant\n',
            'a PUBLIC file of the same id shadowed the private one (local precedence is private-wins)');
        assert.strictEqual(byId.get('identity.md').source, 'private');
        assert.strictEqual(byId.get('notes.md').source, 'public');
        assert.ok(!byId.has('.providers.json'), 'a dotfile (.providers.json) was read as brain corpus');
        assert.ok(!corpus.some(f => f.path.indexOf('models/private/other/') !== -1),
            'another brain\'s files leaked into this brain\'s corpus');
    });

    await check('R44-C2 GitHub: a rate-limited/403 read REJECTS typed, never an empty corpus', async () => {
        const p = stub(GitHubProvider, () => { throw httpError(403, 'HTTP 403 rate limit exceeded'); });
        await assert.rejects(() => p.getRemoteCorpus({ brain: 'vant' }),
            (e) => Number(e.status) === 403,
            'a 403 was swallowed (an empty corpus reads as "remote is empty")');
        assert.ok(p.calls.length >= 1);

        // A failure on the CONTENT read is equally not an absence.
        const p2 = stub(GitHubProvider, (endpoint) => {
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return { tree: [{ path: 'models/private/vant/identity.md', type: 'blob', sha: 's1' }] };
            }
            throw httpError(429, 'HTTP 429 too many requests');
        });
        await assert.rejects(() => p2.getRemoteCorpus({ brain: 'vant' }),
            (e) => Number(e.status) === 429,
            'a failed blob read was answered as an empty file');
    });

    await check('R44-C3 GitHub: the file cap is refused by name (no partial corpus as "drift")', async () => {
        const p = stub(GitHubProvider, (endpoint) => {
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return {
                    tree: [
                        { path: 'models/private/vant/a.md', type: 'blob', sha: 's1' },
                        { path: 'models/private/vant/b.md', type: 'blob', sha: 's1' },
                        { path: 'models/private/vant/c.md', type: 'blob', sha: 's1' }
                    ]
                };
            }
            return { encoding: 'base64', content: b64('x') };
        });
        await assert.rejects(() => p.getRemoteCorpus({ brain: 'vant', maxFiles: 2 }),
            (e) => isTypedConfigRefusal(e) && /2 files/.test(e.message),
            'the file cap was not enforced with a typed refusal');

        // The byte cap is the same law.
        const p2 = stub(GitHubProvider, (endpoint) => {
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return { tree: [{ path: 'models/private/vant/big.md', type: 'blob', sha: 's1' }] };
            }
            return { encoding: 'base64', content: b64('x'.repeat(64)) };
        });
        await assert.rejects(() => p2.getRemoteCorpus({ brain: 'vant', maxBytes: 8 }),
            (e) => isTypedConfigRefusal(e) && /bytes/.test(e.message),
            'the byte cap was not enforced with a typed refusal');
    });

    await check('R44-C4 GitHub: a truncated tree is refused, not silently partial', async () => {
        const p = stub(GitHubProvider, () => ({ truncated: true, tree: [] }));
        await assert.rejects(() => p.getRemoteCorpus({ brain: 'vant' }),
            (e) => isTypedConfigRefusal(e) && /truncated/.test(e.message),
            'a truncated tree was read as the whole tree');
    });

    await check('R44-C5 Gitea: the brain corpus reads through tree + blob', async () => {
        const blobs = { s1: 'identity body', s2: 'lesson body' };
        const p = stub(GiteaProvider, (endpoint) => {
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return {
                    tree: [
                        { path: 'models/public/vant/identity.md', type: 'blob', sha: 's1' },
                        { path: 'models/public/vant/lessons/x.md', type: 'blob', sha: 's2' },
                        { path: 'models/public/vant/README.txt', type: 'blob', sha: 's2' }
                    ]
                };
            }
            const shark = endpoint.split('/git/blobs/')[1];
            return { sha: shark, encoding: 'base64', content: b64(blobs[shark]) };
        }, { url: 'https://gitea.test' });

        const corpus = await p.getRemoteCorpus({ brain: 'vant' });
        assert.deepStrictEqual(corpus.map(f => f.id), ['identity.md', 'lessons/x.md'],
            'gitea corpus ids were wrong: ' + corpus.map(f => f.id).join(','));
        assert.strictEqual(corpus[1].content, 'lesson body');
        assert.ok(!corpus.some(f => f.id === 'README.txt'), 'a non-corpus extension (.txt) was included');
    });

    await check('R44-C6 Gitea: a rate-limited read rejects typed, never an empty corpus', async () => {
        const p = stub(GiteaProvider, () => { throw httpError(429, 'HTTP 429 slow down'); }, { url: 'https://gitea.test' });
        await assert.rejects(() => p.getRemoteCorpus({ brain: 'vant' }),
            (e) => Number(e.status) === 429,
            'gitea swallowed the rate limit');
    });

    await check('R44-C7 CONTROL: getFile / getFileSha / isConfigured behave as before', async () => {
        const p = stub(GitHubProvider, (endpoint) => {
            if (endpoint.indexOf('/contents/missing.md') !== -1) throw httpError(404, 'HTTP 404 not found');
            if (endpoint.indexOf('/contents/') !== -1) return { encoding: 'base64', content: b64('hello') };
            return {};
        });
        assert.strictEqual(await p.getFile('identity.md'), 'hello', 'getFile changed shape');
        assert.strictEqual(await p.getFileSha('missing.md'), null, 'a 404 stopped answering null');
        assert.strictEqual(p.isConfigured(), true, 'isConfigured changed');
    });

    await check('R44-C8 sync.verifyProvider on a REAL connector now compares digests (not reachability)', async () => {
        const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        const sync = require(path.join(ROOT, 'lib', 'sync'));

        const p = stub(GiteaProvider, (endpoint) => {
            if (/\/repos\/owner\/repo$/.test(endpoint)) {
                return { owner: { login: 'owner' }, name: 'repo', default_branch: 'main' };
            }
            if (endpoint.indexOf('/branches') !== -1) return [{ name: 'main' }];
            if (endpoint.indexOf('/git/trees/') !== -1) {
                return { tree: [{ path: 'models/public/vant/only-remote.md', type: 'blob', sha: 's1' }] };
            }
            const shark = endpoint.split('/git/blobs/')[1];
            return { sha: shark, encoding: 'base64', content: b64('remote only') };
        }, { url: 'https://gitea.test' });

        try {
            sync._setTestProvider('r44-gitea', p);
            const verdict = await sync.verifyProvider('r44-gitea');
            assert.strictEqual(verdict.basis, 'digest',
                'a connector that CAN read its corpus still verified on reachability (basis: ' + verdict.basis + ')');
            assert.strictEqual(verdict.digestVerified, true, 'the digest was not actually compared');
            assert.ok(verdict.drift && Array.isArray(verdict.drift.removed),
                'the remote-only file was not reported as a removal');
        } finally {
            sync._clearTestProviders();
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log(failures.map(f => '  - ' + f).join('\n'));
        process.exit(1);
    }
})();
