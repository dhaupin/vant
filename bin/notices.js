#!/usr/bin/env node
/**
 * Vant Notices CLI (pass 68 / Wave I — frame.md §5 gap 5: the noticeboard)
 *
 * The board is INTER-org broadcast + durable catch-up (the forum/agora
 * stays where deliberation happens). Usage:
 *
 *   vant notices post "<title>" [--body "..."] [--ttl-ms N]
 *   vant notices list [--json]
 *   vant notices pull [--all | <peer>]     catch up after downtime
 *   vant notices broadcast                 push the board to every peer
 *   vant notices bridge <topic>            decision → board (unscoped only)
 *
 * ENV (the commons key ring):
 *   VANT_NODE_NAME    this node's name on the wire (default notices-cli)
 *   VANT_NODE_PORT    local port for the CLI bus (default 4898)
 *   VANT_NODE_AGENT   optional agent id on the CLI bus
 *   VANT_MESH_SECRET  the RING secret — every peer is signed with it
 *   VANT_MESH_TIMEOUT pull timeout ms (default 5000)
 *
 * Peers are read from the node-registry (the vetted roster genesis/rite
 * admissions maintain) — the same source `admit` broadcasts to.
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, isFlag, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const sub = args[0] || 'help';
const USAGE = 'Usage: vant notices <post "<title>" [--body "..."] [--ttl-ms N]|list [--json]|pull [--all|<peer>]|broadcast|bridge <topic>>';
const HINT = 'Run `vant notices --help` for usage.';

if (sub === '-h' || sub === '--help' || sub === 'help') {
    console.log(`
Vant Notices - the federation noticeboard (Wave I)

USAGE:
  vant notices post "<title>" [--body "..."] [--ttl-ms N]
  vant notices list [--json]
  vant notices pull [--all | <peer>]
  vant notices broadcast
  vant notices bridge <topic>

NOTES:
  ttl-ms 0 (default) = sticky. The board is capped (oldest evicted),
  merge-only across nodes, and durable in state/notices.json.

ENV:
  VANT_NODE_NAME, VANT_NODE_PORT, VANT_NODE_AGENT, VANT_MESH_SECRET, VANT_MESH_TIMEOUT
`);
    process.exit(0);
}

function flag(name, fallback) {
    for (let i = 0; i < args.length; i++) {
        const a = String(args[i]);
        if (a === name) {
            const v = args[i + 1];
            if (v === undefined || String(v).startsWith('-')) return fallback;
            return v;
        }
        if (a.startsWith(name + '=')) {
            const v = a.slice(name.length + 1);
            return v === '' ? fallback : v;
        }
    }
    return fallback;
}

/** Positionals for `post` with the value flags' arguments skipped, so
 *  `post title --body hello --ttl-ms 60000` has no phantom extra word. */
function _postPositionals(argv) {
    const pos = [];
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (isFlag(a)) {
            if ((a === '--body' || a === '--ttl-ms') && i + 1 < argv.length) i++;
            continue;
        }
        pos.push(a);
    }
    return pos;
}

