#!/usr/bin/env node
/**
 * (vant#447, vant#769) A team-scoped payload must reach a ring member by default.
 *
 * The four-install dogfood found the gap: the host broadcast with
 * `scope:{owner:'team:<id>', visibility:'scope'}` and every member acked
 * `{received:true, handlers:1, dispatched:0}`. `scope.canAccess` resolves a
 * team ref through the LOCAL teams store, and a member install has neither the
 * org record nor the assignment — its only proof of membership is the JV it
 * was vetted into, in its own topology. Unscoped payloads crossed; scoped ones
 * were dropped at the receiver's gate.
 *
 * Design 1 widens `canAccess` ONLY on a local resolve MISS, ONLY for `team:`
 * owners matching the locally-acked `jv.team`, and ONLY for the node's own
 * principal. (vant#769) It is ON whenever the topology carries a vetted JV —
 * the artifact IS the proof — and `VANT_SCOPE_LOCAL_JV=0` is the kill switch.
 * This suite drives the real wire — two processes, real genesis ceremony, real
 * signed crew-bus envelopes — and pins all four properties:
 *
 *   M1  a team-scoped payload is DROPPED with the kill switch set (opt-out)
 *   M2  an unscoped payload still dispatches               (no regression)
 *   M3  the same team-scoped payload DISPATCHES by DEFAULT (no flag needed)
 *   M4  the widening is self-only: another agent in the same install refuses,
 *       and an owner the local model resolves is never overridden
 *
 * The children run against two SEPARATE brains, because that is the situation
 * being fixed: a member install does not share the host's org model.
 *
 * Run: node tests/mesh-team-scope.test.js
 */

'use strict';

// Explicit auto opt-in: this pin drives team-scoped mesh traffic over shared-HMAC envelopes.
process.env.VANT_CREW_SIGNATURES = 'auto';

const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const STAMP = Date.now().toString(36);
const HOST_BRAIN = 'mesh447-host-' + STAMP;
const JOIN_BRAIN = 'mesh447-join-' + STAMP;
for (const b of [HOST_BRAIN, JOIN_BRAIN]) {
    fs.mkdirSync(path.join(ROOT, 'models', 'private', b), { recursive: true });
}
function reap() {
    for (const b of [HOST_BRAIN, JOIN_BRAIN]) {
        try { fs.rmSync(path.join(ROOT, 'models', 'private', b), { recursive: true, force: true }); } catch (e) {}
        try { fs.rmSync(path.join(ROOT, 'models', 'public', b), { recursive: true, force: true }); } catch (e) {}
    }
}
process.on('exit', reap);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });
}

const results = { passed: 0, failed: 0 };
async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const CAPS = `require('./lib/sandbox.js').defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});`;

function hostScript(PH, PJ) {
    return `
${CAPS}
const genesis = require('./lib/genesis');
const bus = require('./lib/crew-bus');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
    const resolvers = {};
    const awaitType = (t) => new Promise((resolve) => {
        resolvers[t] = resolve;
        setTimeout(() => resolve('timeout'), 20000).unref();
    });
    bus.onDispatch('m447-ready', () => { if (resolvers['m447-ready']) resolvers['m447-ready']('ready'); });
    bus.onDispatch('m447-ready2', () => { if (resolvers['m447-ready2']) resolvers['m447-ready2']('ready'); });
    const ready1 = awaitType('m447-ready');
    const ready2 = awaitType('m447-ready2');

    const r = await genesis.create({
        name: 'm447-host', agentId: 'm447-host-agent', port: ${PH},
        joiner: { name: 'm447-join', agentId: 'm447-join-agent', port: ${PJ} },
        jv: { org: 'm447-org', dept: 'm447-dept', team: 'm447-team' }
    });
    if (!r.ok) { console.log('HOST_FAIL:create ' + JSON.stringify(r)); process.exit(1); }
    console.log('HOST_SECRET:' + r.secret);
    console.log('HOST_SCOPE:' + JSON.stringify(r.jv.scope));

    const map = (acks) => acks.map((a) => ({
        node: a.node, ok: a.ok, handlers: a.handlers,
        dispatched: a.ack && typeof a.ack.dispatched === 'number' ? a.ack.dispatched : null
    }));

    console.log('HOST_READY1:' + await ready1);
    const off = await bus.broadcast('m447-scoped-off', { scope: r.jv.scope, n: 1 });
    console.log('HOST_ACK_OFF:' + JSON.stringify(map(off)));

    const open = await bus.broadcast('m447-open', { n: 2 });
    console.log('HOST_ACK_OPEN:' + JSON.stringify(map(open)));

    console.log('HOST_READY2:' + await ready2);
    const on = await bus.broadcast('m447-scoped-on', { scope: r.jv.scope, n: 3 });
    console.log('HOST_ACK_ON:' + JSON.stringify(map(on)));

    await wait(200);
    process.exit(0);
})().catch((e) => { console.log('HOST_FAIL:' + e.message); process.exit(1); });
`;
}

