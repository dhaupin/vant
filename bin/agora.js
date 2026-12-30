#!/usr/bin/env node
/**
 * Vant Agora CLI — the mesh surface (pass 56 / Wave A, prd-mesh.md)
 *
 * Cross-node agora operations over the crew-bus, as a CLI. Every gate
 * (scope, registry, quarantine, one vote) stays OWNER-side — this CLI
 * only carries the node's configured bus + agentId.
 *
 * Prerequisite: the node is configured and the sync dispatchers installed.
 * `vant genesis create|join` wires this boot flow; to do it directly:
 *   crewBus.configure({ name, port, secret, agentId });
 *   require('../lib/agora-sync').install(crewBus.default);
 *
 * Usage:
 *   vant agora nodes                          # the mesh roster as this node sees it
 *   vant agora status                         # sync surface status (installed buses, pending)
 *   vant agora vote <node> <topic> <outcome> [--agent <id>] [--timeout <ms>]
 *   vant agora pull <node> <topic>            # pull + merge a peer's ledger
 *   vant agora push <node> <topic>            # push a local ledger to a peer
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const USAGE = 'Usage: vant agora <nodes|status|vote <node> <topic> <outcome> [--agent <id>] [--timeout <ms>]|pull <node> <topic>|push <node> <topic>>';
const HINT = 'Run `vant agora --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Agora — cross-node agora operations over the crew-bus

Usage:
  vant agora nodes                                   List bus peers + node identity
  vant agora status                                  Sync surface status
  vant agora vote <node> <topic> <outcome> [--agent <id>] [--timeout <ms>]
  vant agora pull <node> <topic>                     Pull + merge a peer's ledger
  vant agora push <node> <topic>                     Push a local ledger to a peer

The topic OWNER runs its full local gate stack (scope, registry vetting,
quarantine, one vote) and acks the verdict. Merges re-derive status
locally — the wire can never declare a topic passed.

Node setup:
  vant genesis create or vant genesis join sets up the bus and installs
  agora-sync. To wire a node directly:
  crewBus.configure({ name, port, secret, agentId });
  require('./lib/agora-sync').install(crewBus.default);
`);
    process.exit(0);
}

function argFlag(flag) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : null;
}

async function main() {
    rejectUnknownFlags(args, ['-h', '--help', '--agent', '--timeout'], USAGE, HINT);
    // Value flags must carry a value; --timeout must be a positive whole number.
    let timeoutFlag = null;
    let agentFlag = null;
    const pos = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--agent' || a === '--timeout') {
            const v = args[++i];
            if (v === undefined || String(v).startsWith('-')) refuseUsage(a + ' needs a value.', USAGE, HINT);
            if (a === '--agent') agentFlag = v;
            else {
                if (!/^[0-9]+$/.test(String(v)) || Number(v) <= 0 || !Number.isSafeInteger(Number(v))) {
                    refuseUsage('Invalid --timeout: ' + v + ' (expected a positive whole number of ms)', USAGE, HINT);
                }
                timeoutFlag = Number(v);
            }
        } else if (String(a).startsWith('--agent=') || String(a).startsWith('--timeout=')) {
            const eq = a.indexOf('=');
            const name = a.slice(0, eq);
            const v = a.slice(eq + 1);
            if (!v) refuseUsage(name + ' needs a value.', USAGE, HINT);
            if (name === '--agent') agentFlag = v;
            else {
                if (!/^[0-9]+$/.test(String(v)) || Number(v) <= 0 || !Number.isSafeInteger(Number(v))) {
                    refuseUsage('Invalid --timeout: ' + v + ' (expected a positive whole number of ms)', USAGE, HINT);
                }
                timeoutFlag = Number(v);
            }
        } else if (String(a).startsWith('-')) {
            refuseUsage('Unknown option: ' + a, USAGE, HINT);
        } else {
            pos.push(a);
        }
    }
    const agoraSync = require('../lib/agora-sync');
    const crewBus = require('../lib/crew-bus');

    if (subcmd === 'status') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant agora status', HINT);
        console.log(JSON.stringify(agoraSync.status(), null, 2));
        return;
    }

    if (subcmd === 'nodes') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant agora nodes', HINT);
        const st = crewBus.status();
        console.log(JSON.stringify({
            self: { name: st.name, agentId: st.agentId, configured: st.configured, listening: st.listening },
            peers: st.peers
        }, null, 2));
        return;
    }

    const [cmd, node, topic, outcome] = pos;
    if (cmd === 'vote') {
        if (!node || !topic || !outcome) refuseUsage('Missing node, topic or outcome.', 'Usage: vant agora vote <node> <topic> <outcome> [--agent <id>] [--timeout <ms>]', HINT);
        if (pos.length > 4) refuseUsage('Unexpected argument: ' + pos[4], 'Usage: vant agora vote <node> <topic> <outcome>', HINT);
        const opts = { timeoutMs: timeoutFlag !== null ? timeoutFlag : 8000 };
        if (agentFlag) opts.agentId = agentFlag;
        const r = await agoraSync.vote(crewBus.default, node, topic, outcome, opts);
        console.log(JSON.stringify(r, null, 2));
        process.exit(r.voted ? 0 : 1);
    }

    if (cmd === 'pull') {
        if (!node || !topic) refuseUsage('Missing node or topic.', 'Usage: vant agora pull <node> <topic>', HINT);
        if (pos.length > 3) refuseUsage('Unexpected argument: ' + pos[3], 'Usage: vant agora pull <node> <topic>', HINT);
        const r = await agoraSync.pull(crewBus.default, node, topic, { timeoutMs: timeoutFlag !== null ? timeoutFlag : 8000 });
        console.log(JSON.stringify(r, null, 2));
        process.exit(r.pulled ? 0 : 1);
    }

    if (cmd === 'push') {
        if (!node || !topic) refuseUsage('Missing node or topic.', 'Usage: vant agora push <node> <topic>', HINT);
        if (pos.length > 3) refuseUsage('Unexpected argument: ' + pos[3], 'Usage: vant agora push <node> <topic>', HINT);
        const r = await agoraSync.push(crewBus.default, node, topic);
        console.log(JSON.stringify(r, null, 2));
        process.exit(r.pushed ? 0 : 1);
    }

    refuseUsage('Unknown subcommand: ' + subcmd + ' (try: vant agora help)', USAGE, HINT);
}

main().catch((e) => {
    console.error('❌ Agora CLI:', e.message);
    process.exit(1);
});
