#!/usr/bin/env node
/**
 * Vant Nodes CLI
 * Peer discovery and node registry (lib/node-registry.js)
 *
 * (pass 189) WIRED. discover/ping/info/register printed canned strings;
 * metrics read nonexistent fields (stats.count/active vs the real
 * stats.total/alive/joining/dead). All verbs now run the real registry —
 * the same lib consensus anchors its vote-verification on. Thin aliases
 * around the same lib as `vant node-registry` (that CLI has register/
 * unregister flags; this one is the discovery view).
 *
 * Usage:
 *   vant nodes list              # List known nodes (refresh-first)
 *   vant nodes discover          # Discover live peers (same as list)
 *   vant nodes ping <node>       # Heartbeat-check a node's liveness
 *   vant nodes info <node>       # One node's full entry
 *   vant nodes register          # Register this node
 *   vant nodes revoke <id>       # Revoke a peer's pinned key (signed record)
 *   vant nodes status            # Node stats (total/alive/joining/dead)
 *   vant nodes metrics           # Same stats, metric labels
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'list';
const USAGE = 'Usage: vant nodes <list|discover|ping <id>|info <id>|register [--id/--name/--host/--port]|revoke <id> --by <principal>|status|metrics>';
const HINT = 'Run `vant nodes --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Nodes CLI - Peer discovery and registry (lib/node-registry.js)

Usage:
  vant nodes list              List known nodes (adopts peer registrations)
  vant nodes discover          Discover live peers
  vant nodes ping <node>       Liveness check (heartbeat a known node)
  vant nodes info <node>       Node entry (JSON)
  vant nodes register          Register this node (--id/--name/--host/--port)
  vant nodes revoke <id>       Revoke a peer's pinned key (--by <principal>)
  vant nodes status            Node stats: total/alive/joining/dead
  vant nodes metrics           The same stats, metric style

Note: peer registration persists per brain through the state spine.
`);
    process.exit(0);
}

function opt(flag) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : undefined;
}

async function run() {
    rejectUnknownFlags(args, ['-h', '--help', '--id', '--name', '--host', '--port', '--by'], USAGE, HINT);
    const pos = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (['--id', '--name', '--host', '--port', '--by'].includes(a)) {
            const v = args[++i];
            if (v === undefined || String(v).startsWith('-')) refuseUsage(a + ' needs a value.', USAGE, HINT);
            if (a === '--port' && (!/^[0-9]+$/.test(String(v)) || Number(v) < 1 || Number(v) > 65535)) {
                refuseUsage('Invalid --port: ' + v + ' (expected 1-65535)', USAGE, HINT);
            }
        } else if (String(a).startsWith('--')) {
            refuseUsage('Unknown option: ' + a, USAGE, HINT);
        } else {
            pos.push(a);
        }
    }
    const registry = require('../lib/node-registry');

    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'peers' || subcmd === 'discover' || subcmd === 'scan') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant nodes ' + subcmd, HINT);
        // Admin other processes' registrations into this view first.
        registry.refresh();
        const peers = registry.discover();
        console.log('Known nodes (' + peers.length + '):');
        if (peers.length === 0) {
            console.log('  (none — register with: vant nodes register)');
        }
        for (const p of peers) {
            const age = Math.round((Date.now() - p.lastSeen) / 1000);
            console.log(`  ${p.id}  ${p.name}  ${p.host}:${p.port}  ${p.status}  (lastSeen ${age}s ago)`);
        }
    } else if (subcmd === 'ping' || subcmd === 'check') {
        const node = pos[1];
        if (!node) refuseUsage('Missing node.', 'Usage: vant nodes ping <node>', HINT);
        if (pos.length > 2) refuseUsage('Unexpected argument: ' + pos[2], 'Usage: vant nodes ping <node>', HINT);
        registry.refresh();
        const entry = registry.get(node);
        if (!entry) {
            console.error('✗ Unknown node: ' + node);
            process.exit(1);
        }
        // Ping = heartbeat the entry and report the fresh age (the registry's
        // liveness probe: status flips to 'alive', lastSeen resets).
        const updated = registry.heartbeat(node);
        const age = Math.round((Date.now() - updated.lastSeen) / 1000);
        console.log(`✓ ${node} alive (${updated.status}, lastSeen ${age}s ago)`);
    } else if (subcmd === 'info') {
        const node = pos[1];
        if (!node) refuseUsage('Missing node.', 'Usage: vant nodes info <node>', HINT);
        if (pos.length > 2) refuseUsage('Unexpected argument: ' + pos[2], 'Usage: vant nodes info <node>', HINT);
        registry.refresh();
        const entry = registry.get(node);
        if (!entry) {
            console.error('✗ Unknown node: ' + node);
            process.exit(1);
        }
        console.log(JSON.stringify(entry, null, 2));
    } else if (subcmd === 'register' || subcmd === 'add') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant nodes register [--id/--name/--host/--port]', HINT);
        const entry = registry.register({
            id: opt('--id'),
            name: opt('--name'),
            host: opt('--host'),
            port: opt('--port') !== undefined ? parseInt(opt('--port'), 10) : undefined
        });
        if (entry && entry.error) {
            console.error('✗ Registration refused: ' + (entry.code || 'ERROR') + (entry.id ? ' (' + entry.id + ')' : ''));
            process.exit(1);
        }
        console.log('✅ Node registered: ' + entry.id + '  ' + entry.host + ':' + entry.port + '  ' + entry.status);
    } else if (subcmd === 'revoke') {
        // (vant#532) A revocation is a signed record with a monotonic epoch,
        // applied by every peer that pinned the revoked key. The issuer must
        // hold a local key; the revoked principal must already be pinned.
        const node = pos[1];
        if (!node) refuseUsage('Missing node id.', 'Usage: vant nodes revoke <id> --by <principal>', HINT);
        if (pos.length > 2) refuseUsage('Unexpected argument: ' + pos[2], 'Usage: vant nodes revoke <id> --by <principal>', HINT);
        const by = opt('--by') || process.env.VANT_NODE_NAME;
        if (!by) refuseUsage('Missing --by principal.', 'Usage: vant nodes revoke <id> --by <principal>', HINT);
        const keys = require('../lib/agent-keys');
        if (!keys.ensure(by)) {
            console.error('✗ Cannot use a signing key for: ' + by);
            process.exit(1);
        }
        const record = keys.revoke(node, { by });
        if (!record) {
            console.error('✗ No pinned key for ' + node + ' — enroll it first (genesis hello/ack or a ring intro)');
            process.exit(1);
        }
        console.log('✅ Revoked ' + node + ' at epoch ' + record.epoch + ' (by ' + record.by + ')');
        console.log(JSON.stringify(record, null, 2));
    } else if (subcmd === 'status' || subcmd === 'stats') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant nodes status', HINT);
        registry.refresh();
        printStats('Node status:');
    } else if (subcmd === 'metrics') {
        if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], 'Usage: vant nodes metrics', HINT);
        registry.refresh();
        printStats('Node metrics:');
    } else {
        refuseUsage('Unknown nodes command: ' + subcmd + ' (commands: list | discover | ping <id> | info <id> | register | revoke <id> --by <p> | status | metrics)', USAGE, HINT);
    }
}

function printStats(title) {
    const stats = require('../lib/node-registry').getStats();
    console.log(title);
    console.log('  Registered (total): ' + stats.total);
    console.log('  Alive: ' + stats.alive);
    console.log('  Joining: ' + stats.joining);
    console.log('  Dead (>60s stale): ' + stats.dead);
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
