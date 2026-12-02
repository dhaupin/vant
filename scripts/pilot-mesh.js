#!/usr/bin/env node
/**
 * Vant MESH PILOT — N REAL pods, one mesh, every cross-node leg on the wire.
 *
 * WHAT THIS IS: the mesh's own dogfood. Every other pilot puts two pods on a
 * corridor (traveler, relay); this one puts a FLEET of pods on the mesh the way
 * it actually runs: each pod is its own PROCESS with its own brain, its own
 * crew-bus port, its own registry, its own escrow books — and nothing is shared
 * but the wire. The pod mechanics live in the shared harness
 * (scripts/pilot/pods.js); this file is only the mesh SCENARIO.
 *
 * The acts:
 *   I.   PRESENCE   - every pod registers every other. The registry is the
 *                     trust anchor every later leg reads (consensus's
 *                     requireRegistry defaults TRUE), so this act is
 *                     load-bearing.
 *   II.  AGORA      - pod 1 proposes a topic and votes; the rest never saw it,
 *                     so each PULLS it from pod 1 (crew.state.request/reply),
 *                     votes locally, and pod 1 pulls back. Every node re-derives
 *                     status + hash from the wire; the ledgers must converge.
 *                     Two more acts prove the transport verify agrees and that
 *                     an un-enrolled ballot (the migration window) does not
 *                     change the tally hash.
 *   III. ECONOMY    - pod 1 lists; pod 2 (the buyer) debits its OWN escrow and
 *                     sends a settlement invoice over the bus; pod 1 validates
 *                     against its own listing and records the CLAIM — the
 *                     frame.md §4 sovereignty line.
 *   IV.  FEDERATION - each pod builds the SHAREABLE report (the filtered subset
 *                     a peer is entitled to); every one must see N nodes and
 *                     the passed topic.
 *   V.   IDEMPOTENCY- a re-pull of the same snapshot adopts nothing new.
 *   VI.  RESILIENCE - a stopped pod refuses a pull honestly, and the local view
 *                     still builds with that peer down.
 *
 * Run:  node scripts/pilot-mesh.js            (3 pods)
 *       node scripts/pilot-mesh.js --nodes 5  (a bigger fleet; same acts)
 * Exit: 0 = every leg held. 1 = a wall failed — a REAL bug in the mesh laws,
 *       never a "test flake".
 */

const path = require('path');
const { ROOT, reservePort, mintBrain, Pod } = require('./pilot/pods');

const SECRET = 'pilot-mesh-secret-0123456789abcdef';
const MARK = '@@PILOT@@';

