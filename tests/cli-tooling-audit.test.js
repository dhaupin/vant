#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-cli-tooling-audit');

/**
 * CLI + tooling audit pins (bugs/cli-tooling).
 *
 * Each pin drives the real entry point (a fresh `node bin/...` process for
 * CLI behavior, the lib export for library behavior) and asserts the exact
 * defect the matching fix commit removed. Every pin fails on the pre-fix
 * tree and passes after.
 *
 * Run: node tests/cli-tooling-audit.test.js
 */

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// (vant#684) the stdio pin runs cron_run; the default door is core only.
process.env.VANT_TOOL_TIER = 'all';
const results = { passed: 0, failed: 0 };
const pending = [];

function test(name, fn) {
    pending.push(async () => {
        try {
            await fn();
            results.passed++;
            console.log(`  ✓ ${name}`);
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    });
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

/** Run `node bin/<bin> ...args` with `input` on stdin; never throws. */
function runBin(bin, args, opts = {}) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        ...opts,
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) }
    });
}

/** The one JSON-RPC line bin/mcp.js --stdio prints (logs share stdout). */
function stdioCall(request) {
    const r = runBin('mcp.js', ['--stdio'], { input: JSON.stringify(request) });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('{"jsonrpc"'));
    assert(line, 'no JSON-RPC response line (exit ' + r.status + '): ' + String(r.stderr || '').slice(-300));
    return JSON.parse(line);
}

console.log('\n🔧 CLI + TOOLING AUDIT PINS\n');

// ---- bin/mcp.js --stdio: one executor for every door ----------------------
test('mcp --stdio runs the rules gate (rules-denied cron_run is refused, not executed)', () => {
    const res = stdioCall({ jsonrpc: '2.0', method: 'cron_run', params: { id: 'nope' }, id: 1 });
    assert(res.result && res.result.error === 'rule blocked',
        'stdio dispatch bypassed rules.check: ' + JSON.stringify(res));
});

test('mcp --stdio enforces the declared inputSchema (brain_read without name)', () => {
    const res = stdioCall({ jsonrpc: '2.0', method: 'brain_read', params: {}, id: 2 });
    assert(res.result && res.result.error === 'MCP_INPUT_INVALID',
        'stdio dispatch skipped schema validation: ' + JSON.stringify(res));
});

test('mcp --stdio error replies echo the request id (JSON-RPC 2.0), not null', () => {
    // A traversal path makes the door's security chain THROW, which lands
    // in the stdio catch: the id was parsed, so it must ride the error.
    const res = stdioCall({ jsonrpc: '2.0', method: 'vant_storage_read', params: { path: '../../etc/passwd' }, id: 77 });
    assert(res.error, 'expected an error reply: ' + JSON.stringify(res));
    assert(res.id === 77, 'error reply dropped the request id: ' + JSON.stringify(res));
});

