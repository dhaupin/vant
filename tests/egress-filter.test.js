#!/usr/bin/env node
/**
 * lib/egress-filter.js pins (vant#584).
 *
 * The class under test is "the layer that looked safe because it was never
 * asked": every redaction in this tree ran on the way IN, so an operator's
 * token could ride an embedding request to a third party with every gate green.
 * E1/E2/E3 are the acceptance pins and they assert on the REQUEST BODY, never on
 * the log: E1/E2 fail on a tree where the filter is not wired into the embedder,
 * E3 fails if the block verdict is decided after the wire instead of before it.
 *
 * The rest are the shape guards a filter needs to be trustworthy:
 *   - the honest controls (a benign prompt and a sha256 survive),
 *   - the false-positive budget the header documents (entropy, placeholders),
 *   - totality (non-strings, cyclic bodies, a filter that finds nothing),
 *   - the audit row carries counts and never the value or its length,
 *   - the pattern table still agrees with scripts/scan-leaks.js.
 *
 * Run: node tests/egress-filter.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const egress = require('../lib/egress-filter');
const { OpenAIEmbedder } = require('../lib/embedders/openai');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]);
    }
}

/** A real-shaped token (never a real credential). */
const GH_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const AWS_KEY = 'AKIA' + 'Q7R8S9T0U1V2W3X4';
const BASE64_SECRET = 'Zk3pQ9xL2mW7vR4tY8nB6cD1sF5gH0jK';
const SHA256 = 'a3f5b7c9d1e2f30415263748596a7b8c9d0e1f2031425364758697a8b9c0d1e2';
const PROSE = 'Please summarise the deployment notes for the staging cluster before the handoff.';

/** Install a fetch stub for one pin; return the captured calls. */
async function withFetch(stub, fn) {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, opts) => {
        calls.push({ url, opts });
        return stub(url, opts);
    };
    try {
        return await fn(calls);
    } finally {
        globalThis.fetch = original;
    }
}

const okBody = (data) => async () => ({
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => ''
});

