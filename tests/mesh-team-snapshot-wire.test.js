#!/usr/bin/env node
/**
 * Signed team-membership snapshots across a REAL install (vant#535).
 *
 * `tests/mesh-team-snapshot.test.js` pins the module and the resolver in one
 * process. This suite drives the actual failure the four-node dogfood found:
 * two SEPARATE brains, a real genesis pair, a real signed crew-bus envelope.
 * The member install has no org record and no assignment — before this change
 * a team-scoped payload was received and dispatched to nobody
 * (`received:true, handlers:1, dispatched:0`).
 *
 * GRADED
 *   W1  the host publishes a signed roster; the member ADOPTS it (status shows
 *       the team, the generation, the host signer)
 *   W2  the same team-scoped broadcast now DISPATCHES on the member with NO
 *       env flag (the vant#447 widening stays available but is not needed)
 *   W3  the member's scope verdicts come from the snapshot: its own principal
 *       is `member` (source `snapshot`), an outsider is `not-a-member`
 *   W4  the roster holds exactly the members the host assigned (host +
 *       member), and the one member NODE dispatches once for its own
 *       principal — delivery is per node, so "dispatched == member count"
 *       only holds when the member count is the number of member installs
 *
 * NOT GRADED: a multi-member ring (one genesis pair is the shipped rite here),
 * and a revoked member (that is the org-sync generation path, not this one).
 *
 * Run: node tests/mesh-team-snapshot-wire.test.js
 */

'use strict';

// Explicit auto opt-in: this pin drives the roster wire over shared-HMAC envelopes.
process.env.VANT_CREW_SIGNATURES = 'auto';

const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const STAMP = Date.now().toString(36);
const HOST_BRAIN = 'snap535w-host-' + STAMP;
const JOIN_BRAIN = 'snap535w-join-' + STAMP;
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
function eq(a, b, msg) {
    const x = JSON.stringify(a);
    const y = JSON.stringify(b);
    if (x !== y) throw new Error((msg || 'not equal') + ': ' + x + ' !== ' + y);
}

const CAPS = `require('./lib/sandbox.js').defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});`;

function hostScript(PH, PJ) {
    return `
${CAPS}
const genesis = require('./lib/genesis');
const bus = require('./lib/crew-bus');
const teamSnapshot = require('./lib/team-snapshot');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
    let readyResolve = null;
    const ready = new Promise((r) => { readyResolve = r; setTimeout(() => r('timeout'), 25000).unref(); });
    bus.onDispatch('snap535-ready', () => { if (readyResolve) readyResolve('ready'); });

    const r = await genesis.create({
        name: 'snap535-host', agentId: 'snap535-host-agent', port: ${PH},
        joiner: { name: 'snap535-member', agentId: 'snap535-member-agent', port: ${PJ} },
        jv: { org: 'snap535-org', dept: 'snap535-dept', team: 'snap535-team' }
    });
    if (!r.ok) { console.log('HOST_FAIL:create ' + JSON.stringify(r)); process.exit(1); }
    console.log('HOST_SECRET:' + r.secret);
    console.log('HOST_SCOPE:' + JSON.stringify(r.jv.scope));

    const readyOut = await ready;
    console.log('HOST_READY:' + readyOut);

    const pub = await teamSnapshot.publish(bus.default);
    console.log('HOST_PUB:' + JSON.stringify({
        ok: pub.ok, reason: pub.reason || null,
        team: pub.snapshot ? pub.snapshot.team : null,
        members: pub.snapshot ? pub.snapshot.members : null,
        acks: (pub.acks || []).map((a) => ({ node: a.node, ok: a.ok, dispatched: a.ack && a.ack.dispatched }))
    }));

    await wait(600);
    const scoped = await bus.broadcast('snap535-scoped', { scope: r.jv.scope, n: 7 });
    console.log('HOST_ACK:' + JSON.stringify(scoped.map((a) => ({
        node: a.node, ok: a.ok, handlers: a.handlers,
        dispatched: a.ack && typeof a.ack.dispatched === 'number' ? a.ack.dispatched : null
    }))));

    await wait(400);
    process.exit(0);
})().catch((e) => { console.log('HOST_FAIL:' + e.message); process.exit(1); });
`;
}

function joinScript(secret, PH, PJ) {
    return `
${CAPS}
const genesis = require('./lib/genesis');
const bus = require('./lib/crew-bus');
const teamSnapshot = require('./lib/team-snapshot');
const scope = require('./lib/scope');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
    const r = await genesis.join({
        name: 'snap535-member', agentId: 'snap535-member-agent', port: ${PJ},
        host: 'snap535-host', hostPort: ${PH}, hostAgent: 'snap535-host-agent',
        secret: ${JSON.stringify(secret)}, timeoutMs: 15000
    });
    if (!r.ok) { console.log('JOIN_FAIL:' + JSON.stringify(r)); process.exit(1); }
    console.log('JOIN_OK:' + JSON.stringify({ team: r.jv && r.jv.team }));

    let seen = 0;
    bus.onDispatch('snap535-scoped', () => { seen++; });
    teamSnapshot.install(bus.default);
    await bus.send('snap535-host', 'snap535-ready', {});

    await wait(5000);
    const targeted = { scope: r.jv.scope };
    console.log('JOIN_STATUS:' + JSON.stringify(teamSnapshot.status()));
    console.log('JOIN_SELF:' + JSON.stringify(scope.explain(targeted, 'snap535-member-agent')));
    console.log('JOIN_OUTSIDER:' + JSON.stringify(scope.explain(targeted, 'snap535-outsider')));
    console.log('JOIN_CAN:' + JSON.stringify(scope.canAccess(targeted, 'snap535-member-agent')));
    console.log('JOIN_SEEN:' + JSON.stringify({ scoped: seen }));
    process.exit(0);
})().catch((e) => { console.log('JOIN_FAIL:' + e.message); process.exit(1); });
`;
}

