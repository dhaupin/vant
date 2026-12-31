#!/usr/bin/env node
/**
 * The config and MCP surfaces agree with what they claim (T1278-VANT-6AA3P).
 *
 * Three surfaces promised something they did not do:
 *
 *  1. `vant config get github.repo` answered "no such key" for a repo set in
 *     `config.ini` OR in the documented `VANT_GITHUB_REPO` channel - while
 *     `docs/reference/config.md` said `vant config` recognises it. 41 of 95
 *     declared keys answered absent with their env var set.
 *  2. `vant start` told an operator whose repo was already set to set the repo
 *     again, whatever was actually missing.
 *  3. `POST /call` served the JSON-RPC `tools/call` envelope but answered an
 *     unsupported method (`tools/list`) with a PARAMS error, so the pair was
 *     undocumented and unnameable at the point of failure.
 *
 * PINS: C1-C8 (config reads + the documented-exception census), S1-S5 (the
 * start advice), E1-E6 (the endpoint pair). C1, C2, C3, C4, C5, S1, S2, S4, S5, E3 and E5 fail against the
 * pre-fix tree; C6, C7b, S3b, E1, E2, E4 and E6 are the CONTROLS that hold
 * both ways (an absent key still refuses, a configured install still advises
 * sync, both spellings still run a tool).
 *
 * child-bounds: bounded - every spawn carries a numeric timeout.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// The REST face charges the escrow gate for a tool call; a fresh scratch brain
// has no budget row, so the default decides. Raise it for the pins rather than
// grading the budget (that is `tests/escrow*.test.js`'s job).
if (process.env.VANT_ESCROW_DEFAULT_BUDGET === undefined) process.env.VANT_ESCROW_DEFAULT_BUDGET = '100000';

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('cmt-' + process.pid.toString(36));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}
async function apin(name, fn) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

// A throwaway project root carrying only a config.ini: `vant config get` reads
// the ini relative to the CWD, and bin/vant.js resolves its modules from ROOT.
function fixtureWithIni(lines) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cfg-'));
    fs.writeFileSync(path.join(dir, 'config.ini'), lines.join('\n') + '\n');
    return dir;
}

// Run the REAL CLI so the pin grades the door, not just the library.
function cliGet(cwd, key, env) {
    const r = spawnSync(process.execPath,
        ['--preserve-symlinks', '--preserve-symlinks-main', path.join(ROOT, 'bin', 'vant.js'), 'config', 'get', key],
        { cwd, timeout: 60000, encoding: 'utf8',
          env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_GATE_STRICT: '0',
                 GITHUB_TOKEN: '', VANT_GITHUB_TOKEN: '', VANT_GITHUB_REPO: '', ...env } });
    const out = String(r.stdout || '') + String(r.stderr || '');
    const line = out.split('\n').filter((l) => l.startsWith(key + '=')).pop() || '';
    return { status: r.status, out, value: line ? line.slice(key.length + 1) : null };
}

// ---------------------------------------------------------------- config reads
pin('C1 github.repo reads back from config.ini', () => {
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6', 'GITHUB_REPO=owner/brain']);
    try {
        const r = cliGet(dir, 'github.repo');
        assert.strictEqual(r.value, 'owner/brain', 'the dotted key did not read the ini: ' + r.out.trim().slice(-200));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('C2 github.repo reads back from its declared env channel', () => {
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6']);
    try {
        const r = cliGet(dir, 'github.repo', { VANT_GITHUB_REPO: 'env/owner' });
        assert.strictEqual(r.value, 'env/owner',
            'VANT_GITHUB_REPO is documented and did not read back: ' + r.out.trim().slice(-200));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('C3 the flat name the docs and hints use reads the same value', () => {
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6', 'GITHUB_REPO=owner/brain']);
    try {
        const r = cliGet(dir, 'GITHUB_REPO');
        assert.strictEqual(r.value, 'owner/brain', 'GITHUB_REPO did not read back: ' + r.out.trim().slice(-200));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('C4 a section read agrees with its leaves', () => {
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6', 'GITHUB_REPO=owner/brain']);
    try {
        const r = cliGet(dir, 'github');
        assert.ok(r.value, 'the section read answered nothing: ' + r.out.trim().slice(-200));
        const obj = JSON.parse(r.value);
        assert.strictEqual(obj.repo, 'owner/brain',
            'the section says repo=null while the leaf says owner/brain: ' + r.value);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('C5 CENSUS: no declared key answers absent while its env channel is set', () => {
    // The measured class: 41 of 95 registry keys read as "no such key" with
    // their own env var exported. A clamp may change the VALUE (rag.limitMax
    // tops out at 100), so the assertion is the presence contract, not equality:
    // a configured key must never answer absent.
    //
    // This runs in a CHILD because `load()` memoizes the environment: setting 95
    // vars in this process and restoring them would leave the config cache
    // holding probe values for every later pin (measured - the REST block below
    // read escrow.defaultBudget 17 instead of its own budget).
    const script = [
        "const config = require(process.argv[1]);",
        "const rows = config.envRegistry();",
        "for (const row of rows) process.env[row.env] = row.type === 'number' ? '17' : row.type === 'bool' ? 'true' : 'probe-' + row.key;",
        "const absent = [];",
        "for (const row of rows) { const got = config.get(row.key); if (got === null || got === undefined) absent.push(row.key + ' (' + row.env + ')'); }",
        "process.stdout.write(JSON.stringify({ rows: rows.length, absent }));"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script, path.join(ROOT, 'lib', 'config.js')],
        { cwd: ROOT, timeout: 60000, encoding: 'utf8',
          env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_GATE_STRICT: '0' } });
    const out = String(r.stdout || '');
    let verdict = null;
    try { verdict = JSON.parse(out.slice(out.lastIndexOf('{"rows"'))); } catch (e) { /* reported below */ }
    assert.ok(verdict, 'the census child answered no verdict: ' + out.slice(-300) + String(r.stderr || '').slice(-300));
    assert.ok(verdict.rows > 90, 'the census read too few registry rows: ' + verdict.rows);
    assert.deepStrictEqual(verdict.absent, [],
        'declared keys answer absent with their env set: ' + verdict.absent.join(', '));
});