async function main() {
    rejectUnknownFlags(args, ['-h', '--help', '--body', '--ttl-ms', '--json', '--all'], USAGE, HINT);
    const notices = require('../lib/notices');
    const { createBus } = require('../lib/crew-bus');

    if (sub === 'post' || sub === 'list' || sub === 'bridge') {
        // Local board ops: no bus needed unless one was handed in (the
        // note's `from` is prettier with the node name).
        if (sub === 'post') {
            const postPos = _postPositionals(args);
            const title = postPos[1];
            // (round 35) usage 2, refusal 1 (the bin/events + bin/embed
            // contract). A malformed flag is USAGE, a lib refusal is a
            // REFUSAL; the old code answered 2 for both and `&&` callers
            // could not tell them from a successful run.
            if (!title) refuseUsage('Missing title.', 'Usage: vant notices post "<title>" [--body "..."] [--ttl-ms N]', HINT);
            const bodySeen = args.some((a) => a === '--body' || String(a).startsWith('--body='));
            const bodyRaw = flag('--body', undefined);
            if (bodySeen && (bodyRaw === undefined || bodyRaw === '')) refuseUsage('--body needs a value.', 'Usage: vant notices post "<title>" [--body "..."] [--ttl-ms N]', HINT);
            if (postPos.length > 2) refuseUsage('Unexpected argument: ' + postPos[2], 'Usage: vant notices post "<title>"', HINT);
            // (round 35) `parseInt(x) || 0` turned a TYPO into a sticky note.
            // A ttl the caller wrote must be a number or it is usage.
            const ttlSeen = args.some((a) => a === '--ttl-ms' || String(a).startsWith('--ttl-ms='));
            const ttlRaw = ttlSeen ? flag('--ttl-ms', null) : null;
            let ttlMs = 0;
            if (ttlSeen && (ttlRaw === null || ttlRaw === '')) refuseUsage('--ttl-ms needs a value.', 'Usage: vant notices post "<title>" [--ttl-ms N]', HINT);
            if (ttlRaw !== null) {
                ttlMs = Number(ttlRaw);
                if (!Number.isInteger(ttlMs) || ttlMs < 0) {
                    refuseUsage('--ttl-ms must be a non-negative integer of milliseconds', 'Usage: vant notices post "<title>" [--ttl-ms N]', HINT);
                }
            }
            const r = notices.post({ title, body: flag('--body', ''), ttlMs });
            if (!r.ok) { console.error('post failed: ' + r.reason); process.exit(1); }
            console.log('✓ posted ' + r.note.id + (r.note.ttlMs ? ' (ttl ' + r.note.ttlMs + 'ms)' : ' (sticky)'));
            process.exit(0);
        }
        if (sub === 'list') {
            if (_pos(args).length > 1) refuseUsage('Unexpected argument: ' + _pos(args)[1], 'Usage: vant notices list [--json]', HINT);
            const board = notices.list({});
            if (args.includes('--json')) { console.log(JSON.stringify(board, null, 2)); process.exit(0); }
            if (!board.length) { console.log('(board empty)'); process.exit(0); }
            for (const n of board) {
                const when = new Date(n.ts).toISOString();
                console.log('[' + when + '] ' + n.title + '  — ' + n.from + (n.ref ? ' (ref: ' + n.ref + ')' : '') + (n.ttlMs ? ' (ttl ' + n.ttlMs + 'ms)' : ''));
                if (n.body) console.log('    ' + n.body.split('\n').join('\n    '));
            }
            process.exit(0);
        }
        if (sub === 'bridge') {
            const topic = _pos(args)[1];
            if (!topic) refuseUsage('Missing topic.', 'Usage: vant notices bridge <topic>', HINT);
            if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant notices bridge <topic>', HINT);
            const r = notices.bridgeDecision(topic);
            if (!r.bridged) { console.error('bridge refused (' + r.reason + ')' + (r.reason === 'scoped_topic' ? ' — scoped topics are not nameable on the commons board' : '')); process.exit(1); }
            console.log('✓ bridged: ' + r.note.title);
            process.exit(0);
        }
    }

    // Wire ops (pull/broadcast): boot a CLI bus signed with the ring secret.
    const name = process.env.VANT_NODE_NAME || 'notices-cli';
    const port = parseInt(process.env.VANT_NODE_PORT, 10) || 4898;
    const secret = process.env.VANT_MESH_SECRET || 'vant-mesh';
    const timeoutMs = parseInt(process.env.VANT_MESH_TIMEOUT, 10) || 5000;
    const bus = createBus();
    bus.configure({ name, port, secret, agentId: process.env.VANT_NODE_AGENT || null });
    notices.install(bus);

    if (sub === 'pull') {
        if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant notices pull [--all|<peer>]', HINT);
        // Ring roster from the node-registry (vetted principals carry the
        // NODE NAME — pass-59). Signed with the shared ring secret.
        let peers = [];
        try {
            peers = require('../lib/node-registry').list()
                .map((p) => ({ name: p.name, host: p.host || '127.0.0.1', port: p.port }))
                .filter((p) => p.name && p.name !== name);
        } catch (e) { peers = []; }
        const targetArg = _pos(args)[1];
        const targets = (!targetArg || targetArg === '--all') ? peers : peers.filter((p) => p.name === targetArg);
        if (!targets.length) {
            console.log(targetArg && targetArg !== '--all' ? ('no registered peer named ' + targetArg) : '(no registered peers to pull from)');
            process.exit(0);
        }
        let any = false;
        let failed = 0;
        for (const p of targets) {
            bus.registerNode({ name: p.name, url: 'http://' + p.host + ':' + p.port, secret });
            const r = await notices.pull(bus, p.name, { timeoutMs });
            if (r.ok) any = any || r.pulled > 0;
            else failed++;
            console.log((r.ok ? '✓ ' : '✗ ') + p.name + ': ' + (r.ok ? ('pulled ' + r.pulled + ' note(s)') : r.reason));
        }
        // (round 35) A TOTAL failure used to exit 0 after printing ✗ per peer,
        // so `vant notices pull && sync-something` proceeded on a board that
        // was never updated. Partial success is not total failure: it exits 0
        // and says how many peers failed.
        if (failed === targets.length) {
            console.error('Board not updated: every peer failed (' + failed + ' of ' + targets.length + ')');
            process.exit(1);
        }
        if (failed) {
            console.log('Board updated from ' + (targets.length - failed) + ' of ' + targets.length +
                ' peer(s); ' + failed + ' failed.');
            process.exit(0);
        }
        console.log(any ? 'Board updated.' : 'Board unchanged.');
        process.exit(0);
    }

    if (sub === 'broadcast') {
        if (_pos(args).length > 1) refuseUsage('Unexpected argument: ' + _pos(args)[1], 'Usage: vant notices broadcast', HINT);
        let peers = [];
        try {
            peers = require('../lib/node-registry').list()
                .map((p) => ({ name: p.name, host: p.host || '127.0.0.1', port: p.port }))
                .filter((p) => p.name && p.name !== name);
        } catch (e) { peers = []; }
        for (const p of peers) {
            bus.registerNode({ name: p.name, url: 'http://' + p.host + ':' + p.port, secret });
        }
        const results = await notices.broadcast(bus);
        for (const r of results) {
            console.log((r.ok ? '✓ ' : '✗ ') + r.node + (r.ok ? '' : (': ' + (r.error || 'failed'))));
        }
        if (!results.length) { console.log('(no registered peers to broadcast to)'); process.exit(0); }
        // (round 35) same rule as pull: a push nobody accepted is not success.
        if (results.every((r) => !r.ok)) {
            console.error('Board not broadcast: every peer failed (' + results.length + ')');
            process.exit(1);
        }
        process.exit(0);
    }

    refuseUsage('Unknown subcommand: ' + sub + ' - try: post | list | pull | broadcast | bridge', USAGE, HINT);
}

main().catch((e) => {
    console.error('notices failed: ' + e.message);
    process.exit(1);
});