function run(script, brain, onLine) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], {
            cwd: ROOT,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' }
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
    console.log('\n🔗 MESH TEAM SNAPSHOT (#535) — a signed roster crosses the install\n');

    const PH = await freePort();
    const PJ = await freePort();
    console.log('   host brain ' + HOST_BRAIN + ' :' + PH + ' | member brain ' + JOIN_BRAIN + ' :' + PJ + '\n');

    let host = null;
    let joiner = null;

    await test('W1-W4: the signed roster is adopted and the scoped payload dispatches with no flag', async () => {
        let joinerPromise = null;
        const hostPromise = run(hostScript(PH, PJ), HOST_BRAIN, (line) => {
            if (line.startsWith('HOST_SECRET:') && !joinerPromise) {
                joinerPromise = run(joinScript(line.slice(12), PH, PJ), JOIN_BRAIN, () => {});
            }
        });
        host = await Promise.race([hostPromise, wait(50000)]);
        assert(host && !/HOST_FAIL/.test(host.out),
            'host failed: ' + (host ? (grab(host.out, 'HOST_FAIL:') || host.errout.slice(-600)) : 'no host output'));
        joiner = await Promise.race([joinerPromise, wait(30000)]);
        assert(joiner && !/JOIN_FAIL/.test(joiner.out),
            'member failed: ' + (joiner ? (grab(joiner.out, 'JOIN_FAIL:') || joiner.errout.slice(-600)) : 'no member output'));

        const joinOk = grab(joiner.out, 'JOIN_OK:');
        assert(joinOk && /^team_/.test(String(joinOk.team)), 'JV ack did not carry a resolved team id: ' + JSON.stringify(joinOk));

        const pub = grab(host.out, 'HOST_PUB:');
        assert(pub && pub.ok === true, 'the host did not publish a roster: ' + JSON.stringify(pub || host.out.slice(-600)));
        // The host vets ITS OWN principal into the JV too, so the roster holds
        // both: the roster is the team, not "everyone but me".
        assert(pub.members && pub.members.length === 2
            && pub.members.includes('snap535-host-agent') && pub.members.includes('snap535-member-agent'),
            'the published roster does not hold exactly the vetted team: ' + JSON.stringify(pub.members));
        assert(pub.acks && pub.acks[0] && pub.acks[0].ok === true,
            'the roster did not reach the member: ' + JSON.stringify(pub.acks));

        // W1: the member adopted it
        const status = grab(joiner.out, 'JOIN_STATUS:');
        assert(status && Array.isArray(status.teams), 'no member-side snapshot status: ' + joiner.out.slice(-600));
        assert(status.teams.length === 1 && status.teams[0].team === joinOk.team,
            'the member adopted no roster for its acked team: ' + JSON.stringify(status.teams));
        assert(status.teams[0].members === 2, 'the adopted roster size is wrong: ' + JSON.stringify(status.teams[0]));
        assert(status.teams[0].signer === 'snap535-host-agent',
            'the roster was not attributed to the host principal: ' + JSON.stringify(status.teams[0]));

        // W3: the verdicts come from the snapshot
        const self = grab(joiner.out, 'JOIN_SELF:');
        assert(self && self.allowed === true, 'the member was denied after adopting the roster: ' + JSON.stringify(self));
        eq(self.reason, 'member', 'the allow reason is not member');
        eq(self.source, 'snapshot', 'the member resolved from something other than the snapshot (local model shadow?)');
        assert(grab(joiner.out, 'JOIN_CAN:') === true, 'canAccess is not the boolean projection of explain');
        const outsider = grab(joiner.out, 'JOIN_OUTSIDER:');
        assert(outsider && outsider.allowed === false, 'an outsider was admitted: ' + JSON.stringify(outsider));
        eq(outsider.reason, 'not-a-member', 'a resolved roster must name not-a-member');

        // W2: the real wire dispatched the team-scoped payload with NO flag
        const ack = grab(host.out, 'HOST_ACK:');
        assert(ack && ack[0], 'no ack for the team-scoped broadcast: ' + host.out.slice(-600));
        assert(ack[0].ok === true && ack[0].handlers === 1, 'the member did not receive the scoped envelope: ' + JSON.stringify(ack));
        assert(ack[0].dispatched === 1,
            'the team-scoped envelope was received but NOT dispatched (the #535 shape): ' + JSON.stringify(ack));
        eq(grab(joiner.out, 'JOIN_SEEN:'), { scoped: 1 }, 'the member handler fired a wrong number of times');
    });

    reap();
    console.log(`\n=== mesh team snapshot wire (#535): ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => { console.error('Test harness error:', e); reap(); process.exit(1); });
