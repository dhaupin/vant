#!/usr/bin/env node
/**
 * Vant QoS CLI
 * Quality of Service management
 * 
 * Usage:
 *   vant qos status                # Show QoS status
 *   vant qos limits               # Show rate limits
 *   vant qos stats                # Show statistics
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help'
    || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant QoS CLI - Quality of Service management

Usage:
  vant qos status                   Show QoS status
  vant qos limits                   Show rate limits
  vant qos stats                    Show QoS statistics
  vant qos reset                    Reset counters
`);
    process.exit(0);
}

function usageError(message, line) {
    if (message) console.error(message);
    console.error(line);
    process.exit(2);
}

if (args.length > 1) {
    const extra = args.slice(1).find((a) => String(a).startsWith('-')) || args[1];
    usageError(String(extra).startsWith('-') ? 'Unknown option: ' + extra : 'Unexpected argument: ' + extra,
        'Usage: vant qos <status|limits|stats|reset>');
}

async function run() {
    const qos = require('../lib/qos');
    
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        const status = await qos.getStatus();
        // pass 80: status.maxConcurrent/.circuitOpen never existed on the
        // module getStatus() shape ({active, canProceed, circuit, ...}) —
        // hardcoded-zeros genre, now blocked by the bin-truthfulness gate.
        // Circuit truth lives in status.circuit.open; maxConcurrent is a
        // module constant, printed as such.
        console.log('QoS status:');
        console.log('  Active:', status.active || 0);
        console.log('  Can proceed:', status.canProceed ?? 'N/A');
        console.log('  Max concurrent:', qos.MAX_CONCURRENT || 'N/A');
        console.log('  Circuit open:', status.circuit ? !!status.circuit.open : 'N/A');
    } else if (subcmd === 'limits') {
        console.log('Rate limits:');
        console.log('  Max concurrent:', qos.MAX_CONCURRENT || 'N/A');
        console.log('  Max input size:', qos.MAX_INPUT_SIZE || 'N/A');
        console.log('  Default timeout:', qos.DEFAULT_TIMEOUT_MS || 'N/A');
    } else if (subcmd === 'stats' || subcmd === 'statistics' || subcmd === 'metrics') {
        const status = await qos.getStatus();
        console.log('QoS statistics:');
        console.log('  Active count:', qos.getActiveCount());
        console.log('  Failure count:', qos.getFailureCount());
        console.log('  Circuit status:', qos.getCircuitStatus());
    } else if (subcmd === 'reset' || subcmd === 'clear') {
        qos.resetCircuit();
        console.log('QoS counters reset');
    } else {
        usageError('Unknown command: ' + subcmd, 'Usage: vant qos <status|limits|stats|reset>');
    }
}

run().catch((e) => {
    console.error('QoS error: ' + ((e && e.message) || String(e)));
    process.exit(1);
});
