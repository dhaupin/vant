#!/usr/bin/env node
/**
 * Connector query truth (2026-12-04, wave-4 residual walk).
 *
 * `a058e0c1` metered the QUERY values that rewrite a request (gitea/gitlab/
 * bitbucket `state`, gitea `ref`) and the pinecone HOST label. It left two
 * classes open, both named in that lane's own residual list:
 *
 *   A. a caller value interpolated RAW into a PATH segment. `encodeURIComponent`
 *      alone does not close it (`'..'` encodes to `'..'`), and a raw `?` in a
 *      segment truncates the path and starts caller-controlled query params:
 *        getFile('docs/a.md?ref=other') -> /contents/docs/a.md?ref=other
 *        getFile('../../users')        -> /contents/../../users
 *      The same door exists on issue / PR / pipeline numbers (a number is never
 *      a path) and on the repo base (owner/workspace/repo from config).
 *
 *   B. the pinecone wire dropped two kinds of refusal: a 200 whose body carries
 *      `{ error: ... }`, and a 200 whose body is not JSON. Both arrived as
 *      "no matches" and left `search()` reporting `{ results: [] }` - a failed
 *      query stored as an empty corpus. The bare fetch also had no deadline.
 *
 * Every pin below fails on the pre-fix file and passes on the fix, measured by
 * `git checkout -- <file>` then re-running this suite (never a stash). No
 * sockets: the git providers stub `_request` and read the endpoint they were
 * handed, and the pinecone pins stub the global `fetch` with a real Response
 * shape (`ok`, `status`, `text`, `json`).
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e && e.message ? e.message : e}`);
    }
}

const { GitHubProvider } = require(path.join(ROOT, 'lib/connectors/github'));
const { GiteaProvider } = require(path.join(ROOT, 'lib/connectors/gitea'));
const { GitLabProvider } = require(path.join(ROOT, 'lib/connectors/gitlab'));
const { BitbucketProvider } = require(path.join(ROOT, 'lib/connectors/bitbucket'));
const { PineconeConnector } = require(path.join(ROOT, 'lib/connectors/pinecone'));
const wire = require(path.join(ROOT, 'lib/connectors/wire'));

/** Did `fn` throw a coded VantError with one of these codes? */
function throwsCode(fn, codes) {
    const want = Array.isArray(codes) ? codes : [codes];
    try {
        fn();
    } catch (e) {
        return want.includes(e && e.code)
            ? { success: true }
            : { error: 'threw ' + (e && e.code) + ' (' + (e && e.message) + '), wanted ' + want.join('|') };
    }
    return { error: 'did not throw (wanted ' + want.join('|') + ')' };
}

/** The async twin: provider methods return a promise, so a refusal REJECTS. */
async function rejectsCode(fn, codes) {
    const want = Array.isArray(codes) ? codes : [codes];
    try {
        await fn();
    } catch (e) {
        return want.includes(e && e.code)
            ? { success: true }
            : { error: 'rejected with ' + (e && e.code) + ' (' + (e && e.message) + '), wanted ' + want.join('|') };
    }
    return { error: 'resolved (wanted ' + want.join('|') + ')' };
}

/** Stub _request and hand back what the provider asked the network for. */
function capture(instance, reply) {
    const seen = [];
    instance._request = async (endpoint) => { seen.push(String(endpoint)); return reply || {}; };
    return seen;
}

/** A Response-shaped stub for the pinecone wire. */
function fakeResponse(body, status = 200) {
    const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => text,
        json: async () => JSON.parse(text)
    };
}

async function withFetch(responses, fn) {
    const prev = global.fetch;
    const calls = [];
    const queue = Array.isArray(responses) ? responses.slice() : [responses];
    global.fetch = async (url, opts) => {
        calls.push({ url: String(url), opts: opts || {} });
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return next;
    };
    try {
        const out = await fn(calls);
        return out === undefined ? { success: true } : out;
    } finally {
        global.fetch = prev;
    }
}

function pinecone() {
    const c = new PineconeConnector({ apiKey: 'k', environment: 'us-west1-gcp', index: 'vant-memory' });
    return c;
}