function joinScript(secret, PH, PJ) {
    return `
${CAPS}
const genesis = require('./lib/genesis');
const bus = require('./lib/crew-bus');
const scope = require('./lib/scope');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// (vant#769) The widening is ON by default; the M1 window asks for the opt-out
// so the pre-fix shape (a scoped envelope dropped) stays pinned.
process.env.VANT_SCOPE_LOCAL_JV = '0';
(async () => {
    const r = await genesis.join({
        name: 'm447-join', agentId: 'm447-join-agent', port: ${PJ},
        host: 'm447-host', hostPort: ${PH}, hostAgent: 'm447-host-agent',
        secret: ${JSON.stringify(secret)}, timeoutMs: 15000
    });
    if (!r.ok) { console.log('JOIN_FAIL:' + JSON.stringify(r)); process.exit(1); }
    console.log('JOIN_OK:' + JSON.stringify({ team: r.jv && r.jv.team, scope: r.jv && r.jv.scope }));

    const seen = { off: 0, open: 0, on: 0 };
    const S = r.jv.scope;
    bus.onDispatch('m447-scoped-off', () => { seen.off++; });
    bus.onDispatch('m447-scoped-on', () => { seen.on++; });
    bus.onDispatch('m447-open', (env) => {
        seen.open++;
        if (!env.payload || env.payload.n !== 2) return;
        setTimeout(async () => {
            console.log('JOIN_BEFORE_FLAG:' + JSON.stringify(scope.canAccess({ scope: S }, 'm447-join-agent')));
            delete process.env.VANT_SCOPE_LOCAL_JV; // back to the DEFAULT: the JV alone admits
            console.log('JOIN_AFTER_FLAG:' + JSON.stringify(scope.canAccess({ scope: S }, 'm447-join-agent')));
            console.log('JOIN_FORCED_OFF:' + JSON.stringify((() => {
                process.env.VANT_SCOPE_LOCAL_JV = 'false';
                const v = scope.canAccess({ scope: S }, 'm447-join-agent');
                delete process.env.VANT_SCOPE_LOCAL_JV;
                return v;
            })()));
            console.log('JOIN_OUTSIDER:' + JSON.stringify(scope.canAccess({ scope: S }, 'm447-outsider')));
            console.log('JOIN_UNSCOPED:' + JSON.stringify(scope.canAccess({ scope: null }, 'm447-join-agent')));
            try { await bus.send('m447-host', 'm447-ready2', {}); } catch (e) { console.log('JOIN_FAIL:ready2 ' + e.message); }
        }, 100);
    });

    await bus.send('m447-host', 'm447-ready', {});
    await wait(7000);
    console.log('JOIN_SEEN:' + JSON.stringify(seen));
    process.exit(0);
})().catch((e) => { console.log('JOIN_FAIL:' + e.message); process.exit(1); });
`;
}

function run(script, brain, onLine) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], {
            cwd: ROOT,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1' }
        });
        let out = '';
        let errout = '';
        child.stdout.on('data', (d) => {
            out += d.toString();
            if (onLine) for (const line of d.toString().split('\n')) if (line.trim()) onLine(line.trim());
        });
        child.stderr.on('data', (d) => { errout += d.toString(); });
        // A child needs a deadline (tests/child-bounds.test.js).
        const killer = setTimeout(() => child.kill('SIGKILL'), 60000);
        child.on('close', (code) => { clearTimeout(killer); resolve({ code, out, errout }); });
        child.on('error', (e) => { clearTimeout(killer); reject(e); });
        child.stdin.end();
    });
}

function grab(out, prefix) {
    const line = out.split('\n').find((l) => l.startsWith(prefix));
    if (!line) return null;
    const payload = line.slice(prefix.length);
    try { return JSON.parse(payload); } catch (e) { return payload; }
}

