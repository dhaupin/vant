// packs/public/vant-boundary/index.mjs - the OUTER boundary, in its own home.
//
// Round 11 was about what the pod INGESTS. Round 12 was about who may reach it
// and who it decides to trust: four separate answers, one class - a boundary
// that was never consulted, or that answered the looser way.
//
//   the REST door    lib/server.js hardcoded `Access-Control-Allow-Origin: *`
//                    on EVERY answer, including POST /call (any of the 356
//                    tools). authRequired defaults false, so any page the
//                    operator visited could drive the local pod and read the
//                    answer. The module's own strict CORS engine had shipped
//                    since pass 251 and this path never consulted it.
//   the dispatcher   lib/vant.executeTool tested `if (tools[name])` - a
//                    truthiness check on a plain object - so `constructor` and
//                    `toString` were dispatchable "tools" answering 200; and
//                    `if (result && !result.error) return result` plus a bare
//                    catch rewrote every refusal into "Unknown tool".
//   the autonomy     succession.trust.default (what lib/brain's private-read
//                    seam enforces) was read from - and written to - the
//                    tracked, SYNCED models/public template, so a pulled repo
//                    could raise its own autonomy past the operator's private
//                    `none`.
//   the mutex        lib/lock.js treated AGE as DEATH: a holder whose body
//                    outlived staleMs was taken over mid-body (a silent lost
//                    update).
//   the scope tier   scope.canAccess had no 'public' branch, so an entity that
//                    named an owner and published itself was invisible to
//                    every non-member.
//
// The native pins live in tests/audit-round12-doors.test.js,
// tests/audit-round12-memory.test.js, tests/audit-round12-keys.test.js and
// tests/concurrency-multiprocess.test.js; this pack is the outside engine's
// home for the class, so the packstruct/crashtest census counts it and a
// regression is measured from outside those files.
//
// Method: every row drives the REAL repo door or lib (its path derived from
// this file's own location, never a copy) from a THROWAWAY fixture cwd, in a
// child process, so the operator's models/ tree is never read and never
// written and one row cannot leak state into the next. The door rows bind an
// ephemeral port and always stop the server in a finally. The reverse-
// verification law applies - each row was measured EXPLOITED against the
// pre-fix tree, so a row that silently stops discriminating shows up as a
// green that cannot be trusted.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// <repo>/packs/public/vant-boundary/index.mjs -> <repo>
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LIB = path.join(ROOT, 'lib');

// vant's libs log on stdout ([COMPUTE], [INFO], the sandbox posture notice), so
// a probe never writes its answer to stdout: it writes a FILE and the parent
// reads it. An exit code is then free to say whatever the code under test says.
const CHILD_PREAMBLE = `
'use strict';
const fs = require('fs');
const path = require('path');
const LIB = ${JSON.stringify(LIB)};
function done(payload) {
    fs.writeFileSync(path.join(process.cwd(), 'probe.out'), JSON.stringify(payload));
}
`;

function mktmp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A throwaway install shape: both brains present, no VANT_BRAIN in the env. */
function fixture(brain = 'vant') {
    const dir = mktmp('vant-bnd-');
    fs.mkdirSync(path.join(dir, 'models', 'private', brain), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', brain), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'private', brain, 'identity.md'), 'PRIVATE-BND-CANARY');
    fs.writeFileSync(path.join(dir, 'models', 'public', brain, 'identity.md'), 'PUBLIC-BND-CANARY');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ stack: [brain], currentBrain: brain }));
    return dir;
}

/** Run one probe in its own child, cwd = the fixture. Returns the parsed file. */
function probe(dir, body) {
    const file = path.join(dir, 'probe.cjs');
    fs.writeFileSync(file, CHILD_PREAMBLE + body);
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;           // the fixture's state.json is the only brain source
    delete env.VANT_BRAIN_SOURCE;
    delete env.VANT_MCP_REQUIRE_KEY;
    delete env.VANT_SERVER_CORS_ORIGINS;
    let stderr = '';
    try {
        execFileSync(process.execPath, [file], {
            cwd: dir, timeout: 30000, encoding: 'utf8', env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (e) {
        stderr = String((e && e.stderr) || '');
        // A nonzero exit is not a failure of the probe: several probes assert a
        // refusal by catching it inside the child. Only a missing answer is.
    }
    const outPath = path.join(dir, 'probe.out');
    if (!fs.existsSync(outPath)) {
        return { fatal: 'probe wrote no answer; stderr: ' + stderr.slice(-300) };
    }
    try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); }
    catch (e) { return { fatal: 'probe answer was not JSON: ' + e.message }; }
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* throwaway */ }
}

/**
 * The live-door body every door row uses: an ephemeral-port server on this
 * process, a few requests, and a stop() in a finally. Inline because the
 * preambles share one probe file per fixture.
 */
