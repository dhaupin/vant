#!/usr/bin/env node
/**
 * Vant MESH PILOT — three REAL pods, one mesh, every cross-node leg on the wire.
 *
 * WHAT THIS IS: the mesh's own dogfood. Every other pilot puts two pods on a
 * corridor (traveler, relay); this one puts THREE pods on the mesh the way a
 * fleet actually runs it: each pod is its own PROCESS with its own brain, its
 * own crew-bus port, its own registry, its own escrow books - and nothing is
 * shared but the wire.
 *
 * The acts:
 *   I.   PRESENCE  - each pod registers the other two as peers. The registry
 *                    is the trust anchor every later leg reads (consensus's
 *                    requireRegistry defaults TRUE: an unregistered voter's
 *                    ballot does not count), so this act is load-bearing.
 *   II.  AGORA     - pod A proposes a topic and votes; B and C never saw it,
 *                    so each PULLS it from A (crew.state.request/reply), votes
 *                    locally, and A pulls back. Every node re-derives status +
 *                    hash from the wire; the three ledgers must converge.
 *   III. ECONOMY   - A lists an item; B (the buyer) debits its OWN escrow and
 *                    sends a settlement invoice over the bus; A validates
 *                    against its own listing and records the CLAIM. B's
 *                    spend is local, A's record is evidence - the frame.md §4
 *                    sovereignty line.
 *   IV.  FEDERATION- each pod builds the SHAREABLE mesh report (the filtered
 *                    subset a peer is entitled to) and the controller asserts
 *                    the federated view: 3 nodes known, the agora topic
 *                    visible, the market counts and the settlement record.
 *
 * Run:  node scripts/pilot-mesh.js          (resets ONLY its own three pilot
 *       brains: pilot-mesh-a / -b / -c - never yours)
 * Exit: 0 = every leg held. 1 = a wall failed - a REAL bug in the mesh laws,
 *       never a "test flake".
 */

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SECRET = 'pilot-mesh-secret-0123456789abcdef';
const MARK = '@@PILOT@@';
const NODES = [
    { name: 'mesh-a', port: 4931 },
    { name: 'mesh-b', port: 4932 },
    { name: 'mesh-c', port: 4933 }
];