pin('C6 CONTROL: an absent key still refuses with exit 2', () => {
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6']);
    try {
        const r = cliGet(dir, 'githb.repo');       // the documented typo
        assert.strictEqual(r.status, 2, 'an absent key did not exit 2: ' + r.status + ' ' + r.out.trim().slice(-160));
        assert.ok(/no such key/.test(r.out), 'the refusal does not name the key: ' + r.out.trim().slice(-160));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('C7 githubRepo() answers the configured repo, and invents none', () => {
    const config = require('../lib/config');
    const savedEnv = process.env.VANT_GITHUB_REPO;
    const savedCwd = process.cwd();
    const dir = fixtureWithIni(['VANT_VERSION=v0.8.6']);
    try {
        delete process.env.VANT_GITHUB_REPO;
        process.chdir(dir);
        // No repo anywhere: the old accessor answered a repo this install does
        // not own, so a fresh tree looked configured against upstream.
        const absent = config.githubRepo();
        assert.ok(absent === null || absent === undefined,
            'githubRepo() invented a repo on an unconfigured install: ' + JSON.stringify(absent));
        fs.writeFileSync(path.join(dir, 'config.ini'), 'GITHUB_REPO=owner/brain\n');
        process.env.VANT_GITHUB_REPO = 'env/owner';
        assert.strictEqual(config.githubRepo(), 'env/owner',
            'githubRepo() does not answer the declared env channel');
    } finally {
        process.chdir(savedCwd);
        if (savedEnv === undefined) delete process.env.VANT_GITHUB_REPO;
        else process.env.VANT_GITHUB_REPO = savedEnv;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------- start advice
const { syncConfigured, syncAdvice } = require('../lib/sync-readiness');

pin('S1 the token-only case names the token, not the repo', () => {
    const line = syncAdvice(syncConfigured({ repo: 'owner/brain', token: '' }));
    assert.ok(/GITHUB_TOKEN is not set/.test(line), 'the token is not named as missing: ' + line);
    assert.ok(!/GITHUB_REPO is not set/.test(line),
        'the advice tells an operator to set a repo that IS set: ' + line);
    assert.ok(/chmod 600 \.env/.test(line), 'the token fix does not name the exact step: ' + line);
    assert.ok(/owner\/brain/.test(line), 'the advice does not confirm the repo it read: ' + line);
});

pin('S2 the repo-only case names the repo, not the token', () => {
    const line = syncAdvice(syncConfigured({ repo: '', token: 'ghp_x' }));
    assert.ok(/GITHUB_REPO is not set/.test(line), 'the repo is not named as missing: ' + line);
    assert.ok(!/GITHUB_TOKEN is not set/.test(line),
        'the advice tells an operator to set a token that IS set: ' + line);
    assert.ok(/vant init --repo/.test(line), 'the repo fix does not name the exact step: ' + line);
});

pin('S3a nothing configured names both, with both fixes', () => {
    const line = syncAdvice(syncConfigured({ repo: '', token: '' }));
    assert.ok(/GITHUB_REPO is not set/.test(line) && /GITHUB_TOKEN is not set/.test(line), line);
});

pin('S3b CONTROL: a configured install still advises the command', () => {
    const line = syncAdvice(syncConfigured({ repo: 'owner/brain', token: 'ghp_x' }));
    assert.ok(/Run "vant sync pull" manually/.test(line), 'a ready install lost its advice: ' + line);
    assert.ok(!/not configured/.test(line), 'a ready install reads as unconfigured: ' + line);
});

pin('S4 the real `vant start` prints the token-only advice when only the token is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-start-'));
    for (const link of ['bin', 'lib', 'index.js', 'package.json', 'config.example.ini', 'NOTICE.md']) {
        const src = path.join(ROOT, link);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, link));
    }
    fs.writeFileSync(path.join(dir, 'config.ini'), 'VANT_VERSION=v0.8.6\nGITHUB_REPO=owner/brain\n');
    try {
        const r = spawnSync(process.execPath,
            ['--preserve-symlinks', '--preserve-symlinks-main', path.join(dir, 'bin', 'vant.js'), 'start'],
            { cwd: dir, timeout: 180000, encoding: 'utf8',
              env: { ...process.env, VANT_BRAIN: SCRATCH, GITHUB_TOKEN: '', VANT_GITHUB_TOKEN: '' } });
        const out = String(r.stdout || '') + String(r.stderr || '');
        // The advice is one fact per line, so grade the BLOCK: the header plus
        // the indented continuation lines that carry its facts.
        const lines = out.split('\n');
        const at = lines.map((l, i) => (/Remote sync is not configured/.test(l) ? i : -1)).filter((i) => i >= 0).pop();
        const advice = at === undefined ? '' : [lines[at]].concat(lines.slice(at + 1).filter((l) => /^ {8}\S/.test(l))).join('\n');
        assert.ok(advice, 'start printed no sync advice: ' + out.slice(-400));
        assert.ok(/GITHUB_TOKEN is not set/.test(advice), 'start does not name the missing token: ' + advice);
        assert.ok(!/GITHUB_REPO is not set/.test(advice),
            'start tells an operator to set the repo it just read: ' + advice);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('S5 a placeholder value is not a configured value', () => {
    const cfg = syncConfigured({ repo: 'your-username/your-repo', token: '${GITHUB_TOKEN}' });
    assert.strictEqual(cfg.ready, false, 'the shipped example text read as a real configuration');
    assert.deepStrictEqual(cfg.missing, ['GITHUB_REPO', 'GITHUB_TOKEN'], 'the missing halves are wrong: ' + cfg.missing);
    const line = syncAdvice(cfg);
    assert.ok(/GITHUB_REPO is not set/.test(line), 'a placeholder repo is not named as missing: ' + line);
});

// ------------------------------------------------- documented exceptions (C8)
//
// C5 says a declared key must never answer absent. Two families legitimately
// answer from somewhere else, and both are DOCUMENTED - the risk is that the
// note rots and the next round "fixes" a working row (round-394's defect in
// reverse) or drops a member silently. So the note is data in lib/config.js
// (`domainGetterKeys`, `bespokeDefaultRows`) and this pin grades it in BOTH
// directions, against the tree and against the docs.
const CONFIG_DOC = path.join(ROOT, 'docs', 'reference', 'config.md');

function measuredBespokeRows() {
    // Re-derive the rule instead of trusting the list: a row is bespoke when its
    // dedicated accessor answers a value with nothing configured while get()
    // answers null. A scrubbed env is required - an ambient GITHUB_TOKEN makes
    // `github.token` answer, which would hide it from (or add it to) the set.
    const script = [
        "const c = require(process.argv[1]);",
        "const rows = c.envRegistry();",
        "const camel = k => k.split('.').map((s, i) => i ? s.charAt(0).toUpperCase() + s.slice(1) : s).join('');",
        "const out = [];",
        "for (const row of rows) {",
        "  const fn = c[camel(row.key)];",
        "  if (typeof fn !== 'function') continue;",
        "  let v = null; try { v = fn(); } catch (e) { v = null; }",
        "  const got = c.get(row.key);",
        "  if (v !== null && v !== undefined && (got === null || got === undefined)) out.push(row.key);",
        "}",
        "process.stdout.write('BESPOKE' + JSON.stringify(out.sort()));"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script, path.join(ROOT, 'lib', 'config.js')],
        { cwd: ROOT, timeout: 60000, encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: process.env.HOME, VANT_BRAIN: SCRATCH, VANT_GATE_STRICT: '0' } });
    const out = String(r.stdout || '');
    const at = out.lastIndexOf('BESPOKE');
    assert.ok(at !== -1, 'the bespoke census answered no verdict: ' + out.slice(-300) + String(r.stderr || '').slice(-300));
    return JSON.parse(out.slice(at + 'BESPOKE'.length));
}

pin('C8a the documented domain-getter exceptions match the code and the docs', () => {
    const config = require('../lib/config');
    const declared = new Set(config.envRegistry().map((r) => r.key));
    const keys = config.domainGetterKeys();
    assert.ok(Array.isArray(keys) && keys.length > 0, 'the domain-getter exception list is empty');
    for (const k of keys) {
        assert.ok(declared.has(k), 'a documented exception is not a declared registry key: ' + k);
    }
    // The doc's rule 7 names the families by PATTERN; expand them and compare.
    const doc = fs.readFileSync(CONFIG_DOC, 'utf8');
    const rule = doc.split('\n').find((l) => /domain getter/i.test(l) && /clamp/i.test(l)) || '';
    assert.ok(rule, 'docs/reference/config.md no longer carries the domain-getter rule');
    // Every backticked token in the rule is a pattern (`rag.*`, `sync.*TimeoutMs`,
    // `wal.enabled`): a `*` is a wildcard anywhere, not only at the end.
    const patterns = (rule.match(/`([a-zA-Z0-9._*]+)`/g) || []).map((m) => m.replace(/`/g, ''));
    assert.ok(patterns.length > 0, 'the domain-getter rule names no pattern: ' + rule);
    const toRe = (pat) => new RegExp('^' + pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    const covered = new Set();
    for (const pat of patterns) {
        const re = toRe(pat);
        const hits = [...declared].filter((k) => re.test(k));
        assert.ok(hits.length > 0, 'config.md names a domain getter the code does not have: ' + pat);
        for (const h of hits) covered.add(h);
    }
    const undocumented = keys.filter((k) => !covered.has(k) && !doc.includes('`' + k + '`'));
    assert.deepStrictEqual(undocumented, [],
        'a domain-getter exception is documented nowhere in config.md: ' + undocumented.join(', '));
    const notGetter = [...covered].filter((k) => !keys.includes(k));
    assert.deepStrictEqual(notGetter, [],
        'config.md names a clamped knob that is not a domain getter: ' + notGetter.join(', '));
});

pin('C8b the documented bespoke-default rows are exactly the measured set', () => {
    const config = require('../lib/config');
    const declared = new Set(config.envRegistry().map((r) => r.key));
    const listed = [...config.bespokeDefaultRows()].sort();
    assert.ok(listed.length > 0, 'the bespoke-default exception list is empty');
    for (const k of listed) {
        assert.ok(declared.has(k), 'a documented exception is not a declared registry key: ' + k);
    }
    // The list must also be ON the page, or the note exists only in code.
    const doc = fs.readFileSync(CONFIG_DOC, 'utf8');
    const undocumented = listed.filter((k) => !doc.includes('`' + k + '`'));
    assert.deepStrictEqual(undocumented, [],
        'a bespoke-default exception is documented nowhere in config.md: ' + undocumented.join(', '));
    const measured = measuredBespokeRows();
    assert.deepStrictEqual(measured, listed,
        'the bespoke-default note and the tree disagree - measured ' + measured.join(', ')
        + ' | listed ' + listed.join(', '));
});

pin('C8c CONTROL: every documented exception still answers a value', () => {
    // The point of the note is that these rows WORK without the generic channel.
    // If one starts answering null, it is a defect, not an exception.
    const config = require('../lib/config');
    for (const k of config.bespokeDefaultRows()) {
        const v = config[k.replace(/\.(\w)/g, (m, c) => c.toUpperCase()).replace(/^./, (c) => c)]();
        assert.notStrictEqual(v, null, 'a documented exception answers null: ' + k);
        assert.notStrictEqual(v, undefined, 'a documented exception answers undefined: ' + k);
    }
});

// ---------------------------------------------------------------- endpoint pair
function postCall(port, body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, path: '/call', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
        }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(buf); } catch (e) { /* the pin reports the raw body */ }
                resolve({ status: res.statusCode, body: buf, json });
            });
        });
        req.on('error', reject);
        req.end(data);
    });
}

(async () => {
    // The endpoint pins get their OWN scratch brain: `vant start` (S4) boots the
    // first one, which seeds the escrow/boot state the door then charges against.
    // A second mint keeps this block grading the ROUTE, not a neighbour's budget.
    require('./scratch-brain').scratchBrain('cmt-mcp-' + process.pid.toString(36));
    const { startREST } = require('../lib/api');
    let server = null;
    let port = 0;
    try {
        server = await startREST({ port: 0 });
        port = (server && server.port) || (server && server.server && server.server.address().port) || 0;
    } catch (e) {
        console.log('  ✗ E0 could not start the REST face: ' + e.message);
        failed++;
    }

    if (port) {
        await apin('E1 the flat spelling runs one tool', async () => {
            const r = await postCall(port, { tool: 'vant_boot_status', args: {} });
            assert.strictEqual(r.status, 200, 'the flat call answered ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(r.json && !r.json.jsonrpc, 'a flat call came back wrapped: ' + r.body.slice(0, 200));
        });

        await apin('E2 the tools/call spelling runs the same tool', async () => {
            const r = await postCall(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vant_boot_status', arguments: {} } });
            assert.strictEqual(r.status, 200, 'tools/call answered ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(r.json && r.json.jsonrpc, '2.0', 'the JSON-RPC answer is not wrapped: ' + r.body.slice(0, 200));
            assert.strictEqual(r.json.id, 1, 'the JSON-RPC id was not echoed');
        });

        await apin('E3 another JSON-RPC method is refused by name, naming the pair', async () => {
            const r = await postCall(port, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
            assert.strictEqual(r.status, 400, 'an unsupported method answered ' + r.status + ': ' + r.body.slice(0, 200));
            assert.strictEqual(r.json && r.json.code, 'API_CALL_METHOD_UNSUPPORTED',
                'the refusal does not carry the pair code: ' + r.body.slice(0, 240));
            // A DOOR sentence may not carry a slash (tests/error-surface E1's
            // wire-safety rule: no path-shaped text on the wire), so the exact
            // spelling `tools/call` lives in the thrown message the log keeps and
            // in the docs; the wire body names the act and the lane that serves
            // the other methods.
            const msg = String((r.json && (r.json.message || r.json.error)) || '');
            assert.ok(/one tool/i.test(msg), 'the refusal does not say this endpoint runs one tool: ' + msg);
            assert.ok(/MCP door|stdio/.test(msg), 'the refusal does not say where the other method lives: ' + msg);
            assert.ok(!msg.includes('/'), 'the door sentence carries a path-shaped token: ' + msg);
        });

        await apin('E6 CONTROL: the legacy {method:"<tool>"} flat spelling still runs', async () => {
            const r = await postCall(port, { method: 'vant_boot_status', params: {} });
            assert.strictEqual(r.status, 200, 'the legacy flat spelling answered ' + r.status + ': ' + r.body.slice(0, 200));
        });
    }

    pin('E4 the code is mapped below 500 and carries its own sentence', () => {
        const errors = require('../lib/error');
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('x', { code: errors.CODES.API_CALL_METHOD_UNSUPPORTED })), 400,
            'the pair code does not map to 400, so the door answers a fault body');
        const sentence = errors.doorMessageFor
            ? errors.doorMessageFor(errors.CODES.API_CALL_METHOD_UNSUPPORTED, 400)
            : null;
        // The wire sentence is the CODE's own row (not the status-class
        // fallback), and it stays path-free - the exact spellings live in the
        // thrown message and the docs, which is where a client that needs them
        // reads.
        assert.ok(sentence && /one tool/i.test(sentence),
            'the door sentence is not the pair code own row: ' + JSON.stringify(sentence));
        assert.ok(!sentence.includes('/'), 'the door sentence carries a path-shaped token: ' + sentence);
    });

    pin('E5 the docs name the pair', () => {
        const rest = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'rest-api.md'), 'utf8');
        assert.ok(/The endpoint pair: `\/call` and `tools\/call`/.test(rest), 'rest-api.md does not document the pair');
        assert.ok(/API_CALL_METHOD_UNSUPPORTED/.test(rest), 'rest-api.md does not name the refusal');
        const mcp = fs.readFileSync(path.join(ROOT, 'docs', 'runtime', 'mcp.md'), 'utf8');
        assert.ok(/`tools\/call`/.test(mcp) && /`POST \/call`/.test(mcp), 'mcp.md does not name both spellings');
        const cfg = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'config.md'), 'utf8');
        assert.ok(/lib\/ini\.js/.test(cfg), 'config.md still says the config layer reads no ini');
        assert.ok(!/reads no `\.ini` file/.test(cfg), 'config.md still claims there is no ini reader');
    });

    // Close the face AND its sockets: a keep-alive connection from the probes
    // would hold the event loop open after the summary and read as a hung suite.
    // `startREST` answers `{port, url, server}` where `server` is a lib/server
    // Server (its verb is stop(), not close()).
    const face = (server && server.server) || null;
    const raw = (face && face._server) || null;
    if (raw && typeof raw.closeAllConnections === 'function') raw.closeAllConnections();
    if (face && typeof face.stop === 'function') {
        try { face.stop(); } catch (e) { /* the process exits below regardless */ }
    } else if (raw && typeof raw.close === 'function') {
        await new Promise((r) => raw.close(r));
    }

    console.log(`\n=== config/mcp truth pins: ${passed} passed, ${failed} failed ===`);
    await new Promise((r) => process.stdout.write('', r));
    process.exit(failed ? 1 : 0);
})();
