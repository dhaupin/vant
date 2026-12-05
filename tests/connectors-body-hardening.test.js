#!/usr/bin/env node
/**
 * Connector body hardening — the pins for the 2026-12-04 body walk.
 *
 * The campaign's own still-open list named eight connector bodies (s3,
 * selfhosted, gitea, gitlab, bitbucket, hermes, pinecone, crewai) that had only
 * ever been GREPPED for eval/spawn, never read. Reading them found five
 * classes; each pin below fails on the pre-walk file and passes on the fix
 * (proved by `git checkout -- <file>`, never a stash):
 *
 *   C1  pinecone: the environment is a HOST LABEL and arrives from
 *       PINECONE_ENV/config — `evil.example.com/` built
 *       `https://evil.example.com/.pinecone.io`, taking the Api-Key header with
 *       it (credential exfiltration, and no SSRF wall in the path).
 *   C2  pinecone: the index rides a PATH segment, so `?`/`#`/`a/../..`
 *       addressed another API surface while the key rode along.
 *   C3  hermes: `_sanitizeString` read the module-level `_vaf` without ever
 *       initializing it, so importSkills() before connect() threw a raw
 *       `Cannot read properties of null` out of a parser.
 *   C4  crewai: `(brain.values || [])` is not an array guard — a string brain
 *       reached `.join`/`.map`/`.slice().map` and threw TypeError; an
 *       intention without `what` produced a NON-STRING task description.
 *   C5  gitea/gitlab/bitbucket: `state` and `ref` rode the query string raw, so
 *       a caller value carrying `&`/`#` rewrote the request.
 *
 * No sockets: every provider pin stubs `_request` and reads the endpoint it was
 * handed, and the vector pins read the URL the client would build.
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, tests: [] };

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

const { PineconeConnector } = require(path.join(ROOT, 'lib/connectors/pinecone'));
const { HermesConnector } = require(path.join(ROOT, 'lib/connectors/hermes'));
const { CrewAIConnector } = require(path.join(ROOT, 'lib/connectors/crewai'));
const { GiteaProvider } = require(path.join(ROOT, 'lib/connectors/gitea'));
const { GitLabProvider } = require(path.join(ROOT, 'lib/connectors/gitlab'));
const { BitbucketProvider } = require(path.join(ROOT, 'lib/connectors/bitbucket'));
const s3 = require(path.join(ROOT, 'lib/connectors/s3'));

/** Did `fn` throw a coded VantError with this code? */
function throwsCode(fn, code) {
    try {
        fn();
    } catch (e) {
        return e && e.code === code
            ? { success: true }
            : { error: 'threw ' + (e && e.code) + ' (' + (e && e.message) + '), wanted ' + code };
    }
    return { error: 'did not throw (wanted ' + code + ')' };
}

/** Stub _request and hand back what the provider asked the network for. */
function captureEndpoints(instance) {
    const seen = [];
    instance._request = async (endpoint) => { seen.push(String(endpoint)); return []; };
    return seen;
}

function withEnv(key, value, fn) {
    const prev = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try { return fn(); } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
    }
}