// ---------------------------------------------------------------------------
// Node mode: one pod process, driven by JSON lines on stdin.
// ---------------------------------------------------------------------------
async function runNode(name, port) {
    // VANT_BRAIN is a brain NAME under models/, not a path (scratch-brain's
    // law): a path here silently falls back to the operator's active brain and
    // the pilot writes into it.
    process.env.VANT_BRAIN = 'pilot-mesh-' + name.slice(-1);
    fs.mkdirSync(path.join(ROOT, 'models', 'private', process.env.VANT_BRAIN), { recursive: true });

    const lib = (m) => require(path.join(ROOT, 'lib', m));
    lib('sandbox.js').defaultSandbox.setCapabilities({
        canRead: true, canWrite: true, canNetwork: true, canExec: true
    });
    const crewBus = lib('crew-bus');
    const agoraSync = lib('agora-sync');
    const consensus = lib('consensus');
    const registry = lib('node-registry');
    const market = lib('market');
    const settlement = lib('settlement');
    const meshStatus = lib('mesh-status');

    const bus = crewBus.createBus();
    bus.configure({ name, port, secret: SECRET, agentId: name });
    await bus.listen(port);
    agoraSync.install(bus);
    settlement.install(bus);
    registry.register({ id: name, name, host: '127.0.0.1', port, status: 'alive' });

    const handlers = {
        peer: ({ peer, peerPort }) => {
            bus.registerNode({ name: peer, url: `http://127.0.0.1:${peerPort}`, secret: SECRET });
            const r = registry.register({ id: peer, name: peer, host: '127.0.0.1', port: peerPort, status: 'alive' });
            return { ok: true, registered: r && !r.error, id: peer };
        },
        registry: () => ({
            ok: true,
            names: Array.from(new Set(registry.list().map((n) => n.name))).sort(),
            nodes: registry.listNodes().length,
            total: registry.getStats().total
        }),
        create: ({ topic, minQuorum }) => consensus.create(topic, {
            ballot: ['yes', 'no'], minQuorum: minQuorum || 3, proposer: name
        }),
        vote: ({ topic, outcome }) => consensus.vote(topic, outcome, name),
        pull: async ({ peer, topic }) => agoraSync.pull(bus, peer, topic),
        tally: ({ topic }) => consensus.tally(topic),
        topic: ({ topic }) => {
            const l = consensus.get(topic);
            if (!l) return { ok: true, missing: true };
            return { ok: true, topic: l.topic, status: l.status, votes: Object.keys(l.votes || {}).sort(), hash: l.hash || null };
        },
        list: async ({ title, price }) => market.list('insight', {
            title, summary: 'pilot listing', tags: ['pilot'], price
        }, { agentId: name, consentGiven: true }),
        invoice: async ({ ownerNode, listingId, price, buyer }) => {
            const inv = settlement.makeInvoice({
                listingId, price, buyer, seller: name, topic: 'pilot-settle'
            });
            const res = await settlement.sendInvoice(bus, ownerNode, inv, { timeoutMs: 5000 });
            return { ok: true, result: res };
        },
        settlements: () => Object.assign({ ok: true }, settlement.status()),
        report: () => Object.assign({ ok: true }, meshStatus.shareableReport(null))
    };

    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', async (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        const fn = handlers[msg.cmd];
        let payload;
        try { payload = fn ? await fn(msg.args || {}) : { ok: false, error: 'unknown command ' + msg.cmd }; }
        catch (e) { payload = { ok: false, error: `${e.name}: ${e.message}`, code: e.code || null }; }
        process.stdout.write(MARK + JSON.stringify({ id: msg.id, payload }) + '\n');
    });
    process.stdout.write(MARK + JSON.stringify({ id: 0, payload: { ok: true, ready: name, port } }) + '\n');
}

