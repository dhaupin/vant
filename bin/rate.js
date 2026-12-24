#!/usr/bin/env node
/**
 * Vant rate - rate module
 *
 * Usage: vant rate [-h|--help] [-s|--status] [reset <clientId>]
 */
const vaf = require("../lib/vaf");
const { QoS } = require('../lib/qos');
// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;

// -h/--help
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    console.log(`Usage: vant rate [-h|--help] [-s|--status] [reset <clientId>]

Show the local QoS rate limiter status (default), or reset one client.

Commands:
  status, s, -s, --status   Show limiter status
  reset <clientId>, r       Reset limiter state for one client`);
    process.exit(0);
}

const qos = new QoS();

const cmd = (args[0] === '-s' || args[0] === '--status') ? 'status' : (args[0] || 'status');
vaf.check(cmd, {type: "string", name: "cmd", maxLength: 20});

switch (cmd) {
    case 'status':
    case 's': {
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
    case 'r':
        if (_pos(args)[1]) {
            qos.resetRateLimiter(_pos(args)[1]);
            console.log('Rate limit reset for: ' + _pos(args)[1]);
        } else {
            console.log('Usage: vant rate reset <clientId>');
            process.exit(2);
        }
        break;
        
    default:
        // (round 18) A usage line is a refusal, not a result: an unknown verb
        // exited 0, so a typo read as success to any script.
        console.error('Usage: vant rate [-s|--status] [reset <clientId>]');
        process.exit(2);
}
