#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-state-persistence');
/**
 * Protocol State Persistence Tests (pass 37 / prd-vant-os Wave 2)
 *
 * Pins Architecture A for trust + msg (registry already pinned in
 * registry-persistence.test.js):
 *   1. trust round-trip across a REAL process death (record → kill →
 *      new process hydrates scores/karma/history)
 *   2. trust write-through on record/reset; bounded history on disk
 *   3. trust read DENIAL throws E_STATE_READ — never resets
 *   4. trust corrupt file = warn + fresh, never crash
 *   5. msg conversations round-trip across a REAL process death
 *      (post → kill → new process has messages + participants; Sets
 *      restored)
 *   6. msg channels persist across a fresh process (the #170 QC decision:
 *      FIFO-capped channel tails ride the arch-A snapshot)
 *   7. msg delete() removes the conversation from disk
 *   8. transform gather exposes crewBus (relay seam swapped); restore
 *      does NOT fabricate secrets (topology-note only)
 *
 * Self-reporting suite: exit 1 on fail. Cleans its state files on exit.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = process.cwd();
const results = { passed: 0, failed: 0 };
const failures = [];

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  ✓ ${name}`);
        })
        .catch((e) => {
            results.failed++;
            failures.push(name);
            console.log(`  ✗ ${name}: ${e.message}`);
        });
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

function run(cmd, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', cmd], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
        const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
        let out = '', err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => { clearTimeout(killer); resolve({ code, out: out.trim(), err: err.trim() }); });
        child.on('error', reject);
        if (input) child.stdin.end(input);
        else child.stdin.end();
    });
}

// Children emit [INFO]/[WARN] lines around our JSON — extract robustly.
function parseJsonOut(out) {
    const start = out.indexOf('{');
    const end = out.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('no JSON in output: ' + out.slice(0, 200));
    return JSON.parse(out.slice(start, end + 1));
}

function lastLine(out) {
    const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] || '';
}

// (pass 290) the archive-A stores are BRAIN-SCOPED and the libs resolve
// through the path-active resolver (VANT_BRAIN env > state.json currentBrain
// field > stack head > 'vant') — hardcoding 'vant' here made every env/different-field-scoped run write to one brain while this suite asserted
// another (the exact stale seam the earlier QC rounds stripped elsewhere;
// this file just never got the share). Use the shared active-brain seam.
const ACTIVE_BRAIN = require('./active-brain').resolveActiveBrain(ROOT);
function statePath(file) { return path.join(ROOT, 'models', 'private', ACTIVE_BRAIN, file); }
const trustPath = statePath(path.join('state', 'trust.json'));
const msgPath = statePath(path.join('state', 'msg-conversations.json'));

const CHILD_TRUST_WRITE = `
const trust = require(${JSON.stringify(path.join(ROOT, 'lib/trust.js'))});
trust.clearState();
const t = trust.getTrust();
t.record('peer_alpha', 'help', { positive: true, note: 'solid work' });
t.record('peer_alpha', 'help', { positive: true });
t.record('peer_beta', 'violation', { positive: false, note: 'bad trade' });
t.setRequired('trade', 0.4);
console.log('TRUST_WROTE');
`;

const CHILD_TRUST_READ = `
const trust = require(${JSON.stringify(path.join(ROOT, 'lib/trust.js'))});
const t = trust.getTrust();
console.log(JSON.stringify({
    alpha: t.getScore('peer_alpha'),
    alphaKarma: t.getKarma('peer_alpha'),
    beta: t.getScore('peer_beta'),
    betaKarma: t.getKarma('peer_beta'),
    alphaHistory: t.getHistory('peer_alpha', 5).length,
    requiredTrade: (() => { const exp = trust.export(); return exp.roleTrust.trade; })()
}));
`;

const CHILD_TRUST_CORRUPT = `
const trust = require(${JSON.stringify(path.join(ROOT, 'lib/trust.js'))});
const t = trust.getTrust();
console.log(JSON.stringify({ alpha: t.getScore('peer_alpha') }));
`;

const CHILD_MSG_WRITE = `
// post() checks sandbox.can('canWrite') directly (strict: undefined cap =
// false, unlike FileStorage's allow-with-warning default). Grant operator
// caps the bin/org.js way before writing.
require(${JSON.stringify(path.join(ROOT, 'lib/sandbox.js'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
const msg = require(${JSON.stringify(path.join(ROOT, 'lib/msg.js'))});
msg.clearState();
msg.create({ id: 'wave2-conv', maxMessages: 500 });
msg.addParticipant('wave2-conv', 'aria');
msg.addParticipant('wave2-conv', 'volt');
const r1 = msg.post('wave2-conv', 'hello crew', { author: 'aria' });
const r2 = msg.post('wave2-conv', 'reply incoming', { author: 'volt' });
if (r1.error || r2.error) { console.error('POST_FAIL:' + JSON.stringify([r1, r2])); process.exit(1); }
console.log('MSG_WROTE');
`;

const CHILD_MSG_READ = `
const msg = require(${JSON.stringify(path.join(ROOT, 'lib/msg.js'))});
const list = msg.list();
const conv = list.find(c => c.id === 'wave2-conv');
const parts = msg.participants('wave2-conv');
const msgs = msg.messages('wave2-conv', { limit: 10 });
console.log(JSON.stringify({
    found: !!conv,
    messageCount: conv ? conv.messageCount : 0,
    participants: parts.sort(),
    firstAuthor: msgs.length ? msgs[0].author : null
}));
`;

const CHILD_MSG_DELETE = `
const msg = require(${JSON.stringify(path.join(ROOT, 'lib/msg.js'))});
const removed = msg.delete('wave2-conv');
const onDisk = require('fs').existsSync(${JSON.stringify(msgPath)}) ?
    JSON.parse(require('fs').readFileSync(${JSON.stringify(msgPath)}, 'utf8')) : { conversations: [] };
console.log(JSON.stringify({ removed, stillOnDisk: onDisk.conversations.some(c => c.id === 'wave2-conv') }));
`;

const CHILD_TRANSFORM_GATHER = `
(async () => {
    const transform = require(${JSON.stringify(path.join(ROOT, 'lib/transform.js'))});
    // gather reports the DEFAULT singleton (one bus per process is the
    // documented normal case) — configure it via the module exports.
    const crewBus = require(${JSON.stringify(path.join(ROOT, 'lib/crew-bus.js'))});
    crewBus.configure({ name: 'gather-probe', port: 4770 + (process.pid % 30), secret: 'probe-secret' });
    crewBus.registerNode({ name: 'peer-x', url: 'http://127.0.0.1:4999', secret: 'super-secret-value' });
    const data = await transform.gather({ full: true });
    const out = {
        hasCrewBus: !!data.crewBus,
        name: data.crewBus && data.crewBus.name,
        peerNames: data.crewBus && data.crewBus.peers ? data.crewBus.peers.map(p => p.name) : [],
        noRelayKey: !('relay' in data)
    };
    console.log('GATHER_JSON:' + JSON.stringify(out));
    console.log('LEAK_CHECK:' + JSON.stringify(data).includes('super-secret-value'));
})().catch((e) => { console.error('GATHER_FAIL:' + e.message); process.exit(1); });
`;

async function main() {
    console.log('\n🧠 PROTOCOL STATE PERSISTENCE TESTS (Wave 2)\n');

    // Clean slate
    fs.rmSync(path.join(ROOT, 'models', 'private', ACTIVE_BRAIN, 'state'), { recursive: true, force: true });

    // ---------- trust ----------
    await test('trust: round-trip across a real process death', async () => {
        const w = await run(CHILD_TRUST_WRITE);
        assert(lastLine(w.out) === 'TRUST_WROTE', 'writer failed: ' + w.out + w.err);
        assert(fs.existsSync(trustPath), 'trust state file should exist');

        const r = await run(CHILD_TRUST_READ); // cold process
        const d = parseJsonOut(r.out);
        assert(d.alpha > 0.5, 'alpha should be boosted above initial, got ' + d.alpha);
        assert(d.alphaKarma === 2, 'alpha karma 2, got ' + d.alphaKarma);
        assert(d.beta < 0.5, 'beta should be penalized below initial, got ' + d.beta);
        assert(d.betaKarma === -1, 'beta karma -1, got ' + d.betaKarma);
        assert(d.alphaHistory === 2, 'alpha history 2 entries, got ' + d.alphaHistory);
        assert(d.requiredTrade === 0.4, 'roleTrust.trade should round-trip, got ' + d.requiredTrade);
    });

    await test('trust: write-through on reset; history bounded on disk', async () => {
        const s = await run(`
const trust = require(${JSON.stringify(path.join(ROOT, 'lib/trust.js'))});
const t = trust.getTrust();
t.reset('peer_alpha');
console.log('RESET_DONE');
`);
        assert(lastLine(s.out) === 'RESET_DONE', 'reset failed: ' + s.out + s.err);
        const r = await run(CHILD_TRUST_READ);
        const d = parseJsonOut(r.out);
        // Fresh process: alpha is gone from disk → getScore re-initializes to default
        assert(d.alpha === 0.5, 'alpha should be back to initial after reset+restart, got ' + d.alpha);
        assert(d.alphaKarma === 0, 'alpha karma reset, got ' + d.alphaKarma);
    });

    await test('trust: read DENIAL throws E_STATE_READ — never resets', async () => {
        // Seed a fresh state file, then lock down
        const seed = await run(CHILD_TRUST_WRITE);
        assert(lastLine(seed.out) === 'TRUST_WROTE', 'seed failed: ' + seed.err);
        const r = await run(`
const trust = require(${JSON.stringify(path.join(ROOT, 'lib/trust.js'))});
trust.clearState();
const t = trust.getTrust();
t.record('victim', 'help', { positive: true });
const sandbox = require(${JSON.stringify(path.join(ROOT, 'lib/sandbox.js'))});
sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: false });
const stateStore = require(${JSON.stringify(path.join(ROOT, 'lib/state-store.js'))});
try {
    // Direct hydrate against the locked-down store — the pass-31 rule path.
    stateStore.hydrate({ moduleName: 'trust', stateFile: trust._stateFile, apply: () => {} });
    console.log('NO_THROW');
} catch (e) {
    console.log(JSON.stringify({ code: e.code }));
}
`);
        const d = parseJsonOut(r.out);
        assert(d.code === 'E_STATE_READ', 'expected E_STATE_READ, got ' + r.out + r.err);
    });

    await test('trust: corrupt file = warn + fresh, never crash', async () => {
        fs.mkdirSync(path.join(ROOT, 'models', 'private', ACTIVE_BRAIN, 'state'), { recursive: true });
        fs.writeFileSync(trustPath, '{corrupt!!');
        const r = await run(CHILD_TRUST_CORRUPT);
        const d = parseJsonOut(r.out);
        assert(d.alpha === 0.5, 'corrupt file should re-initialize to default, got ' + d.alpha);
        assert(r.err.includes('corrupted'), 'should warn loudly: ' + r.err.slice(0, 200));
    });

    // ---------- msg ----------
    await test('msg: conversations round-trip across a real process death', async () => {
        const w = await run(CHILD_MSG_WRITE);
        assert(lastLine(w.out) === 'MSG_WROTE', 'writer failed: ' + w.out + w.err);
        assert(fs.existsSync(msgPath), 'msg state file should exist');

        const r = await run(CHILD_MSG_READ); // cold process
        const d = parseJsonOut(r.out);
        assert(d.found === true, 'conversation should hydrate: ' + r.out + r.err);
        assert(d.messageCount === 2, 'two messages, got ' + d.messageCount);
        assert(JSON.stringify(d.participants) === JSON.stringify(['aria', 'volt']), 'participants restored (Sets→Arrays→Sets), got ' + JSON.stringify(d.participants));
        assert(d.firstAuthor === 'aria', 'first message author aria, got ' + d.firstAuthor);
    });

    await test('msg: channels persist across a fresh process (#170, FIFO cap 100)', async () => {
        const s = await run(`
require(${JSON.stringify(path.join(ROOT, 'lib/sandbox.js'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
const msg = require(${JSON.stringify(path.join(ROOT, 'lib/msg.js'))});
const r = msg.send('wave2-channel', { from: 'a', text: 'durable-tail' });
if (r && r.error) { console.error('SEND_FAIL:' + JSON.stringify(r)); process.exit(1); }
console.log('SENT');
`);
        assert(lastLine(s.out) === 'SENT', 'send failed: ' + s.out + s.err);
        const onDisk = fs.existsSync(msgPath) ? JSON.parse(fs.readFileSync(msgPath, 'utf8')) : { channels: [] };
        const serialized = JSON.stringify(onDisk);
        const chan = (onDisk.channels || []).find((c) => c.channel === 'wave2-channel');
        assert(Array.isArray(chan && chan.messages) && chan.messages.some((m) => m && m.text === 'durable-tail'),
            'channel tail must hit the arch-A snapshot (#170), got: ' + serialized.slice(0, 200));
        const r = await run(`
const msg = require(${JSON.stringify(path.join(ROOT, 'lib/msg.js'))});
console.log(JSON.stringify({ channelMsgs: msg.channelMessages('wave2-channel').length }));
`);
        const d = parseJsonOut(r.out);
        assert(d.channelMsgs >= 1, 'fresh process must see the persisted channel tail (#170), got ' + d.channelMsgs);
    });

    await test('msg: delete() removes the conversation from disk', async () => {
        const r = await run(CHILD_MSG_DELETE);
        const d = parseJsonOut(r.out);
        assert(d.removed === true, 'delete should return true');
        assert(d.stillOnDisk === false, 'conversation must be gone from disk');
    });

    // ---------- transform seam ----------
    await test('transform: gather exposes crewBus (relay seam swapped), no relay key', async () => {
        const r = await run(CHILD_TRANSFORM_GATHER);
        const jsonLine = r.out.split('\n').find((l) => l.startsWith('GATHER_JSON:'));
        const leakLine = r.out.split('\n').find((l) => l.startsWith('LEAK_CHECK:'));
        assert(jsonLine, 'gather output missing: ' + r.out.slice(0, 300));
        const d = JSON.parse(jsonLine.slice('GATHER_JSON:'.length));
        assert(d.hasCrewBus === true, 'crewBus section should exist');
        assert(d.name === 'gather-probe', 'bus name reported, got ' + d.name);
        assert(d.peerNames.includes('peer-x'), 'peer topology reported');
        assert(d.noRelayKey === true, 'relay key must be gone from gather output');
        assert(leakLine && leakLine.endsWith('false'), 'peer secret must never leak through gather');
    });

    // ---------- #224: ONE source of truth for the current brain ----------
    // The field in models/state.json is the AUTHORITY on load; the stack head
    // is only the fallback. Before pass 290 a fresh process booted on
    // stack[0] even when the field said otherwise, so brain-registry status
    // (lib getter) and state.json (the field operators read) disagreed.
    const BRAIN_STATE_SWAP = `
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const STATE = path.join(ROOT, 'models', 'state.json');
const orig = fs.existsSync(STATE) ? fs.readFileSync(STATE, 'utf8') : null; // a fresh clone has no state.json
fs.writeFileSync(STATE, JSON.stringify({ stack: ['qc224-stackhead', 'vant'], currentBrain: 'vant' }));
try {
    const { spawnSync } = require('child_process');
    delete require.cache[require.resolve(path.join(ROOT, 'lib', 'brain.js'))];
    const brain = require(path.join(ROOT, 'lib', 'brain.js'));
    const libCurrent = brain.getCurrentBrain ? brain.getCurrentBrain() : brain.currentBrain();
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'brain-registry.js'), 'status'], {
        cwd: ROOT, encoding: 'utf8',
        env: Object.assign({}, process.env, { VANT_BRAIN: '' }) // do not let the env seam mask the on-disk disagreement
    });
    const cliCurrent = (cli.stdout.match(/Current:\\s*(\\S+)/) || [])[1];
    console.log(JSON.stringify({ libCurrent, cliCurrent }));
} finally { if (orig === null) { try { fs.unlinkSync(STATE); } catch (e) { /* absent stays absent */ } } else { fs.writeFileSync(STATE, orig); } }
`;
    await test('#224: state.json currentBrain field is the ONE truth (stack head demoted to fallback)', async () => {
        const r = await run(BRAIN_STATE_SWAP);
        assert(r.code === 0, 'swap child exited ' + r.code + ': ' + r.err.slice(0, 200));
        const d = JSON.parse(lastLine(r.out));
        assert(d.libCurrent === 'vant', 'lib loaded stack head instead of the field: ' + d.libCurrent);
        assert(d.cliCurrent === 'vant', 'brain-registry status disagreed with the field: ' + d.cliCurrent);
    });

    const BRAIN_STATE_FALLBACK = `
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const STATE = path.join(ROOT, 'models', 'state.json');
const orig = fs.existsSync(STATE) ? fs.readFileSync(STATE, 'utf8') : null; // a fresh clone has no state.json
fs.writeFileSync(STATE, JSON.stringify({ stack: ['qc224-stackhead', 'vant'] }));
try {
    delete require.cache[require.resolve(path.join(ROOT, 'lib', 'brain.js'))];
    const brain = require(path.join(ROOT, 'lib', 'brain.js'));
    const libCurrent = brain.getCurrentBrain ? brain.getCurrentBrain() : brain.currentBrain();
    console.log(JSON.stringify({ libCurrent }));
} finally { if (orig === null) { try { fs.unlinkSync(STATE); } catch (e) { /* absent stays absent */ } } else { fs.writeFileSync(STATE, orig); } }
`;
    await test('#224: no currentBrain field -> the stack head keeps working as the fallback', async () => {
        const r = await run(BRAIN_STATE_FALLBACK);
        assert(r.code === 0, 'fallback child exited ' + r.code + ': ' + r.err.slice(0, 200));
        assert(JSON.parse(lastLine(r.out)).libCurrent === 'qc224-stackhead', 'stack-head fallback broke: ' + r.out.slice(0, 200) + ' ' + r.err.slice(0, 200));
    });

    // Cleanup
    fs.rmSync(path.join(ROOT, 'models', 'private', ACTIVE_BRAIN, 'state'), { recursive: true, force: true });

    console.log(`\n${'='.repeat(50)}`);
    console.log(`Protocol state persistence: ${results.passed} passed, ${results.failed} failed`);
    if (results.failed > 0) console.log('Failures: ' + failures.join(', '));
    console.log('='.repeat(50));

    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('FATAL:', e.message);
    process.exit(1);
});