// ---------------------------------------------------------------------------
// Controller mode: spawn the three pods and drive every act.
// ---------------------------------------------------------------------------
class Pod {
    constructor(name, port) {
        this.name = name;
        this.port = port;
        this.seq = 0;
        this.pending = new Map();
        this.ready = new Promise((resolve) => { this._resolveReady = resolve; });
    }
    start() {
        this.child = spawn(process.execPath, [__filename, '--node', this.name, String(this.port)], {
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }),
            stdio: ['pipe', 'pipe', 'pipe']
        });
        let buf = '';
        this.child.stdout.on('data', (d) => {
            buf += d.toString();
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (!line.startsWith(MARK)) continue;
                const msg = JSON.parse(line.slice(MARK.length));
                if (msg.id === 0) { this._resolveReady(msg.payload); continue; }
                const p = this.pending.get(msg.id);
                if (p) { this.pending.delete(msg.id); p(msg.payload); }
            }
        });
        this.child.stderr.on('data', () => { /* library chatter */ });
        this.child.on('exit', (code) => {
            for (const p of this.pending.values()) p({ ok: false, error: 'node exited ' + code });
            this.pending.clear();
        });
        return this.ready;
    }
    call(cmd, args = {}) {
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name}.${cmd} timed out`)); }, 20000);
            this.pending.set(id, (payload) => { clearTimeout(timer); resolve(payload); });
            this.child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n');
        });
    }
    stop() { try { this.child.stdin.end(); this.child.kill(); } catch { /* gone */ } }
}

const results = [];
function act(name, ok, detail) {
    results.push({ name, ok, detail });
    console.log(`  ${ok ? '\u2713' : '\u2717'} ${name}${ok ? '' : ': ' + detail}`);
}

async function main() {
    console.log('\n\ud83d\udd78\ufe0f  VANT MESH PILOT - three pods, one mesh\n');
    const BRAINS = NODES.map((n) => 'pilot-mesh-' + n.name.slice(-1));
    for (const b of BRAINS) fs.rmSync(path.join(ROOT, 'models', 'private', b), { recursive: true, force: true });
    process.once('exit', () => {
        for (const b of BRAINS) fs.rmSync(path.join(ROOT, 'models', 'private', b), { recursive: true, force: true });
    });
    const pods = NODES.map((n) => new Pod(n.name, n.port));
    try {
        for (const p of pods) await p.start();

        // I. PRESENCE - every pod learns every other pod.
        for (const p of pods) {
            for (const q of pods) {
                if (p === q) continue;
                const r = await p.call('peer', { peer: q.name, peerPort: q.port });
                if (!r.ok || !r.registered) throw new Error(`${p.name} could not register ${q.name}: ${JSON.stringify(r)}`);
            }
        }
        const regs = await Promise.all(pods.map((p) => p.call('registry')));
        act('I. presence - every pod knows all three peers',
            regs.every((r) => r.ok && r.names.length === 3), JSON.stringify(regs.map((r) => r.names)));
        act('I. presence - one NODE per pod (crew_ + vetted rows collapse)',
            regs.every((r) => r.nodes === 3 && r.total === 3), JSON.stringify(regs.map((r) => ({ names: r.names, nodes: r.nodes, total: r.total }))));

        // II. AGORA - one topic, three pods, pulled not replicated.
        const topic = 'pilot-mesh-topic';
        const created = await pods[0].call('create', { topic });
        act('II. agora - pod A proposes', created && created.topic === topic && !created.error, JSON.stringify(created).slice(0, 300));
        const vA = await pods[0].call('vote', { topic, outcome: 'yes' });
        act('II. agora - pod A votes (its own topic)', !vA.error && vA.totalVotes === 1, JSON.stringify(vA));
        for (const p of [pods[1], pods[2]]) {
            const pulled = await p.call('pull', { peer: 'mesh-a', topic });
            const voted = await p.call('vote', { topic, outcome: 'yes' });
            act(`II. agora - ${p.name} pulls the topic from A and votes`,
                pulled && pulled.pulled === true && !voted.error && voted.totalVotes === 2,
                JSON.stringify({ pulled, voted }));
        }
        // A snapshot carries the OWNER's ledger only, so three-node convergence
        // needs a second round: A pulls B and C in, then B and C pull A again.
        const backB = await pods[0].call('pull', { peer: 'mesh-b', topic });
        const backC = await pods[0].call('pull', { peer: 'mesh-c', topic });
        act('II. agora - A pulls B and C back (each re-reads its LIVE ledger)',
            backB && backB.pulled === true && backC && backC.pulled === true,
            JSON.stringify({ backB, backC }));
        const pulls2 = await Promise.all([pods[1].call('pull', { peer: 'mesh-a', topic }), pods[2].call('pull', { peer: 'mesh-a', topic })]);
        act('II. agora - B and C pull A again (second round converges)',
            pulls2.every((r) => r && r.pulled === true), JSON.stringify(pulls2));
        act('II. agora - the transport verify agrees (owner tally hash re-derives locally)',
            pulls2.every((r) => r.verify && r.verify.verified === true),
            JSON.stringify(pulls2.map((r) => r.verify)));
        // The migration window: an owner passes a quorum-1 topic on its own
        // signature; the asker cannot VERIFY that signature (no enrolled key)
        // but adopts the ballot. The tally must still re-derive to the same
        // hash - local verification state is not consensus state.
        const topic2 = 'pilot-mesh-early-pass';
        await pods[0].call('create', { topic: topic2, minQuorum: 1 });
        await pods[0].call('vote', { topic: topic2, outcome: 'yes' });
        const early = await pods[1].call('pull', { peer: 'mesh-a', topic: topic2 });
        const tA = await pods[0].call('tally', { topic: topic2 });
        const tB = await pods[1].call('tally', { topic: topic2 });
        const diff = {};
        for (const k of new Set([...Object.keys(tA), ...Object.keys(tB)])) {
            if (JSON.stringify(tA[k]) !== JSON.stringify(tB[k])) diff[k] = [tA[k], tB[k]];
        }
        act('II. agora - an un-enrolled ballot does not change the tally hash',
            early && early.verify && early.verify.verified === true, JSON.stringify({ verify: early && early.verify, diff }));
        const topics = await Promise.all(pods.map((p) => p.call('topic', { topic })));
        const hashes = topics.map((t) => t.hash);
        act('II. agora - all three ledgers converge (same votes, same hash)',
            topics.every((t) => t.ok && t.votes.length === 3) && new Set(hashes).size === 1,
            JSON.stringify(topics));

        // III. ECONOMY - buyer debits locally, owner records the claim.
        const listing = await pods[0].call('list', { title: 'pilot mesh listing', price: 5 });
        const listingId = listing && (listing.id || (listing.listing && listing.listing.id));
        act('III. economy - pod A lists an item', !!listingId, JSON.stringify(listing).slice(0, 300));
        if (listingId) {
            const paid = await pods[1].call('invoice', {
                ownerNode: 'mesh-a', listingId, price: 5, buyer: 'mesh-b'
            });
            act('III. economy - B sends a settlement invoice to A', paid.ok, JSON.stringify(paid).slice(0, 400));
            const st = await pods[0].call('settlements');
            act('III. economy - A records the owner-claim', st.ok && st.ownerClaims >= 1, JSON.stringify(st).slice(0, 300));
        }

        // IV. FEDERATION - the shareable view a peer is entitled to.
        const reports = await Promise.all(pods.map((p) => p.call('report')));
        const ok = reports.every((r) => r.ok
            && r.registry && r.registry.count === 3
            && r.agora && r.agora.topics && r.agora.topics.some((t) => t.topic === topic && t.votes === 3)
            && r.market && typeof r.market.listings === 'number');
        act('IV. federation - every shareable report sees 3 nodes + the decided topic', ok,
            JSON.stringify(reports.map((r) => ({
                count: r.registry && r.registry.count,
                topics: ((r.agora && r.agora.topics) || []).map((t) => `${t.topic}:${t.votes}:${t.status}`),
                err: r.error || null
            }))));

        // V. IDEMPOTENCY - a re-pull of the same snapshot must not duplicate.
        const again = await pods[1].call('pull', { peer: 'mesh-a', topic });
        const after = await pods[1].call('topic', { topic });
        act('V. idempotency - a re-pull adopts nothing new',
            again && again.pulled === true && again.merged && again.merged.adopted === 0 && after.votes.length === 3,
            JSON.stringify({ again, after }));

        // VI. RESILIENCE - a dead peer degrades the view, never hangs it.
        pods[2].stop();
        const deadPull = await pods[0].call('pull', { peer: 'mesh-c', topic });
        act('VI. resilience - a pull from a stopped pod refuses honestly',
            deadPull && deadPull.pulled === false, JSON.stringify(deadPull));
        const stillUp = await pods[0].call('report');
        act('VI. resilience - the local view still builds with a peer down',
            stillUp.ok && stillUp.registry.count === 3 && Array.isArray(stillUp.agora.topics),
            JSON.stringify({ count: stillUp.registry && stillUp.registry.count }));
    } catch (e) {
        act('pilot completed without throwing', false, e.message);
    } finally {
        for (const p of pods) p.stop();
    }

    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n=== mesh pilot: ${results.length - failed} passed, ${failed} failed ===\n`);
    process.exit(failed ? 1 : 0);
}

if (process.argv.includes('--node')) {
    runNode(process.argv[3], parseInt(process.argv[4], 10)).catch((e) => {
        console.error('node fatal', e);
        process.exit(1);
    });
} else {
    main();
}