async function main() {
    console.log('\n\ud83d\udd12 EGRESS FILTER (vant#584)\n');

    // No ledger writes from this suite: rows go to an in-memory sink.
    const rows = [];
    egress.setAuditSink((row) => rows.push(row));
    const savedKey = process.env.OPENAI_API_KEY;
    const savedMode = process.env.VANT_EGRESS_MODE;
    delete process.env.VANT_EGRESS_MODE;

    // ------------------------------------------------- the acceptance pins
    await test('E1 the live embedder call never sends a planted token (asserts the BODY)', async () => {
        rows.length = 0;
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
        await withFetch(okBody({ data: [{ embedding: [0.1], index: 0 }] }), async (calls) => {
            await embedder.generate('summarise this config: github_token = ' + GH_TOKEN);
            assert.strictEqual(calls.length, 1, 'the request was not made');
            const body = calls[0].opts.body;
            assert.ok(!body.includes(GH_TOKEN),
                'the planted token reached the request body: the egress filter is not wired into the provider call');
            const parsed = JSON.parse(body);
            assert.ok(parsed.input.includes('[REDACTED:github-token]'), 'the span was not replaced with a category marker: ' + parsed.input);
            assert.ok(parsed.input.includes('summarise this config'), 'redaction destroyed the rest of the input');
        });
        assert.strictEqual(rows.length, 1, 'the redaction was not recorded');
    });

    await test('E2 the batch embedder filters every element, and the shape is unchanged', async () => {
        rows.length = 0;
        const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
        await withFetch(okBody({ data: [{ embedding: [1], index: 0 }] }), async (calls) => {
            await embedder.generateBatch(['plain text', 'key ' + AWS_KEY]);
            const parsed = JSON.parse(calls[0].opts.body);
            assert.strictEqual(parsed.input.length, 2, 'the batch shape changed');
            assert.strictEqual(parsed.input[0], 'plain text', 'a clean element was touched');
            assert.ok(!JSON.stringify(parsed).includes(AWS_KEY), 'the AWS key reached the request body');
            assert.ok(parsed.input[1].includes('[REDACTED:aws-access-key]'));
        });
    });

    await test('E3 block mode refuses typed BEFORE the wire (fetch is never called)', async () => {
        rows.length = 0;
        process.env.VANT_EGRESS_MODE = 'block';
        try {
            const embedder = new OpenAIEmbedder({ apiKey: 'sk-test' });
            await withFetch(okBody({ data: [] }), async (calls) => {
                await assert.rejects(
                    () => embedder.generate('deploy with ' + GH_TOKEN),
                    (e) => {
                        assert.strictEqual(e.code, 'E_EGRESS_BLOCKED', 'the refusal is not typed: ' + e.code);
                        assert.strictEqual(e.retryable, false);
                        assert.ok(e.message.includes('github-token'), 'the refusal does not name the category');
                        assert.ok(!e.message.includes(GH_TOKEN), 'the refusal leaked the value');
                        return true;
                    }
                );
                assert.strictEqual(calls.length, 0, 'the request was built and dialed before the refusal');
            });
            assert.strictEqual(rows.length, 1, 'the blocked attempt is not in the audit row');
            assert.strictEqual(rows[0].outcome, 'block');
        } finally {
            if (savedMode === undefined) delete process.env.VANT_EGRESS_MODE;
            else process.env.VANT_EGRESS_MODE = savedMode;
        }
    });

    // --------------------------------------------------------- nested bodies
    await test('E4 a token nested in a JSON body is found by the walk', () => {
        rows.length = 0;
        const result = egress.filterBody({
            model: 'm',
            messages: [{ role: 'user', content: { note: 'use ' + GH_TOKEN } }],
            temperature: 0
        }, { provider: 'openai', action: 'chat:test' });
        const text = JSON.stringify(result.body);
        assert.ok(!text.includes(GH_TOKEN), 'the nested token survived the walk');
        assert.strictEqual(result.total, 1, 'the walk miscounted: ' + result.total);
        assert.strictEqual(result.body.temperature, 0, 'a non-string was altered');
        assert.strictEqual(result.categories[0].id, 'github-token');
    });

    await test('E5 allow mode sends the body untouched and records nothing', () => {
        rows.length = 0;
        const result = egress.filterText('token ' + GH_TOKEN, { mode: 'allow', provider: 'openai' });
        assert.ok(result.text.includes(GH_TOKEN), 'allow mode still filtered');
        assert.strictEqual(result.action, 'allow');
        assert.strictEqual(rows.length, 0, 'allow mode wrote an audit row for content it did not inspect');
    });

    // ------------------------------------------------------------ the audit row
    await test('E6 the audit row carries counts and categories, never the value or its length', () => {
        rows.length = 0;
        egress.filterText('a ' + GH_TOKEN + ' b ' + GH_TOKEN, { provider: 'openai', action: 'demo' });
        assert.strictEqual(rows.length, 1);
        const row = rows[0];
        assert.deepStrictEqual(Object.keys(row).sort(),
            ['action', 'categories', 'mode', 'outcome', 'provider', 'total'],
            'the row grew a field that could carry a value');
        assert.strictEqual(row.total, 2);
        assert.deepStrictEqual(row.categories, [{ id: 'github-token', count: 2 }]);
        const serialized = JSON.stringify(row);
        assert.ok(!serialized.includes(GH_TOKEN), 'the audit row contains the value');
        assert.ok(!serialized.includes('ghp_'), 'the audit row contains a value prefix');
        assert.ok(!serialized.includes(String(GH_TOKEN.length)), 'the audit row contains the value length');
    });

    await test('E7 audit:false suppresses the row (a host without a ledger)', () => {
        rows.length = 0;
        egress.filterText('x ' + GH_TOKEN, { provider: 'openai', audit: false });
        assert.strictEqual(rows.length, 0);
    });

    // ------------------------------------------------- false-positive budget
    await test('E8 entropy redacts an opaque base64 token but not a sha256 or prose', () => {
        const redacted = egress.filterText('blob ' + BASE64_SECRET, { audit: false });
        assert.ok(!redacted.text.includes(BASE64_SECRET), 'a high-entropy token was sent unredacted');
        assert.strictEqual(redacted.categories[0].id, 'high-entropy-token');

        const hash = egress.filterText('address ' + SHA256, { audit: false });
        assert.strictEqual(hash.action, 'allow', 'a sha256 was redacted: hex cannot exceed the entropy threshold');

        const prose = egress.filterText(PROSE, { audit: false });
        assert.strictEqual(prose.text, PROSE, 'normal prose was altered');
        assert.strictEqual(prose.action, 'allow');
    });

    await test('E9 a placeholder is not a leak (the scanner rule, honoured here)', () => {
        const example = 'api_key = "your-example-token-here-0123456789"';
        const result = egress.filterText(example, { audit: false });
        assert.strictEqual(result.action, 'allow', 'a documented placeholder was redacted: ' + result.text);
    });

    await test('E10 a private key header alone passes; a header with a body line is redacted', () => {
        const headerOnly = 'find the string -----BEGIN PRIVATE KEY----- in the docs';
        assert.strictEqual(egress.filterText(headerOnly, { audit: false }).action, 'allow',
            'a documentation reference to the header was redacted');

        const block = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----';
        const result = egress.filterText(block, { audit: false });
        assert.ok(result.total >= 1, 'a real key block was not matched');
        assert.ok(result.text.includes('[REDACTED:private-key-block]'));
    });

    await test('E11 a home path is redacted in redact mode but never blocks', () => {
        const text = 'read /home/operator/config.ini';
        const redacted = egress.filterText(text, { audit: false });
        assert.ok(!redacted.text.includes('/home/operator/'), 'a home path was sent unredacted');

        // block mode refuses KNOWN credentials only; a warn category redacts.
        const blocked = egress.filterText(text, { mode: 'block', audit: false });
        assert.strictEqual(blocked.action, 'redact', 'a home path blocked an honest request');
    });

    // ---------------------------------------------------------------- totality
    await test('E12 non-strings pass through and a cyclic body terminates', () => {
        assert.strictEqual(egress.filterText(null, { audit: false }).text, null);
        assert.strictEqual(egress.filterText(42, { audit: false }).text, 42);
        assert.strictEqual(egress.filterText('', { audit: false }).action, 'allow');
        const buffer = Buffer.from('ghp_' + 'x'.repeat(40));
        const body = { buf: buffer, n: null, ok: true, list: [1, 'x'] };
        const result = egress.filterBody(body, { audit: false });
        assert.strictEqual(result.body.buf, buffer, 'a Buffer was walked');
        assert.strictEqual(result.action, 'allow');

        const cyclic = { name: 'root' };
        cyclic.self = cyclic;
        const deep = egress.filterBody(cyclic, { audit: false });
        assert.strictEqual(deep.body.name, 'root');
    });

    await test('E13 mode resolution: override wins, a typo takes the safe default', () => {
        assert.strictEqual(egress.mode('openai', 'block'), 'block');
        assert.strictEqual(egress.mode('openai', 'ALLOW'), 'allow');
        assert.strictEqual(egress.mode('openai', 'blok'), 'redact', 'a typo disabled the filter');
        assert.strictEqual(egress.mode('openai', 'off'), 'allow', 'the documented off spelling was ignored');
        process.env.VANT_EGRESS_MODE = 'block';
        try {
            assert.strictEqual(egress.mode('openai'), 'block', 'the env knob is not read');
            assert.strictEqual(egress.mode('openai', 'allow'), 'allow', 'an explicit override lost to the env knob');
        } finally {
            if (savedMode === undefined) delete process.env.VANT_EGRESS_MODE;
            else process.env.VANT_EGRESS_MODE = savedMode;
        }
        assert.strictEqual(egress.mode('openai'), 'redact', 'the default is not redact');
    });

    // ------------------------------------------------------------- the table
    await test('E14 the pattern table agrees with scripts/scan-leaks.js (drift is a red pin)', () => {
        const scanner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'scan-leaks.js'), 'utf8');
        const ids = new Set();
        const re = /id:\s*'([a-z0-9-]+)'/g;
        let match;
        while ((match = re.exec(scanner)) !== null) ids.add(match[1]);
        assert.ok(ids.size >= 7, 'the scanner table parse found nothing: the pin grades the wrong surface');
        for (const id of ids) {
            assert.ok(egress.PATTERN_IDS.includes(id),
                'scripts/scan-leaks.js carries "' + id + '" and lib/egress-filter.js does not: the copies drifted');
        }
        // And the verdict vocabulary is closed.
        assert.deepStrictEqual(egress.describe().modes, ['allow', 'redact', 'block']);
        assert.strictEqual(egress.describe().defaultMode, 'redact');
    });

    await test('E15 an assignment is a credential in the shape a request actually uses (JSON and ini)', async () => {
        // Pre-fix the pattern demanded `key[:=]"value"`: quotes around the VALUE
        // and none around the KEY, which is only the YAML spelling. A JSON key's
        // closing quote never matched, and a 16-char low-entropy value is under
        // the entropy floor, so `{"api_key":"..."}` was invisible end to end -
        // and that is the shape every model request body carries.
        const json = JSON.stringify({ api_key: 'abcdefghijklmnop' });
        const ini = 'OPENAI_API_KEY=sk-proj-Ab3xK9mQ2pL7vR4t';
        assert.ok(egress.scan(json).categories.some((c) => c.id === 'secret-assign'),
            'a JSON assignment was not seen: ' + JSON.stringify(egress.scan(json).categories));
        assert.ok(egress.scan(ini).categories.some((c) => c.id === 'secret-assign'),
            'an ini/env assignment was not seen: ' + JSON.stringify(egress.scan(ini).categories));
    });

    await test('E16 a hex key in a JSON body is seen (entropy cannot: hex is exactly 4.0 bits/char)', async () => {
        const body = JSON.stringify({ token: '0123456789abcdef0123456789abcdef' });
        const r = egress.scan(body);
        assert.ok(r.categories.some((c) => c.id === 'secret-assign'),
            'a 32-hex secret in JSON was not seen: ' + JSON.stringify(r.categories));
    });

    await test('E17 a known shape outranks the assignment that swallowed it', async () => {
        const body = 'config: github_token = ' + GH_TOKEN;
        const r = egress.scan(body);
        assert.deepStrictEqual(r.categories.map((c) => c.id), ['github-token'],
            'the assignment span hid the token it contained: ' + JSON.stringify(r.categories));
        const out = egress.filterText(body, { mode: 'redact', audit: false });
        assert.ok(out.text.includes('[REDACTED:github-token]'), 'the token was not redacted under its own category: ' + out.text);
        assert.ok(!out.text.includes('ghp_'), 'the token prefix survived: ' + out.text);
    });

    await test('E18 an identifier expression is not an assignment secret (control)', async () => {
        for (const body of [
            'const token = process.env.GITHUB_TOKEN;',
            'password = config.resolveFilenamePassword(target);',
            'secret: process.env.VANT_MESH_SECRET || "vant-mesh"'
        ]) {
            assert.strictEqual(egress.scan(body).total, 0, 'a variable reference was flagged: ' + body);
        }
    });

    // ------------------------------------------------- three tables, one set
    await test('E19 the three credential tables carry the same shapes (a JWT was in none of them)', () => {
        // T1058. `lib/egress-filter.js` (what an outbound embed request passes),
        // `scripts/scan-leaks.js` (what a clone passes) and `lib/stone-secrets.js`
        // (what a seal passes) are three copies of one table, and they had
        // drifted to three different sets: the stone scan refused a provider key,
        // an npm token and a Bearer credential that the egress filter had never
        // learned, and none of the three knew a JWT.
        const ids = (file) => {
            const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
            const out = new Set();
            const re = /id:\s*'([a-z0-9-]+)'/g;
            let m;
            while ((m = re.exec(text)) !== null) out.add(m[1]);
            return out;
        };
        const scanner = ids('scripts/scan-leaks.js');
        const stone = ids('lib/stone-secrets.js');
        const egressIds = new Set(egress.PATTERN_IDS);
        // Two documented differences, each with its reason:
        //   high-entropy-token - an egress-only heuristic, not a shape
        //   home-path          - a warn shape for a repo/egress; a stone IS the
        //                        operator's own brain, where their home path is theirs
        const only = (drop) => new Set([...egressIds].filter((id) => !drop.includes(id)));
        const diff = (a, b) => [...a].filter((id) => !b.has(id)).sort();
        const pairs = [
            ['scan-leaks.js', scanner, only(['high-entropy-token'])],
            ['stone-secrets.js', stone, only(['high-entropy-token', 'home-path'])]
        ];
        for (const [name, got, want] of pairs) {
            assert.deepStrictEqual(diff(want, got), [], name + ' is missing: ' + diff(want, got).join(','));
            assert.deepStrictEqual(diff(got, want), [], name + ' has shapes the egress table lacks: ' + diff(got, want).join(','));
        }
        for (const id of ['jwt', 'provider-key', 'npm-token', 'bearer-token']) {
            assert.ok(egressIds.has(id), 'the egress table lost "' + id + '"');
        }
    });

    await test('E20 a JWT is a credential in all three (and the entropy heuristic alone misses it)', () => {
        // Three short segments: no run reaches the entropy floor's 32 chars, so
        // before T1058 this token passed every scanner in the tree - in a log
        // line, in an embed request body, and into a stone.
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123DEFghiJKL456mnoPQR789';
        assert.deepStrictEqual(egress.scan('token ' + jwt).categories.map((c) => c.id), ['jwt']);
        const red = egress.filterText('token ' + jwt, { mode: 'redact', audit: false });
        assert.ok(red.text.includes('[REDACTED:jwt]') && !red.text.includes('eyJhbGci'), 'not redacted: ' + red.text);
        assert.ok(require('../lib/redact').text('token ' + jwt).includes('[REDACTED:jwt]'), 'the logger did not mask it');
        const stone = require('../lib/stone-secrets');
        const found = stone.scanText('token ' + jwt).map((f) => f.kind);
        assert.ok(found.includes('jwt'), 'the seal-time scan did not see it: ' + JSON.stringify(found));
    });

    await test('E21 the shapes the stone scan already knew now reach the egress table', () => {
        const cases = {
            'provider-key': 'key sk-proj-Ab3xK9mQ2pL7vR4tZz9Yy8Xx7Ww6Vv',
            'npm-token': 'npm_' + 'a'.repeat(36),
            'bearer-token': 'Bearer ' + 'a'.repeat(40)
        };
        for (const [id, text] of Object.entries(cases)) {
            const got = egress.scan(text).categories.map((c) => c.id);
            assert.ok(got.includes(id), id + ' was not seen: ' + JSON.stringify(got));
        }
        // Control: an honest sentence and a git sha are not credentials.
        for (const clean of ['the quick brown fox', 'commit ' + 'a'.repeat(40)]) {
            assert.strictEqual(egress.scan(clean).total, 0, 'a clean line was flagged: ' + clean);
        }
    });

    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
    egress.setAuditSink(null);

    console.log('\n' + (failed === 0 ? '\u2705' : '\u274c') + ' ' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('\u274c harness error: ' + (e && e.stack || e));
    process.exit(1);
});