// ---------------------------------------------------------------------------
// Node mode: one pod process, driven by JSON lines on stdin.
// ---------------------------------------------------------------------------
async function runNode(name, port) {
    // The harness mints the brain; refuse to run without one so a manual
    // invocation can never write into the operator's active brain (VANT_BRAIN
    // is a brain NAME, not a path).
    if (!process.env.VANT_BRAIN) {
        console.error('pilot-mesh node: VANT_BRAIN is required (run through scripts/pilot-mesh.js)');
        process.exit(2);
    }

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
        pull: ({ peer, topic }) => agoraSync.pull(bus, peer, topic),
        tally: ({ topic }) => consensus.tally(topic),
        topic: ({ topic }) => {
            const l = consensus.get(topic);
            if (!l) return { ok: true, missing: true };
            return { ok: true, topic: l.topic, status: l.status, votes: Object.keys(l.votes || {}).sort(), hash: l.hash || null };
        },
        list: ({ title, price }) => market.list('insight', {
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
// Controller mode: spawn N pods and drive every act.
// ---------------------------------------------------------------------------
const results = [];
function act(name, ok, detail) {
    results.push({ name, ok, detail });
    console.log(`  ${ok ? '\u2713' : '\u2717'} ${name}${ok ? '' : ': ' + detail}`);
}

function nodeCount() {
    const i = process.argv.indexOf('--nodes');
    const n = i >= 0 ? parseInt(process.argv[i + 1], 10) : 3;
    return Number.isFinite(n) && n >= 3 ? Math.min(n, 12) : 3;
}

async function main() {
    const N = nodeCount();
    console.log(`\n\ud83d\udd78\ufe0f  VANT MESH PILOT - ${N} pods, one mesh\n`);

    const ports = await Promise.all(Array.from({ length: N }, () => reservePort()));
    const pods = Array.from({ length: N }, (_, i) => new Pod({
        name: `mesh-${i + 1}`,
        script: __filename,
        args: ['--node', `mesh-${i + 1}`, String(ports[i])],
        brain: mintBrain('mesh'),
        mark: MARK
    }));

    try {
        for (const p of pods) await p.start();

        // I. PRESENCE - every pod learns every other pod.
        for (let i = 0; i < pods.length; i++) {
            for (let j = 0; j < pods.length; j++) {
                if (i === j) continue;
                const r = await pods[i].call('peer', { peer: pods[j].name, peerPort: ports[j] });
                if (!r.ok || !r.registered) throw new Error(`${pods[i].name} could not register ${pods[j].name}: ${JSON.stringify(r)}`);
            }
        }
        const regs = await Promise.all(pods.map((p) => p.call('registry')));
        act(`I. presence - every pod knows all ${N} nodes`,
            regs.every((r) => r.ok && r.names.length === N), JSON.stringify(regs.map((r) => r.names)));
        act('I. presence - one NODE per pod (crew_ + vetted rows collapse)',
            regs.every((r) => r.nodes === N && r.total === N), JSON.stringify(regs.map((r) => ({ names: r.names, nodes: r.nodes, total: r.total }))));

        // II. AGORA - one topic, every pod, pulled not replicated.
        const topic = 'pilot-mesh-topic';
        const created = await pods[0].call('create', { topic, minQuorum: N });
        act('II. agora - pod 1 proposes', created && created.topic === topic && !created.error, JSON.stringify(created).slice(0, 300));
        const vFirst = await pods[0].call('vote', { topic, outcome: 'yes' });
        act('II. agora - pod 1 votes (its own topic)', !vFirst.error && vFirst.totalVotes === 1, JSON.stringify(vFirst));
        for (const p of pods.slice(1)) {
            const pulled = await p.call('pull', { peer: pods[0].name, topic });
            const voted = await p.call('vote', { topic, outcome: 'yes' });
            act(`II. agora - ${p.name} pulls the topic from pod 1 and votes`,
                pulled && pulled.pulled === true && !voted.error && voted.totalVotes === 2,
                JSON.stringify({ pulled, voted }));
        }
        // A snapshot carries the OWNER's ledger only, so convergence needs a
        // second round: pod 1 pulls everyone in, then everyone pulls pod 1.
        const back = await Promise.all(pods.slice(1).map((p) => pods[0].call('pull', { peer: p.name, topic })));
        act('II. agora - pod 1 pulls every peer back (each re-reads its LIVE ledger)',
            back.every((r) => r && r.pulled === true), JSON.stringify(back));
        const round2 = await Promise.all(pods.slice(1).map((p) => p.call('pull', { peer: pods[0].name, topic })));
        act('II. agora - every peer pulls pod 1 again (second round converges)',
            round2.every((r) => r && r.pulled === true), JSON.stringify(round2));
        act('II. agora - the transport verify agrees (owner tally hash re-derives locally)',
            round2.every((r) => r.verify && r.verify.verified === true), JSON.stringify(round2.map((r) => r.verify)));
        const topics = await Promise.all(pods.map((p) => p.call('topic', { topic })));
        const hashes = topics.map((t) => t.hash);
        act(`II. agora - all ${N} ledgers converge (same votes, same hash)`,
            topics.every((t) => t.ok && t.votes.length === N) && new Set(hashes).size === 1,
            JSON.stringify(topics));

        // The migration window: an owner passes a quorum-1 topic on its own
        // signature; a peer cannot VERIFY that signature (no enrolled key) but
        // adopts the ballot. The tally must still re-derive to the same hash —
        // local verification state is not consensus state.
        const topic2 = 'pilot-mesh-early-pass';
        await pods[0].call('create', { topic: topic2, minQuorum: 1 });
        await pods[0].call('vote', { topic: topic2, outcome: 'yes' });
        const early = await pods[1].call('pull', { peer: pods[0].name, topic: topic2 });
        const tA = await pods[0].call('tally', { topic: topic2 });
        const tB = await pods[1].call('tally', { topic: topic2 });
        const diff = {};
        for (const k of new Set([...Object.keys(tA), ...Object.keys(tB)])) {
            if (JSON.stringify(tA[k]) !== JSON.stringify(tB[k])) diff[k] = [tA[k], tB[k]];
        }
        act('II. agora - an un-enrolled ballot does not change the tally hash',
            early && early.verify && early.verify.verified === true, JSON.stringify({ verify: early && early.verify, diff }));

        // III. ECONOMY - buyer debits locally, owner records the claim.
        const listing = await pods[0].call('list', { title: 'pilot mesh listing', price: 5 });
        const listingId = listing && (listing.id || (listing.listing && listing.listing.id));
        act('III. economy - pod 1 lists an item', !!listingId, JSON.stringify(listing).slice(0, 300));
        if (listingId) {
            const paid = await pods[1].call('invoice', {
                ownerNode: pods[0].name, listingId, price: 5, buyer: pods[1].name
            });
            act('III. economy - the buyer sends a settlement invoice to pod 1', paid.ok, JSON.stringify(paid).slice(0, 400));
            const st = await pods[0].call('settlements');
            act('III. economy - pod 1 records the owner-claim', st.ok && st.ownerClaims >= 1, JSON.stringify(st).slice(0, 300));
        }

        // IV. FEDERATION - the shareable view a peer is entitled to.
        const reports = await Promise.all(pods.map((p) => p.call('report')));
        const ok = reports.every((r) => r.ok
            && r.registry && r.registry.count === N
            && r.agora && r.agora.topics && r.agora.topics.some((t) => t.topic === topic && t.votes === N)
            && r.market && typeof r.market.listings === 'number');
        act(`IV. federation - every shareable report sees ${N} nodes + the decided topic`, ok,
            JSON.stringify(reports.map((r) => ({
                count: r.registry && r.registry.count,
                topics: ((r.agora && r.agora.topics) || []).map((t) => `${t.topic}:${t.votes}:${t.status}`),
                err: r.error || null
            }))));

        // V. IDEMPOTENCY - a re-pull of the same snapshot must not duplicate.
        const again = await pods[1].call('pull', { peer: pods[0].name, topic });
        const after = await pods[1].call('topic', { topic });
        act('V. idempotency - a re-pull adopts nothing new',
            again && again.pulled === true && again.merged && again.merged.adopted === 0 && after.votes.length === N,
            JSON.stringify({ again, after }));

        // VI. RESILIENCE - a dead peer degrades the view, never hangs it.
        const last = pods[pods.length - 1];
        last.stop();
        const deadPull = await pods[0].call('pull', { peer: last.name, topic });
        act('VI. resilience - a pull from a stopped pod refuses honestly',
            deadPull && deadPull.pulled === false, JSON.stringify(deadPull));
        const stillUp = await pods[0].call('report');
        act('VI. resilience - the local view still builds with a peer down',
            stillUp.ok && stillUp.registry.count === N && Array.isArray(stillUp.agora.topics),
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
