#!/usr/bin/env node
/**
 * Vant rate - rate module
 *
 * Usage: vant rate [-h|--help] [-s|--status] [reset <clientId>]
 */
const vaf = require("../lib/vaf");
const { QoS } = require('../lib/qos');

// -h/--help
const args = process.argv.slice(2);
const USAGE = `Usage: vant rate [-h|--help] [-s|--status] [reset <clientId>]

Show the local QoS rate limiter status (default), or reset one client.

Commands:
  status, s, -s, --status   Show limiter status
  reset <clientId>, r       Reset limiter state for one client`;
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help'
    || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
}

function usageError(message) {
    if (message) console.error(message);
    console.error(USAGE);
    process.exit(2);
}

if (args.length === 0) {
    // default status below
} else if (args[0] === '-s' || args[0] === '--status') {
    if (args.length !== 1) usageError('Unexpected argument: ' + args[1]);
} else if (String(args[0]).startsWith('-')) {
    usageError('Unknown option: ' + args[0]);
}

const qos = new QoS();

const cmd = (args[0] === '-s' || args[0] === '--status') ? 'status' : (args[0] || 'status');
vaf.check(cmd, {type: "string", name: "cmd", maxLength: 20});

switch (cmd) {
    case 'status':
    case 's': {
        if (args.length > 1) {
            const extra = args.slice(1).find((a) => String(a).startsWith('-')) || args[1];
            usageError(String(extra).startsWith('-') ? 'Unknown option: ' + extra : 'Unexpected argument: ' + extra);
        }
        const status = qos.getRateLimiterStatus();
        console.log(`
╔═══════════════════════════════════════╗
║         Rate Limit Status            ║
╚═══════════════════════════════════════
  Enabled: ${status.enabled}
  Max/Min: ${status.config.maxPerMinute}
  Clients: ${status.state.uniqueClients}
`);
        break;
    }
    
    case 'reset':
    case 'r': {
        if (args.length > 2) usageError('Unexpected argument: ' + args[2]);
        const clientId = args[1];
        if (!clientId || String(clientId).startsWith('-')) {
            usageError(clientId ? 'Unknown option: ' + clientId : null);
        }
        qos.resetRateLimiter(clientId);
        console.log('Rate limit reset for: ' + clientId);
        break;
    }
        
    default:
        // (round 18) A usage line is a refusal, not a result: an unknown verb
        // exited 0, so a typo read as success to any script.
        usageError(null);
}