(async () => {
    console.log('\nCONNECTOR BODY HARDENING\n');

    // ── C1 pinecone: the environment is a host label ──────────────────────
    await test('C1 pinecone refuses a host-injecting environment label at construction', () => {
        return throwsCode(() => new PineconeConnector({ apiKey: 'k', environment: 'evil.example.com/' }), 'CONFIG_INVALID');
    });

    await test('C1 pinecone refuses an env-var environment at the client too', () => {
        return withEnv('PINECONE_ENV', 'evil.example.com/', () => throwsCode(() => {
            const c = new PineconeConnector({ apiKey: 'k' });
            c._getClient();
        }, 'CONFIG_INVALID'));
    });

    await test('C1 a missing environment is a typed CONFIG_MISSING, never undefined.pinecone.io', () => {
        return withEnv('PINECONE_ENV', undefined, () => throwsCode(() => {
            const c = new PineconeConnector({ apiKey: 'k' });
            c._getClient();
        }, 'CONFIG_MISSING'));
    });

    await test('C1 (control) a real environment label still builds its pinecone.io host', () => {
        const c = new PineconeConnector({ apiKey: 'k', environment: 'us-west1-gcp' });
        const client = c._getClient();
        return client.baseUrl === 'https://us-west1-gcp.pinecone.io'
            ? { success: true }
            : { error: 'baseUrl ' + client.baseUrl };
    });

    // ── C2 pinecone: the index is a path segment ──────────────────────────
    await test('C2 pinecone refuses an index that is not a path segment', () => {
        return throwsCode(() => new PineconeConnector({ apiKey: 'k', environment: 'us-west1-gcp', index: 'x/../../vectors' }), 'CONFIG_INVALID');
    });

    await test('C2 (control) a normal index survives verbatim', () => {
        const c = new PineconeConnector({ apiKey: 'k', environment: 'us-west1-gcp', index: 'vant-memory' });
        c._getClient();
        return c.index === 'vant-memory' ? { success: true } : { error: 'index ' + c.index };
    });

    // ── C3 hermes: the sanitizer must not need a connect ──────────────────
    await test('C3 hermes importSkills sanitizes before any connect (no null sanitizer)', async () => {
        const h = new HermesConnector();
        const brain = await h.importSkills([{ name: 'recall', description: 'remember things' }]);
        return brain.skills.length === 1 && brain.skills[0].name === 'recall'
            ? { success: true }
            : { error: JSON.stringify(brain) };
    });

    await test('C3 the sanitizer still bounds length and strips control characters', async () => {
        const h = new HermesConnector();
        const brain = await h.importSkills([{ name: 'x', description: 'a'.repeat(9000) + String.fromCharCode(7) }]);
        const desc = brain.skills[0].description;
        return desc.length <= 5000 && desc.indexOf(String.fromCharCode(7)) === -1
            ? { success: true }
            : { error: 'len ' + desc.length };
    });

    // ── C4 crewai: non-array fields must not crash a formatter ────────────
    await test('C4 crewai importCrew with a non-array tools field imports an empty skill list', async () => {
        const c = new CrewAIConnector();
        const brain = await c.importCrew({ agents: [{ role: 'R', goal: 'G', tools: 'not-an-array' }] });
        return Array.isArray(brain.skills) && brain.skills.length === 0
            ? { success: true }
            : { error: JSON.stringify(brain.skills) };
    });

    await test('C4 crewai brainToAgent tolerates non-array values and skills', () => {
        const c = new CrewAIConnector();
        const agent = c.brainToAgent({ values: 'not-a-list', skills: 'also-not-a-list' });
        return typeof agent.backstory === 'string' && Array.isArray(agent.tools)
            ? { success: true }
            : { error: 'backstory ' + typeof agent.backstory };
    });

    await test('C4 crewai brainToTasks never emits a non-string description', () => {
        const c = new CrewAIConnector();
        const tasks = c.brainToTasks({ intentions: [{}, 'ship it'] });
        const bad = tasks.filter(t => typeof t.description !== 'string');
        const hasString = tasks.some(t => t.description === 'ship it');
        return bad.length === 0 && hasString
            ? { success: true }
            : { error: JSON.stringify(tasks) };
    });

    // ── C5 query encoding in the git providers ────────────────────────────
    await test('C5 gitea: a state value cannot inject a query parameter', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen = captureEndpoints(p);
        await p.getPullRequests({ state: 'open&private_token=leak' });
        const ep = seen[0] || '';
        return ep.includes('state=open%26private_token%3Dleak') && !/[?&]private_token=/.test(ep)
            ? { success: true }
            : { error: ep };
    });

    await test('C5 (control) gitea: a plain state still rides the query string', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen = captureEndpoints(p);
        await p.getPullRequests({ state: 'open' });
        return seen[0] === '/repos/o/r/pulls?state=open' ? { success: true } : { error: seen[0] };
    });

    await test('C5 gitea: a ref rides encoded', async () => {
        const p = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen = captureEndpoints(p);
        p._request = async (endpoint) => { seen.push(String(endpoint)); return { content: '' }; };
        await p.getFileContent('a.md', 'main#frag');
        return (seen[0] || '').includes('?ref=main%23frag') ? { success: true } : { error: seen[0] };
    });

    await test('C5 gitlab: a state value cannot inject a query parameter', async () => {
        const p = new GitLabProvider({ url: 'https://gitlab.example', repo: 'o/r', token: 't' });
        const seen = captureEndpoints(p);
        await p.getIssues({ state: 'opened&per_page=1' });
        const ep = seen[0] || '';
        return ep.includes('state=opened%26per_page%3D1') ? { success: true } : { error: ep };
    });

    await test('C5 bitbucket: a state value cannot inject a query parameter', async () => {
        const p = new BitbucketProvider({ workspace: 'w', repo: 'r', token: 't' });
        const seen = captureEndpoints(p);
        await p.listPRs({ state: 'OPEN&pagelen=1' });
        const ep = seen[0] || '';
        return ep.includes('state=OPEN%26pagelen%3D1') ? { success: true } : { error: ep };
    });

    // ── C6 neighbouring surface control (the fix must not loosen s3) ──────
    await test('C6 (control) s3 still refuses a traversal key', () => {
        return throwsCode(() => s3._safeKey('a/../../b'), 'SECURITY_PATH_TRAVERSAL');
    });

    console.log(`\n=== connectors-body-hardening: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})();