(async () => {
    console.log('\n🔗 MESH TEAM SCOPE (#447) — team-scoped payloads across installs\n');

    const PH = await freePort();
    const PJ = await freePort();
    console.log('   host brain ' + HOST_BRAIN + ' :' + PH + ' | member brain ' + JOIN_BRAIN + ' :' + PJ + '\n');

    let host = null;
    let joiner = null;
    let joinerPromise = null;

    await test('M1-M3: team-scoped drops with the flag off, unscoped still lands, team-scoped dispatches with the flag on', async () => {
        const obs = { secret: null };
        const hostPromise = run(hostScript(PH, PJ), HOST_BRAIN, (line) => {
            if (line.startsWith('HOST_SECRET:') && !joinerPromise) {
                obs.secret = line.slice(12);
                joinerPromise = run(joinScript(obs.secret, PH, PJ), JOIN_BRAIN, () => {});
                joinerPromise.then((r) => { joiner = r; });
            }
        });
        await Promise.race([hostPromise, wait(45000)]);
        host = await hostPromise;
        if (joinerPromise) joiner = await Promise.race([joinerPromise, wait(20000)]);

        assert(!/HOST_FAIL/.test(host.out), 'host failed: ' + (grab(host.out, 'HOST_FAIL:') || host.errout.slice(-500)));
        assert(joiner && !/JOIN_FAIL/.test(joiner.out), 'joiner failed: ' + (joiner ? (grab(joiner.out, 'JOIN_FAIL:') || joiner.errout.slice(-500)) : 'no joiner output'));
        assert(obs.secret && obs.secret.length >= 32, 'pair secret was not generated');

        const joinOk = grab(joiner.out, 'JOIN_OK:');
        assert(joinOk && /^team_/.test(String(joinOk.team)), 'JV ack did not carry a resolved team id: ' + JSON.stringify(joinOk));

        const ackOff = grab(host.out, 'HOST_ACK_OFF:');
        assert(ackOff && ackOff[0], 'no ack for the flag-off scoped broadcast: ' + host.out.slice(-600));
        assert(ackOff[0].ok === true, 'member did not receive the scoped envelope (transport): ' + JSON.stringify(ackOff));
        assert(ackOff[0].handlers === 1, 'member did not register the handler: ' + JSON.stringify(ackOff));
        assert(ackOff[0].dispatched === 0,
            'M1: a team-scoped envelope DISPATCHED with the kill switch set — the opt-out did not hold: ' + JSON.stringify(ackOff));

        const ackOpen = grab(host.out, 'HOST_ACK_OPEN:');
        assert(ackOpen && ackOpen[0] && ackOpen[0].ok === true && ackOpen[0].dispatched === 1,
            'M2: an unscoped envelope must still dispatch everywhere: ' + JSON.stringify(ackOpen));

        const ackOn = grab(host.out, 'HOST_ACK_ON:');
        assert(ackOn && ackOn[0] && ackOn[0].ok === true, 'member did not receive the flag-on envelope: ' + JSON.stringify(ackOn));
        assert(ackOn[0].dispatched === 1,
            'M3: a team-scoped envelope was received but NOT dispatched by DEFAULT — the member still cannot see its own JV: ' + JSON.stringify(ackOn));

        const seen = grab(joiner.out, 'JOIN_SEEN:');
        assert(seen && seen.off === 0 && seen.open === 1 && seen.on === 1,
            'member dispatch counters wrong (off/open/on): ' + JSON.stringify(seen));
    });

    await test('M4: the widening is self-only — kill switch, default, another agent, no unscoped regression', async () => {
        assert(joiner, 'no joiner output to grade');
        assert(grab(joiner.out, 'JOIN_BEFORE_FLAG:') === false,
            'canAccess admitted the member with the kill switch set: ' + JSON.stringify(grab(joiner.out, 'JOIN_BEFORE_FLAG:')));
        assert(grab(joiner.out, 'JOIN_AFTER_FLAG:') === true,
            'canAccess did not admit the member by DEFAULT (a vetted JV is the proof): ' + JSON.stringify(grab(joiner.out, 'JOIN_AFTER_FLAG:')));
        assert(grab(joiner.out, 'JOIN_FORCED_OFF:') === false,
            'VANT_SCOPE_LOCAL_JV=false did not disable the widening: ' + JSON.stringify(grab(joiner.out, 'JOIN_FORCED_OFF:')));
        assert(grab(joiner.out, 'JOIN_OUTSIDER:') === false,
            'the local-JV widening admitted an agent that is NOT this node: ' + JSON.stringify(grab(joiner.out, 'JOIN_OUTSIDER:')));
        assert(grab(joiner.out, 'JOIN_UNSCOPED:') === true, 'an unscoped entity stopped being visible (regression)');
    });

    reap();
    console.log(`\n=== mesh team scope (#447): ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => { console.error('Test harness error:', e); reap(); process.exit(1); });