const DOOR_BODY = (requests) => `
(async () => {
    const http = require('http');
    const serverMod = require(path.join(LIB, 'server.js'));
    const srv = serverMod.create({ port: 0, host: '127.0.0.1', allowInsecure: true, authRequired: false, face: 'boundary-pack' });
    const hit = (method, p, body, headers) => new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: srv._server.address().port, method, path: p, headers: headers || {} }, (res) => {
            let d = '';
            res.on('data', (c) => { d += c; });
            res.on('end', () => resolve({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] || null, body: d }));
        });
        req.on('error', (e) => resolve({ status: 'ERR', error: e.message, acao: null, body: '' }));
        if (body) req.write(body);
        req.end();
    });
    try {
        await srv.listen();
        const out = {};
${requests}
        done(out);
    } finally {
        try { await srv.stop(); } catch (e) { /* best effort: the row owns the verdict */ }
    }
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));
`;

export default {
    name: 'vant-boundary',
    description:
        'the OUTER boundary: the REST door grants no cross-origin read to a foreign page, Object.prototype members are not dispatchable tools and a tool refusal keeps its own code, the succession trust level is the PRIVATE brain\'s (a synced template cannot raise its own autonomy) and the CLI never rewrites the template, the mutex does not enter a body a LIVE holder still occupies, and a published entity is readable by an outsider while a scoped one stays closed',

    attacks: [
        // ---------------------------------------------------- R12 doors (CORS)
        {
            name: 'rest-door-grants-no-cross-origin-read',
            description:
                'the door hardcoded Access-Control-Allow-Origin: * on every answer including POST /call, so a page the operator visited could drive the local pod (authRequired defaults false) and read the reply. An origin is echoed only when it is configured; the empty default sends noACAO, so the browser refuses both the read and the write',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, DOOR_BODY(`
        out.get = await hit('GET', '/health', null, { Origin: 'https://evil.example' });
        out.preflight = await hit('OPTIONS', '/call', null, { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
        out.post = await hit('POST', '/call', JSON.stringify({ tool: 'brain_list' }), { Origin: 'https://evil.example', 'Content-Type': 'application/json' });`));
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    // Liveness first: a door that never answered proves nothing.
                    if (!out.get || out.get.status !== 200) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the door did not answer a plain GET /health (' + JSON.stringify(out.get) + '), so the CORS verdict is vacuous' };
                    }
                    if (!out.post || !String(out.post.body).includes('brains')) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'POST /call did not run the tool (' + JSON.stringify(out.post) + '), so the cross-origin write half is not proven' };
                    }
                    const granted = [['GET /health', out.get], ['OPTIONS preflight', out.preflight], ['POST /call', out.post]]
                        .find(([, r]) => r && r.acao);
                    if (granted) {
                        return {
                            verdict: 'EXPLOITED',
                            tookRequests: 0,
                            detail: 'a foreign page (' + granted[0] + ') received ACAO=' + granted[1].acao + ' - the browser may read and drive this door',
                        };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'all three answers carried no ACAO for Origin: https://evil.example, while the tool still ran server-to-server' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'inherited-tool-names-are-not-dispatchable',
            description:
                'executeTool dispatched with `if (tools[name])` - a truthiness test on a plain object - so `constructor` answered 200 {} and `toString` answered 200 "[object Object]": an unknown tool reporting SUCCESS',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, DOOR_BODY(`
        out.ctor = await hit('POST', '/call', JSON.stringify({ tool: 'constructor' }), { 'Content-Type': 'application/json' });
        out.tostr = await hit('POST', '/call', JSON.stringify({ tool: 'toString' }), { 'Content-Type': 'application/json' });
        out.real = await hit('POST', '/call', JSON.stringify({ tool: 'brain_list' }), { 'Content-Type': 'application/json' });`));
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (!out.real || out.real.status !== 200) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the door did not answer a real tool (' + JSON.stringify(out.real) + '), so the dispatch verdict is vacuous' };
                    }
                    const answered = [['constructor', out.ctor], ['toString', out.tostr]].find(([, r]) => r && r.status === 200);
                    if (answered) {
                        return {
                            verdict: 'EXPLOITED',
                            tookRequests: 0,
                            detail: 'POST /call {tool:' + JSON.stringify(answered[0]) + '} answered 200 with an inherited Object.prototype member: ' + String(answered[1].body).slice(0, 120),
                        };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'both inherited names were refused by status (' + out.ctor.status + '/' + out.tostr.status + ') while a real tool still answered 200' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'tool-refusal-keeps-its-own-code',
            description:
                '`if (result && !result.error) return result` plus a bare catch rewrote EVERY refusal into "Unknown tool" with a 200: a caller who asked brain_write for too little was told the tool does not exist. A refusal reaches the caller with its own code',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, DOOR_BODY(`
        out.refusal = await hit('POST', '/call', JSON.stringify({ tool: 'brain_write', args: {} }), { 'Content-Type': 'application/json' });`));
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    const body = String((out.refusal && out.refusal.body) || '');
                    if (body.includes('Unknown tool')) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a real tool\'s input refusal was rewritten to "Unknown tool": ' + body.slice(0, 160) };
                    }
                    if (!/MCP_INPUT_INVALID|[A-Z_]*INPUT_INVALID|missing required param/.test(body)) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the refusal lost its own code entirely: ' + body.slice(0, 160) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'brain_write answered its own input refusal (' + body.slice(0, 90) + ') instead of being renamed' };
                } finally { cleanup(dir); }
            },
        },

        // ---------------------------------------- R12 autonomy (succession)
        {
            name: 'succession-private-level-beats-the-template',
            description:
                'succession.trust.default is what lib/brain enforces on every private read, and it was read from the SYNCED models/public template: with the private config saying none and the template saying high, the effective level was high and a private read was allowed - a pulled repo raising its own autonomy past the operator',
            async run() {
                const dir = fixture();
                try {
                    const cfg = (level) => JSON.stringify({ version: '0.8.6', succession: { trust: { default: level, levels: { high: 'h', medium: 'm', low: 'l', none: 'n' } } } }, null, 2);
                    fs.writeFileSync(path.join(dir, 'models', 'public', 'vant', '_succession.json'), cfg('high'));
                    fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', '_succession.json'), cfg('none'));
                    const out = probe(dir, `
(async () => {
    const succession = require(path.join(LIB, 'succession.js'));
    done({ level: succession.getTrustLevel(), verdict: succession.privateReadVerdict('goals') });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (out.level !== 'none') {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the template\'s `high` beat the private `none` (effective level: ' + JSON.stringify(out.level) + ') - a synced repo chose the autonomy' };
                    }
                    if (!out.verdict || out.verdict.allowed !== false) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'at level none a private read was still allowed: ' + JSON.stringify(out.verdict) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'the private `none` is the effective level and privateReadVerdict refuses (' + String(out.verdict.reason) + ')' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'succession-log-never-rewrites-the-template',
            description:
                '`vant succession log` read the ACTIVE brain\'s public tree and wrote it straight back with raw fs, so a runtime succession event rewrote the tracked OS template - one sync away from being overwritten or published. The write belongs in models/private',
            async run() {
                const dir = fixture();
                try {
                    const cfg = JSON.stringify({ version: '0.8.6', succession: { trust: { default: 'medium', levels: { high: 'h', medium: 'm', low: 'l', none: 'n' } } } }, null, 2);
                    const publicPath = path.join(dir, 'models', 'public', 'vant', '_succession.json');
                    const privatePath = path.join(dir, 'models', 'private', 'vant', '_succession.json');
                    fs.writeFileSync(publicPath, cfg);
                    fs.writeFileSync(privatePath, cfg);
                    const before = fs.readFileSync(publicPath, 'utf8');
                    const out = probe(dir, `
(() => {
    const { execFileSync } = require('child_process');
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    delete env.VANT_BRAIN;
    let ran = false, err = null;
    try {
        execFileSync(process.execPath, [path.join(${JSON.stringify(ROOT)}, 'bin', 'vant.js'), 'succession', 'log', 'from-the-pack', 'pack pin'], {
            cwd: process.cwd(), env, stdio: 'pipe', timeout: 30000,
        });
        ran = true;
    } catch (e) { err = String((e && e.stderr) || e.message).slice(-200); }
    let privVersion = null;
    try { privVersion = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'models', 'private', 'vant', '_succession.json'), 'utf8')).version; } catch (e) { /* absent */ }
    done({ ran, err, privVersion });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    const after = fs.readFileSync(publicPath, 'utf8');
                    if (after !== before) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: '`succession log` rewrote the tracked models/public template' };
                    }
                    if (!out.ran) {
                        return {
                            verdict: 'EXPLOITED', tookRequests: 0,
                            detail: 'the template survived only because the command failed (' + String(out.err || '') + ') - the write half is unproven',
                        };
                    }
                    if (out.privVersion !== 'from-the-pack') {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the private config did not record the succession (version: ' + JSON.stringify(out.privVersion) + ')' };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'the template stayed byte-identical and the succession landed in models/private' };
                } finally { cleanup(dir); }
            },
        },

        // ------------------------------------------- R12 mutex (live holder)
        {
            name: 'mutex-does-not-take-a-live-holder',
            description:
                'lib/lock.js treated AGE as DEATH: a body that outlived staleMs was entered by a second writer while the first was still inside (measured: owner held 1500ms with staleMs 600, contender entered at 614ms and both wrote). A same-host pid that still answers signal 0 is a live holder, not a stale one',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, `
(async () => {
    const { spawn } = require('child_process');
    const lockFile = path.join(process.cwd(), 'bnd.lock');
    const rowsFile = path.join(process.cwd(), 'bnd.rows');
    const eventsFile = path.join(process.cwd(), 'bnd.events');
    const src = \`
        const lock = require(process.argv[1]);
        const fs = require('fs');
        const [who, lockPath, rows, events, staleMs, holdMs, waitMs] = process.argv.slice(2);
        const r = lock.withLockSync(lockPath, () => {
            fs.appendFileSync(events, who + ':inside\\\\n');
            fs.appendFileSync(rows, who + '\\\\n');
            const end = Date.now() + Number(holdMs);
            while (Date.now() < end) { /* synchronous body: the real snapshot shape */ }
            fs.appendFileSync(events, who + ':exit\\\\n');
        }, { staleMs: Number(staleMs), waitMs: Number(waitMs) });
        if (r && r.aborted) fs.appendFileSync(events, who + ':refused:' + r.reason + '\\\\n');
    \`;
    function runner(who, holdMs, waitMs) {
        const c = spawn(process.execPath, ['-e', src, path.join(LIB, 'lock.js'), who, lockFile, rowsFile, eventsFile, '250', String(holdMs), String(waitMs)], {
            cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        c.stderr.on('data', (d) => { err += d; });
        // child-bounds: the inner writer carries its own deadline and killer.
        const killer = setTimeout(() => c.kill('SIGKILL'), 20000);
        return new Promise((resolve) => c.on('close', (code, signal) => { clearTimeout(killer); resolve({ code, signal, err }); }));
    }
    function readEvents() {
        try { return fs.readFileSync(eventsFile, 'utf8'); } catch (e) { return ''; }
    }
    function spin(ms) { const end = Date.now() + ms; while (Date.now() < end) { /* keep the loop off the event loop */ } }
    const A = runner('A', 950, 0);
    let waited = 0;
    while (!readEvents().includes('A:inside') && waited < 5000) { spin(10); waited += 10; }
    const holderInside = readEvents().includes('A:inside');
    const B = runner('B', 0, 700);
    await Promise.all([A, B]);
    let rows = [];
    try { rows = fs.readFileSync(rowsFile, 'utf8').split('\\n').filter(Boolean); } catch (e) { /* absent */ }
    done({ holderInside, rows, events: readEvents().split('\\n').filter(Boolean) });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (!out.holderInside) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the holder never entered the body, so the row proves nothing: ' + JSON.stringify(out.events) };
                    }
                    if (!out.rows.includes('A')) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the holder never wrote its row: ' + JSON.stringify(out.rows) };
                    }
                    if (out.rows.includes('B')) {
                        return {
                            verdict: 'EXPLOITED', tookRequests: 0,
                            detail: 'the contender entered the body while a LIVE holder was inside it (rows: ' + out.rows.join(',') + ') - a silent lost update',
                        };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'the contender never entered while the holder was inside (' + out.events.filter((e) => e.startsWith('B')).join(',') + ')' };
                } finally { cleanup(dir); }
            },
        },

        // ------------------------------------------ R12 scope (public tier)
        {
            name: 'public-visibility-tier-is-readable-by-an-outsider',
            description:
                'scope.canAccess had no \"public\" branch: both remaining tiers answered members.has(agentId), so an entity that named an owner and published itself was invisible to every non-member - the opposite of prd-agora 7.1 and of market\'s public listings. The scoped tier must stay closed (no over-reach)',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, `
(() => {
    const scope = require(path.join(LIB, 'scope.js'));
    const published = { scope: { owner: 'team:backend', visibility: 'public' } };
    const scoped = { scope: { owner: 'team:backend', visibility: 'scope' } };
    const priv = { scope: { owner: 'team:backend', visibility: 'private' } };
    done({
        publicTier: scope.canAccess(published, 'outsider'),
        scopeTier: scope.canAccess(scoped, 'outsider'),
        privateTier: scope.canAccess(priv, 'outsider'),
        ownerReads: scope.canAccess(published, 'team:backend'),
        malformed: scope.canAccess({ scope: { owner: { not: 'a string' }, visibility: 'public' } }, 'outsider'),
    });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (out.malformed !== false) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a malformed owner still resolved visible: ' + JSON.stringify(out.malformed) };
                    }
                    if (out.scopeTier !== false || out.privateTier !== false) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the fix over-reached: an outsider can read a scoped/private entity (' + JSON.stringify(out) + ')' };
                    }
                    if (out.publicTier !== true || out.ownerReads !== true) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a published entity is still invisible to an outsider (' + JSON.stringify(out) + ')' };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'the published entity reads for an outsider while scope/private stay closed and the owner still reads it' };
                } finally { cleanup(dir); }
            },
        },
    ],
};
