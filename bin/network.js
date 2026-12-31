#!/usr/bin/env node
/**
 * Vant Network CLI - connectivity surface (lib/network.js)
 *
 * (pass 189) WIRED. connect/disconnect printed canned strings for a P2P
 * fantasy (lib/network is a fetch/whitelist/latency layer — peers live in
 * node-registry/crew-bus, seen via `vant nodes`). ping now does a REAL
 * latency measurement through lib/network.measureLatency(whitelist-gated),
 * status runs the live checkOnline() probe, and latency prints
 * getLatencyStats(). The fantasy peer verbs are retired with a pointer.
 *
 * Usage:
 *   vant network status             # Online probe + allowed domains
 *   vant network latency            # Latency stats
 *   vant network ping <url>         # Real latency measure (whitelist-gated)
 *   vant network domains            # Allowed domains list
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const USAGE = 'Usage: vant network <status|probe|latency|ping <url>|domains|port <n>>';
const HINT = 'Run `vant network --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Network CLI - connectivity surface (lib/network.js)

Usage:
  vant network status          Online FLAG + allowed-domain count (instant)
  vant network probe           The LIVE online probe (outbound HTTP, 5s)
  vant network latency         Recorded latency stats
  vant network ping <url>      Measure real latency to a whitelisted host
  vant network domains         Allowed domains
  vant network port <n>        Who holds a port (the command a busy-port
                               refusal names), or that it is free

Note: this module is the HTTP fetch/whitelist/latency layer. Peer/mesh
transport lives elsewhere: vant nodes, vant node-registry, crew-bus.
`);
    process.exit(0);
}

async function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    const network = require('../lib/network');

    if (subcmd === 'status' || subcmd === 'info' || subcmd === 'stat') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant network status', HINT);
        // FLAG-ONLY by default: checkOnline() does a real outbound HTTP probe
        // (5s timeout) which raced the CI 5s smoke watchdog. The live probe
        // is its own verb (probe) — status stays instant.
        const lat = network.getLatencyStats();
        console.log('Network status (flag-only view; probe = vant network probe):');
        console.log('  Online flag:', network.isOnline());
        console.log('  Allowed domains:', network.getAllowedDomains().length);
        console.log('  Last latency: ' + (network.getLatency() !== null ? network.getLatency() + 'ms' : 'not measured'));
        if (lat && lat.samples) console.log('  Samples: ' + lat.samples + (lat.avg ? ', avg ' + lat.avg.toFixed(1) + 'ms' : ''));
    } else if (subcmd === 'probe') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant network probe', HINT);
        // The live checkOnline() probe (outbound HTTP, 5s cap).
        try {
            const online = await network.checkOnline();
            console.log(online ? '✓ Online (live probe)' : '✗ Offline (live probe reached no answer)');
            if (!online) process.exit(1);
        } catch (e) {
            console.error('✗ Probe failed: ' + e.message);
            process.exit(1);
        }
    } else if (subcmd === 'latency') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant network latency', HINT);
        const stats = network.getLatencyStats();
        console.log('Latency stats:');
        console.log(JSON.stringify(stats, null, 2));
    } else if (subcmd === 'ping' || subcmd === 'check') {
        const url = args[1];
        if (!url) refuseUsage('Missing url.', 'Usage: vant network ping <url>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant network ping <url>', HINT);
        const target = /^https?:\/\//.test(url) ? url : 'https://' + url;
        try {
            const ms = await network.measureLatency(target);
            console.log('✓ ' + target + ' — ' + ms + 'ms');
        } catch (e) {
            console.error('✗ Latency measure failed: ' + e.message);
            process.exit(1);
        }
    } else if (subcmd === 'port') {
        // (T1281-VANT-X80ZQ) THE HATCH THE PORT REFUSAL NAMES. `vant mcp`/`vant headless`
        // refuse a taken port with `run \`vant network port <n>\` to see what
        // holds it`, so that command has to exist and answer. It binds the same
        // address the doors bind: free means the port is bindable right now,
        // busy means something holds it (and `ss` names the holder when the
        // platform has it).
        const raw = args[1];
        if (raw === undefined) refuseUsage('Missing port number.', 'Usage: vant network port <n>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant network port <n>', HINT);
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
            refuseUsage('Needs a port number 1-65535 (got ' + JSON.stringify(raw) + ').', 'Usage: vant network port <n>', HINT);
        }
        const bind = process.env.VANT_MCP_BIND || '127.0.0.1';
        const net = require('net');
        const free = await new Promise((resolve) => {
            const srv = net.createServer();
            srv.once('error', (e) => resolve({ free: false, code: e.code || 'UNKNOWN' }));
            srv.listen(n, bind, () => srv.close(() => resolve({ free: true })));
        });
        if (free.free) {
            console.log('✓ port ' + n + ' is free on ' + bind + ' (bindable now)');
            return;
        }
        console.log('✗ port ' + n + ' is in use on ' + bind + ' (' + free.code + ')');
        console.log('  Knobs: VANT_MCP_PORT (MCP door) · VANT_SERVER_PORT (REST listener)');
        // `ss` names the holder on Linux; on a platform without it, say which
        // command to run instead of pretending to know.
        const ss = spawnSync('ss', ['-ltnp', 'sport = :' + n], { timeout: 5000, encoding: 'utf8' });
        if (!ss.error && typeof ss.stdout === 'string' && ss.stdout.trim()) {
            console.log('  Holder (ss):');
            for (const line of ss.stdout.trim().split('\n').slice(1)) console.log('    ' + line.trim());
        } else {
            console.log('  Holder: run `lsof -nP -iTCP:' + n + ' -sTCP:LISTEN` (ss is not available here)');
        }
        process.exit(1);
    } else if (subcmd === 'domains') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant network domains', HINT);
        console.log('Allowed domains (' + network.getAllowedDomains().length + '):');
        for (const d of network.getAllowedDomains()) console.log('  ' + d);
    } else if (subcmd === 'connect' || subcmd === 'join' || subcmd === 'disconnect' || subcmd === 'leave' || subcmd === 'peers') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], USAGE, HINT);
        console.log('Peer connect/disconnect is not part of this module (it is a fetch/whitelist/latency layer).');
        console.log('Peer transport lives in: vant nodes, vant node-registry, crew-bus.');
        process.exit(1);
    } else {
        refuseUsage('Unknown network command: ' + subcmd + ' (commands: status | probe | latency | ping <url> | domains | port <n>)', USAGE, HINT);
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