(async () => {
    console.log('\nCONNECTOR QUERY TRUTH\n');

    // ── A1 the helper itself ────────────────────────────────────────────────
    await test('A1 wire.segments refuses traversal, a leading slash and a backslash; encodes query metacharacters', () => {
        const bad = ['../../users', 'docs/../../x', '/etc/passwd', 'a/b\\c', 'a//b', ''];
        for (const v of bad) {
            const r = throwsCode(() => wire.segments(v, 'path'), 'VAF_PATH_BLOCKED');
            if (!r.success) return { error: 'accepted ' + JSON.stringify(v) };
        }
        const ok = wire.segments('docs/a.md?ref=other', 'path');
        return ok === 'docs/a.md%3Fref%3Dother' ? { success: true } : { error: 'got ' + ok };
    });

    // ── A2 github: file paths ───────────────────────────────────────────────
    await test('A2 github getFile refuses a traversal path instead of walking to another API surface', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        capture(p, { encoding: 'base64', content: '' });
        return rejectsCode(() => p.getFile('../../users'), 'VAF_PATH_BLOCKED');
    });

    await test('A2 github getFile encodes a "?" in the path (it used to start a query string)', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        const seen = capture(p, { encoding: 'base64', content: '' });
        await p.getFile('docs/a.md?ref=other');
        const ep = seen[0] || '';
        return ep === '/repos/o/r/contents/docs/a.md%3Fref%3Dother'
            ? { success: true }
            : { error: ep };
    });

    await test('A2 github setFile/deleteFile/getFileSha meter the same path', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        capture(p, { sha: 'abc', content: { html_url: 'u' }, commit: { sha: 'abc' } });
        const r1 = await rejectsCode(() => p.setFile('../x', 'body'), 'VAF_PATH_BLOCKED');
        if (!r1.success) return { error: 'setFile: ' + r1.error };
        const r2 = await rejectsCode(() => p.deleteFile('/etc/passwd'), 'VAF_PATH_BLOCKED');
        if (!r2.success) return { error: 'deleteFile: ' + r2.error };
        const r3 = await rejectsCode(() => p.getFileSha('a/./b'), 'VAF_PATH_BLOCKED');
        if (!r3.success) return { error: 'getFileSha: ' + r3.error };
        return { success: true };
    });

    // ── A3 github: ids and query values ─────────────────────────────────────
    await test('A3 github getIssue refuses a non-integer id (a number is never a path)', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        capture(p);
        const a = await rejectsCode(() => p.getIssue('3/../..'), 'VAF_INPUT_INVALID');
        if (!a.success) return { error: 'getIssue: ' + a.error };
        const b = await rejectsCode(() => p.getPR('1e3'), 'VAF_INPUT_INVALID');
        if (!b.success) return { error: 'getPR: ' + b.error };
        // A workflow id is a number OR a filename (`ci.yml`), so it is a
        // segment, not a number: a slash is refused, a `?` is encoded.
        const c = await rejectsCode(() => p.getWorkflowRuns('ci.yml/../../x'), 'VAF_PATH_BLOCKED');
        if (!c.success) return { error: 'getWorkflowRuns: ' + c.error };
        const seen = capture(p);
        await p.getWorkflowRuns('ci.yml?x=1');
        const ep = seen[0] || '';
        return ep === '/repos/o/r/actions/workflows/ci.yml%3Fx%3D1/runs'
            ? { success: true }
            : { error: 'workflow endpoint ' + ep };
    });

    await test('A3 github getIssues encodes its state value (no injected parameter)', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        const seen = capture(p);
        await p.getIssues({ state: 'open&per_page=100' });
        const ep = seen[0] || '';
        return ep.includes('state=open%26per_page%3D100') && !/[?&]per_page=/.test(ep)
            ? { success: true }
            : { error: ep };
    });

    await test('A3 github getCheckRuns encodes the ref', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        const seen = capture(p);
        await p.getCheckRuns('abc&per_page=100');
        const ep = seen[0] || '';
        return ep.includes('ref=abc%26per_page%3D100') && !/[&]per_page=/.test(ep)
            ? { success: true }
            : { error: ep };
    });

    // ── A4 the repo base ────────────────────────────────────────────────────
    await test('A4 github refuses a repo that is not owner/name (it used to truncate to two raw segments)', () => {
        return throwsCode(() => new GitHubProvider({ repo: 'o/r/../..', token: 't' }), ['CONFIG_INVALID', 'VAF_PATH_BLOCKED']);
    });

    await test('A4 (control) a normal owner/name still constructs and builds its endpoints', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        const seen = capture(p);
        await p.getPR(42);
        return seen[0] === '/repos/o/r/pulls/42' ? { success: true } : { error: seen[0] };
    });

    // ── A5 gitea ────────────────────────────────────────────────────────────
    await test('A5 gitea getFileContent refuses a traversal path', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        capture(p, { content: '' });
        return rejectsCode(() => p.getFileContent('../../admin/users'), 'VAF_PATH_BLOCKED');
    });

    await test('A5 gitea getCommit encodes a "?" in the sha', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen = capture(p, { sha: 'a', message: 'm', author: { name: 'n' }, timestamp: 't' });
        await p.getCommit('abc?x=1');
        const ep = seen[0] || '';
        return ep.endsWith('/git/commits/abc%3Fx%3D1') ? { success: true } : { error: ep };
    });

    await test('A5 gitea getIssue refuses a traversal id', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        capture(p);
        return rejectsCode(() => p.getIssue('7/../..'), 'VAF_INPUT_INVALID');
    });

    await test('A5 (control) gitea still addresses a nested file path verbatim', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen = capture(p, { content: '' });
        await p.getFileContent('docs/a.md', 'main');
        return seen[0] === '/repos/o/r/contents/docs/a.md?ref=main' ? { success: true } : { error: seen[0] };
    });

    // ── A6 gitlab / bitbucket ───────────────────────────────────────────────
    await test('A6 gitlab getPipeline refuses a traversal id', async () => {
        const p = new GitLabProvider({ url: 'https://gitlab.example', repo: 'o/r', token: 't' });
        capture(p);
        return rejectsCode(() => p.getPipeline('1/../../users'), 'VAF_INPUT_INVALID');
    });

    await test('A6 gitlab refuses a repo carrying a traversal element at construction', () => {
        return throwsCode(() => new GitLabProvider({ url: 'https://gitlab.example', repo: '../o/r', token: 't' }), 'VAF_PATH_BLOCKED');
    });

    await test('A6 bitbucket getPRStatus refuses a traversal id', async () => {
        const p = new BitbucketProvider({ workspace: 'w', repo: 'r', token: 't' });
        capture(p);
        return rejectsCode(() => p.getPRStatus('1/../..'), 'VAF_INPUT_INVALID');
    });

    await test('A6 bitbucket refuses a workspace that is not a single segment', () => {
        return throwsCode(() => new BitbucketProvider({ workspace: 'w/../..', repo: 'r', token: 't' }), 'VAF_PATH_BLOCKED');
    });

    // ── B1 pinecone: a 200 carrying an error is a failure ───────────────────
    await test('B1 pinecone search: a 200 body carrying { error } is ok:false, never an empty corpus', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse({ error: { message: 'quota exceeded' } })], async () => { res = await c.search('q', { vector: [0.1] }); });
        if (!res) return { error: 'no result' };
        if (res.ok !== false) return { error: 'ok=' + JSON.stringify(res.ok) };
        // pre-fix this was `{ results: [] }` with NO error: a refused query read
        // as an empty corpus and a caller stored "0 hits".
        if (res.results !== null) return { error: 'results=' + JSON.stringify(res.results) };
        return /quota exceeded/.test(String(res.error)) ? { success: true } : { error: 'error=' + res.error };
    });

    // ── B2 pinecone: a non-JSON 200 is a failure ────────────────────────────
    await test('B2 pinecone search: a 200 whose body is not JSON is a named refusal', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse('<html>gateway</html>')], async () => { res = await c.search('q', { vector: [0.1] }); });
        if (!res) return { error: 'no result' };
        if (res.ok !== false || res.results !== null) return { error: JSON.stringify(res) };
        return /not JSON/.test(String(res.error)) ? { success: true } : { error: 'error=' + res.error };
    });

    // ── B3 pinecone: add / delete must not report success on a refusal ──────
    await test('B3 pinecone add reports ok:false when the API refuses (it used to answer success:true)', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse({ error: 'vector dimension mismatch' })], async () => {
            res = await c.add('id1', 'text', { vector: [0.1] });
        });
        if (!res || res.success !== false || res.ok !== false) return { error: JSON.stringify(res) };
        return /dimension mismatch/.test(String(res.error)) ? { success: true } : { error: 'error=' + res.error };
    });

    await test('B3 pinecone delete reports ok:false when the API refuses', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse({ error: 'namespace missing' })], async () => { res = await c.delete('id1'); });
        if (!res || res.success !== false || res.ok !== false) return { error: JSON.stringify(res) };
        return /namespace missing/.test(String(res.error)) ? { success: true } : { error: 'error=' + res.error };
    });

    // ── B4 pinecone: the socket is bounded ──────────────────────────────────
    await test('B4 pinecone sends its request with an AbortSignal deadline (the bare fetch had none)', async () => {
        const c = pinecone();
        let opts = null;
        await withFetch([fakeResponse({ matches: [] })], async (calls) => {
            await c.search('q', { vector: [0.1] });
            opts = calls[0] && calls[0].opts;
        });
        if (!opts) return { error: 'no fetch call captured' };
        return (opts.signal && typeof opts.signal.aborted === 'boolean')
            ? { success: true }
            : { error: 'no signal on ' + JSON.stringify(Object.keys(opts)) };
    });

    // ── B5 controls: a clean answer is still a clean answer ─────────────────
    await test('B5 (control) a clean query answer still maps its matches', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse({ matches: [{ id: 'a', score: 0.9, metadata: { text: 'hello' } }] })], async () => {
            res = await c.search('q', { vector: [0.1], topK: 3 });
        });
        if (!res || res.ok !== true) return { error: JSON.stringify(res) };
        if (!Array.isArray(res.results) || res.results.length !== 1) return { error: 'results=' + JSON.stringify(res.results) };
        return res.results[0].text === 'hello' ? { success: true } : { error: 'text=' + res.results[0].text };
    });

    await test('B5 (control) an empty match list is still ok:true with zero hits', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse({ matches: [] })], async () => { res = await c.search('q', { vector: [0.1] }); });
        return (res && res.ok === true && Array.isArray(res.results) && res.results.length === 0)
            ? { success: true }
            : { error: JSON.stringify(res) };
    });

    await test('B5 (control) a 200 with an empty body is not a parse failure', async () => {
        const c = pinecone();
        let res;
        await withFetch([fakeResponse(undefined)], async () => { res = await c.delete('id1'); });
        // delete on a 204/empty body is a success: nothing to parse, nothing refused
        return (res && res.success === true) ? { success: true } : { error: JSON.stringify(res) };
    });

    console.log(`\n=== connector-query-truth: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})();