// ---- bin/vant.js dispatcher: the child's fate is the command's status ----
test('vant dispatcher: a child killed by a signal is NOT reported as exit 0', () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-audit-'));
    const preload = path.join(dir, 'selfkill.js');
    // NODE_OPTIONS reaches the dispatcher AND the routed child; only the
    // child (not bin/vant.js itself) SIGKILLs itself.
    fs.writeFileSync(preload, "if (!/vant\\.js$/.test(process.argv[1] || '')) process.kill(process.pid, 'SIGKILL');\n");
    try {
        const r = runBin('vant.js', ['zen'], { env: { NODE_OPTIONS: '--require ' + preload } });
        assert(r.status !== 0, 'dispatcher exited 0 for a SIGKILLed child (status ' + r.status + ')');
        assert(r.status === 128 + os.constants.signals.SIGKILL, 'expected 128+SIGKILL, got ' + r.status);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('vant dispatcher runs its children on its own node (no PATH lookup of `node`)', () => {
    const fs = require('fs');
    const os = require('os');
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-nopath-'));
    try {
        // node started by absolute path, PATH holding no `node` at all
        // (the cron / systemd shape).
        const r = runBin('vant.js', ['zen'], { env: { PATH: emptyBin } });
        const all = String(r.stdout || '') + String(r.stderr || '');
        assert(!/spawn node ENOENT/.test(all), 'dispatcher crashed looking up `node` on PATH');
        assert(r.status === 0, 'vant zen failed without node on PATH (status ' + r.status + '): ' + all.slice(-200));
    } finally {
        fs.rmSync(emptyBin, { recursive: true, force: true });
    }
});

// ---- lib/event.js: once() and unsubscribe-during-emit ---------------------
test('event: a once() handler does not make the NEXT handler miss the same emit', () => {
    const { Event } = require('../lib/event');
    const bus = new Event();
    const seen = [];
    bus.once('cli-audit:x', () => seen.push('once'));
    bus.on('cli-audit:x', () => seen.push('second'));
    const n = bus.emit('cli-audit:x', {});
    assert(seen.join(',') === 'once,second', 'handlers fired: ' + JSON.stringify(seen));
    assert(n === 2, 'emit reported ' + n + ' handlers, expected 2');
});

test('event: a self-removing wildcard tap does not skip the next tap', () => {
    const { Event } = require('../lib/event');
    const bus = new Event();
    const seen = [];
    const first = () => { seen.push('first'); bus.off('*', first); };
    bus.on('*', first);
    bus.on('*', () => seen.push('second'));
    bus.emit('cli-audit:y', {});
    assert(seen.join(',') === 'first,second', 'taps fired: ' + JSON.stringify(seen));
});

test('event: a throwing once() handler still runs exactly once', () => {
    const { Event } = require('../lib/event');
    const bus = new Event();
    let calls = 0;
    bus.once('cli-audit:z', () => { calls++; throw new Error('boom'); });
    bus.emit('cli-audit:z', {});
    bus.emit('cli-audit:z', {});
    assert(calls === 1, 'once() handler ran ' + calls + ' times');
});

test('event: two jobs enqueued back to back get distinct ids (getJob returns each)', () => {
    const { Queue } = require('../lib/event');
    const q = new Queue();
    const a = q.enqueue('cli-audit', { n: 1 });
    const b = q.enqueue('cli-audit', { n: 2 });
    assert(a.id !== b.id, 'job id collision: ' + a.id);
    assert(q.get(a.id) === a && q.get(b.id) === b, 'getJob returned the wrong job');
    assert(q.stats().total === 2, 'queue total ' + q.stats().total + ', expected 2');
});

// ---- lib/search.js -------------------------------------------------------
test('search: refused hybrid queries release the recursion guard (no permanent lockout)', async () => {
    const search = require('../lib/search');
    const guard = require('../lib/recursion');
    const before = guard.getDepth('search');
    const hybrid = new search.Hybrid();
    for (let i = 0; i < 12; i++) {
        try { await hybrid.search('x'.repeat(600)); } catch (e) { /* refused: too long */ }
        try { await hybrid.search(''); } catch (e) { /* refused: empty */ }
    }
    assert(guard.getDepth('search') === before, 'search guard leaked to depth ' + guard.getDepth('search'));
    let err = null;
    try { await hybrid.search('vant'); } catch (e) { err = e; }
    assert(!err || !/recursion depth/i.test(err.message), 'a valid query is locked out: ' + (err && err.message));
});

test('embed: cosine similarity with a zero vector is 0, never NaN', async () => {
    const embed = require('../lib/embed');
    // The hash embedder maps text with no multi-char word to the zero vector.
    const zero = await embed.generate('a');
    const real = await embed.generate('brain memory search');
    const s = embed.cosineSimilarity(real, zero);
    assert(Number.isFinite(s) && s === 0, 'cosine(real, zero) = ' + s);
    assert(embed.cosineSimilarity([0, 0, 0], [0, 0, 0]) === 0, 'cosine(zero, zero) is not 0');
    // What a NaN does downstream: the semantic sort keeps 0.1 above 0.9.
    const ranked = [{ id: 'low', score: embed.cosineSimilarity([1, 0], [1, 9]) },
        { id: 'empty', score: embed.cosineSimilarity([1, 0], [0, 0]) },
        { id: 'high', score: embed.cosineSimilarity([1, 0], [1, 0]) }]
        .sort((x, y) => y.score - x.score);
    assert(ranked[0].id === 'high', 'ranking scrambled: ' + ranked.map((r) => r.id + '=' + r.score).join(' '));
});

// ---- lib/tempo.js: owner durations ---------------------------------------
test('tempo: decimal durations parse as written ("0.5h" is 30 min, not 5 h)', () => {
    const tempo = require('../lib/tempo');
    const MIN = 60000;
    const cases = { '0.5h': 30 * MIN, '1.5 hours': 90 * MIN, '2.5m': 150000, '1h 30m': 90 * MIN, '90s': 90000 };
    for (const [spec, want] of Object.entries(cases)) {
        const got = tempo.parseDuration(spec);
        assert(got === want, `parseDuration(${JSON.stringify(spec)}) = ${got}ms, expected ${want}ms`);
    }
    let refused = false;
    try { tempo.parseDuration('.5h'); } catch (e) { refused = true; }
    assert(refused, 'a number starting mid-number (".5h") must be refused, not read as 5h');
});

// ---- bin/habitat.js token mint [ttlMs] -----------------------------------
test('vant habitat token mint <agent> <ttlMs> mints with that TTL (no ReferenceError)', () => {
    const spawn = runBin('agents.js', ['spawn', 'cli-audit-ttl']);
    const agentId = (String(spawn.stdout).match(/agent_[a-z0-9]+/) || [])[0];
    assert(agentId, 'could not spawn a scratch agent: ' + String(spawn.stdout + spawn.stderr).slice(-300));
    const before = Date.now();
    const r = runBin('habitat.js', ['token', 'mint', agentId, '60000']);
    const out = String(r.stdout) + String(r.stderr);
    assert(!/ttlMs is not defined/.test(out), 'mint with a TTL threw a ReferenceError');
    assert(r.status === 0, 'mint with a TTL failed (status ' + r.status + '): ' + out.slice(-300));
    const exp = Date.parse((out.match(/expires:\s*(\S+)/) || [])[1]);
    assert(Number.isFinite(exp) && exp - before <= 5 * 60 * 1000,
        'token does not carry the 60s TTL (expires ' + new Date(exp).toISOString() + ')');
});

// ---- lib/branch.js autoBranch --------------------------------------------
test('branch.autoBranch() on a clean tree answers null (no ReferenceError)', () => {
    const fs = require('fs');
    const os = require('os');
    // A throwaway CLEAN git repo as cwd: autoBranch must not touch this one.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-branch-'));
    try {
        const g = (a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
        g(['init', '-q']);
        fs.writeFileSync(path.join(repo, 'README'), 'x\n');
        g(['add', 'README']);
        g(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
        const script = "require(" + JSON.stringify(path.join(ROOT, 'lib', 'branch.js')) + ").autoBranch({ prefix: 'cli-audit' })" +
            ".then((r) => console.log('RESULT ' + JSON.stringify({ r })), (e) => console.log('RESULT ' + JSON.stringify({ error: e.message })));";
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_GATE_QUIET: '1' }
        });
        const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
        assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
        const out = JSON.parse(line.slice(7));
        assert(!out.error, 'autoBranch threw: ' + out.error);
        assert(out.r === null, 'clean tree should answer null, got ' + JSON.stringify(out.r));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

// ---- lib/schema.js -------------------------------------------------------
test('schema.validateState: an unknown key is a warning, not a ReferenceError', () => {
    const schema = require('../lib/schema');
    const state = { version: '1', updated: 'x', core: {}, stats: {}, extraKey: 1 };
    const r = schema.validateState(state, schema.LTC_SCHEMA, '_core.json');
    assert(r && r.valid === true, 'extra key made the state invalid: ' + JSON.stringify(r));
});

test('schema read gate: a configured canRead:false refuses TYPED (not "errors is not defined")', () => {
    const script = [
        "const sb = require(" + JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js')) + ");",
        "sb.defaultSandbox.setCapabilities({ canRead: false });",
        "const schema = require(" + JSON.stringify(path.join(ROOT, 'lib', 'schema.js')) + ");",
        "let out;",
        "try { schema.validateFile('brain.json'); out = { threw: false }; }",
        "catch (e) { out = { threw: true, code: e.code || null, message: e.message }; }",
        "console.log('RESULT ' + JSON.stringify(out));"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
    const out = JSON.parse(line.slice(7));
    assert(out.threw, 'read gate did not refuse under canRead:false');
    assert(out.code === 'CAPABILITY_NOT_ALLOWED', 'refusal not typed: ' + JSON.stringify(out));
});

test('vant validate --check names a corrupt brain.json instead of crashing', () => {
    const fs = require('fs');
    const brainJson = path.join(ROOT, 'models', 'private', process.env.VANT_BRAIN, 'brain.json');
    fs.writeFileSync(brainJson, '{not json');
    try {
        const r = runBin('validate.js', ['--check']);
        const out = String(r.stdout) + String(r.stderr);
        assert(!/Cannot read properties of undefined/.test(out), 'validate crashed: ' + out.slice(-200));
        assert(/Parse error/.test(out), 'the parse error was not reported: ' + out.slice(-300));
        assert(/\[Audit\]/.test(out), 'validate stopped before the audit section');
        assert(r.status === 1, 'an invalid schema must exit 1, got ' + r.status);
    } finally {
        fs.rmSync(brainJson, { force: true });
    }
});

// ---- lib/telegram.js polling ---------------------------------------------
test('telegram.startPolling() actually starts polling (no "audit is not defined")', () => {
    // Child process; the network is stubbed so nothing leaves the box.
    const script = [
        "process.env.TELEGRAM_BOT_TOKEN = 'cli-audit-fake-token';",
        "const net = require(" + JSON.stringify(path.join(ROOT, 'lib', 'network.js')) + ");",
        "let attempts = 0;",
        "net.fetchJson = async () => { attempts++; throw new Error('offline (stubbed)'); };",
        "const tg = require(" + JSON.stringify(path.join(ROOT, 'lib', 'telegram.js')) + ");",
        "let outcome = 'pending';",
        "tg.startPolling(1).then(() => { outcome = 'resolved'; }, (e) => { outcome = 'rejected: ' + e.message; });",
        "setTimeout(() => { console.log('RESULT ' + JSON.stringify({ outcome, attempts })); process.exit(0); }, 800);"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
    const out = JSON.parse(line.slice(7));
    assert(out.outcome === 'pending', 'polling loop died: ' + out.outcome);
    assert(out.attempts >= 1, 'polling never asked the API for updates');
});

test('branch.checkout() CLI path: typed refusal for a missing branch, real create otherwise', () => {
    const fs = require('fs');
    const os = require('os');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-checkout-'));
    try {
        const g = (a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
        g(['init', '-q']);
        g(['checkout', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repo, 'README'), 'x\n');
        g(['add', 'README']);
        g(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
        const lib = JSON.stringify(path.join(ROOT, 'lib', 'branch.js'));
        const script = "const b = require(" + lib + ");\n" +
            "(async () => { const out = {};\n" +
            "  try { await b.checkout('cli-audit-missing', false); out.missing = 'no-throw'; } catch (e) { out.missing = e.code || e.name + ': ' + e.message; }\n" +
            "  try { out.created = await b.checkout('cli-audit-new', true); } catch (e) { out.created = 'threw ' + (e.code || e.name) + ': ' + e.message; }\n" +
            "  console.log('RESULT ' + JSON.stringify(out)); })();";
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_GATE_QUIET: '1' }
        });
        const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
        assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
        const out = JSON.parse(line.slice(7));
        assert(out.missing === 'BRANCH_NOT_FOUND', 'missing branch: ' + out.missing);
        assert(out.created === 'agents/cli-audit-new', 'create: ' + out.created);
        const cur = g(['branch', '--show-current']).stdout.trim();
        assert(cur === 'agents/cli-audit-new', 'checkout did not land, on ' + cur);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test('branch.merge() run ON main merges without forcing a checkout + pull', () => {
    const fs = require('fs');
    const os = require('os');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-merge-'));
    try {
        const g = (a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
        const commitAll = (m) => g(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-am', m]);
        g(['init', '-q']);
        g(['checkout', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repo, 'README'), 'x\n');
        g(['add', 'README']);
        commitAll('init');
        g(['checkout', '-q', '-b', 'agents/cli-audit']);
        fs.writeFileSync(path.join(repo, 'README'), 'y\n');
        commitAll('agent work');
        g(['checkout', '-q', 'main']);
        const lib = JSON.stringify(path.join(ROOT, 'lib', 'branch.js'));
        // No remote exists: a merge run ON main must not need `pull origin`.
        const script = "const b = require(" + lib + ");\n" +
            "(async () => { const out = {};\n" +
            "  try { out.merge = await b.merge('cli-audit'); } catch (e) { out.merge = 'threw ' + (e.code || e.name) + ': ' + e.message.slice(0, 160); }\n" +
            "  console.log('RESULT ' + JSON.stringify(out)); })();";
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: repo, encoding: 'utf8', timeout: 60000,
            // The merge commit is made by lib/branch's own `git merge`: pin
            // an identity and turn off any host-level commit signing.
            env: { ...process.env, VANT_GATE_QUIET: '1', GIT_TERMINAL_PROMPT: '0',
                GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
                GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' }
        });
        const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
        assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
        const out = JSON.parse(line.slice(7));
        assert(out.merge === true, 'merge on main: ' + out.merge);
        assert(fs.readFileSync(path.join(repo, 'README'), 'utf8') === 'y\n', 'merge did not land the agent branch');
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

// ---- bin/node.js flag validation -----------------------------------------
test('vant node: --mcp-port/-i values are range-checked, not a crash', () => {
    // No --mcp: nothing binds. (round 18) This pin used to assert the
    // "Vant Node is running" banner, which encoded the lie: init() only sets
    // state='running' and logs, so the process printed the banner and exited 0
    // in ~70 ms with no socket and no interval. The validator contract is
    // unchanged; the assertion is now that the node REFUSES instead of
    // claiming to serve.
    const ok = runBin('node.js', ['--mcp-port=34583', '-i=30'], { timeout: 30000 });
    const okOut = String(ok.stdout) + String(ok.stderr);
    assert(!/Unknown type: number/.test(okOut), 'valid flags crashed the validator: ' + okOut.slice(-200));
    assert(!/Invalid mcpPort/.test(okOut), 'valid flags were refused as invalid: ' + okOut.slice(-300));
    assert(ok.status === 1 && /nothing to serve/.test(okOut), 'node claimed to run with nothing to serve: rc=' + ok.status + ' ' + okOut.slice(-300));
    const bad = runBin('node.js', ['--mcp-port=abc']);
    const badOut = String(bad.stdout) + String(bad.stderr);
    assert(bad.status === 2 && /Invalid mcpPort: expected an integer 1-65535/.test(badOut) && /Usage: vant node/.test(badOut),
        'bad port not refused cleanly with usage/exit 2: ' + badOut.slice(-240));
});

// ---- lib/resolution.js entry lookup --------------------------------------
// Child process with the PUBLIC half pinned to this suite's scratch brain
// (resolution edits the public tree), so nothing tracked is touched.
function resolveInScratch(lines, calls) {
    const fs = require('fs');
    const pubDir = path.join(ROOT, 'models', 'public', process.env.VANT_BRAIN);
    fs.mkdirSync(pubDir, { recursive: true });
    const file = path.join(pubDir, 'cli-audit-res.md');
    fs.writeFileSync(file, lines.join('\n'));
    try {
        const script = "const r = require(" + JSON.stringify(path.join(ROOT, 'lib', 'resolution.js')) + ");\n" +
            "const out = " + JSON.stringify(calls) + ".map((e) => { const x = r.resolve('cli-audit-res', e, 'pin'); " +
            "return { foundType: x.foundType || null, foundAt: x.foundAt === undefined ? null : x.foundAt, note: x.file_note || null }; });\n" +
            "console.log('RESULT ' + JSON.stringify(out));";
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: ROOT, encoding: 'utf8', timeout: 60000,
            env: { ...process.env, VANT_GATE_QUIET: '1', VANT_PUBLIC_PIN: '1' }
        });
        const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
        assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
        return JSON.parse(line.slice(7));
    } finally {
        fs.rmSync(file, { force: true });
        fs.rmSync(path.join(pubDir, '.resolution.json'), { force: true });
    }
}

test('resolution: a "## heading" entry is found AT the heading, not an earlier mention', () => {
    const [hit] = resolveInScratch(
        ['# Notes', 'Intro text that mentions Use tabs in passing', '', '## Use tabs', 'body', ''],
        ['Use tabs']);
    assert(hit.foundType === 'heading' && hit.foundAt === 3,
        'heading lookup missed: ' + JSON.stringify(hit));
});

test('resolution: an entry with regex metacharacters is found in its file', () => {
    const [hit] = resolveInScratch(
        ['# Notes', '', '- Ship v0.8.6 (pass 1)', ''],
        ['Ship v0.8.6 (pass 1)']);
    assert(!hit.note && hit.foundAt === 2,
        'metachar entry not found: ' + JSON.stringify(hit));
});

// ---- lib/pipeline.js runtime operator ------------------------------------
test('pipeline.initLayers() honors config gates when no config is passed in', () => {
    // Child process: the flags and any layer it starts stay out of this suite.
    const script = [
        "const config = require('./lib/config');",
        "for (const g of ['sudo','sandbox','format','qos','escrow','audit','legal','mcp','brain','consensus']) config.set(g, false);",
        "const p = require('./lib/pipeline');",
        "p.initLayers().then(async (r) => {",
        "  console.log('RESULT ' + JSON.stringify({ gates: r.gates, layers: r.layers }));",
        "  await p.runtimeStop(); process.exit(0);",
        "}).catch((e) => { console.log('RESULT ' + JSON.stringify({ error: e.message })); process.exit(0); });"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert(line, 'no result line: ' + String(r.stderr || '').slice(-300));
    const out = JSON.parse(line.slice(7));
    assert(!out.error, 'initLayers threw: ' + out.error);
    assert(out.gates.mcp === false && !out.layers.includes('mcp'),
        'config gate mcp=false ignored (layers: ' + out.layers.join(',') + ')');
    assert(Object.values(out.gates).every((v) => v === false), 'gates ignored config: ' + JSON.stringify(out.gates));
});

// ---- bin/search.js: flag values are not query words ----------------------
test('vant search --hyde: a -t/--max-tokens value never joins the query', () => {
    const r = runBin('search.js', ['--hyde', 'brain', '-t', '500']);
    assert(r.status === 0, 'search --hyde failed: ' + String(r.stderr).slice(-200));
    assert(/=== HyDE: brain ===/.test(r.stdout), 'query polluted by the flag value: ' + (String(r.stdout).match(/=== HyDE:[^\n]*/) || [''])[0]);
});

test('vant search --hybrid: a -l/--limit value never joins the query', () => {
    const r = runBin('search.js', ['--hybrid', 'brain', '-l', '3']);
    assert(r.status === 0, 'search --hybrid failed: ' + String(r.stderr).slice(-200));
    assert(/=== Hybrid Search: brain ===/.test(r.stdout), 'query polluted by the flag value: ' + (String(r.stdout).match(/=== Hybrid Search:[^\n]*/) || [''])[0]);
});

(async () => {
    for (const run of pending) await run();
    console.log(`\n=== CLI + tooling audit pins: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
